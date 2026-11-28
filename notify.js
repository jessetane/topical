import crypto from "node:crypto"
import { sendMail } from "./util.js"
import { parseTopicId, toQualifiedTopicId, isCompositeTopic, isScoredTopic } from "./topic.js"
import { resolveTopicRef } from "./resolver.js"
import { calculateTier1Rollup, calculateNetImpact, hydrateCompositeMath, formatFactorAttribution } from "./composite.js"

export const WATCHLIST_MAX_SILENCE_MS = 7 * 86400000

export function getConstituentMovers (db, topicId, ownerId, options = {}) {
	if (!db) return []
	const ref = (ownerId && !String(topicId).includes("/")) ? `${ownerId}/${topicId}` : topicId
	const parsed = parseTopicId(ref)
	const ownerCtx = { id: parsed.owner_id }
	const topic = (db.topics && typeof db.topics.get === "function") ? db.topics.get(parsed.id, parsed.owner_id) : null
	const thesis = (db.topicState && typeof db.topicState.get === "function") ? db.topicState.get(parsed.id, parsed.owner_id) : null
	let attribution = options.factorAttribution || (thesis && thesis.factor_attribution ? thesis.factor_attribution : null)
	let rawDeps = topic ? topic.dependencies : null
	if (typeof rawDeps === "string") {
		try {
			rawDeps = JSON.parse(rawDeps)
		} catch (e) {
			rawDeps = null
		}
	}
	if (!attribution && (!rawDeps || Object.keys(rawDeps).length === 0)) {
		return []
	}
	if (!attribution && rawDeps) {
		const constituentThesesMap = new Map()
		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = resolveTopicRef(depRef, ownerCtx, db) || parseTopicId(depRef)
			const depThesis = (db.topicState && typeof db.topicState.get === "function") ? db.topicState.get(depParsed.id, depParsed.owner_id) : null
			constituentThesesMap.set(toQualifiedTopicId(depParsed), depThesis)
		}
		const rollup = calculateTier1Rollup(topic, constituentThesesMap)
		attribution = rollup.factor_attribution
	}
	if (!attribution || Object.keys(attribution).length === 0) {
		return []
	}
	const baselineScoresMap = new Map()
	const prevAttr = options.previousFactorAttribution || null
	if (prevAttr && typeof prevAttr === "object") {
		for (const [depRef, depData] of Object.entries(prevAttr)) {
			const depParsed = resolveTopicRef(depRef, ownerCtx, db) || parseTopicId(depRef)
			const baseScore = (depData && typeof depData === "object" && depData.score !== undefined) ? depData.score : Number(depData || 0.0)
			baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
			baselineScoresMap.set(depRef, baseScore)
		}
	} else {
		const baselineCutoff = Date.now() - 86400000
		for (const depRef of Object.keys(attribution)) {
			const depParsed = resolveTopicRef(depRef, ownerCtx, db) || parseTopicId(depRef)
			let baseScore = null
			if (db.logs && typeof db.logs.getBaselineScore === "function") {
				baseScore = db.logs.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
			}
			if (baseScore !== null) {
				baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
				baselineScoresMap.set(depRef, baseScore)
			}
		}
	}
	const movers = calculateNetImpact(attribution, baselineScoresMap, { sortByMagnitude: !options.all })
	for (const mover of movers) {
		const depParsed = resolveTopicRef(mover.constituent, ownerCtx, db) || parseTopicId(mover.constituent)
		const attr = attribution[mover.constituent] || {}
		let summary = attr.thesis || null
		if (!summary && db.topicState && typeof db.topicState.get === "function") {
			const depThesis = db.topicState.get(depParsed.id, depParsed.owner_id)
			if (depThesis && depThesis.thesis) {
				summary = depThesis.thesis
			}
		}
		if (!summary && db.logs && typeof db.logs.getShifts === "function") {
			const recentShifts = db.logs.getShifts(depParsed.id, depParsed.owner_id, 1)
			if (recentShifts.length > 0 && (recentShifts[0].reason || recentShifts[0].summary)) {
				summary = recentShifts[0].reason || recentShifts[0].summary
			}
		}
		mover.summary = summary
	}
	if (options.all) {
		movers.sort(function(a, b) {
			return (b.norm_weight || 0) - (a.norm_weight || 0)
		})
	}
	return movers
}

export function formatConstituentDriversSection (movers, options = {}) {
	if (!Array.isArray(movers) || movers.length === 0) return ""
	const changed = movers.filter(function(m) {
		return Math.abs(m.delta_score || 0) >= 0.0001 || Math.abs(m.net_impact || 0) >= 0.0001
	})
	const maxDrivers = options.maxDrivers || 5
	const targetList = options.all ? movers : (changed.length > 0 ? changed.slice(0, maxDrivers) : movers.slice(0, 8))
	if (targetList.length === 0) return ""
	const lines = []
	for (const m of targetList) {
		const tagStr = m.tag ? ` [${m.tag}]` : ""
		const weightPct = ((m.norm_weight || 0) * 100).toFixed(1)
		let headerLine = ""
		if (m.delta_score !== undefined && m.delta_score !== 0) {
			const deltaFormatted = (m.delta_score > 0 ? "+" : "") + Number(m.delta_score).toFixed(2)
			const oldScoreStr = (m.baseline_score > 0 ? "+" : "") + Number(m.baseline_score).toFixed(2)
			const newScoreStr = (m.current_score > 0 ? "+" : "") + Number(m.current_score).toFixed(2)
			const impactFormatted = (m.net_impact > 0 ? "+" : "") + Number(m.net_impact).toFixed(3)
			headerLine = `  • ${m.constituent} (${deltaFormatted} | ${oldScoreStr} → ${newScoreStr}) [Weight: ${weightPct}%, Impact: ${impactFormatted}]${tagStr}`
		} else {
			const scoreStr = (m.current_score > 0 ? "+" : "") + Number(m.current_score || 0).toFixed(2)
			headerLine = `  • ${m.constituent} (Score: ${scoreStr}) [Weight: ${weightPct}%]${tagStr}`
		}
		lines.push(headerLine)
		if (m.summary && !options.all) {
			const trimmed = m.summary.trim()
			const summarySnippet = trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed
			lines.push(`    "${summarySnippet}"`)
		}
	}
	const title = options.title || "Constituent Drivers"
	return `\n\n${title}:\n${lines.join("\n")}`
}

function resolveTriggerArticle (db, triggerIds) {
	if (!Array.isArray(triggerIds) || triggerIds.length === 0 || !db || !db.articles || typeof db.articles.get !== "function") {
		return null
	}
	try {
		return db.articles.get(triggerIds[0])
	} catch (err) {
		console.error(`[Notifier] Failed to lookup triggering article ${triggerIds[0]}:`, err.message)
		return null
	}
}

function extractArticleUrl (article) {
	if (!article) return null
	let rawObj = null
	if (article.raw) {
		if (typeof article.raw === "object") {
			rawObj = article.raw
		} else if (typeof article.raw === "string") {
			try {
				rawObj = JSON.parse(article.raw)
			} catch (e) {
				rawObj = null
			}
		}
	}
	return article.url || (rawObj ? rawObj.url : null) || null
}

