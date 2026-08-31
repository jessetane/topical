import { sendMail } from "./util.js"
import { formatTopicDisplay, parseTopicId } from "./topic.js"

export function createNotifier (options = {}) {
	const minDelta = options.minDelta !== undefined ? options.minDelta : 0.05
	const defaultDebounceMs = options.debounceMs || 5000
	const targets = options.targets || []
	const appName = options.appName || process.env.APP_NAME || "Sentinel"
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"

	const debouncers = new Map()

	function isShiftRelevant (target, shift) {
		const targetDelta = target.minDelta !== undefined ? target.minDelta : minDelta
		if (Math.abs(shift.score_delta) < targetDelta) {
			return false
		}
		if (target.topics && target.topics.length > 0) {
			const shiftTopic = `${shift.owner_id || "global"}/${shift.topic_id || shift.symbol}`
			const bareTopic = shift.topic_id || shift.symbol
			const matches = target.topics.some(function(t) {
				const parsed = parseTopicId(t)
				const targetQualified = `${parsed.owner_id}/${parsed.id}`
				return targetQualified === shiftTopic || parsed.id === bareTopic || t === "*"
			})
			if (!matches) return false
		}
		return true
	}

	async function dispatchEmail (email, shift) {
		const topicLabel = `${shift.owner_id || "global"}/${shift.topic_id || shift.symbol}`
		const deltaFormatted = (shift.score_delta > 0 ? "+" : "") + Number(shift.score_delta).toFixed(2)
		const oldScore = Number(shift.old_score || 0).toFixed(2)
		const newScore = Number(shift.new_score || 0).toFixed(2)
		const subject = `[${appName}] ${topicLabel} shifted ${deltaFormatted} (${oldScore} → ${newScore}) [${shift.significance || "INFO"}]`
		const body = `
Sentinel Intelligence Alert

Topic:        ${topicLabel}
Score Shift:  ${deltaFormatted} (${oldScore} → ${newScore})
Significance: ${shift.significance || "INFO"}
Timestamp:    ${new Date(shift.created_at || Date.now()).toISOString()}

Summary of Narrative Shift:
${shift.summary || "No summary provided."}

View Topic in Sentinel:
${appUrl}/api/topic/${topicLabel}
`.trim()

		try {
			await sendMail({
				to: email,
				subject: subject,
				text: body
			})
			console.log(`[Notifier] Dispatched email alert for ${topicLabel} to ${email}`)
		} catch (err) {
			console.error(`[Notifier] Failed to send email alert to ${email}:`, err.message)
		}
	}

	function handleShift (shift) {
		for (const target of targets) {
			if (!isShiftRelevant(target, shift)) continue
			const emails = target.emails || (target.email ? [target.email] : [])
			for (const email of emails) {
				const key = `${email}:${shift.topic_id || shift.symbol}`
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
		targets
	}
}
