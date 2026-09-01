export async function up ({ sqlite }) {
	sqlite.exec(`
		INSERT INTO theses (topic_id, owner_id, score, confidence, score_at_last_synthesis, score_at_last_shift, thesis_summary, top_drivers, factor_attribution, last_article_id, updated_at)
		SELECT topic_id, '', score, confidence, score_at_last_synthesis, score_at_last_shift, thesis_summary, top_drivers, factor_attribution, last_article_id, updated_at
		FROM theses
		WHERE owner_id != '' AND NOT (owner_id GLOB '*[^0-9]*')
		ON CONFLICT(owner_id, topic_id) DO UPDATE SET
			score = excluded.score,
			confidence = excluded.confidence,
			score_at_last_synthesis = coalesce(excluded.score_at_last_synthesis, theses.score_at_last_synthesis),
			score_at_last_shift = coalesce(excluded.score_at_last_shift, theses.score_at_last_shift),
			thesis_summary = coalesce(excluded.thesis_summary, theses.thesis_summary),
			top_drivers = coalesce(excluded.top_drivers, theses.top_drivers),
			factor_attribution = coalesce(excluded.factor_attribution, theses.factor_attribution),
			last_article_id = coalesce(excluded.last_article_id, theses.last_article_id),
			updated_at = max(theses.updated_at, excluded.updated_at);

		DELETE FROM theses WHERE owner_id != '' AND NOT (owner_id GLOB '*[^0-9]*');

		UPDATE shift_events SET owner_id = '' WHERE owner_id != '' AND NOT (owner_id GLOB '*[^0-9]*');
		UPDATE evaluation_logs SET owner_id = '' WHERE owner_id != '' AND NOT (owner_id GLOB '*[^0-9]*');

		DELETE FROM routing_logs 
		WHERE owner_id != '' AND NOT (owner_id GLOB '*[^0-9]*')
		  AND EXISTS (
			SELECT 1 FROM routing_logs r2 
			WHERE r2.owner_id = '' 
			  AND r2.topic_id = routing_logs.topic_id 
			  AND r2.article_id = routing_logs.article_id
		  );
		UPDATE routing_logs SET owner_id = '' WHERE owner_id != '' AND NOT (owner_id GLOB '*[^0-9]*');
	`)

	try {
		const watchlistsRows = sqlite.prepare("SELECT id, topics FROM watchlists").all()
		for (const row of watchlistsRows) {
			const topicsArr = JSON.parse(row.topics || "[]")
			let changed = false
			const cleanTopics = topicsArr.map(function(t) {
				if (typeof t === "string") {
					const match = t.match(/^(\d+)\/(.*)$/)
					if (match) {
						changed = true
						return match[2]
					}
					return t
				}
				if (typeof t === "object" && t && t.topic) {
					const match = String(t.topic).match(/^(\d+)\/(.*)$/)
					if (match || (t.owner_id && !/[^0-9]/.test(t.owner_id))) {
						changed = true
						return {
							...t,
							topic: match ? match[2] : t.topic,
							owner_id: ""
						}
					}
				}
				return t
			})
			if (changed) {
				sqlite.prepare("UPDATE watchlists SET topics = ? WHERE id = ?").run(JSON.stringify(cleanTopics), row.id)
			}
		}
	} catch (err) {}
}
