export async function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(r) { return r.name })
	if (tables.includes("topics")) {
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
		`)
	}
	if (tables.includes("theses")) {
		sqlite.exec(`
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
		`)
	}
	if (tables.includes("topic_state")) {
		const cols = sqlite.prepare("PRAGMA table_info(topic_state)").all().map(function(c) { return c.name })
		const thesisCol = cols.includes("thesis") ? "thesis" : "thesis_summary"
		sqlite.exec(`
			INSERT INTO topic_state (topic_id, owner_id, score, confidence, score_at_last_synthesis, score_at_last_shift, ${thesisCol}, top_drivers, factor_attribution, last_article_id, updated_at)
			SELECT substr(topic_id, 2), owner_id, score, confidence, score_at_last_synthesis, score_at_last_shift, ${thesisCol}, top_drivers, factor_attribution, last_article_id, updated_at
			FROM topic_state
			WHERE topic_id GLOB '/*'
			ON CONFLICT(owner_id, topic_id) DO UPDATE SET
				score = excluded.score,
				confidence = excluded.confidence,
				score_at_last_synthesis = coalesce(excluded.score_at_last_synthesis, topic_state.score_at_last_synthesis),
				score_at_last_shift = coalesce(excluded.score_at_last_shift, topic_state.score_at_last_shift),
				${thesisCol} = coalesce(excluded.${thesisCol}, topic_state.${thesisCol}),
				top_drivers = coalesce(excluded.top_drivers, topic_state.top_drivers),
				factor_attribution = coalesce(excluded.factor_attribution, topic_state.factor_attribution),
				last_article_id = coalesce(excluded.last_article_id, topic_state.last_article_id),
				updated_at = max(topic_state.updated_at, excluded.updated_at);

			DELETE FROM topic_state WHERE topic_id GLOB '/*';
		`)
	}
	if (tables.includes("logs")) {
		sqlite.exec("UPDATE logs SET topic_id = substr(topic_id, 2) WHERE topic_id GLOB '/*';")
	}
	if (tables.includes("shift_events")) {
		sqlite.exec("UPDATE shift_events SET topic_id = substr(topic_id, 2) WHERE topic_id GLOB '/*';")
	}
	if (tables.includes("evaluation_logs")) {
		sqlite.exec("UPDATE evaluation_logs SET topic_id = substr(topic_id, 2) WHERE topic_id GLOB '/*';")
	}
	if (tables.includes("routing_logs")) {
		sqlite.exec(`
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
	}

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
