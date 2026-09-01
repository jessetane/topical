import { sendMail } from "./util.js"
import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import * as dbModule from "./db/index.js"

export function createNotifier (options = {}) {
	const db = options.db || dbModule
	const defaultMinDelta = options.minDelta !== undefined ? options.minDelta : 0.05
	const defaultDebounceMs = options.debounceMs || 15000
	const staticTargets = options.targets || []
	const appName = options.appName || process.env.APP_NAME || "Sentinel"
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const sendMailFn = options.sendMail || sendMail

	const debouncers = new Map()

	async function dispatchEmail (email, shift) {
		const topicLabel = toQualifiedTopicId(shift.topic_id || shift.symbol || shift.topic, shift.owner_id)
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

		let articleSection = ""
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
				articleSection = `\n\nTriggering Article:\n${article.title ? `${article.title}\n` : ""}${articleUrl}`
			} else if (article.title) {
				articleSection = `\n\nTriggering Article:\n${article.title}`
			}
		}

		const body = `
${appName} Intelligence Alert

Topic:        ${topicLabel}
Score Shift:  ${deltaFormatted} (${oldScore} → ${newScore})
Significance: ${shift.significance || "INFO"}
Timestamp:    ${new Date(shift.created_at || Date.now()).toISOString()}

Summary of Narrative Shift:
${shift.summary || "No summary provided."}${articleSection}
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
		const topicLabel = toQualifiedTopicId(shift.topic_id || shift.symbol || shift.topic, shift.owner_id)
		try {
			const res = await fetch(webhookUrl, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					event: "shift",
					topic: topicLabel,
					score_delta: shift.score_delta,
					old_score: shift.old_score,
					new_score: shift.new_score,
					significance: shift.significance,
					summary: shift.summary,
					timestamp: shift.created_at || Date.now()
				})
			})
			if (!res.ok) {
				console.error(`[Notifier] Webhook response ${res.status} for ${webhookUrl}`)
			}
		} catch (err) {
			console.error(`[Notifier] Failed to POST webhook to ${webhookUrl}:`, err.message)
		}
	}

	function handleShift (shift) {
		const shiftQualified = toQualifiedTopicId(shift.topic_id || shift.symbol || shift.topic, shift.owner_id)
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
		staticTargets
	}
}