function resolveEventArticle (event, db) {
	if (!event) return null
	const meta = (event.metadata_json && typeof event.metadata_json === "object") ? event.metadata_json : null
	let triggerIds = []
	if (Array.isArray(event.trigger_article_ids)) {
		triggerIds = event.trigger_article_ids
	} else if (typeof event.trigger_article_ids === "string") {
		try {
			triggerIds = JSON.parse(event.trigger_article_ids)
		} catch {
			triggerIds = []
		}
	} else if (Array.isArray(meta?.trigger_article_ids)) {
		triggerIds = meta.trigger_article_ids
	}
	return event.article || (event.result && event.result.article) || resolveTriggerArticle(db, triggerIds)
}

function formatArticleSnippet (article) {
	if (!article) return ""
	const articleUrl = extractArticleUrl(article)
	if (articleUrl) {
		return `\n\nTriggering Article:\n${article.title ? `${article.title}\n` : ""}${articleUrl}`
	} else if (article.title) {
		return `\n\nTriggering Article:\n${article.title}`
	}
	return ""
}

function formatExtractedDataSection (entities) {
	if (!entities || typeof entities !== "object") return ""
	const lines = []
	const entries = Array.isArray(entities) ? entities.map(function(e, i) { return [String(i + 1), e] }) : Object.entries(entities)
	for (const [k, v] of entries) {
		if (v === null || v === undefined || v === "") continue
		lines.push(`  • ${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`)
	}
	return lines.length > 0 ? `Extracted Data:\n${lines.join("\n")}` : ""
}

function formatAnalyzedUpdateCard (event, index, db) {
	const art = resolveEventArticle(event, db)
	const artUrl = extractArticleUrl(art)
	const artTitle = art?.title || ""
	const parts = []
	if (artTitle) {
		parts.push(artUrl ? `${index + 1}. ${artTitle}\n${artUrl}` : `${index + 1}. ${artTitle}`)
	} else if (artUrl) {
		parts.push(`${index + 1}. ${artUrl}`)
	} else {
		parts.push(`Update ${index + 1}`)
	}
	const rawDelta = event.score_delta !== undefined ? event.score_delta : (event.result && event.result.score_delta !== undefined ? event.result.score_delta : null)
	const conf = event.confidence !== undefined ? event.confidence : (event.result && event.result.confidence !== undefined ? event.result.confidence : null)
	const metaLines = []
	if (rawDelta !== null && rawDelta !== undefined) {
		const numDelta = Number(rawDelta)
		metaLines.push(`Score Shift:  ${(numDelta > 0 ? "+" : "") + numDelta.toFixed(2)}`)
	}
	if (conf !== null && conf !== undefined) {
		metaLines.push(`Confidence:   ${Math.round(conf * 100)}%`)
	}
	if (metaLines.length > 0) parts.push(metaLines.join("\n"))
	const reason = event.reason || (event.result && event.result.reason) || ""
	if (reason) parts.push(`Summary:\n${reason}`)
	const extractedSection = formatExtractedDataSection(event.entities || (event.result && event.result.entities))
	if (extractedSection) parts.push(extractedSection)
	return parts.join("\n\n")
}

