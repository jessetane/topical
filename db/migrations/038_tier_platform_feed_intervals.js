import { STANDARD_TOPICS } from "../../topic.js"
import { resolveTopicSourceEntries, interpolateTopicTemplate } from "../../sources/index.js"
import { PLATFORM_MAX_INTERVAL_MS, resolveMaxIntervalMs } from "../feeds.js"

export function up ({ sqlite, db }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("feeds") || !tables.includes("topics")) return
	const now = Date.now()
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
	const setUrlMaxStmt = sqlite.prepare("UPDATE feeds SET max_interval_ms = MIN(max_interval_ms, ?) WHERE url = ?")
	for (const [url, maxMs] of platformMaxByUrl.entries()) {
		setUrlMaxStmt.run(Math.min(maxMs, PLATFORM_MAX_INTERVAL_MS), url)
	}
	sqlite.exec("UPDATE feeds SET avg_interval_ms = MIN(avg_interval_ms, max_interval_ms) WHERE avg_interval_ms > max_interval_ms;")
	sqlite.prepare(`
		UPDATE feeds
		SET next_fetch_at = CASE
			WHEN last_fetched_at IS NOT NULL THEN MIN(next_fetch_at, last_fetched_at + max_interval_ms)
			WHEN next_fetch_at > ? + max_interval_ms THEN ? + max_interval_ms
			ELSE next_fetch_at
		END
		WHERE error_count = 0
	`).run(now, now)
}
