export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("logs")) return
	sqlite.exec("CREATE INDEX IF NOT EXISTS idx_logs_article_topic_event ON logs(article_id, owner_id, topic_id, event);")
}