export const defaultEventHandlers = {
	analyzed: {
		extractTopic: function(event) {
			const rawTopic = event.topic || event.topic_id
			const owner = event.owner_id
			const topicRef = (owner && !String(rawTopic).includes("/")) ? `${owner}/${rawTopic}` : rawTopic
			const parsed = parseTopicId(topicRef)
			return {
				qualified: toQualifiedTopicId(parsed),
				bare: parsed.id,
				owner: parsed.owner_id
			}
		},
		shouldNotify: function(event, targetConfig, defaults) {
			const res = event.result || event
			if (res.match === false) return false
			const oldScore = event.old_score !== undefined ? event.old_score : (res.old_score !== undefined ? res.old_score : null)
			const newScore = event.new_score !== undefined ? event.new_score : (res.new_score !== undefined ? res.new_score : (event.state ? event.state.score : null))
			const delta = event.score_delta !== undefined ? event.score_delta : res.score_delta
			const attrShift = typeof event.attribution_shift === "number" ? event.attribution_shift : (typeof res.attribution_shift === "number" ? res.attribution_shift : 0)
			const isScoredEvent = oldScore !== null || newScore !== null || (delta !== undefined && delta !== null)
			if (isScoredEvent && (delta === 0 || delta === null || delta === undefined) && attrShift <= 0) return false
			const minDelta = (targetConfig.min_delta !== undefined && targetConfig.min_delta !== null) ? targetConfig.min_delta : defaults?.minDelta
			if (minDelta !== null && minDelta !== undefined && minDelta > 0) {
				const crossedNet = delta !== undefined && delta !== null && Math.abs(delta) >= minDelta
				const crossedRotation = attrShift >= minDelta * 2
				if (!crossedNet && !crossedRotation) return false
			}
			const minConfidence = (targetConfig.min_confidence !== undefined && targetConfig.min_confidence !== null) ? targetConfig.min_confidence : defaults?.minConfidence
			if (minConfidence !== null && minConfidence !== undefined) {
				const conf = event.confidence !== undefined ? event.confidence : res.confidence
				if (conf !== undefined && conf < minConfidence) return false
			}
			return true
		},
		formatEmail: function(event, ctx) {
			const parsed = parseTopicId(ctx.topicRef)
			const bareTopic = parsed.id
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const rawDelta = event.score_delta !== undefined ? event.score_delta : (event.result && event.result.score_delta !== undefined ? event.result.score_delta : null)
			const delta = rawDelta !== null ? rawDelta : 0
			const deltaFormatted = (delta > 0 ? "+" : "") + Number(delta || 0).toFixed(2)
			const tagHeader = ctx.watchlist?.name || ctx.appName || "Alert"
			const conf = event.confidence !== undefined ? event.confidence : (event.result && event.result.confidence !== undefined ? event.result.confidence : null)
			const oldScore = event.old_score !== undefined ? event.old_score : (event.result && event.result.old_score !== undefined ? event.result.old_score : null)
			const newScore = event.new_score !== undefined ? event.new_score : (event.result && event.result.new_score !== undefined ? event.result.new_score : (event.state ? event.state.score : null))
			const isSignalOnly = oldScore === null && newScore === null && (rawDelta === null || rawDelta === undefined) && conf !== null
			const subject = isSignalOnly
				? `[${tagHeader}] ${bareTopic} - Signal Detected (${Math.round(conf * 100)}% Conf)`
				: `[${tagHeader}] ${bareTopic} - Analysis Update (${deltaFormatted})`
			const article = resolveEventArticle(event, ctx.db)
			const articleSection = formatArticleSnippet(article)
			let scoreShiftLine = ""
			if ((delta !== 0 && rawDelta !== null) || (oldScore !== null && newScore !== null)) {
				if (oldScore !== null && newScore !== null) {
					const oldStr = (oldScore > 0 ? "+" : "") + Number(oldScore).toFixed(2)
					const newStr = (newScore > 0 ? "+" : "") + Number(newScore).toFixed(2)
					scoreShiftLine = `\nScore Shift:  ${deltaFormatted} (${oldStr} → ${newStr})`
					if (ctx.priorNotifiedScore !== undefined && ctx.priorNotifiedScore !== null && Math.abs(Number(oldScore) - Number(ctx.priorNotifiedScore)) >= 0.005) {
						const netSinceAlert = Math.round((Number(newScore) - Number(ctx.priorNotifiedScore)) * 10000) / 10000
						const netFormatted = (netSinceAlert > 0 ? "+" : "") + netSinceAlert.toFixed(2)
						const priorStr = (ctx.priorNotifiedScore > 0 ? "+" : "") + Number(ctx.priorNotifiedScore).toFixed(2)
						scoreShiftLine += `\nSince Alert:  ${netFormatted} (${priorStr} → ${newStr})`
					}
				} else {
					scoreShiftLine = `\nScore Shift:  ${deltaFormatted}`
				}
			}
			let confLine = ""
			if (conf !== null && conf !== undefined) {
				confLine = `\nConfidence:   ${Math.round(conf * 100)}%`
			}
			let rawReason = event.reason || (event.result && event.result.reason) || ""
			let summarySection = ""
			if (rawReason) {
				summarySection = `\n\nSummary:\n${rawReason}`
			}
			const extractedSection = formatExtractedDataSection(event.entities || (event.result && event.result.entities))
			const entitiesSection = extractedSection ? `\n\n${extractedSection}` : ""
			let constituentSection = ""
			const eventMeta = (event.metadata_json && typeof event.metadata_json === "object") ? event.metadata_json : null
			const factorAttr = event.factor_attribution || eventMeta?.factor_attribution || (event.state && event.state.factor_attribution) || null
			const prevFactorAttr = event.previous_factor_attribution || eventMeta?.previous_factor_attribution || null
			const movers = getConstituentMovers(ctx.db, bareTopic, parsed.owner_id, {
				factorAttribution: factorAttr,
				previousFactorAttribution: prevFactorAttr
			})
			if (movers.length > 0) {
				constituentSection = formatConstituentDriversSection(movers)
			}
			const body = `
${ctx.appName ? `${ctx.appName} ` : ""}Intelligence Alert

Topic:        ${qualifiedTopic}
Event:        analyzed${scoreShiftLine}${confLine}
Timestamp:    ${new Date(event.timestamp || (article && article.published_at) || Date.now()).toISOString()}${summarySection}${entitiesSection}${articleSection}${constituentSection}
`.trim()
			return { subject, text: body }
		},
		formatWebhook: function(event, ctx) {
			const topicLabel = toQualifiedTopicId(ctx.topicRef)
			const res = event.result || event
			const newScoreVal = event.new_score !== undefined ? event.new_score : (res.new_score !== undefined ? res.new_score : (event.state ? event.state.score : (res.score !== undefined ? res.score : null)))
			const payload = {
				event: "analyzed",
				topic: topicLabel,
				score_delta: event.score_delta !== undefined ? event.score_delta : res.score_delta,
				score: newScoreVal,
				confidence: res.confidence !== undefined ? res.confidence : (event.state ? event.state.confidence : null),
				reason: res.reason || null,
				entities: res.entities || event.entities || null,
				timestamp: event.timestamp || Date.now()
			}
			if (ctx.priorNotifiedScore !== undefined && ctx.priorNotifiedScore !== null) {
				payload.previous_notified_score = ctx.priorNotifiedScore
				if (newScoreVal !== null && newScoreVal !== undefined) {
					payload.net_score_delta = Math.round((Number(newScoreVal) - Number(ctx.priorNotifiedScore)) * 10000) / 10000
				}
			}
			const grossVal = event.gross_score ?? event.state?.gross_score
			if (grossVal !== undefined) {
				payload.gross_score = grossVal
				payload.conflict = event.conflict ?? event.state?.conflict ?? 0
				payload.dispersion = event.dispersion ?? event.state?.dispersion ?? 0
			}
			if (event.attribution_shift !== undefined) {
				payload.attribution_shift = event.attribution_shift
			}
			if (event.factor_attribution || event.state?.factor_attribution) {
				payload.factor_attribution = formatFactorAttribution(event.factor_attribution || event.state.factor_attribution) || {}
			}
			if (event.article) {
				payload.article = {
					id: event.article.id,
					title: event.article.title,
					url: event.article.url,
					source: event.article.source,
					published_at: event.article.published_at
				}
			}
			if (ctx.watchlist) {
				payload.watchlist = { id: ctx.watchlist.id, name: ctx.watchlist.name }
			}
			return payload
		}
	},
	synthesized: {
		extractTopic: function(event) {
			const rawTopic = event.topic || event.topic_id
			const owner = event.owner_id
			const topicRef = (owner && !String(rawTopic).includes("/")) ? `${owner}/${rawTopic}` : rawTopic
			const parsed = parseTopicId(topicRef)
			return {
				qualified: toQualifiedTopicId(parsed),
				bare: parsed.id,
				owner: parsed.owner_id
			}
		},
		shouldNotify: function(event, targetConfig, defaults) {
			const minConfidence = (targetConfig.min_confidence !== undefined && targetConfig.min_confidence !== null) ? targetConfig.min_confidence : defaults?.minConfidence
			if (minConfidence !== null && minConfidence !== undefined) {
				const st = event.state || {}
				if (st.confidence !== undefined && st.confidence < minConfidence) return false
			}
			return true
		},
		formatEmail: function(event, ctx) {
			const parsed = parseTopicId(ctx.topicRef)
			const bareTopic = parsed.id
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const tagHeader = ctx.watchlist?.name || ctx.appName || "Alert"
			const th = event.state || {}
			const subject = `[${tagHeader}] ${bareTopic} - Narrative Synthesized`
			let constituentSection = ""
			const movers = getConstituentMovers(ctx.db, bareTopic, parsed.owner_id, { all: true })
			if (movers.length > 0) {
				constituentSection = formatConstituentDriversSection(movers, { title: "Constituents", all: true })
			}
			let topDriversSection = ""
			if (Array.isArray(th.top_drivers) && th.top_drivers.length > 0) {
				topDriversSection = `\n\nTop Drivers:\n${th.top_drivers.map(function(d) { return `  • ${d}` }).join("\n")}`
			}
			const scoreStr = (th.score !== undefined && th.score !== null) ? (th.score > 0 ? "+" : "") + Number(th.score).toFixed(2) : "N/A"
			const confLine = (th.confidence !== undefined && th.confidence !== null) ? `\nConfidence:   ${Math.round(th.confidence * 100)}%` : ""
			const body = `
${ctx.appName ? `${ctx.appName} ` : ""}Intelligence Alert

Topic:        ${qualifiedTopic}
Event:        synthesized
Score:        ${scoreStr}${confLine}
Timestamp:    ${new Date(th.synthesized_at || th.updated_at || Date.now()).toISOString()}

Thesis:
${th.thesis || "No synthesis narrative available."}${topDriversSection}${constituentSection}
`.trim()
			return { subject, text: body }
		},
		formatWebhook: function(event, ctx) {
			const topicLabel = toQualifiedTopicId(ctx.topicRef)
			const th = event.state || {}
			const payload = {
				event: "synthesized",
				topic: topicLabel,
				score: th.score !== undefined ? th.score : null,
				confidence: th.confidence !== undefined ? th.confidence : null,
				thesis: th.thesis || "",
				top_drivers: th.top_drivers || [],
				...(th.gross_score !== undefined ? { gross_score: th.gross_score, conflict: th.conflict ?? 0, dispersion: th.dispersion ?? 0 } : {}),
				factor_attribution: th.factor_attribution ? formatFactorAttribution(th.factor_attribution) : null,
				timestamp: th.synthesized_at || th.updated_at || Date.now()
			}
			if (ctx.watchlist) {
				payload.watchlist = { id: ctx.watchlist.id, name: ctx.watchlist.name }
			}
			return payload
		}
	}
}

