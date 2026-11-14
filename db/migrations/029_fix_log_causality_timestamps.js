export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("articles")) return
	const now = Date.now()
	sqlite.prepare(`
		UPDATE articles
		SET published_at = CASE
			WHEN ingested_at IS NOT NULL AND ingested_at > 0 AND ingested_at <= ? THEN ingested_at
			ELSE ?
		END
		WHERE published_at IS NOT NULL AND (
			(ingested_at IS NOT NULL AND ingested_at > 0 AND published_at > ingested_at)
			OR published_at > ?
		)
	`).run(now, now, now)
	if (!tables.includes("logs")) return
	sqlite.exec(`
		UPDATE logs
		SET created_at = (
			SELECT a.ingested_at FROM articles a WHERE a.id = logs.article_id
		)
		WHERE article_id IS NOT NULL
		  AND EXISTS (
			SELECT 1 FROM articles a
			WHERE a.id = logs.article_id
			  AND a.ingested_at IS NOT NULL
			  AND a.ingested_at > 0
			  AND logs.created_at < a.ingested_at
		  )
	`)
	sqlite.prepare("UPDATE logs SET created_at = ? WHERE created_at > ?").run(now, now)
}
