export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("logs")) return
	const idx = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_logs_topic_event'").get()
	if (idx?.sql && /\bid\s+desc\b/i.test(idx.sql)) return
	sqlite.exec("DROP INDEX IF EXISTS idx_logs_topic_event;")
	sqlite.exec("CREATE INDEX idx_logs_topic_event ON logs(owner_id, topic_id, event, created_at DESC, id DESC);")
}