export function formatCoalescedEmail (events, ctx) {
	if (!Array.isArray(events) || events.length === 0) return { subject: "", text: "" }
	if (events.length === 1) {
		const item = events[0]
		const handler = ctx.eventHandlers?.[item.eventType] || defaultEventHandlers[item.eventType]
		return handler ? handler.formatEmail(item.eventData, ctx) : { subject: "", text: "" }
	}
	const parsed = parseTopicId(ctx.topicRef)
	const bareTopic = parsed.id
	const qualifiedTopic = toQualifiedTopicId(parsed)
	const tagHeader = ctx.watchlist?.name || ctx.appName || "Alert"
	const analyzedEvents = events.filter(function(e) { return e.eventType === "analyzed" })
	const synthesizedEvents = events.filter(function(e) { return e.eventType === "synthesized" })
	let totalDelta = 0
	let hasDelta = false
	for (const a of analyzedEvents) {
		const d = a.eventData.score_delta !== undefined ? a.eventData.score_delta : (a.eventData.result ? a.eventData.result.score_delta : null)
		if (d !== undefined && d !== null) {
			totalDelta += Number(d)
			hasDelta = true
		}
	}
	const deltaFormatted = (totalDelta > 0 ? "+" : "") + totalDelta.toFixed(2)
	const updateSuffix = analyzedEvents.length > 1 ? ` [${analyzedEvents.length} updates]` : ""
	let subjectAction = "Activity Update"
	let eventLabel = "analyzed"
	if (analyzedEvents.length > 0 && synthesizedEvents.length > 0) {
		subjectAction = hasDelta ? `Analysis & Narrative Update (${deltaFormatted})${updateSuffix}` : `Signal & Narrative Update${updateSuffix}`
		eventLabel = "analyzed & synthesized"
	} else if (analyzedEvents.length > 0) {
		subjectAction = hasDelta ? `Analysis Update (${deltaFormatted})${updateSuffix}` : `Signal Detected${updateSuffix}`
		eventLabel = "analyzed"
	} else if (synthesizedEvents.length > 0) {
		subjectAction = "Narrative Synthesized"
		eventLabel = "synthesized"
	}
	const subject = `[${tagHeader}] ${bareTopic} - ${subjectAction}`
	let latestState = null
	if (synthesizedEvents.length > 0) {
		latestState = synthesizedEvents[synthesizedEvents.length - 1].eventData.state
	} else if (analyzedEvents.length > 0) {
		latestState = analyzedEvents[analyzedEvents.length - 1].eventData.state
	}
	let oldScore = null
	let newScore = null
	if (analyzedEvents.length > 0) {
		const firstA = analyzedEvents[0].eventData
		const lastA = analyzedEvents[analyzedEvents.length - 1].eventData
		if (firstA.old_score !== undefined && firstA.old_score !== null) oldScore = firstA.old_score
		if (lastA.new_score !== undefined && lastA.new_score !== null) newScore = lastA.new_score
		else if (latestState && latestState.score !== undefined) newScore = latestState.score
	}
	let scoreShiftLine = ""
	if (hasDelta) {
		if (oldScore !== null && newScore !== null) {
			const oldStr = (oldScore > 0 ? "+" : "") + Number(oldScore).toFixed(2)
			const newStr = (newScore > 0 ? "+" : "") + Number(newScore).toFixed(2)
			scoreShiftLine = `\nScore Shift:  ${deltaFormatted} (${oldStr} → ${newStr})`
			if (ctx.priorNotifiedScore !== undefined && ctx.priorNotifiedScore !== null && Math.abs(Number(oldScore) - Number(ctx.priorNotifiedScore)) >= 0.005) {
				const netSinceAlert = Math.round((Number(newScore) - Number(ctx.priorNotifiedScore)) * 10000) / 10000
				const netFormatted = (netSinceAlert > 0 ? "+" : "") + netSinceAlert.toFixed(2)
				const priorStr = (ctx.priorNotifiedScore > 0 ? "+" : "") + Number(ctx.priorNotifiedScore).toFixed(2)
				scoreShiftLine += `\nSince Alert:  ${netFormatted} (${priorStr} → ${newStr})`
			}
		} else {
			scoreShiftLine = `\nScore Shift:  ${deltaFormatted}`
		}
	} else if (latestState && latestState.score !== undefined) {
		const scoreStr = (latestState.score > 0 ? "+" : "") + Number(latestState.score).toFixed(2)
		scoreShiftLine = `\nScore:        ${scoreStr}`
	}
	let confLine = ""
	if (latestState && latestState.confidence !== undefined) {
		confLine = `\nConfidence:   ${Math.round(latestState.confidence * 100)}%`
	}
	let headerText = `${ctx.appName ? `${ctx.appName} ` : ""}Intelligence Alert\n\nTopic:        ${qualifiedTopic}\nEvent:        ${eventLabel}${scoreShiftLine}${confLine}\nTimestamp:    ${new Date().toISOString()}`
	const sections = [headerText]
	if (analyzedEvents.length === 1) {
		const ev = analyzedEvents[0].eventData
		const reason = ev.reason || (ev.result && ev.result.reason) || ""
		if (reason) sections.push(`Summary:\n${reason}`)
		const extractedSection = formatExtractedDataSection(ev.entities || (ev.result && ev.result.entities))
		if (extractedSection) sections.push(extractedSection)
		const snip = formatArticleSnippet(resolveEventArticle(ev, ctx.db))
		if (snip) sections.push(snip.trim())
	} else if (analyzedEvents.length > 1) {
		const divider = "----------------------------------------"
		for (let i = 0; i < analyzedEvents.length; i++) {
			sections.push(`${divider}\n\n${formatAnalyzedUpdateCard(analyzedEvents[i].eventData, i, ctx.db)}`)
		}
	}
	const trailingSections = []
	if (synthesizedEvents.length > 0) {
		const th = latestState || (synthesizedEvents[synthesizedEvents.length - 1]?.eventData.state) || {}
		if (th.thesis) {
			trailingSections.push(`Thesis:\n${th.thesis}`)
		}
		if (Array.isArray(th.top_drivers) && th.top_drivers.length > 0) {
			trailingSections.push(`Top Drivers:\n${th.top_drivers.map(function(d) { return `  • ${d}` }).join("\n")}`)
		}
	}
	const showAllConstituents = analyzedEvents.length === 0 && synthesizedEvents.length > 0
	let factorAttr = null
	let prevFactorAttr = null
	if (analyzedEvents.length > 0) {
		const firstEv = analyzedEvents[0].eventData
		const lastEv = analyzedEvents[analyzedEvents.length - 1].eventData
		const firstMeta = (firstEv.metadata_json && typeof firstEv.metadata_json === "object") ? firstEv.metadata_json : null
		const lastMeta = (lastEv.metadata_json && typeof lastEv.metadata_json === "object") ? lastEv.metadata_json : null
		prevFactorAttr = firstEv.previous_factor_attribution || firstMeta?.previous_factor_attribution || null
		factorAttr = lastEv.factor_attribution || lastMeta?.factor_attribution || (lastEv.state && lastEv.state.factor_attribution) || null
	}
	const movers = getConstituentMovers(ctx.db, bareTopic, parsed.owner_id, {
		all: showAllConstituents,
		factorAttribution: factorAttr,
		previousFactorAttribution: prevFactorAttr
	})
	if (movers.length > 0) {
		trailingSections.push(formatConstituentDriversSection(movers, { title: showAllConstituents ? "Constituents" : "Constituent Drivers", all: showAllConstituents }).trim())
	}
	if (trailingSections.length > 0) {
		if (analyzedEvents.length > 1) sections.push("----------------------------------------")
		sections.push(...trailingSections)
	}
	return {
		subject: subject,
		text: sections.join("\n\n").trim()
	}
}

