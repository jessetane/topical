import { extractDomainDescriptors } from "../resolver.js"

export const MIN_INTERVAL_MS = 60000
export const CONDITIONAL_PLATFORM_MAX_INTERVAL_MS = 120000
export const PLATFORM_MAX_INTERVAL_MS = 300000
export const DEFAULT_MAX_INTERVAL_MS = 900000
export const ERROR_MAX_BACKOFF_MS = 3600000
export const DEFAULT_INTERVAL_MS = 300000

export function parseCacheControlMaxAgeMs (headerValue) {
	if (!headerValue || typeof headerValue !== "string") return 0
	const parts = headerValue.toLowerCase().split(",")
	let maxAgeSec = 0
	for (const rawPart of parts) {
		const part = rawPart.trim()
		if (part === "no-cache" || part === "no-store" || part === "must-revalidate") {
			return 0
		}
		if (part.startsWith("max-age=")) {
			const val = parseInt(part.slice(8).trim(), 10)
			if (Number.isFinite(val) && val > 0) maxAgeSec = val
		}
	}
	return maxAgeSec * 1000
}

export function resolveMaxIntervalMs (entry = {}) {
	if (entry && typeof entry === "object") {
		const isPlatform = Boolean(entry.isPlatform ?? entry.is_platform)
		const allowPlatformInterval = Boolean(entry.allowPlatformInterval ?? entry.allow_platform_interval)
		const rawMax = entry.maxIntervalMs ?? entry.max_interval_ms
		if (isPlatform || allowPlatformInterval) {
			if (rawMax !== undefined && rawMax !== null && Number.isFinite(Number(rawMax)) && Number(rawMax) > 0) {
				return Math.max(MIN_INTERVAL_MS, Math.round(Number(rawMax)))
			}
			if (isPlatform) {
				return PLATFORM_MAX_INTERVAL_MS
			}
		} else if (rawMax !== undefined && rawMax !== null && Number.isFinite(Number(rawMax)) && Number(rawMax) > 0) {
			const num = Math.round(Number(rawMax))
			if (entry.ownerId !== undefined || entry.owner_id !== undefined) {
				return Math.max(DEFAULT_MAX_INTERVAL_MS, num)
			}
			return Math.max(MIN_INTERVAL_MS, num)
		}
	}
	return DEFAULT_MAX_INTERVAL_MS
}

