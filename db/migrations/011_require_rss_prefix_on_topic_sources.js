export async function up ({ sqlite }) {
	const rows = sqlite.prepare("SELECT id, owner_id, sources_json FROM topics WHERE sources_json IS NOT NULL").all()
	const updateStmt = sqlite.prepare("UPDATE topics SET sources_json = ? WHERE id = ? AND owner_id = ?")
	for (const row of rows) {
		if (!row.sources_json) continue
		try {
			const sources = JSON.parse(row.sources_json)
			if (!Array.isArray(sources)) continue
			let changed = false
			const migrated = sources.map(function(src) {
				if (typeof src === "string") {
					const trimmed = src.trim()
					if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
						changed = true
						return `rss:${trimmed}`
					}
				}
				return src
			})
			if (changed) {
				updateStmt.run(JSON.stringify(migrated), row.id, row.owner_id)
			}
		} catch (err) {
			console.error(`[Migration 011] Failed to migrate sources for topic ${row.owner_id}/${row.id}:`, err.message)
		}
	}
}
