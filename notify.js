import crypto from "node:crypto"
import { sendMail } from "./util.js"
import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import { calculateTier1Rollup, calculateNetImpact } from "./composite.js"
import * as dbModule from "./db/index.js"

export function getConstituentMovers (db, topicId, ownerId, options = {}) {
	if (!db) return []
	try {
		const ref = (ownerId && !String(topicId).includes("/")) ? `${ownerId}/${topicId}` : topicId
		const parsed = parseTopicId(ref)
		const topic = (db.topics && typeof db.topics.get === "function") ? db.topics.get(parsed.id, parsed.owner_id) : null
		const thesis = (db.topicState && typeof db.topicState.get === "function") ? db.topicState.get(parsed.id, parsed.owner_id) : null
		let attribution = (thesis && thesis.factor_attribution) ? thesis.factor_attribution : null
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
				const depParsed = parseTopicId(depRef)
				const depThesis = (db.topicState && typeof db.topicState.get === "function") ? db.topicState.get(depParsed.id, depParsed.owner_id) : null
				constituentThesesMap.set(toQualifiedTopicId(depParsed), depThesis)
			}
			const rollup = calculateTier1Rollup(topic, constituentThesesMap)
			attribution = rollup.factor_attribution
		}
		if (!attribution || Object.keys(attribution).length === 0) {
			return []
		}
		const baselineCutoff = Date.now() - 86400000
		const baselineScoresMap = new Map()
		for (const depRef of Object.keys(attribution)) {
			const depParsed = parseTopicId(depRef)
			let baseScore = null
			if (db.logs && typeof db.logs.getBaselineScore === "function") {
				baseScore = db.logs.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
			}
			if (baseScore !== null) {
				baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
			}
		}
		const movers = calculateNetImpact(attribution, baselineScoresMap)
		for (const mover of movers) {
			const depParsed = parseTopicId(mover.constituent)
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
	} catch (err) {
		return []
	}
}

