export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'logs'").all()
	if (!tables.length) return
	sqlite.exec(`
		UPDATE logs
		SET metadata_json = json_remove(
			metadata_json,
			'$.jev.score.legend',
			'$.jev.score.criteria',
			'$.jev.score.instructions',
			'$.jev.score.question',
			'$.jev.match.legend',
			'$.jev.match.criteria',
			'$.jev.match.instructions',
			'$.jev.match.question'
		)
		WHERE metadata_json IS NOT NULL
		  AND metadata_json LIKE '%"jev"%'
		  AND (metadata_json LIKE '%"legend"%' OR metadata_json LIKE '%"criteria"%' OR metadata_json LIKE '%"instructions"%' OR metadata_json LIKE '%"question"%')
		  AND json_valid(metadata_json);
	`)
	const rollupRows = sqlite.prepare(`
		SELECT id, metadata_json
		FROM logs
		WHERE article_id IS NULL
		  AND metadata_json IS NOT NULL
		  AND metadata_json LIKE '%"previous_factor_attribution"%'
		  AND metadata_json LIKE '%"thesis"%'
		  AND json_valid(metadata_json)
	`).all()
	if (rollupRows.length > 0) {
		const updateStmt = sqlite.prepare("UPDATE logs SET metadata_json = ? WHERE id = ?")
		for (const row of rollupRows) {
			const meta = JSON.parse(row.metadata_json)
			const prev = meta?.previous_factor_attribution
			if (!prev || typeof prev !== "object") continue
			let changed = false
			for (const entry of Object.values(prev)) {
				if (entry && typeof entry === "object" && entry.thesis !== undefined) {
					delete entry.thesis
					changed = true
				}
			}
			if (changed) {
				updateStmt.run(JSON.stringify(meta), row.id)
			}
		}
	}
}
