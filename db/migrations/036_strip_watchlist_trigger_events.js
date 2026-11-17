export function up ({ sqlite }) {
	const tables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(function (r) { return r.name }))
	if (!tables.has("watchlists")) return
	const rows = sqlite.prepare("SELECT id, topics, triggers FROM watchlists").all()
	if (rows.length === 0) return
	const updateStmt = sqlite.prepare("UPDATE watchlists SET topics = ?, triggers = ? WHERE id = ?")
	for (const row of rows) {
		let changed = false
		let topics = []
		let triggers = {}
		try {
			topics = JSON.parse(row.topics || "[]")
		} catch {
			topics = []
		}
		try {
			triggers = JSON.parse(row.triggers || "{}")
		} catch {
			triggers = {}
		}
		if (triggers && typeof triggers === "object" && !Array.isArray(triggers) && triggers.events !== undefined) {
			delete triggers.events
			changed = true
		}
		if (Array.isArray(topics)) {
			const cleanedTopics = topics.map(function (item) {
				if (!item || typeof item !== "object" || Array.isArray(item) || !item.triggers || typeof item.triggers !== "object") {
					return item
				}
				if (item.triggers.events === undefined) return item
				changed = true
				const { events: _events, ...restTriggers } = item.triggers
				if (Object.keys(restTriggers).length === 0) {
					const { triggers: _trig, ...restItem } = item
					return Object.keys(restItem).length === 1 && typeof restItem.topic === "string" ? restItem.topic : restItem
				}
				return { ...item, triggers: restTriggers }
			})
			if (changed) topics = cleanedTopics
		}
		if (changed) {
			updateStmt.run(JSON.stringify(topics), JSON.stringify(triggers), row.id)
		}
	}
}
