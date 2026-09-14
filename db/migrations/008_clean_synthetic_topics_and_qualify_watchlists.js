export async function up ({ sqlite }) {
	const topicCols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (topicCols.includes("type")) {
		// 1. Delete global dummy topics that shadow a user-owned topic with the same id
		sqlite.exec(`
			DELETE FROM topics 
			WHERE owner_id = '' 
			  AND type = 'EQUITY'
			  AND EXISTS (SELECT 1 FROM topics t2 WHERE t2.owner_id != '' AND t2.id = topics.id);
		`)
	}

	// 2. Qualify watchlist topics that belong to user topics
	try {
		const watchlistsRows = sqlite.prepare("SELECT id, user_id, topics FROM watchlists").all()
		for (const row of watchlistsRows) {
			const topicsArr = JSON.parse(row.topics || "[]")
			let changed = false
			const cleanTopics = topicsArr.map(function(t) {
				const itemTopic = (typeof t === "object" && t !== null && t.topic) ? t.topic : t
				if (typeof itemTopic === "string" && !itemTopic.includes("/")) {
					// Check if a topic with this id exists for this user
					const userTopic = sqlite.prepare("SELECT 1 FROM topics WHERE owner_id = ? AND id = ?").get(row.user_id, itemTopic)
					if (userTopic) {
						changed = true
						const qualified = `${row.user_id}/${itemTopic}`
						if (typeof t === "object" && t !== null) {
							return { ...t, topic: qualified }
						}
						return qualified
					}
				}
				return t
			})
			if (changed) {
				sqlite.prepare("UPDATE watchlists SET topics = ? WHERE id = ?").run(JSON.stringify(cleanTopics), row.id)
			}
		}
	} catch (err) {
		console.error("[Migration 008] Error qualifying watchlist topics:", err.message)
	}
}