export function formatConstituentDriversSection (movers, options = {}) {
	if (!Array.isArray(movers) || movers.length === 0) return ""
	const changed = movers.filter(function(m) {
		return Math.abs(m.delta_score || 0) >= 0.0001 || Math.abs(m.net_impact || 0) >= 0.0001
	})
	const targetList = options.all ? movers : (changed.length > 0 ? changed : movers.slice(0, 8))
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

function formatArticleSnippet (article) {
	if (!article) return ""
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
	const articleUrl = article.url || (rawObj ? rawObj.url : null)
	if (articleUrl) {
		return `\n\nTriggering Article:\n${article.title ? `${article.title}\n` : ""}${articleUrl}`
	} else if (article.title) {
		return `\n\nTriggering Article:\n${article.title}`
	}
	return ""
}

export const defaultEventHandlers = {
	routed: {
		extractTopic: function(event) {
			const rawTopic = event.topic || event.topic_id || event.symbol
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
			if (event.match === false) return false
			const minConfidence = (targetConfig.min_confidence !== undefined && targetConfig.min_confidence !== null) ? targetConfig.min_confidence : (targetConfig.minConfidence !== undefined && targetConfig.minConfidence !== null ? targetConfig.minConfidence : defaults?.minConfidence)
			if (minConfidence !== null && minConfidence !== undefined && event.confidence !== undefined) {
				if (event.confidence < minConfidence) return false
			}
			return true
		},
		formatEmail: function(event, ctx) {
			const parsed = parseTopicId(ctx.topicRef)
			const bareTopic = parsed.id
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const tagHeader = ctx.watchlist?.name || ctx.appName || "Alert"
			const subject = `[${tagHeader}] ${bareTopic} - Article Routed`
			const article = event.article || null
			const articleSection = formatArticleSnippet(article)
			const routedTopics = Array.isArray(event.topics) ? event.topics : (Array.isArray(event.matched_topics) ? event.matched_topics : (event.topic ? [event.topic] : []))
			let routedSection = ""
			if (routedTopics.length > 0) {
				routedSection = `\n\nRouted To:\n${routedTopics.join(", ")}`
			}
			const confLine = (event.confidence !== undefined && event.confidence !== null) ? `\nConfidence:   ${Math.round(event.confidence * 100)}%` : ""
			const body = `
${ctx.appName ? `${ctx.appName} ` : ""}Intelligence Alert

Topic:        ${qualifiedTopic}
Event:        routed${confLine}
Timestamp:    ${new Date(event.timestamp || (article && article.published_at) || Date.now()).toISOString()}${routedSection}${articleSection}
`.trim()
			return { subject, text: body }
		},
		formatWebhook: function(event, ctx) {
			const topicLabel = toQualifiedTopicId(ctx.topicRef)
			const payload = {
				event: "routed",
				topic: topicLabel,
				confidence: event.confidence !== undefined ? event.confidence : 1.0,
				threshold: event.threshold || null,
				rule: event.rule || null,
				timestamp: event.timestamp || Date.now()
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
	analyzed: {
		extractTopic: function(event) {
			const rawTopic = event.topic || event.topic_id || event.symbol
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
			const minDelta = (targetConfig.min_delta !== undefined && targetConfig.min_delta !== null) ? targetConfig.min_delta : (targetConfig.minDelta !== undefined && targetConfig.minDelta !== null ? targetConfig.minDelta : defaults?.minDelta)
			if (minDelta !== null && minDelta !== undefined && minDelta > 0) {
				const delta = event.score_delta !== undefined ? event.score_delta : res.score_delta
				if (delta !== undefined && Math.abs(delta) < minDelta) return false
			}
			const minConfidence = (targetConfig.min_confidence !== undefined && targetConfig.min_confidence !== null) ? targetConfig.min_confidence : (targetConfig.minConfidence !== undefined && targetConfig.minConfidence !== null ? targetConfig.minConfidence : defaults?.minConfidence)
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
			const delta = event.score_delta !== undefined ? event.score_delta : (event.result && event.result.score_delta !== undefined ? event.result.score_delta : 0)
			const deltaFormatted = (delta > 0 ? "+" : "") + Number(delta).toFixed(2)
			const tagHeader = ctx.watchlist?.name || ctx.appName || "Alert"
			const conf = event.confidence !== undefined ? event.confidence : (event.result && event.result.confidence !== undefined ? event.result.confidence : null)
			const isSignalOnly = delta === 0 && conf !== null
			const subject = isSignalOnly
				? `[${tagHeader}] ${bareTopic} - Signal Detected (${Math.round(conf * 100)}% Conf)`
				: `[${tagHeader}] ${bareTopic} - Analysis Update (${deltaFormatted})`
			let triggerIds = []
			if (Array.isArray(event.trigger_article_ids)) {
				triggerIds = event.trigger_article_ids
			} else if (typeof event.trigger_article_ids === "string") {
				try {
					triggerIds = JSON.parse(event.trigger_article_ids)
				} catch (e) {
					triggerIds = []
				}
			}
			const article = event.article || (event.result && event.result.article) || resolveTriggerArticle(ctx.db, triggerIds)
			const articleSection = formatArticleSnippet(article)

			let scoreShiftLine = ""
			const oldScore = event.old_score !== undefined ? event.old_score : (event.result && event.result.old_score !== undefined ? event.result.old_score : null)
			const newScore = event.new_score !== undefined ? event.new_score : (event.result && event.result.new_score !== undefined ? event.result.new_score : (event.state ? event.state.score : null))
			if (delta !== 0 || (oldScore !== null && newScore !== null)) {
				if (oldScore !== null && newScore !== null) {
					const oldStr = (oldScore > 0 ? "+" : "") + Number(oldScore).toFixed(2)
					const newStr = (newScore > 0 ? "+" : "") + Number(newScore).toFixed(2)
					scoreShiftLine = `\nScore Shift:  ${deltaFormatted} (${oldStr} → ${newStr})`
				} else {
					scoreShiftLine = `\nScore Shift:  ${deltaFormatted}`
				}
			}

			let confLine = ""
			if (conf !== null && conf !== undefined) {
				confLine = `\nConfidence:   ${Math.round(conf * 100)}%`
			}

			let rawReason = event.reason || (event.result && event.result.reason) || ""
			if (rawReason === "Analysis completed.") rawReason = ""
			let summarySection = ""
			if (rawReason) {
				summarySection = `\n\nSummary:\n${rawReason}`
			}

			let entitiesSection = ""
			const entities = event.entities || (event.result && event.result.entities)
			if (entities && typeof entities === "object" && Object.keys(entities).length > 0) {
				const lines = []
				const entries = Array.isArray(entities) ? entities.map(function(e, i) { return [String(i + 1), e] }) : Object.entries(entities)
				for (const [k, v] of entries) {
					lines.push(`  • ${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`)
				}
				entitiesSection = `\n\nExtracted Data:\n${lines.join("\n")}`
			}

			let constituentSection = ""
			const movers = getConstituentMovers(ctx.db, bareTopic, parsed.owner_id)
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
			const payload = {
				event: "analyzed",
				topic: topicLabel,
				score_delta: event.score_delta !== undefined ? event.score_delta : res.score_delta,
				score: event.state ? event.state.score : (event.thesis ? event.thesis.score : (res.score !== undefined ? res.score : null)),
				confidence: res.confidence !== undefined ? res.confidence : (event.state ? event.state.confidence : (event.thesis ? event.thesis.confidence : null)),
				reason: res.reason || "",
				entities: res.entities || event.entities || null,
				timestamp: event.timestamp || Date.now()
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
			const rawTopic = event.topic || event.topic_id || event.symbol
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
			const minConfidence = (targetConfig.min_confidence !== undefined && targetConfig.min_confidence !== null) ? targetConfig.min_confidence : (targetConfig.minConfidence !== undefined && targetConfig.minConfidence !== null ? targetConfig.minConfidence : defaults?.minConfidence)
			if (minConfidence !== null && minConfidence !== undefined) {
				const st = event.state || event.thesis || {}
				if (st.confidence !== undefined && st.confidence < minConfidence) return false
			}
			return true
		},
		formatEmail: function(event, ctx) {
			const parsed = parseTopicId(ctx.topicRef)
			const bareTopic = parsed.id
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const tagHeader = ctx.watchlist?.name || ctx.appName || "Alert"
			const th = event.state || event.thesis || {}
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
Timestamp:    ${new Date(th.updated_at || Date.now()).toISOString()}

Thesis:
${th.thesis || "No synthesis narrative available."}${topDriversSection}${constituentSection}
`.trim()
			return { subject, text: body }
		},
		formatWebhook: function(event, ctx) {
			const topicLabel = toQualifiedTopicId(ctx.topicRef)
			const th = event.state || event.thesis || {}
			const payload = {
				event: "synthesized",
				topic: topicLabel,
				score: th.score !== undefined ? th.score : null,
				confidence: th.confidence !== undefined ? th.confidence : null,
				thesis: th.thesis || "",
				top_drivers: th.top_drivers || [],
				factor_attribution: th.factor_attribution || null,
				timestamp: th.updated_at || Date.now()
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
	const routedEvents = events.filter(function(e) { return e.eventType === "routed" })

	let totalDelta = 0
	let hasDelta = false
	for (const a of analyzedEvents) {
		const d = a.eventData.score_delta !== undefined ? a.eventData.score_delta : (a.eventData.result ? a.eventData.result.score_delta : 0)
		if (d !== undefined && d !== null) {
			totalDelta += Number(d)
			hasDelta = true
		}
	}
	const deltaFormatted = (totalDelta > 0 ? "+" : "") + totalDelta.toFixed(2)

	let subjectAction = "Activity Update"
	let eventLabel = "analyzed"
	if (analyzedEvents.length > 0 && synthesizedEvents.length > 0) {
		subjectAction = `Analysis & Narrative Update (${deltaFormatted})`
		eventLabel = "analyzed & synthesized"
	} else if (analyzedEvents.length > 0) {
		subjectAction = `Analysis Update (${deltaFormatted})${analyzedEvents.length > 1 ? ` [${analyzedEvents.length} updates]` : ""}`
		eventLabel = "analyzed"
	} else if (synthesizedEvents.length > 0) {
		subjectAction = "Narrative Synthesized"
		eventLabel = "synthesized"
	} else if (routedEvents.length > 0) {
		subjectAction = `Articles Routed [${routedEvents.length}]`
		eventLabel = "routed"
	}
	const subject = `[${tagHeader}] ${bareTopic} - ${subjectAction}`

	let latestState = null
	if (synthesizedEvents.length > 0) {
		latestState = synthesizedEvents[synthesizedEvents.length - 1].eventData.state || synthesizedEvents[synthesizedEvents.length - 1].eventData.thesis
	} else if (analyzedEvents.length > 0) {
		latestState = analyzedEvents[analyzedEvents.length - 1].eventData.state || analyzedEvents[analyzedEvents.length - 1].eventData.thesis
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

	let catalystSummary = ""
	for (const a of analyzedEvents) {
		const r = a.eventData.reason || (a.eventData.result && a.eventData.result.reason) || ""
		if (r && r !== "Rollup" && r !== "Analysis completed.") {
			catalystSummary = r
			break
		}
	}
	if (catalystSummary) {
		sections.push(`Summary:\n${catalystSummary}`)
	}

	const articlesSeen = new Set()
	const articleSnippets = []
	for (const a of analyzedEvents) {
		const art = a.eventData.article || (a.eventData.result && a.eventData.result.article) || null
		if (art && (art.id || art.url || art.title)) {
			const artKey = art.id || art.url || art.title
			if (!articlesSeen.has(artKey)) {
				articlesSeen.add(artKey)
				const snip = formatArticleSnippet(art)
				if (snip) articleSnippets.push(snip.trim())
			}
		}
	}
	if (articleSnippets.length > 0) {
		sections.push(articleSnippets.join("\n\n"))
	}

	if (synthesizedEvents.length > 0 || (latestState && latestState.thesis)) {
		const th = latestState || (synthesizedEvents[synthesizedEvents.length - 1]?.eventData.state) || {}
		if (th.thesis) {
			sections.push(`Thesis:\n${th.thesis}`)
		}
		if (Array.isArray(th.top_drivers) && th.top_drivers.length > 0) {
			sections.push(`Top Drivers:\n${th.top_drivers.map(function(d) { return `  • ${d}` }).join("\n")}`)
		}
	}

	const movers = getConstituentMovers(ctx.db, bareTopic, parsed.owner_id, { all: true })
	if (movers.length > 0) {
		sections.push(formatConstituentDriversSection(movers, { title: "Constituents", all: true }).trim())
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
	const db = options.db || dbModule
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
	const db = options.db || dbModule
	const appName = options.appName || process.env.APP_NAME || ""
	const sendMailFn = options.sendMail || sendMail
	const destEmails = options.targetEmails || (
		watchlist.destinations?.emails && watchlist.destinations.emails.length > 0
			? watchlist.destinations.emails
			: (Array.isArray(watchlist.emails) ? watchlist.emails : [])
	)
	if (!destEmails || destEmails.length === 0) return []
	const emailContent = formatWatchlistWelcomeEmail(watchlist, {
		db,
		appName,
		topics: options.topics !== undefined ? options.topics : watchlist.topics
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
	const existingEmails = new Set(
		existing.destinations?.emails && existing.destinations.emails.length > 0
			? existing.destinations.emails
			: (Array.isArray(existing.emails) ? existing.emails : [])
	)
	const updatedEmails = (
		updated.destinations?.emails && updated.destinations.emails.length > 0
			? updated.destinations.emails
			: (Array.isArray(updated.emails) ? updated.emails : [])
	)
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
	const db = options.db || dbModule
	const defaultMinDelta = options.minDelta !== undefined ? options.minDelta : 0.05
	const defaultDebounceMs = options.debounceMs || 15000
	const staticTargets = options.targets || []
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

	async function dispatchCoalescedEmail (email, eventBuffer, watchlist = null, topicQualified = "") {
		const parsed = parseTopicId(topicQualified)
		const topicRef = parsed.owner_id ? `${parsed.owner_id}/${parsed.id}` : parsed.id
		const ctx = {
			db,
			appName,
			appUrl,
			watchlist,
			topicRef,
			eventHandlers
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

	async function dispatchCoalescedWebhook (target, eventBuffer, watchlist = null, topicQualified = "") {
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
			eventHandlers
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

		// 1. Evaluate Dynamic DB Watchlists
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
			const normalizedTopics = list.normalized_topics || []
			const match = normalizedTopics.find(function(t) {
				return t.topic === topicQualified || t.id === topicBare || t.topic === "*" || t.id === "*"
			})
			if (!match) continue

			const allowedEvents = match.triggers?.events || list.triggers?.events || null
			if (Array.isArray(allowedEvents) && allowedEvents.length > 0) {
				if (!allowedEvents.includes(eventType)) continue
			}

			const targetTrig = match.triggers || {}
			const effectiveMinDelta = targetTrig.min_delta !== undefined ? targetTrig.min_delta : (match.min_delta !== undefined ? match.min_delta : (list.triggers?.min_delta !== undefined ? list.triggers.min_delta : list.min_delta))
			const effectiveMinConf = targetTrig.min_confidence !== undefined ? targetTrig.min_confidence : (match.min_confidence !== undefined ? match.min_confidence : (list.triggers?.min_confidence !== undefined ? list.triggers.min_confidence : list.min_confidence))

			const shouldNotify = handler.shouldNotify(eventData, match, { minDelta: effectiveMinDelta, minConfidence: effectiveMinConf })
			if (!shouldNotify) continue

			const debounceTime = list.delivery?.debounce_ms !== undefined ? list.delivery.debounce_ms : (list.debounce_ms || defaultDebounceMs)

			// Fan out to emails
			const destEmails = list.destinations?.emails && list.destinations.emails.length > 0
				? list.destinations.emails
				: (Array.isArray(list.emails) && (list.channels ? list.channels.includes("email") : true) ? list.emails : [])
			for (const email of destEmails) {
				const key = `email:${list.id}:${email}:${topicQualified}`
				let entry = debouncers.get(key)
				if (entry) {
					clearTimeout(entry.timer)
					entry.buffer.push({ eventType, eventData })
				} else {
					entry = { buffer: [{ eventType, eventData }] }
					debouncers.set(key, entry)
				}
				entry.timer = setTimeout(function() {
					debouncers.delete(key)
					dispatchCoalescedEmail(email, entry.buffer, list, topicQualified)
				}, debounceTime)
				if (entry.timer.unref) entry.timer.unref()
			}

			// Fan out to webhooks
			const destWebhooks = list.destinations?.webhooks && list.destinations.webhooks.length > 0
				? list.destinations.webhooks
				: (list.webhook_url && (list.channels ? list.channels.includes("webhook") : true) ? [list.webhook_url] : [])
			for (const wh of destWebhooks) {
				const whUrl = typeof wh === "object" && wh !== null ? wh.url : wh
				const key = `webhook:${list.id}:${whUrl}:${topicQualified}`
				let entry = debouncers.get(key)
				if (entry) {
					clearTimeout(entry.timer)
					entry.buffer.push({ eventType, eventData })
				} else {
					entry = { buffer: [{ eventType, eventData }] }
					debouncers.set(key, entry)
				}
				entry.timer = setTimeout(function() {
					debouncers.delete(key)
					dispatchCoalescedWebhook(wh, entry.buffer, list, topicQualified)
				}, debounceTime)
				if (entry.timer.unref) entry.timer.unref()
			}
		}

		// 2. Evaluate Static Config Targets (legacy/fallback)
		for (const target of staticTargets) {
			const targetTopics = target.topics || []
			const matches = targetTopics.length === 0 || targetTopics.some(function(t) {
				const parsed = parseTopicId(t)
				const targetQualified = toQualifiedTopicId(parsed)
				return targetQualified === topicQualified || parsed.id === topicBare || t === "*"
			})
			if (!matches) continue

			const shouldNotify = handler.shouldNotify(eventData, target, { minDelta: target.min_delta || target.minDelta || null, minConfidence: target.min_confidence || target.minConfidence || null })
			if (!shouldNotify) continue

			const emails = target.emails || (target.email ? [target.email] : [])
			for (const email of emails) {
				const key = `static:${email}:${topicQualified}`
				let entry = debouncers.get(key)
				if (entry) {
					clearTimeout(entry.timer)
					entry.buffer.push({ eventType, eventData })
				} else {
					entry = { buffer: [{ eventType, eventData }] }
					debouncers.set(key, entry)
				}
				entry.timer = setTimeout(function() {
					debouncers.delete(key)
					dispatchCoalescedEmail(email, entry.buffer, null, topicQualified)
				}, target.debounceMs || defaultDebounceMs)
				if (entry.timer.unref) entry.timer.unref()
			}
		}
	}

	function attachToEngine (engine) {
		if (!engine || typeof engine.addEventListener !== "function") return
		engine.addEventListener("routed", function(event) {
			handleEvent("routed", event.detail || event)
		})
		engine.addEventListener("analyzed", function(event) {
			handleEvent("analyzed", event.detail || event)
		})
		engine.addEventListener("synthesized", function(event) {
			handleEvent("synthesized", event.detail || event)
		})
	}

	return {
		handleEvent,
		handleRouted: function(e) { handleEvent("routed", e) },
		handleAnalyzed: function(e) { handleEvent("analyzed", e) },
		handleSynthesized: function(e) { handleEvent("synthesized", e) },
		formatWatchlistWelcomeEmail: function(wl, opts) { return formatWatchlistWelcomeEmail(wl, Object.assign({ db, appName }, opts)) },
		dispatchWatchlistWelcomeEmail: function(wl, opts) { return dispatchWatchlistWelcomeEmail(wl, Object.assign({ db, appName, sendMail: sendMailFn }, opts)) },
		handleWatchlistCreate: function(wl, opts) { return handleWatchlistCreate(wl, Object.assign({ db, appName, sendMail: sendMailFn }, opts)) },
		handleWatchlistUpdate: function(existing, updated, opts) { return handleWatchlistUpdate(existing, updated, Object.assign({ db, appName, sendMail: sendMailFn }, opts)) },
		attachToEngine,
		registerEventHandler,
		eventHandlers,
		staticTargets,
		clear
	}
}
