export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS source_health (
			url TEXT PRIMARY KEY,
			source TEXT NOT NULL,
			last_status INTEGER NOT NULL,
			last_error TEXT,
			error_count INTEGER NOT NULL DEFAULT 0,
			last_success_at INTEGER,
			last_error_at INTEGER,
			last_attempt_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_source_health_status ON source_health(last_status);
		CREATE INDEX IF NOT EXISTS idx_source_health_source ON source_health(source);
	`)
	const cols = db.prepare("PRAGMA table_info(source_health)").all().map(function(c) { return c.name })
	if (!cols.includes("last_error_at")) {
		db.exec("ALTER TABLE source_health ADD COLUMN last_error_at INTEGER;")
	}
}

export function createSourceHealth (db) {
	init(db)
	return {
		recordSuccess: function(url, source = "RSS") { return recordSuccess(db, url, source) },
		recordError: function(url, source = "RSS", status = 0, error = null) { return recordError(db, url, source, status, error) },
		get: function(url) { return get(db, url) },
		list: function(filter = {}) { return list(db, filter) },
		clear: function(url) { return clear(db, url) }
	}
}

export function recordSuccess (db, url, source = "RSS") {
	if (!url) return
	const now = Date.now()
	db.prepare(`
		INSERT INTO source_health (url, source, last_status, last_error, error_count, last_success_at, last_error_at, last_attempt_at)
		VALUES (?, ?, 200, NULL, 0, ?, NULL, ?)
		ON CONFLICT(url) DO UPDATE SET
			source = excluded.source,
			last_status = 200,
			last_error = NULL,
			error_count = 0,
			last_success_at = excluded.last_success_at,
			last_attempt_at = excluded.last_attempt_at
	`).run(url, source, now, now)
}

export function recordError (db, url, source = "RSS", status = 0, error = null) {
	if (!url) return
	const now = Date.now()
	const errStr = error ? String(error) : null
	db.prepare(`
		INSERT INTO source_health (url, source, last_status, last_error, error_count, last_success_at, last_error_at, last_attempt_at)
		VALUES (?, ?, ?, ?, 1, NULL, ?, ?)
		ON CONFLICT(url) DO UPDATE SET
			source = excluded.source,
			last_status = excluded.last_status,
			last_error = excluded.last_error,
			error_count = source_health.error_count + 1,
			last_error_at = excluded.last_error_at,
			last_attempt_at = excluded.last_attempt_at
	`).run(url, source, status, errStr, now, now)
}

export function get (db, url) {
	if (!url) return null
	return db.prepare("SELECT * FROM source_health WHERE url = ?").get(url) || null
}

export function list (db, filter = {}) {
	const conditions = []
	const params = []
	if (filter.source) {
		conditions.push("source = ?")
		params.push(filter.source)
	}
	if (filter.failingOnly) {
		conditions.push("(last_status != 200 OR last_error IS NOT NULL)")
	}
	const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
	const limit = typeof filter.limit === "number" ? `LIMIT ${filter.limit}` : "LIMIT 100"
	return db.prepare(`SELECT * FROM source_health ${where} ORDER BY last_attempt_at DESC ${limit}`).all(...params)
}

export function clear (db, url) {
	if (!url) return
	db.prepare("DELETE FROM source_health WHERE url = ?").run(url)
}