export function formatCoalescedWebhook (events, ctx) {
	if (!Array.isArray(events) || events.length === 0) return {}
	if (events.length === 1) {
		const item = events[0]
		const handler = ctx.eventHandlers?.[item.eventType] || defaultEventHandlers[item.eventType]
		return handler ? handler.formatWebhook(item.eventData, ctx) : {}
	}
	const topicLabel = toQualifiedTopicId(ctx.topicRef)
	const parsed = parseTopicId(ctx.topicRef)
	const payload = {
		event: "coalesced",
		topic: topicLabel,
		events: events.map(function(e) {
			const h = ctx.eventHandlers?.[e.eventType] || defaultEventHandlers[e.eventType]
			return h ? h.formatWebhook(e.eventData, ctx) : { event: e.eventType }
		}),
		timestamp: Date.now()
	}
	if (ctx.watchlist) {
		payload.watchlist = { id: ctx.watchlist.id, name: ctx.watchlist.name }
	}
	const movers = getConstituentMovers(ctx.db, parsed.id, parsed.owner_id)
	if (movers.length > 0) {
		payload.constituent_drivers = movers
	}
	return payload
}

export function formatWatchlistWelcomeEmail (watchlist, options = {}) {
	if (!watchlist) return { subject: "", text: "" }
	const db = options.db
	const appName = options.appName || process.env.APP_NAME || ""
	const tagHeader = watchlist.name || appName || "Alert"
	const rawTopics = options.topics !== undefined ? options.topics : (watchlist.topics || [])
	const topics = Array.isArray(rawTopics) ? rawTopics : []
	if (topics.length === 0) {
		const subject = `[${tagHeader}] Notification Channel Configured`
		const body = `
${appName ? `${appName} ` : ""}Intelligence Alert

Watchlist:    ${watchlist.name}
Status:       Notifications Active
Timestamp:    ${new Date().toISOString()}

Your notification channel has been configured for this watchlist. Real-time intelligence alerts and narrative updates will be delivered here as topics are added and evaluated.
`.trim()
		return { subject, text: body }
	}
	const subject = `[${tagHeader}] Welcome & Initial State Digest`
	const topicSummaries = []
	for (const item of topics) {
		const rawTopic = typeof item === "object" && item !== null ? item.topic : item
		if (!rawTopic) continue
		const parsed = parseTopicId(rawTopic)
		const qualified = toQualifiedTopicId(parsed)
		const bareTopic = parsed.id
		const topic = (db && db.topics && typeof db.topics.get === "function") ? db.topics.get(bareTopic, parsed.owner_id) : null
		if (topic && isCompositeTopic(topic) && db && db.topicState) {
			hydrateCompositeMath(db, topic)
		}
		const topicName = topic?.name && topic.name !== bareTopic ? topic.name : ""
		const state = (db && db.topicState && typeof db.topicState.get === "function") ? db.topicState.get(bareTopic, parsed.owner_id) : null
		const nameSuffix = topicName ? ` (${topicName})` : ""
		let scoreLine = ""
		let confLine = ""
		let thesisSection = ""
		let driversSection = ""
		let constituentSection = ""
		if (state && state.score !== undefined && state.score !== null) {
			const scoreFormatted = (state.score > 0 ? "+" : "") + Number(state.score).toFixed(2)
			scoreLine = `\nScore:        ${scoreFormatted}`
			if (state.confidence !== undefined && state.confidence !== null) {
				confLine = `\nConfidence:   ${Math.round(state.confidence * 100)}%`
			}
			if (state.thesis) {
				thesisSection = `\n\nThesis:\n${state.thesis}`
			}
			if (Array.isArray(state.top_drivers) && state.top_drivers.length > 0) {
				driversSection = `\n\nTop Drivers:\n${state.top_drivers.map(function(d) { return `  • ${d}` }).join("\n")}`
			}
			const movers = getConstituentMovers(db, bareTopic, parsed.owner_id, { all: true })
			if (movers.length > 0) {
				constituentSection = formatConstituentDriversSection(movers, { title: "Constituents", all: true })
			}
		} else {
			scoreLine = "\nScore:        Pending initial evaluation"
		}
		const block = `Topic:        ${qualified}${nameSuffix}${scoreLine}${confLine}${thesisSection}${driversSection}${constituentSection}`.trim()
		topicSummaries.push(block)
	}
	const divider = "\n\n----------------------------------------\n\n"
	const body = `
${appName ? `${appName} ` : ""}Intelligence Alert

Watchlist:    ${watchlist.name}
Status:       Notifications Active
Timestamp:    ${new Date().toISOString()}

Welcome! Your notification channel has been configured for "${watchlist.name}". Here is the current intelligence digest for your monitored topics:

----------------------------------------

${topicSummaries.join(divider)}
`.trim()
	return { subject, text: body }
}

export async function dispatchWatchlistWelcomeEmail (watchlist, options = {}) {
	if (!watchlist) return []
	const db = options.db || (options.engine && options.engine.db)
	if (!db) throw new Error("Database instance (options.db) is required")
	const appName = options.appName || process.env.APP_NAME || ""
	const sendMailFn = options.sendMail || sendMail
	const topicsToProcess = options.topics !== undefined ? options.topics : watchlist.topics
	const destEmails = options.targetEmails || (Array.isArray(watchlist.destinations?.emails) ? watchlist.destinations.emails : [])
	if (!destEmails || destEmails.length === 0) return []
	const emailContent = formatWatchlistWelcomeEmail(watchlist, {
		db,
		appName,
		topics: topicsToProcess
	})
	if (!emailContent.subject) return []
	const results = []
	for (const email of destEmails) {
		try {
			await sendMailFn({
				to: email,
				subject: emailContent.subject,
				text: emailContent.text
			})
			console.log(`[Notifier] Dispatched watchlist welcome/digest email for "${watchlist.name}" to ${email}`)
			results.push({ email, success: true })
		} catch (err) {
			console.error(`[Notifier] Failed to send watchlist welcome email to ${email}:`, err.message)
			results.push({ email, success: false, error: err.message })
		}
	}
	return results
}

