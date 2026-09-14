import crypto from "node:crypto"
import { sendMail } from "./util.js"
import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import { calculateTier1Rollup, calculateNetImpact } from "./composite.js"
import * as dbModule from "./db/index.js"

export function getConstituentMovers (db, topicId, ownerId) {
	if (!db) return []
	try {
		const ref = (ownerId && !String(topicId).includes("/")) ? `${ownerId}/${topicId}` : topicId
		const parsed = parseTopicId(ref)
		const topic = (db.topics && typeof db.topics.get === "function") ? db.topics.get(parsed.id, parsed.owner_id) : null
		const thesis = (db.theses && typeof db.theses.get === "function") ? db.theses.get(parsed.id, parsed.owner_id) : null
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
				const depThesis = (db.theses && typeof db.theses.get === "function") ? db.theses.get(depParsed.id, depParsed.owner_id) : null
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
			if (db.evaluations && typeof db.evaluations.getBaselineScore === "function") {
				baseScore = db.evaluations.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
			}
			if (baseScore !== null) {
				baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
			}
		}
		const movers = calculateNetImpact(attribution, baselineScoresMap)
		for (const mover of movers) {
			const depParsed = parseTopicId(mover.constituent)
			const attr = attribution[mover.constituent] || {}
			let summary = attr.thesis_summary || null
			if (!summary && db.theses && typeof db.theses.get === "function") {
				const depThesis = db.theses.get(depParsed.id, depParsed.owner_id)
				if (depThesis && depThesis.thesis_summary) {
					summary = depThesis.thesis_summary
				}
			}
			if (!summary && db.evaluations && typeof db.evaluations.getShifts === "function") {
				const recentShifts = db.evaluations.getShifts(depParsed.id, depParsed.owner_id, 1)
				if (recentShifts.length > 0 && (recentShifts[0].reason || recentShifts[0].summary)) {
					summary = recentShifts[0].reason || recentShifts[0].summary
				}
			}
			mover.summary = summary
		}
		return movers
	} catch (err) {
		return []
	}
}

