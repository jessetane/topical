function compactAttributionObj (attr) {
	if (!attr || typeof attr !== "object") return false
	let changed = false
	for (const entry of Object.values(attr)) {
		if (!entry || typeof entry !== "object") continue
		if (entry.thesis !== undefined) {
			delete entry.thesis
			changed = true
		}
		if (entry.raw_weight !== undefined) {
			delete entry.raw_weight
			changed = true
		}
	}
	return changed
}

export function up ({ sqlite }) {
	const tables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(function (r) { return r.name }))
	if (tables.has("logs")) {
		sqlite.exec(`
			UPDATE logs
			SET reason = NULL
			WHERE event = 'analyzed'
			  AND reason IS NOT NULL
			  AND (
			      article_id IS NULL
			   OR reason LIKE 'Positive catalyst for %: %'
			   OR reason LIKE 'Moderate positive signal for %: %'
			   OR reason LIKE 'Negative catalyst for %: %'
			   OR reason LIKE 'Moderate negative signal for %: %'
			   OR reason LIKE 'Evaluated for %: %'
			  );
		`)
		const logRows = sqlite.prepare(`
			SELECT id, metadata_json
			FROM logs
			WHERE metadata_json IS NOT NULL
			  AND metadata_json LIKE '%"factor_attribution"%'
			  AND (metadata_json LIKE '%"thesis"%' OR metadata_json LIKE '%"raw_weight"%')
			  AND json_valid(metadata_json)
		`).all()
		if (logRows.length > 0) {
			const updateLog = sqlite.prepare("UPDATE logs SET metadata_json = ? WHERE id = ?")
			for (const row of logRows) {
				const meta = JSON.parse(row.metadata_json)
				let changed = false
				if (compactAttributionObj(meta?.factor_attribution)) changed = true
				if (compactAttributionObj(meta?.previous_factor_attribution)) changed = true
				if (changed) updateLog.run(JSON.stringify(meta), row.id)
			}
		}
	}
	if (tables.has("topic_state")) {
		sqlite.exec(`
			UPDATE topic_state
			SET thesis = ''
			WHERE synthesized_at IS NULL
			  AND (
			      thesis = 'Awaiting sufficient signal data to synthesize thesis.'
			   OR thesis LIKE 'Composite rolled up score: %'
			   OR thesis LIKE 'Composite score: %'
			   OR thesis LIKE 'Sentiment score: %'
			  );
		`)
		const stateRows = sqlite.prepare(`
			SELECT owner_id, topic_id, factor_attribution
			FROM topic_state
			WHERE factor_attribution IS NOT NULL
			  AND (factor_attribution LIKE '%"thesis"%' OR factor_attribution LIKE '%"raw_weight"%')
			  AND json_valid(factor_attribution)
		`).all()
		if (stateRows.length > 0) {
			const updateState = sqlite.prepare("UPDATE topic_state SET factor_attribution = ? WHERE owner_id = ? AND topic_id = ?")
			for (const row of stateRows) {
				const attr = JSON.parse(row.factor_attribution)
				if (compactAttributionObj(attr)) {
					updateState.run(JSON.stringify(attr), row.owner_id, row.topic_id)
				}
			}
		}
	}
}