export async function handleWatchlistCreate (watchlist, options = {}) {
	return dispatchWatchlistWelcomeEmail(watchlist, options)
}

export async function handleWatchlistUpdate (existing, updated, options = {}) {
	if (!existing || !updated) return []
	const existingEmails = new Set(Array.isArray(existing.destinations?.emails) ? existing.destinations.emails : [])
	const updatedEmails = Array.isArray(updated.destinations?.emails) ? updated.destinations.emails : []
	const addedEmails = updatedEmails.filter(function(e) { return !existingEmails.has(e) })
	const existingTopicRefs = new Set((existing.topics || []).map(function(t) {
		const raw = typeof t === "object" && t !== null ? t.topic : t
		return toQualifiedTopicId(parseTopicId(raw))
	}))
	const addedTopicItems = (updated.topics || []).filter(function(t) {
		const raw = typeof t === "object" && t !== null ? t.topic : t
		return !existingTopicRefs.has(toQualifiedTopicId(parseTopicId(raw)))
	})
	const results = []
	if (addedEmails.length > 0) {
		const res = await dispatchWatchlistWelcomeEmail(updated, Object.assign({}, options, {
			targetEmails: addedEmails
		}))
		results.push(...res)
	}
	const retainedEmails = updatedEmails.filter(function(e) { return existingEmails.has(e) })
	if (addedTopicItems.length > 0 && retainedEmails.length > 0) {
		const res = await dispatchWatchlistWelcomeEmail(updated, Object.assign({}, options, {
			targetEmails: retainedEmails,
			topics: addedTopicItems
		}))
		results.push(...res)
	}
	return results
}