export function extractPrimaryDomain (url) {
	if (!url || typeof url !== "string") return ""
	const descs = extractDomainDescriptors(url)
	return descs.length > 0 ? descs[0] : ""
}

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS feeds (
			url TEXT PRIMARY KEY,
			source_id TEXT NOT NULL DEFAULT 'RSS',
			domain TEXT NOT NULL DEFAULT '',
			etag TEXT,
			last_modified TEXT,
			avg_interval_ms INTEGER NOT NULL DEFAULT 300000,
			max_interval_ms INTEGER NOT NULL DEFAULT 900000,
			next_fetch_at INTEGER NOT NULL DEFAULT 0,
			last_fetched_at INTEGER,
			watermark_at INTEGER,
			last_status INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			error_count INTEGER NOT NULL DEFAULT 0
		);
		CREATE INDEX IF NOT EXISTS idx_feeds_next_fetch ON feeds(next_fetch_at ASC);
		CREATE INDEX IF NOT EXISTS idx_feeds_domain ON feeds(domain);
	`)
	const cols = db.prepare("PRAGMA table_info(feeds)").all().map(function(c) { return c.name })
	if (!cols.includes("max_interval_ms")) {
		db.exec("ALTER TABLE feeds ADD COLUMN max_interval_ms INTEGER NOT NULL DEFAULT 900000;")
	}
	if (!cols.includes("watermark_at")) {
		db.exec("ALTER TABLE feeds ADD COLUMN watermark_at INTEGER;")
	}
}

export function createFeeds (db) {
	init(db)
	return {
		upsert: function(feed) { return upsert(db, feed) },
		syncUrls: function(urls, sourceId) { return syncUrls(db, urls, sourceId) },
		pruneOrphans: function(activeUrls, sourceIds) { return pruneOrphans(db, activeUrls, sourceIds) },
		getDue: function(now, limit) { return getDue(db, now, limit) },
		recordFetchResult: function(url, result) { return recordFetchResult(db, url, result) },
		get: function(url) { return get(db, url) },
		list: function(filter) { return list(db, filter) },
		clear: function(url) { return clear(db, url) }
	}
}

export function upsert (db, feed) {
	if (!feed || !feed.url) return null
	const url = String(feed.url).trim()
	const sourceId = feed.source_id || (/sec\.gov/i.test(url) ? "SEC" : "RSS")
	const domain = feed.domain || extractPrimaryDomain(url)
	const existing = get(db, url)
	const maxIntervalMs = (feed.max_interval_ms !== undefined || feed.maxIntervalMs !== undefined)
		? resolveMaxIntervalMs(feed)
		: (existing && Number(existing.max_interval_ms) > 0 ? Number(existing.max_interval_ms) : DEFAULT_MAX_INTERVAL_MS)
	const rawAvg = feed.avg_interval_ms !== undefined ? Number(feed.avg_interval_ms) : Math.min(DEFAULT_INTERVAL_MS, maxIntervalMs)
	const avgIntervalMs = Math.min(rawAvg, maxIntervalMs)
	const nextFetchAt = feed.next_fetch_at !== undefined ? Number(feed.next_fetch_at) : 0
	const lastFetchedAt = feed.last_fetched_at !== undefined ? feed.last_fetched_at : null
	const watermarkAt = feed.watermark_at !== undefined ? feed.watermark_at : null
	const lastStatus = feed.last_status !== undefined ? Number(feed.last_status) : 0
	const lastError = feed.last_error !== undefined ? feed.last_error : null
	const errorCount = feed.error_count !== undefined ? Number(feed.error_count) : 0
	db.prepare(`
		INSERT INTO feeds (url, source_id, domain, etag, last_modified, avg_interval_ms, max_interval_ms, next_fetch_at, last_fetched_at, watermark_at, last_status, last_error, error_count)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(url) DO UPDATE SET
			source_id = coalesce(excluded.source_id, feeds.source_id),
			domain = coalesce(NULLIF(excluded.domain, ''), feeds.domain),
			etag = coalesce(excluded.etag, feeds.etag),
			last_modified = coalesce(excluded.last_modified, feeds.last_modified),
			avg_interval_ms = MIN(coalesce(excluded.avg_interval_ms, feeds.avg_interval_ms), excluded.max_interval_ms),
			max_interval_ms = excluded.max_interval_ms,
			next_fetch_at = coalesce(excluded.next_fetch_at, feeds.next_fetch_at),
			last_fetched_at = coalesce(excluded.last_fetched_at, feeds.last_fetched_at),
			watermark_at = coalesce(feeds.watermark_at, excluded.watermark_at),
			last_status = CASE WHEN excluded.last_status != 0 THEN excluded.last_status ELSE feeds.last_status END,
			last_error = coalesce(excluded.last_error, feeds.last_error),
			error_count = CASE WHEN excluded.error_count != 0 THEN excluded.error_count ELSE feeds.error_count END
	`).run(
		url,
		sourceId,
		domain,
		feed.etag || null,
		feed.last_modified || null,
		avgIntervalMs,
		maxIntervalMs,
		nextFetchAt,
		lastFetchedAt,
		watermarkAt,
		lastStatus,
		lastError,
		errorCount
	)
	return get(db, url)
}

export function syncUrls (db, urls = [], defaultSourceId = "RSS") {
	if (!Array.isArray(urls) || urls.length === 0) return 0
	const now = Date.now()
	const insertStmt = db.prepare(`
		INSERT INTO feeds (url, source_id, domain, avg_interval_ms, max_interval_ms, next_fetch_at)
		VALUES (?, ?, ?, ?, ?, 0)
		ON CONFLICT(url) DO UPDATE SET
			max_interval_ms = excluded.max_interval_ms,
			avg_interval_ms = MIN(feeds.avg_interval_ms, excluded.max_interval_ms),
			next_fetch_at = CASE
				WHEN feeds.error_count = 0 AND feeds.last_fetched_at IS NOT NULL
				THEN MIN(feeds.next_fetch_at, feeds.last_fetched_at + excluded.max_interval_ms)
				WHEN feeds.error_count = 0 AND feeds.next_fetch_at > ? + excluded.max_interval_ms
				THEN ? + excluded.max_interval_ms
				ELSE feeds.next_fetch_at
			END
	`)
	const existsStmt = db.prepare("SELECT 1 FROM feeds WHERE url = ?")
	const deduped = new Map()
	for (const rawItem of urls) {
		if (!rawItem) continue
		const rawUrl = typeof rawItem === "string" ? rawItem : rawItem.url
		if (!rawUrl || typeof rawUrl !== "string") continue
		const url = rawUrl.trim()
		if (!url.startsWith("http://") && !url.startsWith("https://")) continue
		const maxMs = resolveMaxIntervalMs(typeof rawItem === "object" ? rawItem : {})
		const prev = deduped.get(url)
		if (prev === undefined || maxMs < prev) {
			deduped.set(url, maxMs)
		}
	}
	let inserted = 0
	db.exec("BEGIN")
	try {
		for (const [url, maxIntervalMs] of deduped.entries()) {
			const existed = Boolean(existsStmt.get(url))
			const sourceId = /sec\.gov/i.test(url) ? "SEC" : defaultSourceId
			const domain = extractPrimaryDomain(url)
			const initialAvg = Math.min(DEFAULT_INTERVAL_MS, maxIntervalMs)
			insertStmt.run(url, sourceId, domain, initialAvg, maxIntervalMs, now, now)
			if (!existed) inserted++
		}
		db.exec("COMMIT")
	} catch (err) {
		db.exec("ROLLBACK")
		throw err
	}
	return inserted
}

export function getDue (db, now = Date.now(), limit = 200) {
	return db.prepare(`
		SELECT * FROM feeds
		WHERE next_fetch_at <= ?
		ORDER BY next_fetch_at ASC
		LIMIT ?
	`).all(now, limit)
}

export function recordFetchResult (db, url, result = {}) {
	if (!url) return null
	const now = result.now || Date.now()
	const existing = get(db, url)
	const sourceId = result.source_id || existing?.source_id || (/sec\.gov/i.test(url) ? "SEC" : "RSS")
	const domain = existing?.domain || extractPrimaryDomain(url)
	const status = result.status !== undefined ? Number(result.status) : 200
	const isError = Boolean(result.error) || (status !== 200 && status !== 304)
	const maxIntervalMs = result.max_interval_ms !== undefined || result.maxIntervalMs !== undefined
		? resolveMaxIntervalMs(result)
		: (existing && Number(existing.max_interval_ms) > 0 ? Number(existing.max_interval_ms) : DEFAULT_MAX_INTERVAL_MS)
	const etag = result.etag !== undefined ? (result.etag || existing?.etag || null) : (existing?.etag || null)
	const lastModified = result.last_modified !== undefined ? (result.last_modified || existing?.last_modified || null) : (existing?.last_modified || null)
	const hasValidators = Boolean(etag || lastModified || status === 304)
	const effectiveMaxMs = (hasValidators && maxIntervalMs === PLATFORM_MAX_INTERVAL_MS)
		? CONDITIONAL_PLATFORM_MAX_INTERVAL_MS
		: maxIntervalMs
	const currentAvg = existing ? Math.min(effectiveMaxMs, Number(existing.avg_interval_ms || DEFAULT_INTERVAL_MS)) : Math.min(DEFAULT_INTERVAL_MS, effectiveMaxMs)
	let nextAvg = currentAvg
	let nextFetchAt = now + currentAvg
	let errorCount = existing ? Number(existing.error_count || 0) : 0
	let lastError = null
	if (isError) {
		errorCount += 1
		lastError = result.error ? String(result.error) : `HTTP ${status}`
		const backoff = Math.min(ERROR_MAX_BACKOFF_MS, currentAvg * Math.pow(2, Math.min(errorCount, 5)))
		nextFetchAt = now + backoff
	} else {
		errorCount = 0
		lastError = null
		const newItems = Number(result.newItems ?? result.new_items ?? 0)
		if (status === 304 || newItems === 0) {
			nextAvg = Math.min(effectiveMaxMs, Math.round(currentAvg * 1.25))
		} else {
			nextAvg = Math.min(effectiveMaxMs, Math.max(MIN_INTERVAL_MS, Math.round(currentAvg * 0.75)))
		}
		const rawCc = result.cache_control ?? result.cacheControl ?? null
		if (rawCc && !hasValidators) {
			const ccFloorMs = Math.min(maxIntervalMs, Math.max(MIN_INTERVAL_MS, parseCacheControlMaxAgeMs(rawCc)))
			if (ccFloorMs > nextAvg) nextAvg = ccFloorMs
		}
		nextFetchAt = now + nextAvg
	}
	const watermarkAt = result.watermark_at !== undefined ? result.watermark_at : (existing?.watermark_at ?? null)
	db.prepare(`
		INSERT INTO feeds (url, source_id, domain, etag, last_modified, avg_interval_ms, max_interval_ms, next_fetch_at, last_fetched_at, watermark_at, last_status, last_error, error_count)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(url) DO UPDATE SET
			source_id = excluded.source_id,
			domain = excluded.domain,
			etag = excluded.etag,
			last_modified = excluded.last_modified,
			avg_interval_ms = excluded.avg_interval_ms,
			max_interval_ms = excluded.max_interval_ms,
			next_fetch_at = excluded.next_fetch_at,
			last_fetched_at = excluded.last_fetched_at,
			watermark_at = coalesce(feeds.watermark_at, excluded.watermark_at),
			last_status = excluded.last_status,
			last_error = excluded.last_error,
			error_count = excluded.error_count
	`).run(
		url,
		sourceId,
		domain,
		etag,
		lastModified,
		nextAvg,
		maxIntervalMs,
		now + (nextFetchAt - now),
		now,
		watermarkAt,
		status,
		lastError,
		errorCount
	)
	return get(db, url)
}

export function get (db, url) {
	if (!url) return null
	return db.prepare("SELECT * FROM feeds WHERE url = ?").get(String(url).trim()) || null
}

export function list (db, filter = {}) {
	const conditions = []
	const params = []
	if (filter.source_id || filter.source) {
		conditions.push("source_id = ?")
		params.push(filter.source_id || filter.source)
	}
	if (filter.domain) {
		conditions.push("domain = ?")
		params.push(filter.domain)
	}
	if (filter.dueBefore !== undefined) {
		conditions.push("next_fetch_at <= ?")
		params.push(Number(filter.dueBefore))
	}
	if (filter.failingOnly) {
		conditions.push("(error_count > 0 OR last_error IS NOT NULL)")
	}
	const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
	const limit = typeof filter.limit === "number" ? `LIMIT ${filter.limit}` : "LIMIT 500"
	return db.prepare(`SELECT * FROM feeds ${where} ORDER BY next_fetch_at ASC ${limit}`).all(...params)
}

export function clear (db, url) {
	if (!url) return
	db.prepare("DELETE FROM feeds WHERE url = ?").run(String(url).trim())
}

export function pruneOrphans (db, activeUrls = [], sourceIds = ["RSS", "SEC"]) {
	if (!Array.isArray(sourceIds) || sourceIds.length === 0) return 0
	const keepSet = new Set()
	for (const u of (Array.isArray(activeUrls) ? activeUrls : [])) {
		if (typeof u === "string" && u.trim()) keepSet.add(u.trim())
	}
	const srcPlaceholders = sourceIds.map(function() { return "?" }).join(", ")
	const rows = db.prepare(`SELECT url FROM feeds WHERE source_id IN (${srcPlaceholders})`).all(...sourceIds)
	const delStmt = db.prepare("DELETE FROM feeds WHERE url = ?")
	let removed = 0
	db.exec("BEGIN")
	try {
		for (const row of rows) {
			if (!keepSet.has(row.url)) {
				delStmt.run(row.url)
				removed++
			}
		}
		db.exec("COMMIT")
	} catch (err) {
		db.exec("ROLLBACK")
		throw err
	}
	return removed
}
