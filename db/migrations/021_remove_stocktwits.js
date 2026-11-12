export async function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (tables.includes("sources")) {
		sqlite.exec("DELETE FROM sources WHERE LOWER(id) = 'stocktwits';")
	}
	if (tables.includes("feeds")) {
		sqlite.exec("DELETE FROM feeds WHERE LOWER(source_id) = 'stocktwits' OR LOWER(url) LIKE '%stocktwits.com%';")
	}
	if (tables.includes("kv_store")) {
		sqlite.exec("DELETE FROM kv_store WHERE key LIKE 'stocktwits_%';")
	}
	if (tables.includes("topics")) {
		const cols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
		if (cols.includes("sources")) {
			const rows = sqlite.prepare("SELECT id, owner_id, sources FROM topics WHERE sources IS NOT NULL").all()
			const updateStmt = sqlite.prepare("UPDATE topics SET sources = ? WHERE owner_id = ? AND id = ?")
			for (const row of rows) {
				let parsed = null
				try { parsed = JSON.parse(row.sources) } catch { parsed = null }
				if (!Array.isArray(parsed)) continue
				const filtered = parsed.filter(function(s) {
					if (typeof s !== "string") return true
					const norm = s.trim().toLowerCase()
					return norm !== "stocktwits" && !norm.startsWith("stocktwits:") && !norm.includes("stocktwits.com")
				})
				if (filtered.length !== parsed.length) {
					updateStmt.run(JSON.stringify(filtered), row.owner_id, row.id)
				}
			}
		}
	}
	if (tables.includes("articles")) {
		if (tables.includes("logs")) {
			sqlite.exec(`
				DELETE FROM logs
				WHERE article_id IN (
					SELECT id FROM articles WHERE id LIKE 'stocktwits_%' OR LOWER(source) LIKE 'stocktwits%'
				)
				OR (event = 'duplicate' AND reason LIKE '%[StockTwits:%');
			`)
		}
		sqlite.exec("DELETE FROM articles WHERE id LIKE 'stocktwits_%' OR LOWER(source) LIKE 'stocktwits%';")
	}
}