export function createNotifier (options = {}) {
	const db = options.db || (options.engine && options.engine.db)
	if (!db) throw new Error("Database instance (options.db) is required")
	const defaultDebounceMs = options.debounceMs || 15000
	const appName = options.appName || process.env.APP_NAME || ""
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const sendMailFn = options.sendMail || sendMail
	const eventHandlers = Object.assign({}, defaultEventHandlers, options.eventHandlers)
	const debouncers = new Map()
	function registerEventHandler (eventType, handler) {
		eventHandlers[eventType] = handler
	}
	function clear () {
		for (const entry of debouncers.values()) {
			if (entry && entry.timer) {
				clearTimeout(entry.timer)
			} else if (typeof entry === "number" || typeof entry === "object") {
				clearTimeout(entry)
			}
		}
		debouncers.clear()
	}
	function isScoredAnalyzedEvent (ev) {
		if (!ev) return false
		const res = ev.result || ev
		const oldScore = ev.old_score !== undefined ? ev.old_score : (res.old_score !== undefined ? res.old_score : null)
		const newScore = ev.new_score !== undefined ? ev.new_score : (res.new_score !== undefined ? res.new_score : (ev.state ? ev.state.score : null))
		const delta = ev.score_delta !== undefined ? ev.score_delta : res.score_delta
		return oldScore !== null || newScore !== null || (delta !== undefined && delta !== null)
	}
	function filterCoalescedBuffer (eventBuffer, effectiveMinDelta = 0, priorNotifiedScore = null) {
		if (!Array.isArray(eventBuffer) || eventBuffer.length === 0) return { filteredBuffer: [], latestNewScore: null, firstOldScore: null }
		const analyzedEvents = eventBuffer.filter(function(e) { return e.eventType === "analyzed" })
		const synthEvents = eventBuffer.filter(function(e) { return e.eventType === "synthesized" })
		const lastSynthScore = synthEvents.length > 0 && synthEvents[synthEvents.length - 1].eventData?.state?.score !== undefined && synthEvents[synthEvents.length - 1].eventData?.state?.score !== null
			? Number(synthEvents[synthEvents.length - 1].eventData.state.score)
			: null
		const minDeltaNum = (effectiveMinDelta !== null && effectiveMinDelta !== undefined) ? Number(effectiveMinDelta) : 0
		if (analyzedEvents.length === 0) {
			if (priorNotifiedScore !== null && priorNotifiedScore !== undefined && lastSynthScore !== null) {
				const synthDelta = Math.round((lastSynthScore - Number(priorNotifiedScore)) * 10000) / 10000
				if (minDeltaNum > 0 && Math.abs(synthDelta) < minDeltaNum) {
					return { filteredBuffer: [], latestNewScore: null, firstOldScore: Number(priorNotifiedScore) }
				}
			}
			return { filteredBuffer: eventBuffer, latestNewScore: lastSynthScore, firstOldScore: null }
		}
		let totalDelta = 0
		let maxAttrShift = 0
		let hasScoredEvent = false
		let firstOldScore = null
		let latestNewScore = null
		for (const item of analyzedEvents) {
			const ev = item.eventData || {}
			if (isScoredAnalyzedEvent(ev)) {
				const res = ev.result || ev
				const delta = ev.score_delta !== undefined ? ev.score_delta : res.score_delta
				const attrSh = typeof ev.attribution_shift === "number" ? ev.attribution_shift : (typeof res.attribution_shift === "number" ? res.attribution_shift : 0)
				if (attrSh > maxAttrShift) maxAttrShift = attrSh
				const oldSc = ev.old_score !== undefined ? ev.old_score : (res.old_score !== undefined ? res.old_score : null)
				const newSc = ev.new_score !== undefined ? ev.new_score : (res.new_score !== undefined ? res.new_score : (ev.state ? ev.state.score : null))
				if (!hasScoredEvent && oldSc !== null && oldSc !== undefined) {
					firstOldScore = Number(oldSc)
				}
				if (newSc !== null && newSc !== undefined) {
					latestNewScore = Number(newSc)
				}
				hasScoredEvent = true
				totalDelta += Number(delta || 0)
			}
		}
		if (hasScoredEvent) {
			if (latestNewScore === null && lastSynthScore !== null) {
				latestNewScore = lastSynthScore
			}
			const roundedNetDelta = Math.round(totalDelta * 10000) / 10000
			const baselineScore = (priorNotifiedScore !== null && priorNotifiedScore !== undefined) ? Number(priorNotifiedScore) : firstOldScore
			const effectiveDelta = (baselineScore !== null && baselineScore !== undefined && latestNewScore !== null && latestNewScore !== undefined)
				? Math.round((latestNewScore - baselineScore) * 10000) / 10000
				: roundedNetDelta
			const crossedRotation = minDeltaNum > 0 ? maxAttrShift >= minDeltaNum * 2 : maxAttrShift > 0
			const belowMinDelta = (effectiveDelta === 0 || (minDeltaNum > 0 && Math.abs(effectiveDelta) < minDeltaNum)) && !crossedRotation
			if (belowMinDelta) {
				const remaining = eventBuffer.filter(function(e) { return e.eventType === "analyzed" && !isScoredAnalyzedEvent(e.eventData) })
				return { filteredBuffer: remaining, latestNewScore: null, firstOldScore: firstOldScore }
			}
		}
		return { filteredBuffer: eventBuffer, latestNewScore: latestNewScore, firstOldScore: firstOldScore }
	}
	function resolvePriorNotifiedScore (list, topicQualified) {
		if (!list || !list.id) return null
		const freshList = (db && db.watchlists && typeof db.watchlists.get === "function") ? db.watchlists.get(list.id) : list
		const st = freshList?.topic_state?.[topicQualified]
		return (st && typeof st.score === "number") ? st.score : null
	}
	function evaluateAndRecordWatchlistBuffer (entry) {
		const priorScore = entry.priorNotifiedScore !== undefined ? entry.priorNotifiedScore : resolvePriorNotifiedScore(entry.list, entry.topicQualified)
		const { filteredBuffer, latestNewScore, firstOldScore } = filterCoalescedBuffer(entry.buffer, entry.minDelta, priorScore)
		if (entry.list?.id && typeof db.watchlists?.updateTopicState === "function") {
			if (filteredBuffer.length > 0 && latestNewScore !== null && latestNewScore !== undefined) {
				db.watchlists.updateTopicState(entry.list.id, entry.topicQualified, { score: latestNewScore, at: Date.now() })
			} else if (filteredBuffer.length === 0 && priorScore === null && firstOldScore !== null && firstOldScore !== undefined) {
				db.watchlists.updateTopicState(entry.list.id, entry.topicQualified, { score: firstOldScore, at: Date.now() })
			}
		}
		return { filteredBuffer, priorScore }
	}
	function fanOutWatchlistDestinations (list, filteredBuffer, topicQualified, priorScore, tasks = null) {
		const destEmails = Array.isArray(list?.destinations?.emails) ? list.destinations.emails : []
		for (const email of destEmails) {
			const p = dispatchCoalescedEmail(email, filteredBuffer, list, topicQualified, priorScore)
			if (tasks) tasks.push(p)
		}
		const destWebhooks = Array.isArray(list?.destinations?.webhooks) ? list.destinations.webhooks : []
		for (const wh of destWebhooks) {
			const p = dispatchCoalescedWebhook(wh, filteredBuffer, list, topicQualified, priorScore)
			if (tasks) tasks.push(p)
		}
	}
	async function flush () {
		const pending = Array.from(debouncers.values())
		debouncers.clear()
		const tasks = []
		for (const entry of pending) {
			if (!entry) continue
			if (entry.timer) clearTimeout(entry.timer)
			const { filteredBuffer, priorScore } = evaluateAndRecordWatchlistBuffer(entry)
			if (filteredBuffer.length === 0) continue
			fanOutWatchlistDestinations(entry.list, filteredBuffer, entry.topicQualified, priorScore, tasks)
		}
		if (tasks.length > 0) {
			await Promise.all(tasks)
		}
	}
	async function dispatchCoalescedEmail (email, eventBuffer, watchlist = null, topicQualified = "", priorNotifiedScore = null) {
		const parsed = parseTopicId(topicQualified)
		const topicRef = parsed.owner_id ? `${parsed.owner_id}/${parsed.id}` : parsed.id
		const ctx = {
			db,
			appName,
			appUrl,
			watchlist,
			topicRef,
			eventHandlers,
			priorNotifiedScore
		}
		const emailContent = formatCoalescedEmail(eventBuffer, ctx)
		if (!emailContent.subject) return
		try {
			await sendMailFn({
				to: email,
				subject: emailContent.subject,
				text: emailContent.text
			})
			console.log(`[Notifier] Dispatched coalesced email alert for ${topicQualified} to ${email}`)
		} catch (err) {
			console.error(`[Notifier] Failed to send email alert to ${email}:`, err.message)
		}
	}
	async function dispatchCoalescedWebhook (target, eventBuffer, watchlist = null, topicQualified = "", priorNotifiedScore = null) {
		const webhookUrl = typeof target === "object" && target !== null ? target.url : target
		if (!webhookUrl) return
		const secret = (typeof target === "object" && target !== null ? (target.secret || target.webhook_secret) : null) || watchlist?.delivery?.secret || watchlist?.secret || null
		const parsed = parseTopicId(topicQualified)
		const topicRef = parsed.owner_id ? `${parsed.owner_id}/${parsed.id}` : parsed.id
		const ctx = {
			db,
			appName,
			appUrl,
			watchlist,
			topicRef,
			eventHandlers,
			priorNotifiedScore
		}
		const payload = formatCoalescedWebhook(eventBuffer, ctx)
		const bodyStr = JSON.stringify(payload)
		const headers = { "content-type": "application/json" }
		if (secret) {
			const signature = crypto.createHmac("sha256", secret).update(bodyStr).digest("hex")
			headers["x-signature"] = `sha256=${signature}`
		}
		try {
			const res = await fetch(webhookUrl, {
				method: "POST",
				headers: headers,
				body: bodyStr
			})
			if (!res.ok) {
				console.error(`[Notifier] Webhook response ${res.status} for ${webhookUrl}`)
			}
		} catch (err) {
			console.error(`[Notifier] Failed to POST webhook to ${webhookUrl}:`, err.message)
		}
	}
	function handleEvent (eventType, eventData) {
		const handler = eventHandlers[eventType]
		if (!handler) {
			return
		}
		const extracted = handler.extractTopic(eventData)
		const topicQualified = extracted.qualified
		const topicBare = extracted.bare
		const topicParsed = parseTopicId(topicQualified)
		let topicObj = null
		if (topicParsed.owner_id && db && db.topics && typeof db.topics.get === "function") {
			topicObj = db.topics.get(topicParsed.id, topicParsed.owner_id)
		}
		let activeWatchlists = []
		try {
			if (db && db.watchlists && typeof db.watchlists.listActive === "function") {
				activeWatchlists = db.watchlists.listActive()
			}
		} catch (err) {
			console.error("[Notifier] Failed to query active watchlists:", err.message)
		}
		for (const list of activeWatchlists) {
			if (list.delivery && list.delivery.cadence && list.delivery.cadence !== "realtime") {
				continue
			}
			const isPrivateNonOwner = Boolean(topicParsed.owner_id && list.user_id !== topicParsed.owner_id && topicObj && !topicObj.is_public)
			const normalizedTopics = list.normalized_topics || []
			const match = normalizedTopics.find(function(t) {
				if (t.topic === topicQualified) {
					if (isPrivateNonOwner) {
						const u = db && db.users && typeof db.users.get === "function" ? db.users.get(list.user_id) : null
						return Boolean(u && Array.isArray(u.capabilities) && u.capabilities.includes("admin"))
					}
					return true
				}
				if (isPrivateNonOwner) return false
				if (t.topic === "*" || t.id === "*") return true
				if (!t.owner_id && t.id === topicBare && (!topicParsed.owner_id || list.user_id === topicParsed.owner_id)) return true
				return false
			})
			if (!match) continue
			const targetTrig = match.triggers || {}
			const effectiveMinDelta = targetTrig.min_delta !== undefined ? targetTrig.min_delta : list.triggers?.min_delta
			const effectiveMinConf = targetTrig.min_confidence !== undefined ? targetTrig.min_confidence : list.triggers?.min_confidence
			const shouldNotify = handler.shouldNotify(eventData, Object.assign({}, match, { min_delta: 0 }), { minDelta: 0, minConfidence: effectiveMinConf })
			if (!shouldNotify) continue
			const debounceTime = list.delivery?.debounce_ms !== undefined ? list.delivery.debounce_ms : defaultDebounceMs
			const priorNotifiedScore = (list.topic_state && typeof list.topic_state[topicQualified]?.score === "number")
				? list.topic_state[topicQualified].score
				: null
			const key = `${list.id}:${topicQualified}`
			let entry = debouncers.get(key)
			if (entry) {
				clearTimeout(entry.timer)
				entry.buffer.push({ eventType, eventData })
				entry.minDelta = effectiveMinDelta
			} else {
				entry = { list, topicQualified, minDelta: effectiveMinDelta, priorNotifiedScore, buffer: [{ eventType, eventData }] }
				debouncers.set(key, entry)
			}
			entry.timer = setTimeout(function() {
				debouncers.delete(key)
				const { filteredBuffer, priorScore } = evaluateAndRecordWatchlistBuffer(entry)
				if (filteredBuffer.length === 0) return
				fanOutWatchlistDestinations(entry.list, filteredBuffer, entry.topicQualified, priorScore)
			}, debounceTime)
			if (entry.timer.unref) entry.timer.unref()
		}
	}
	async function checkStaleTopics (options = {}) {
		const now = (options && typeof options.now === "number" && !isNaN(options.now)) ? options.now : Date.now()
		const maxSilenceMs = (options && typeof options.maxSilenceMs === "number" && options.maxSilenceMs > 0) ? options.maxSilenceMs : WATCHLIST_MAX_SILENCE_MS
		let activeWatchlists = []
		try {
			if (db && db.watchlists && typeof db.watchlists.listActive === "function") {
				activeWatchlists = db.watchlists.listActive()
			}
		} catch (err) {
			console.error("[Notifier] Failed to query active watchlists in checkStaleTopics:", err.message)
			return []
		}
		const dispatchedCheckIns = []
		const tasks = []
		for (const list of activeWatchlists) {
			if (list.delivery && list.delivery.cadence && list.delivery.cadence !== "realtime") continue
			const normalizedTopics = list.normalized_topics || []
			const targetsByQualified = new Map()
			let wildcardMatch = null
			for (const match of normalizedTopics) {
				if (!match || !match.topic) continue
				if (match.topic === "*" || match.id === "*") {
					wildcardMatch = match
					continue
				}
				targetsByQualified.set(match.topic, match)
			}
			if (wildcardMatch && list.topic_state && typeof list.topic_state === "object") {
				for (const qTopic of Object.keys(list.topic_state)) {
					if (!targetsByQualified.has(qTopic)) {
						const parsed = parseTopicId(qTopic)
						targetsByQualified.set(qTopic, {
							topic: qTopic,
							id: parsed.id,
							owner_id: parsed.owner_id,
							triggers: wildcardMatch.triggers
						})
					}
				}
			}
			for (const match of targetsByQualified.values()) {
				if (debouncers.has(`${list.id}:${match.topic}`)) continue
				const priorEntry = list.topic_state?.[match.topic]
				if (!priorEntry || typeof priorEntry.score !== "number" || typeof priorEntry.at !== "number") continue
				if ((now - priorEntry.at) < maxSilenceMs) continue
				const topicObj = (db.topics && typeof db.topics.get === "function") ? db.topics.get(match.id, match.owner_id) : null
				if (topicObj && !isScoredTopic(topicObj, db)) continue
				const isComp = Boolean(topicObj && isCompositeTopic(topicObj) && db.topicState)
				const priorCompState = isComp ? db.topicState.get(match.id, match.owner_id, { raw: true }) : null
				if (isComp) {
					hydrateCompositeMath(db, topicObj, { now })
				}
				const currentState = (db.topicState && typeof db.topicState.get === "function") ? db.topicState.get(match.id, match.owner_id, { now }) : null
				if (!currentState || typeof currentState.score !== "number") continue
				const decayDelta = Math.round((currentState.score - priorEntry.score) * 10000) / 10000
				const effectiveMinDelta = match.triggers?.min_delta !== undefined ? match.triggers.min_delta : (list.triggers?.min_delta || 0)
				const threshold = effectiveMinDelta > 0 ? effectiveMinDelta : 0.05
				if (typeof db.watchlists?.updateTopicState === "function") {
					db.watchlists.updateTopicState(list.id, match.topic, { score: currentState.score, at: now })
				}
				if (Math.abs(decayDelta) >= threshold) {
					const eventPayload = {
						topic: match.topic,
						topic_id: match.id,
						owner_id: match.owner_id,
						old_score: priorEntry.score,
						new_score: currentState.score,
						score_delta: decayDelta,
						confidence: currentState.confidence,
						state: currentState,
						factor_attribution: currentState.factor_attribution || undefined,
						previous_factor_attribution: priorCompState?.factor_attribution || undefined,
						reason: "Passive time decay check-in after 7d of inactivity",
						timestamp: now
					}
					dispatchedCheckIns.push({ watchlist_id: list.id, topic: match.topic, old_score: priorEntry.score, new_score: currentState.score, score_delta: decayDelta })
					const buffer = [{ eventType: "analyzed", eventData: eventPayload }]
					fanOutWatchlistDestinations(list, buffer, match.topic, priorEntry.score, tasks)
				}
			}
		}
		if (tasks.length > 0) {
			await Promise.all(tasks)
		}
		return dispatchedCheckIns
	}
	function attachToEngine (engine) {
		if (!engine || typeof engine.addEventListener !== "function") return
		engine.addEventListener("analyzed", function(event) {
			handleEvent("analyzed", event.detail || event)
		})
		engine.addEventListener("synthesized", function(event) {
			handleEvent("synthesized", event.detail || event)
		})
		engine.addEventListener("poll_cycle_completed", function(event) {
			const detail = event.detail || event || {}
			checkStaleTopics({ now: detail.timestamp || Date.now() }).catch(function(err) {
				console.error("[Notifier] Error in checkStaleTopics:", err.message)
			})
		})
	}
	return {
		handleEvent,
		checkStaleTopics,
		formatWatchlistWelcomeEmail: function(wl, opts) { return formatWatchlistWelcomeEmail(wl, Object.assign({ db, appName }, opts)) },
		dispatchWatchlistWelcomeEmail: function(wl, opts) { return dispatchWatchlistWelcomeEmail(wl, Object.assign({ db, appName, sendMail: sendMailFn }, opts)) },
		handleWatchlistCreate: function(wl, opts) { return handleWatchlistCreate(wl, Object.assign({ db, appName, sendMail: sendMailFn }, opts)) },
		handleWatchlistUpdate: function(existing, updated, opts) { return handleWatchlistUpdate(existing, updated, Object.assign({ db, appName, sendMail: sendMailFn }, opts)) },
		attachToEngine,
		registerEventHandler,
		eventHandlers,
		flush,
		clear
	}
}
