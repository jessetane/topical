export async function up ({ sqlite, db }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("topics")) return
	const topicCols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (!topicCols.includes("analysis")) return

	const rows = sqlite.prepare("SELECT id, owner_id, analysis FROM topics WHERE analysis IS NOT NULL").all()
	const updateTopic = sqlite.prepare("UPDATE topics SET analysis = ? WHERE id = ? AND owner_id = ?")

	for (const r of rows) {
		let analysis = null
		try {
			analysis = typeof r.analysis === "string" ? JSON.parse(r.analysis) : r.analysis
		} catch (e) {
			continue
		}
		if (!analysis || typeof analysis !== "object") continue

		let modified = false

		// 1. If score_delta contains legacy signal criteria (e.g. "SIGNAL = YES/NO"), migrate to match and clean score_delta
		if (typeof analysis.score_delta === "string" && /SIGNAL\s*=\s*(YES|NO)/i.test(analysis.score_delta)) {
			const signalText = analysis.score_delta
			if (!analysis.match) {
				analysis.match = signalText
			}
			delete analysis.score_delta
			if (analysis.scoring === undefined) {
				analysis.scoring = false
			}
			modified = true
		}

		// 2. If rules exists inside analysis, clean it up into match or score_delta
		if (analysis.rules) {
			if (/SIGNAL\s*=\s*(YES|NO)/i.test(analysis.rules) || analysis.scoring === false) {
				if (!analysis.match) analysis.match = analysis.rules
			} else {
				if (!analysis.score_delta) analysis.score_delta = analysis.rules
			}
			delete analysis.rules
			modified = true
		}

		if (modified) {
			updateTopic.run(JSON.stringify(analysis), r.id, r.owner_id || "")
		}
	}
}
