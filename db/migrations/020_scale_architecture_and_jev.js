import { init as initFeeds, extractPrimaryDomain } from "../feeds.js"
import { resolveTopicSources, interpolateTopicTemplate } from "../../sources/index.js"

export async function up ({ sqlite, db }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (tables.includes("logs")) {
		const logCols = sqlite.prepare("PRAGMA table_info(logs)").all().map(function(c) { return c.name })
		if (logCols.includes("matched")) {
			sqlite.exec("DELETE FROM logs WHERE event = 'routing' AND matched = 0;")
		}
	}
	if (tables.includes("topic_state")) {
		const cols = sqlite.prepare("PRAGMA table_info(topic_state)").all().map(function(c) { return c.name })
		if (!cols.includes("last_routed_seq")) {
			sqlite.exec("ALTER TABLE topic_state ADD COLUMN last_routed_seq INTEGER NOT NULL DEFAULT 0;")
		}
		if (tables.includes("articles")) {
			const maxRow = sqlite.prepare("SELECT COALESCE(MAX(rowid), 0) AS max_seq FROM articles").get()
			const maxSeq = maxRow ? Number(maxRow.max_seq) : 0
			if (maxSeq > 0) {
				sqlite.prepare("UPDATE topic_state SET last_routed_seq = ? WHERE last_routed_seq = 0").run(maxSeq)
			}
		}
	}
	initFeeds(sqlite)
	const healthMap = new Map()
	if (tables.includes("source_health")) {
		const healthRows = sqlite.prepare("SELECT * FROM source_health").all()
		for (const hr of healthRows) {
			if (hr && hr.url) healthMap.set(hr.url, hr)
		}
	}
	if (tables.includes("topics")) {
		const topicRows = sqlite.prepare("SELECT * FROM topics WHERE is_template = 0").all()
		const insertFeed = sqlite.prepare(`
			INSERT INTO feeds (url, source_id, domain, avg_interval_ms, next_fetch_at, last_fetched_at, last_status, last_error, error_count)
			VALUES (?, ?, ?, 300000, 0, ?, ?, ?, ?)
			ON CONFLICT(url) DO UPDATE SET
				last_status = CASE WHEN feeds.last_status = 0 THEN excluded.last_status ELSE feeds.last_status END,
				last_error = coalesce(feeds.last_error, excluded.last_error),
				error_count = CASE WHEN feeds.error_count = 0 THEN excluded.error_count ELSE feeds.error_count END,
				last_fetched_at = coalesce(feeds.last_fetched_at, excluded.last_fetched_at)
		`)
		const seenUrls = new Set()
		for (const row of topicRows) {
			let deps = {}
			try { deps = row.dependencies ? JSON.parse(row.dependencies) : {} } catch (e) { deps = {} }
			if (deps && typeof deps === "object" && Object.keys(deps).length > 0) continue
			let sources = null
			try { sources = row.sources ? JSON.parse(row.sources) : null } catch (e) { sources = null }
			let meta = {}
			try { meta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { meta = {} }
			const topicObj = { ...row, sources, meta, dependencies: deps }
			const resolvedSources = resolveTopicSources(topicObj, db || sqlite)
			for (const src of resolvedSources) {
				if (typeof src !== "string") continue
				const rawUrl = src.trim()
				if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) continue
				if (rawUrl.includes("finnhub.io") || rawUrl.includes("stocktwits.com/api")) continue
				const expanded = interpolateTopicTemplate(rawUrl, topicObj)
				for (const u of expanded) {
					if (!u || seenUrls.has(u)) continue
					seenUrls.add(u)
					const hr = healthMap.get(u)
					const sourceId = hr?.source || (/sec\.gov/i.test(u) ? "SEC" : "RSS")
					const domain = extractPrimaryDomain(u)
					const lastFetchedAt = hr ? (hr.last_attempt_at || hr.last_success_at || null) : null
					const lastStatus = hr ? Number(hr.last_status || 0) : 0
					const lastError = hr ? (hr.last_error || null) : null
					const errorCount = hr ? Number(hr.error_count || 0) : 0
					insertFeed.run(u, sourceId, domain, lastFetchedAt, lastStatus, lastError, errorCount)
				}
			}
		}
	}
	for (const [url, hr] of healthMap.entries()) {
		if (!url.startsWith("http://") && !url.startsWith("https://")) continue
		if (url.includes("finnhub.io") || url.includes("stocktwits.com/api")) continue
		const sourceId = hr.source || (/sec\.gov/i.test(url) ? "SEC" : "RSS")
		const domain = extractPrimaryDomain(url)
		sqlite.prepare(`
			INSERT OR IGNORE INTO feeds (url, source_id, domain, avg_interval_ms, next_fetch_at, last_fetched_at, last_status, last_error, error_count)
			VALUES (?, ?, ?, 300000, 0, ?, ?, ?, ?)
		`).run(url, sourceId, domain, hr.last_attempt_at || hr.last_success_at || null, Number(hr.last_status || 0), hr.last_error || null, Number(hr.error_count || 0))
	}
}