export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS kv_store (
			key TEXT PRIMARY KEY,
			value TEXT,
			updated_at INTEGER
		);
	`)
}

export function createKV (db) {
	init(db)
	return {
		get: function(key, defaultValue) { return get(db, key, defaultValue) },
		set: function(key, value) { return set(db, key, value) }
	}
}

export function get (db, key, defaultValue = null) {
	const row = db.prepare("SELECT value FROM kv_store WHERE key = ?").get(key)
	if (row) {
		try { return JSON.parse(row.value) } catch (e) { return row.value }
	}
	return defaultValue
}

export function set (db, key, value) {
	const strValue = typeof value === "object" ? JSON.stringify(value) : String(value)
	db.prepare(`
		INSERT INTO kv_store (key, value, updated_at)
		VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`).run(key, strValue, Date.now())
}
