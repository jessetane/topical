export async function up ({ sqlite }) {
	sqlite.exec(`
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
	const cols = sqlite.prepare("PRAGMA table_info(source_health)").all().map(function(c) { return c.name })
	if (!cols.includes("last_error_at")) {
		sqlite.exec("ALTER TABLE source_health ADD COLUMN last_error_at INTEGER;")
	}
}
