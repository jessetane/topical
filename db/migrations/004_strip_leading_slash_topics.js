export async function up ({ sqlite }) {
	sqlite.exec(`
		DELETE FROM topics
		WHERE id GLOB '/*'
		  AND EXISTS (
			SELECT 1 FROM topics t2
			WHERE t2.owner_id = topics.owner_id AND t2.id = substr(topics.id, 2)
		  );
		UPDATE topics
		SET id = substr(id, 2)
		WHERE id GLOB '/*';

		INSERT INTO theses (topic_id, owner_id, score, confidence, score_at_last_synthesis, score_at_last_shift, thesis_summary, top_drivers, factor_attribution, last_article_id, updated_at)
		SELECT substr(topic_id, 2), owner_id, score, confidence, score_at_last_synthesis, score_at_last_shift, thesis_summary, top_drivers, factor_attribution, last_article_id, updated_at
		FROM theses
		WHERE topic_id GLOB '/*'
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

		DELETE FROM theses WHERE topic_id GLOB '/*';

		UPDATE shift_events
		SET topic_id = substr(topic_id, 2)
		WHERE topic_id GLOB '/*';

		UPDATE evaluation_logs
		SET topic_id = substr(topic_id, 2)
		WHERE topic_id GLOB '/*';

		DELETE FROM routing_logs
		WHERE topic_id GLOB '/*'
		  AND EXISTS (
			SELECT 1 FROM routing_logs r2
			WHERE r2.owner_id = routing_logs.owner_id
			  AND r2.article_id = routing_logs.article_id
			  AND r2.topic_id = substr(routing_logs.topic_id, 2)
		  );
		UPDATE routing_logs
		SET topic_id = substr(topic_id, 2)
		WHERE topic_id GLOB '/*';
	`)

	try {
		const watchlistsRows = sqlite.prepare("SELECT id, topics FROM watchlists").all()
		for (const row of watchlistsRows) {
			const topicsArr = JSON.parse(row.topics || "[]")
			let changed = false
			const cleanTopics = topicsArr.map(function(t) {
				if (typeof t === "string") {
					if (t.startsWith("/")) {
						changed = true
						return t.replace(/^\/+/, "")
					}
					return t
				}
				if (typeof t === "object" && t && t.topic) {
					if (String(t.topic).startsWith("/")) {
						changed = true
						return {
							...t,
							topic: String(t.topic).replace(/^\/+/, "")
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