export function formatConstituentDriversSection (movers) {
	if (!Array.isArray(movers) || movers.length === 0) return ""
	const changed = movers.filter(function(m) {
		return Math.abs(m.delta_score || 0) >= 0.0001 || Math.abs(m.net_impact || 0) >= 0.0001
	})
	const targetList = changed.length > 0 ? changed : movers.slice(0, 8)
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
		if (m.summary) {
			const trimmed = m.summary.trim()
			const summarySnippet = trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed
			lines.push(`    "${summarySnippet}"`)
		}
	}
	return `\n\nConstituent Drivers:\n${lines.join("\n")}`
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
	shift: {
		extractTopic: function(event) {
			const rawTopic = event.topic_id || event.symbol || event.topic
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
			const minDelta = (targetConfig.min_delta !== undefined && targetConfig.min_delta !== null) ? targetConfig.min_delta : (targetConfig.minDelta !== undefined && targetConfig.minDelta !== null ? targetConfig.minDelta : defaults?.minDelta)
			if (minDelta !== null && minDelta !== undefined) {
				const absDelta = Math.abs(event.score_delta || 0)
				if (absDelta < minDelta) return false
			}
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
			const deltaFormatted = (event.score_delta > 0 ? "+" : "") + Number(event.score_delta).toFixed(2)
			const oldScore = Number(event.old_score || 0).toFixed(2)
			const newScore = Number(event.new_score || 0).toFixed(2)
			const tagHeader = ctx.watchlist?.name || ctx.appName || "Alert"
			const subject = `[${tagHeader}] ${bareTopic} shifted ${deltaFormatted} (${oldScore} → ${newScore}) [${event.significance || "INFO"}]`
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
			const article = event.article || resolveTriggerArticle(ctx.db, triggerIds)
			let triggerSection = formatArticleSnippet(article)
			if (!triggerSection) {
				const movers = Array.isArray(event.constituent_movers) ? event.constituent_movers : (Array.isArray(event.movers) ? event.movers : getConstituentMovers(ctx.db, event.topic_id || event.symbol || event.topic, event.owner_id))
				if (movers.length > 0) {
					triggerSection = formatConstituentDriversSection(movers)
				}
			}
			const body = `
${ctx.appName ? `${ctx.appName} ` : ""}Intelligence Alert

Topic:        ${qualifiedTopic}
Score Shift:  ${deltaFormatted} (${oldScore} → ${newScore})
Significance: ${event.significance || "INFO"}
Timestamp:    ${new Date(event.created_at || Date.now()).toISOString()}

Summary of Narrative Shift:
${event.summary || "No summary provided."}${triggerSection}
`.trim()
			return { subject, text: body }
		},
		formatWebhook: function(event, ctx) {
			const topicLabel = toQualifiedTopicId(ctx.topicRef)
			const movers = Array.isArray(event.constituent_movers) ? event.constituent_movers : (Array.isArray(event.movers) ? event.movers : getConstituentMovers(ctx.db, event.topic_id || event.symbol || event.topic, event.owner_id))
			const payload = {
				event: "shift",
				topic: topicLabel,
				score_delta: event.score_delta,
				old_score: event.old_score,
				new_score: event.new_score,
				significance: event.significance,
				summary: event.summary,
				timestamp: event.created_at || Date.now()
			}
			if (movers.length > 0) {
				payload.constituent_drivers = movers
			}
			if (ctx.watchlist) {
				payload.watchlist = { id: ctx.watchlist.id, name: ctx.watchlist.name }
			}
			return payload
		}
	},
	signal: {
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
			const result = event.result || event
			if (result.match === false) return false
			const minConfidence = (targetConfig.min_confidence !== undefined && targetConfig.min_confidence !== null) ? targetConfig.min_confidence : (targetConfig.minConfidence !== undefined && targetConfig.minConfidence !== null ? targetConfig.minConfidence : defaults?.minConfidence)
			if (minConfidence !== null && minConfidence !== undefined) {
				if ((result.confidence || 0) < minConfidence) return false
			}
			return true
		},
		formatEmail: function(event, ctx) {
			const parsed = parseTopicId(ctx.topicRef)
			const bareTopic = parsed.id
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const result = event.result || event
			const article = event.article || (result && result.article) || null
			const tagHeader = ctx.watchlist?.name || ctx.appName || "Alert"
			const confidenceStr = result.confidence !== undefined ? `${Math.round(result.confidence * 100)}%` : null
			const confTag = confidenceStr ? ` (${confidenceStr} Conf)` : ""
			const subject = `[${tagHeader}] ${bareTopic} - Signal Detected${confTag}`
			let entitiesSection = ""
			if (result.entities && typeof result.entities === "object" && Object.keys(result.entities).length > 0) {
				const lines = []
				const entries = Array.isArray(result.entities) ? result.entities.map(function(e, i) { return [String(i + 1), e] }) : Object.entries(result.entities)
				for (const [k, v] of entries) {
					lines.push(`  • ${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`)
				}
				entitiesSection = `\n\nExtracted Data:\n${lines.join("\n")}`
			}
			let articleSection = formatArticleSnippet(article)
			if (!articleSection && article?.id) {
				const dbArticle = resolveTriggerArticle(ctx.db, [article.id])
				articleSection = formatArticleSnippet(dbArticle)
			}
			const body = `
${ctx.appName ? `${ctx.appName} ` : ""}Intelligence Alert

Topic:        ${qualifiedTopic}
Event:        Signal Detected
Confidence:   ${confidenceStr || "N/A"}
Timestamp:    ${new Date(event.timestamp || (article && article.published_at) || Date.now()).toISOString()}

Summary / Reason:
${result.reason || "Signal criteria matched."}${entitiesSection}${articleSection}
`.trim()
			return { subject, text: body }
		},
		formatWebhook: function(event, ctx) {
			const topicLabel = toQualifiedTopicId(ctx.topicRef)
			const result = event.result || event
			const article = event.article || (result && result.article) || null
			const payload = {
				event: "signal",
				topic: topicLabel,
				match: result.match !== false,
				confidence: result.confidence,
				significance: result.significance || "MODERATE",
				reason: result.reason,
				entities: result.entities || null,
				metadata: result.metadata || null,
				timestamp: event.timestamp || Date.now()
			}
			if (article) {
				payload.article = {
					id: article.id,
					title: article.title,
					url: article.url,
					source: article.source,
					published_at: article.published_at
				}
			}
			if (ctx.watchlist) {
				payload.watchlist = { id: ctx.watchlist.id, name: ctx.watchlist.name }
			}
			return payload
		}
	},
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
			const body = `
${ctx.appName ? `${ctx.appName} ` : ""}Intelligence Alert

Topic:        ${qualifiedTopic}
Event:        Article Routed
Rule:         ${event.rule || "N/A"}
Confidence:   ${event.confidence !== undefined ? `${Math.round(event.confidence * 100)}%` : "N/A"}
Timestamp:    ${new Date(event.timestamp || (article && article.published_at) || Date.now()).toISOString()}
${articleSection}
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
	processed: {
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
			const result = event.result || event
			if (result.match === false) return false
			const minConfidence = (targetConfig.min_confidence !== undefined && targetConfig.min_confidence !== null) ? targetConfig.min_confidence : (targetConfig.minConfidence !== undefined && targetConfig.minConfidence !== null ? targetConfig.minConfidence : defaults?.minConfidence)
			if (minConfidence !== null && minConfidence !== undefined) {
				if ((result.confidence || 0) < minConfidence) return false
			}
			return true
		},
		formatEmail: function(event, ctx) {
			const parsed = parseTopicId(ctx.topicRef)
			const bareTopic = parsed.id
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const result = event.result || event
			const article = event.article || (result && result.article) || null
			const tagHeader = ctx.watchlist?.name || ctx.appName
			const confidenceStr = result.confidence !== undefined ? `${Math.round(result.confidence * 100)}%` : null
			const confTag = confidenceStr ? ` (${confidenceStr} Conf)` : ""
			const subject = `[${tagHeader}] ${bareTopic} - Signal Detected${confTag}`
			let entitiesSection = ""
			if (result.entities && typeof result.entities === "object" && Object.keys(result.entities).length > 0) {
				const lines = []
				const entries = Array.isArray(result.entities) ? result.entities.map(function(e, i) { return [String(i + 1), e] }) : Object.entries(result.entities)
				for (const [k, v] of entries) {
					lines.push(`  • ${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`)
				}
				entitiesSection = `\n\nExtracted Data:\n${lines.join("\n")}`
			}
			let articleSection = formatArticleSnippet(article)
			if (!articleSection && article?.id) {
				const dbArticle = resolveTriggerArticle(ctx.db, [article.id])
				articleSection = formatArticleSnippet(dbArticle)
			}
			const body = `
${ctx.appName} Intelligence Alert

Topic:        ${qualifiedTopic}
Event:        Signal Detected
Confidence:   ${confidenceStr || "N/A"}
Timestamp:    ${new Date(event.timestamp || (article && article.published_at) || Date.now()).toISOString()}

Summary / Reason:
${result.reason || "Processing criteria matched."}${entitiesSection}${articleSection}
`.trim()
			return { subject, text: body }
		},
		formatWebhook: function(event, ctx) {
			const topicLabel = toQualifiedTopicId(ctx.topicRef)
			const result = event.result || event
			const article = event.article || (result && result.article) || null
			const payload = {
				event: "processed",
				topic: topicLabel,
				match: result.match !== false,
				confidence: result.confidence,
				significance: result.significance || "MODERATE",
				reason: result.reason,
				entities: result.entities || null,
				timestamp: event.timestamp || Date.now()
			}
			if (article) {
				payload.article = {
					id: article.id,
					title: article.title,
					url: article.url,
					source: article.source,
					published_at: article.published_at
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
			const minDelta = (targetConfig.min_delta !== undefined && targetConfig.min_delta !== null) ? targetConfig.min_delta : (targetConfig.minDelta !== undefined && targetConfig.minDelta !== null ? targetConfig.minDelta : defaults?.minDelta)
			if (minDelta !== null && minDelta !== undefined) {
				const delta = event.score_delta !== undefined ? event.score_delta : (event.result && event.result.score_delta)
				if (delta !== undefined && Math.abs(delta) < minDelta) return false
			}
			const minConfidence = (targetConfig.min_confidence !== undefined && targetConfig.min_confidence !== null) ? targetConfig.min_confidence : (targetConfig.minConfidence !== undefined && targetConfig.minConfidence !== null ? targetConfig.minConfidence : defaults?.minConfidence)
			if (minConfidence !== null && minConfidence !== undefined) {
				const conf = event.confidence !== undefined ? event.confidence : (event.result && event.result.confidence)
				if (conf !== undefined && conf < minConfidence) return false
			}
			return true
		},
		formatEmail: function(event, ctx) {
			const parsed = parseTopicId(ctx.topicRef)
			const bareTopic = parsed.id
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const delta = event.score_delta !== undefined ? event.score_delta : (event.result ? event.result.score_delta : 0)
			const deltaFormatted = (delta > 0 ? "+" : "") + Number(delta).toFixed(2)
			const tagHeader = ctx.watchlist?.name || ctx.appName
			const subject = `[${tagHeader}] ${bareTopic} - Analysis Update (${deltaFormatted})`
			const article = event.article || (event.result && event.result.article) || null
			const articleSection = formatArticleSnippet(article)
			const reason = event.reason || (event.result && event.result.reason) || ""
			const body = `
${ctx.appName} Intelligence Alert

Topic:        ${qualifiedTopic}
Event:        Analysis Evaluated
Delta:        ${deltaFormatted}
Timestamp:    ${new Date(event.timestamp || (article && article.published_at) || Date.now()).toISOString()}

Reason:
${reason || "Analysis completed."}${articleSection}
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
				score: event.thesis ? event.thesis.score : (res.score !== undefined ? res.score : null),
				confidence: res.confidence !== undefined ? res.confidence : (event.thesis ? event.thesis.confidence : null),
				significance: res.significance || null,
				reason: res.reason || "",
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
			return true
		},
		formatEmail: function(event, ctx) {
			const parsed = parseTopicId(ctx.topicRef)
			const bareTopic = parsed.id
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const tagHeader = ctx.watchlist?.name || ctx.appName
			const th = event.thesis || {}
			const subject = `[${tagHeader}] ${bareTopic} - Narrative Synthesized`
			const body = `
${ctx.appName} Intelligence Alert

Topic:        ${qualifiedTopic}
Event:        Narrative Synthesized
Score:        ${th.score !== undefined ? Number(th.score).toFixed(2) : "N/A"}
Confidence:   ${th.confidence !== undefined ? `${Math.round(th.confidence * 100)}%` : "N/A"}
Timestamp:    ${new Date(th.updated_at || Date.now()).toISOString()}

Thesis Summary:
${th.thesis_summary || "No synthesis narrative available."}
`.trim()
			return { subject, text: body }
		},
		formatWebhook: function(event, ctx) {
			const topicLabel = toQualifiedTopicId(ctx.topicRef)
			const th = event.thesis || {}
			const payload = {
				event: "synthesized",
				topic: topicLabel,
				score: th.score !== undefined ? th.score : null,
				confidence: th.confidence !== undefined ? th.confidence : null,
				thesis_summary: th.thesis_summary || "",
				top_drivers: th.top_drivers || [],
				timestamp: th.updated_at || Date.now()
			}
			if (ctx.watchlist) {
				payload.watchlist = { id: ctx.watchlist.id, name: ctx.watchlist.name }
			}
			return payload
		}
	}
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
		for (const timer of debouncers.values()) {
			clearTimeout(timer)
		}
		debouncers.clear()
	}

	async function dispatchEmail (email, eventType, eventData, handler, watchlist = null) {
		const extracted = handler.extractTopic(eventData)
		const topicRef = extracted.owner ? `${extracted.owner}/${extracted.bare}` : extracted.bare
		const ctx = {
			db,
			appName,
			appUrl,
			watchlist,
			topicRef
		}
		const emailContent = handler.formatEmail(eventData, ctx)
		try {
			await sendMailFn({
				to: email,
				subject: emailContent.subject,
				text: emailContent.text
			})
			console.log(`[Notifier] Dispatched email alert for ${extracted.qualified} to ${email}`)
		} catch (err) {
			console.error(`[Notifier] Failed to send email alert to ${email}:`, err.message)
		}
	}

	async function dispatchWebhook (target, eventType, eventData, handler, watchlist = null) {
		const webhookUrl = typeof target === "object" && target !== null ? target.url : target
		if (!webhookUrl) return
		const secret = (typeof target === "object" && target !== null ? (target.secret || target.webhook_secret) : null) || watchlist?.delivery?.secret || watchlist?.secret || null
		const extracted = handler.extractTopic(eventData)
		const topicRef = extracted.owner ? `${extracted.owner}/${extracted.bare}` : extracted.bare
		const ctx = {
			db,
			appName,
			appUrl,
			watchlist,
			topicRef
		}
		const payload = handler.formatWebhook(eventData, ctx)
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
				const isAllowed = allowedEvents.includes(eventType) ||
					(eventType === "shift" && (allowedEvents.includes("analyzed") || allowedEvents.includes("shift"))) ||
					(eventType === "signal" && (allowedEvents.includes("processed") || allowedEvents.includes("signal")))
				if (!isAllowed) continue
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
				const key = `email:${list.id}:${email}:${eventType}:${topicQualified}`
				if (debouncers.has(key)) {
					clearTimeout(debouncers.get(key))
				}
				const timer = setTimeout(function() {
					debouncers.delete(key)
					dispatchEmail(email, eventType, eventData, handler, list)
				}, debounceTime)
				debouncers.set(key, timer)
			}

			// Fan out to webhooks
			const destWebhooks = list.destinations?.webhooks && list.destinations.webhooks.length > 0
				? list.destinations.webhooks
				: (list.webhook_url && (list.channels ? list.channels.includes("webhook") : true) ? [list.webhook_url] : [])
			for (const wh of destWebhooks) {
				const whUrl = typeof wh === "object" && wh !== null ? wh.url : wh
				const key = `webhook:${list.id}:${whUrl}:${eventType}:${topicQualified}`
				if (debouncers.has(key)) {
					clearTimeout(debouncers.get(key))
				}
				const timer = setTimeout(function() {
					debouncers.delete(key)
					dispatchWebhook(wh, eventType, eventData, handler, list)
				}, debounceTime)
				debouncers.set(key, timer)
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
				const key = `static:${email}:${eventType}:${topicQualified}`
				if (debouncers.has(key)) {
					clearTimeout(debouncers.get(key))
				}
				const timer = setTimeout(function() {
					debouncers.delete(key)
					dispatchEmail(email, eventType, eventData, handler, null)
				}, target.debounceMs || defaultDebounceMs)
				debouncers.set(key, timer)
			}
		}
	}

	function handleShift (shift) {
		handleEvent("shift", shift)
	}

	function handleSignal (signal) {
		handleEvent("signal", signal)
	}

	function attachToEngine (engine) {
		if (!engine) return
		engine.addEventListener("shift", function(event) {
			handleShift(event.detail || event)
		})
		engine.addEventListener("signal", function(event) {
			handleSignal(event.detail || event)
		})
		engine.addEventListener("routed", function(event) {
			handleEvent("routed", event.detail || event)
		})
		engine.addEventListener("processed", function(event) {
			handleEvent("processed", event.detail || event)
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
		handleShift,
		handleSignal,
		handleRouted: function(e) { handleEvent("routed", e) },
		handleProcessed: function(e) { handleEvent("processed", e) },
		handleAnalyzed: function(e) { handleEvent("analyzed", e) },
		handleSynthesized: function(e) { handleEvent("synthesized", e) },
		attachToEngine,
		registerEventHandler,
		eventHandlers,
		staticTargets,
		clear
	}
}
