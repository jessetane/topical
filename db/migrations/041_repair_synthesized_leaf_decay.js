import { isCompositeTopic, MAX_HALF_LIFE_MS } from "../../topic.js"
import { hydrateCompositeMath } from "../../composite.js"

export function up ({ sqlite, db }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (tables.includes("kv_store")) {
		sqlite.exec("DELETE FROM kv_store WHERE key = 'sec_ticker_cik_map';")
	}
	if (!tables.includes("topic_state") || !tables.includes("topics")) return
	const rows = sqlite.prepare(`
		SELECT ts.owner_id, ts.topic_id, ts.score, ts.confidence, ts.score_at_last_shift, ts.synthesized_at, ts.updated_at, t.dependencies, t.is_template
		FROM topic_state ts
		JOIN topics t ON t.owner_id = ts.owner_id AND t.id = ts.topic_id
		WHERE ts.synthesized_at IS NOT NULL
		  AND ts.score_at_last_shift IS NOT NULL
		  AND ABS(ts.score - ts.score_at_last_shift) > 0.0001
	`).all()
	const updateLeafStmt = sqlite.prepare("UPDATE topic_state SET score = ?, confidence = ? WHERE owner_id = ? AND topic_id = ?")
	let repaired = 0
	for (const row of rows) {
		if (row.is_template || isCompositeTopic(row)) continue
		let nextConf = Number(row.confidence || 0)
		const elapsed = Number(row.synthesized_at || 0) - Number(row.updated_at || 0)
		if (nextConf > 0 && elapsed > 0) {
			const factor = Math.pow(0.5, elapsed / MAX_HALF_LIFE_MS)
			if (factor > 0) {
				nextConf = Math.min(1.0, Math.round((nextConf / factor) * 10000) / 10000)
			}
		}
		updateLeafStmt.run(Number(row.score_at_last_shift), nextConf, row.owner_id, row.topic_id)
		repaired++
	}
	if (repaired > 0 && db && typeof db.topics?.list === "function" && typeof db.topicState?.get === "function") {
		for (const topic of db.topics.list({ is_template: false })) {
			if (!isCompositeTopic(topic)) continue
			if (db.topicState.get(topic.id, topic.owner_id, { raw: true })) {
				hydrateCompositeMath(db, topic)
			}
		}
	}
}
