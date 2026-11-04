export async function up ({ sqlite }) {
	const cols = sqlite.prepare("PRAGMA table_info(topic_state)").all().map(function(c) { return c.name })
	if (cols.length === 0) return
	if (!cols.includes("synthesized_at")) {
		sqlite.exec("ALTER TABLE topic_state ADD COLUMN synthesized_at INTEGER;")
	}
	const hasLogs = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'logs'").get()
	if (hasLogs) {
		sqlite.exec(`
			UPDATE topic_state
			SET synthesized_at = coalesce(
				(SELECT MAX(l.created_at) FROM logs l WHERE l.owner_id = topic_state.owner_id AND l.topic_id = topic_state.topic_id AND l.event = 'synthesized'),
				CASE WHEN score_at_last_synthesis IS NOT NULL THEN updated_at ELSE NULL END
			)
			WHERE synthesized_at IS NULL
		`)
	}
}
