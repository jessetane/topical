import { parseTopicId, toQualifiedTopicId } from "../../topic.js"

export async function up ({ sqlite }) {
	const cols = sqlite.prepare("PRAGMA table_info(watchlists)").all().map(function(c) { return c.name })
	if (cols.length === 0) return
	if (!cols.includes("topic_state")) {
		sqlite.exec("ALTER TABLE watchlists ADD COLUMN topic_state TEXT NOT NULL DEFAULT '{}';")
	}
	const hasTopicState = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'topic_state'").get()
	if (!hasTopicState) return
	const rows = sqlite.prepare("SELECT id, user_id, topics, topic_state, updated_at FROM watchlists").all()
	const getStateStmt = sqlite.prepare("SELECT score, updated_at FROM topic_state WHERE owner_id = ? AND topic_id = ?")
	const updateStmt = sqlite.prepare("UPDATE watchlists SET topic_state = ? WHERE id = ?")
	for (const row of rows) {
		let topics = []
		try { topics = JSON.parse(row.topics || "[]") } catch (e) { topics = [] }
		if (!Array.isArray(topics) || topics.length === 0) continue
		let stateMap = {}
		try {
			const parsed = JSON.parse(row.topic_state || "{}")
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stateMap = parsed
		} catch (e) {
			stateMap = {}
		}
		let changed = false
		for (const item of topics) {
			const rawTopic = typeof item === "object" && item !== null ? item.topic : item
			if (!rawTopic || typeof rawTopic !== "string" || rawTopic === "*") continue
			const parsedTopic = parseTopicId(rawTopic)
			let qualifiedTopic = toQualifiedTopicId(parsedTopic)
			let st = getStateStmt.get(parsedTopic.owner_id, parsedTopic.id)
			if (!st && !parsedTopic.owner_id && row.user_id) {
				st = getStateStmt.get(row.user_id, parsedTopic.id)
				if (st) {
					qualifiedTopic = toQualifiedTopicId({ id: parsedTopic.id, owner_id: row.user_id })
				}
			}
			if (stateMap[qualifiedTopic] !== undefined) continue
			if (st && st.score !== null && st.score !== undefined) {
				stateMap[qualifiedTopic] = {
					score: Number(st.score),
					at: Number(st.updated_at || row.updated_at || Date.now())
				}
				changed = true
			}
		}
		if (changed) {
			updateStmt.run(JSON.stringify(stateMap), row.id)
		}
	}
}
