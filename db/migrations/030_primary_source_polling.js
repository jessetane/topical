import { STANDARD_TOPICS, extractSourceSpec } from "../../topic.js"
import { DEFAULT_MAX_INTERVAL_MS, resolveMaxIntervalMs } from "../feeds.js"

export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	const now = Date.now()
	if (tables.includes("sources")) {
		const secRow = sqlite.prepare("SELECT parameters FROM sources WHERE owner_id = '' AND id = 'sec'").get()
		if (secRow) {
			let params = {}
			if (secRow.parameters) {
				try { params = JSON.parse(secRow.parameters) || {} } catch { params = {} }
			}
			params.primary = true
			if (params.max_interval_ms === undefined || params.max_interval_ms === null) {
				params.max_interval_ms = 120000
			}
			sqlite.prepare("UPDATE sources SET parameters = ?, updated_at = ? WHERE owner_id = '' AND id = 'sec'").run(JSON.stringify(params), now)
		}
	}
	if (!tables.includes("feeds")) return
	const cols = sqlite.prepare("PRAGMA table_info(feeds)").all().map(function(c) { return c.name })
	if (!cols.includes("max_interval_ms")) {
		sqlite.exec(`ALTER TABLE feeds ADD COLUMN max_interval_ms INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_INTERVAL_MS};`)
	}
	const primaryMaxByUrl = new Map()
	for (const topic of STANDARD_TOPICS) {
		if (!Array.isArray(topic.sources)) continue
		for (const rawSrc of topic.sources) {
			const spec = extractSourceSpec(rawSrc)
			if (!spec || (!spec.primary && !spec.maxIntervalMs)) continue
			if (!spec.ref.startsWith("http://") && !spec.ref.startsWith("https://")) continue
			if (spec.ref.includes("{")) continue
			const maxMs = resolveMaxIntervalMs(spec)
			const prev = primaryMaxByUrl.get(spec.ref)
			if (prev === undefined || maxMs < prev) {
				primaryMaxByUrl.set(spec.ref, maxMs)
			}
		}
	}
	sqlite.prepare("UPDATE feeds SET max_interval_ms = ? WHERE max_interval_ms > ? OR max_interval_ms <= 0").run(DEFAULT_MAX_INTERVAL_MS, DEFAULT_MAX_INTERVAL_MS)
	sqlite.prepare("UPDATE feeds SET max_interval_ms = MIN(max_interval_ms, 120000) WHERE source_id = 'SEC'").run()
	const setUrlMaxStmt = sqlite.prepare("UPDATE feeds SET max_interval_ms = MIN(max_interval_ms, ?) WHERE url = ?")
	for (const [url, maxMs] of primaryMaxByUrl.entries()) {
		setUrlMaxStmt.run(maxMs, url)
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
