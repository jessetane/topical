import { STANDARD_TOPICS } from "../../topic.js"
import { resolveTopicSourceEntries, interpolateTopicTemplate } from "../../sources/index.js"
import { PLATFORM_MAX_INTERVAL_MS, resolveMaxIntervalMs } from "../feeds.js"

export function up ({ sqlite, db }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	const now = Date.now()
	if (tables.includes("sources")) {
		const srcRows = sqlite.prepare("SELECT owner_id, id, parameters FROM sources WHERE parameters IS NOT NULL").all()
		const updateSrcStmt = sqlite.prepare("UPDATE sources SET parameters = ?, updated_at = ? WHERE owner_id = ? AND id = ?")
		for (const row of srcRows) {
			let obj = null
			try { obj = JSON.parse(row.parameters) } catch { obj = null }
			if (!obj || typeof obj !== "object" || obj.primary === undefined) continue
			delete obj.primary
			const nextStr = Object.keys(obj).length > 0 ? JSON.stringify(obj) : null
			updateSrcStmt.run(nextStr, now, row.owner_id, row.id)
		}
	}
	if (tables.includes("topics")) {
		const cols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
		if (cols.includes("sources")) {
			const updateTopicStmt = sqlite.prepare("UPDATE topics SET sources = ?, updated_at = ? WHERE owner_id = ? AND id = ?")
			for (const st of STANDARD_TOPICS) {
				if (!st || !st.id || !Array.isArray(st.sources)) continue
				const targetId = st.is_template ? String(st.id).toLowerCase().trim() : st.id
				const existing = sqlite.prepare("SELECT 1 FROM topics WHERE owner_id = '' AND id = ?").get(targetId)
				if (existing) {
					updateTopicStmt.run(JSON.stringify(st.sources), now, "", targetId)
				}
			}
			const topicRows = sqlite.prepare("SELECT id, owner_id, sources FROM topics WHERE sources IS NOT NULL").all()
			for (const row of topicRows) {
				let parsed = null
				try { parsed = JSON.parse(row.sources) } catch { parsed = null }
				if (!Array.isArray(parsed)) continue
				let changed = false
				const cleaned = parsed.map(function(entry) {
					if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry
					if (entry.primary === undefined) return entry
					changed = true
					const rest = { ...entry }
					delete rest.primary
					const keys = Object.keys(rest)
					if (keys.length === 1 && keys[0] === "url" && typeof rest.url === "string") {
						return rest.url
					}
					return rest
				})
				if (changed) {
					updateTopicStmt.run(JSON.stringify(cleaned), now, row.owner_id, row.id)
				}
			}
		}
	}
	if (!tables.includes("feeds")) return
	sqlite.exec("DELETE FROM feeds WHERE LOWER(url) LIKE '%cisa.gov/cybersecurity-advisories%';")
	const platformTopics = db?.topics?.list
		? db.topics.list({ owner_id: "", is_template: false })
		: STANDARD_TOPICS.filter(function(t) { return !t.is_template })
	const platformMaxByUrl = new Map()
	for (const topic of platformTopics) {
		if (!topic || topic.owner_id) continue
		const entries = resolveTopicSourceEntries(topic, db)
		for (const entry of entries) {
			const rawUrl = entry?.url
			if (typeof rawUrl !== "string" || (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://"))) continue
			const maxMs = resolveMaxIntervalMs(entry)
			for (const u of interpolateTopicTemplate(rawUrl, topic)) {
				const prev = platformMaxByUrl.get(u)
				if (prev === undefined || maxMs < prev) {
					platformMaxByUrl.set(u, maxMs)
				}
			}
		}
	}
	const setUrlMaxStmt = sqlite.prepare("UPDATE feeds SET max_interval_ms = ? WHERE url = ?")
	for (const [url, maxMs] of platformMaxByUrl.entries()) {
		setUrlMaxStmt.run(Math.min(maxMs, PLATFORM_MAX_INTERVAL_MS), url)
	}
	sqlite.exec("UPDATE feeds SET avg_interval_ms = MIN(avg_interval_ms, max_interval_ms) WHERE avg_interval_ms > max_interval_ms;")
}
