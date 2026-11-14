import { deriveRegimeMetricsFromAttribution } from "../../composite.js"

export function up ({ sqlite }) {
	const rows = sqlite.prepare(`
		SELECT id, new_score, metadata_json
		FROM logs
		WHERE event = 'analyzed'
		  AND article_id IS NULL
		  AND metadata_json IS NOT NULL
	`).all()
	if (!rows.length) return
	const updateStmt = sqlite.prepare("UPDATE logs SET metadata_json = ? WHERE id = ?")
	for (const row of rows) {
		let meta
		try {
			meta = JSON.parse(row.metadata_json)
		} catch {
			continue
		}
		if (!meta || typeof meta !== "object") continue
		if (!meta.factor_attribution || typeof meta.factor_attribution !== "object") continue
		if (meta.gross_score !== undefined && meta.conflict !== undefined && meta.dispersion !== undefined) continue
		const metrics = deriveRegimeMetricsFromAttribution(meta.factor_attribution, row.new_score)
		if (!metrics) continue
		meta.gross_score = metrics.gross_score
		meta.conflict = metrics.conflict
		meta.dispersion = metrics.dispersion
		updateStmt.run(JSON.stringify(meta), row.id)
	}
}
