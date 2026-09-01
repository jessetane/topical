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
		let rawDeps = topic ? topic.dependencies_json : null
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
			if (db.shifts && typeof db.shifts.getBaselineScore === "function") {
				baseScore = db.shifts.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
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
			if (!summary && db.shifts && typeof db.shifts.getRecent === "function") {
				const recentShifts = db.shifts.getRecent(depParsed.id, depParsed.owner_id, 1)
				if (recentShifts.length > 0 && recentShifts[0].summary) {
					summary = recentShifts[0].summary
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

export function createNotifier (options = {}) {
	const db = options.db || dbModule
	const defaultMinDelta = options.minDelta !== undefined ? options.minDelta : 0.05
	const defaultDebounceMs = options.debounceMs || 15000
	const staticTargets = options.targets || []
	const appName = options.appName || process.env.APP_NAME || "Sentinel"
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const sendMailFn = options.sendMail || sendMail

	const debouncers = new Map()

	function clear () {
		for (const timer of debouncers.values()) {
			clearTimeout(timer)
		}
		debouncers.clear()
	}

	async function dispatchEmail (email, shift) {
		const rawTopic = shift.topic_id || shift.symbol || shift.topic
		const topicRef = (shift.owner_id && !String(rawTopic).includes("/")) ? `${shift.owner_id}/${rawTopic}` : rawTopic
		const topicLabel = toQualifiedTopicId(topicRef)
		const deltaFormatted = (shift.score_delta > 0 ? "+" : "") + Number(shift.score_delta).toFixed(2)
		const oldScore = Number(shift.old_score || 0).toFixed(2)
		const newScore = Number(shift.new_score || 0).toFixed(2)
		const subject = `[${appName}] ${topicLabel} shifted ${deltaFormatted} (${oldScore} → ${newScore}) [${shift.significance || "INFO"}]`

		let article = null
		let triggerIds = []
		if (Array.isArray(shift.trigger_article_ids)) {
			triggerIds = shift.trigger_article_ids
		} else if (typeof shift.trigger_article_ids === "string") {
			try {
				triggerIds = JSON.parse(shift.trigger_article_ids)
			} catch (e) {
				triggerIds = []
			}
		}
		if (triggerIds.length > 0 && db && db.articles && typeof db.articles.get === "function") {
			try {
				article = db.articles.get(triggerIds[0])
			} catch (err) {
				console.error(`[Notifier] Failed to lookup triggering article ${triggerIds[0]}:`, err.message)
			}
		}

		let triggerSection = ""
		if (article) {
			let rawObj = null
			if (article.raw_json) {
				if (typeof article.raw_json === "object") {
					rawObj = article.raw_json
				} else if (typeof article.raw_json === "string") {
					try {
						rawObj = JSON.parse(article.raw_json)
					} catch (e) {
						rawObj = null
					}
				}
			}
			const articleUrl = article.url || (rawObj ? rawObj.url : null)
			if (articleUrl) {
				triggerSection = `\n\nTriggering Article:\n${article.title ? `${article.title}\n` : ""}${articleUrl}`
			} else if (article.title) {
				triggerSection = `\n\nTriggering Article:\n${article.title}`
			}
		} else {
			const movers = Array.isArray(shift.constituent_movers) ? shift.constituent_movers : (Array.isArray(shift.movers) ? shift.movers : getConstituentMovers(db, shift.topic_id || shift.symbol || shift.topic, shift.owner_id))
			if (movers.length > 0) {
				triggerSection = formatConstituentDriversSection(movers)
			}
		}

		const body = `
${appName} Intelligence Alert

Topic:        ${topicLabel}
Score Shift:  ${deltaFormatted} (${oldScore} → ${newScore})
Significance: ${shift.significance || "INFO"}
Timestamp:    ${new Date(shift.created_at || Date.now()).toISOString()}

Summary of Narrative Shift:
${shift.summary || "No summary provided."}${triggerSection}
`.trim()

		try {
			await sendMailFn({
				to: email,
				subject: subject,
				text: body
			})
			console.log(`[Notifier] Dispatched email alert for ${topicLabel} to ${email}`)
		} catch (err) {
			console.error(`[Notifier] Failed to send email alert to ${email}:`, err.message)
		}
	}

	async function dispatchWebhook (webhookUrl, shift) {
		const rawTopic = shift.topic_id || shift.symbol || shift.topic
		const topicRef = (shift.owner_id && !String(rawTopic).includes("/")) ? `${shift.owner_id}/${rawTopic}` : rawTopic
		const topicLabel = toQualifiedTopicId(topicRef)
		const movers = Array.isArray(shift.constituent_movers) ? shift.constituent_movers : (Array.isArray(shift.movers) ? shift.movers : getConstituentMovers(db, shift.topic_id || shift.symbol || shift.topic, shift.owner_id))
		const payload = {
			event: "shift",
			topic: topicLabel,
			score_delta: shift.score_delta,
			old_score: shift.old_score,
			new_score: shift.new_score,
			significance: shift.significance,
			summary: shift.summary,
			timestamp: shift.created_at || Date.now()
		}
		if (movers.length > 0) {
			payload.constituent_drivers = movers
		}
		try {
			const res = await fetch(webhookUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload)
			})
			if (!res.ok) {
				console.error(`[Notifier] Webhook response ${res.status} for ${webhookUrl}`)
			}
		} catch (err) {
			console.error(`[Notifier] Failed to POST webhook to ${webhookUrl}:`, err.message)
		}
	}

	function handleShift (shift) {
		const rawTopic = shift.topic_id || shift.symbol || shift.topic
		const topicRef = (shift.owner_id && !String(rawTopic).includes("/")) ? `${shift.owner_id}/${rawTopic}` : rawTopic
		const shiftQualified = toQualifiedTopicId(topicRef)
		const shiftBare = shift.topic_id || shift.symbol
		const absDelta = Math.abs(shift.score_delta || 0)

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
			const normalizedTopics = list.normalized_topics || []
			const match = normalizedTopics.find(function(t) {
				return t.topic === shiftQualified || t.id === shiftBare || t.topic === "*" || t.id === "*"
			})
			if (!match) continue

			const effectiveMinDelta = match.min_delta !== undefined ? match.min_delta : list.min_delta
			if (absDelta < effectiveMinDelta) continue

			const debounceTime = list.debounce_ms || defaultDebounceMs

			// Fan out to emails
			if (list.channels.includes("email") && Array.isArray(list.emails)) {
				for (const email of list.emails) {
					const key = `email:${list.id}:${email}:${shiftQualified}`
					if (debouncers.has(key)) {
						clearTimeout(debouncers.get(key))
					}
					const timer = setTimeout(function() {
						debouncers.delete(key)
						dispatchEmail(email, shift)
					}, debounceTime)
					debouncers.set(key, timer)
				}
			}

			// Fan out to webhook
			if (list.channels.includes("webhook") && list.webhook_url) {
				const key = `webhook:${list.id}:${list.webhook_url}:${shiftQualified}`
				if (debouncers.has(key)) {
					clearTimeout(debouncers.get(key))
				}
				const timer = setTimeout(function() {
					debouncers.delete(key)
					dispatchWebhook(list.webhook_url, shift)
				}, debounceTime)
				debouncers.set(key, timer)
			}
		}

		// 2. Evaluate Static Config Targets (legacy/fallback)
		for (const target of staticTargets) {
			const targetTopics = target.symbols || target.topics || []
			const matches = targetTopics.length === 0 || targetTopics.some(function(t) {
				const parsed = parseTopicId(t)
				const targetQualified = `${parsed.owner_id}/${parsed.id}`
				return targetQualified === shiftQualified || parsed.id === shiftBare || t === "*"
			})
			if (!matches) continue

			const targetDelta = target.minDelta !== undefined ? target.minDelta : defaultMinDelta
			if (absDelta < targetDelta) continue

			const emails = target.emails || (target.email ? [target.email] : [])
			for (const email of emails) {
				const key = `static:${email}:${shiftQualified}`
				if (debouncers.has(key)) {
					clearTimeout(debouncers.get(key))
				}
				const timer = setTimeout(function() {
					debouncers.delete(key)
					dispatchEmail(email, shift)
				}, target.debounceMs || defaultDebounceMs)
				debouncers.set(key, timer)
			}
		}
	}

	function attachToEngine (engine) {
		if (!engine) return
		engine.addEventListener("shift", function(event) {
			handleShift(event.detail || event)
		})
	}

	return {
		handleShift,
		attachToEngine,
		staticTargets,
		clear
	}
}
