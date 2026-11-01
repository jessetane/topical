import { isScoredTopic } from "../../topic.js"

export async function up ({ sqlite, db }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("topics")) return

	const allTopics = sqlite.prepare("SELECT * FROM topics").all()
	const nonScoredTopics = []
	for (const t of allTopics) {
		let analysis = null
		if (t.analysis) {
			try { analysis = typeof t.analysis === "string" ? JSON.parse(t.analysis) : t.analysis } catch (e) {}
		}
		let dependencies = null
		if (t.dependencies) {
			try { dependencies = typeof t.dependencies === "string" ? JSON.parse(t.dependencies) : t.dependencies } catch (e) {}
		}
		let tickers = []
		if (t.tickers) {
			try { tickers = typeof t.tickers === "string" ? JSON.parse(t.tickers) : t.tickers } catch (e) {}
		}
		const topicObj = {
			id: t.id,
			owner_id: t.owner_id || "",
			is_template: Boolean(t.is_template),
			extends: t.extends || null,
			meta: t.meta ? (typeof t.meta === "string" ? JSON.parse(t.meta) : t.meta) : { tickers: Array.isArray(tickers) ? tickers : [] },
			dependencies: dependencies || {},
			match: t.match || (analysis && analysis.match) || null,
			score: t.score || (analysis && (analysis.score || analysis.score_delta)) || null,
			score_formula: t.score_formula || (analysis && analysis.score_formula) || null,
			extract: t.extract ? (typeof t.extract === "string" ? JSON.parse(t.extract) : t.extract) : (analysis && analysis.extract) || null
		}
		if (!isScoredTopic(topicObj, db)) {
			nonScoredTopics.push({ id: t.id, owner_id: t.owner_id || "" })
		}
	}

	if (tables.includes("logs")) {
		const updateLog = sqlite.prepare("UPDATE logs SET old_score = 0.0, new_score = 0.0, score_delta = 0.0 WHERE topic_id = ? AND owner_id = ? AND (old_score != 0.0 OR new_score != 0.0 OR score_delta != 0.0)")
		for (const t of nonScoredTopics) {
			updateLog.run(t.id, t.owner_id)
		}
	}

	if (tables.includes("topic_state")) {
		const updateState = sqlite.prepare("UPDATE topic_state SET score = 0.0, score_at_last_shift = 0.0, score_at_last_synthesis = NULL WHERE topic_id = ? AND owner_id = ? AND (score != 0.0 OR score_at_last_shift != 0.0 OR score_at_last_synthesis IS NOT NULL)")
		for (const t of nonScoredTopics) {
			updateState.run(t.id, t.owner_id)
		}
	}
}
