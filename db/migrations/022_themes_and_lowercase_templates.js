export async function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (tables.includes("topics")) {
		const cols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
		if (!cols.includes("themes")) {
			sqlite.exec("ALTER TABLE topics ADD COLUMN themes TEXT;")
		}
		sqlite.exec("DELETE FROM topics WHERE is_template = 1 AND id IN ('EQUITY', 'MACRO');")
		sqlite.exec("UPDATE topics SET extends = 'equity' WHERE extends = 'EQUITY';")
		sqlite.exec("UPDATE topics SET extends = 'theme' WHERE extends = 'MACRO';")
	}
	const themePairs = [
		["FED_RATES", "fed_rates"],
		["GEOPOLITICS", "geopolitics"],
		["INFLATION", "inflation"],
		["OIL_ENERGY", "oil_energy"],
		["SPX_DIRECT", "spx_direct"],
		["VIX", "vix"]
	]
	const themeMap = new Map(themePairs)
	for (const [oldId, newId] of themePairs) {
		if (tables.includes("topics")) {
			const hasNew = sqlite.prepare("SELECT 1 FROM topics WHERE owner_id = '' AND id = ?").get(newId)
			if (hasNew) {
				sqlite.prepare("DELETE FROM topics WHERE owner_id = '' AND id = ?").run(oldId)
			} else {
				sqlite.prepare("UPDATE topics SET id = ? WHERE owner_id = '' AND id = ?").run(newId, oldId)
			}
		}
		if (tables.includes("topic_state")) {
			const hasNewState = sqlite.prepare("SELECT 1 FROM topic_state WHERE owner_id = '' AND topic_id = ?").get(newId)
			if (hasNewState) {
				sqlite.prepare("DELETE FROM topic_state WHERE owner_id = '' AND topic_id = ?").run(oldId)
			} else {
				sqlite.prepare("UPDATE topic_state SET topic_id = ? WHERE owner_id = '' AND topic_id = ?").run(newId, oldId)
			}
		}
		if (tables.includes("logs")) {
			sqlite.prepare("DELETE FROM logs WHERE owner_id = '' AND topic_id = ? AND EXISTS (SELECT 1 FROM logs l2 WHERE l2.owner_id = '' AND l2.topic_id = ? AND l2.article_id = logs.article_id AND l2.event = logs.event)").run(oldId, newId)
			sqlite.prepare("UPDATE logs SET topic_id = ? WHERE owner_id = '' AND topic_id = ?").run(newId, oldId)
		}
	}
	if (tables.includes("topics")) {
		const rows = sqlite.prepare("SELECT owner_id, id, dependencies FROM topics WHERE dependencies IS NOT NULL AND dependencies != '' AND dependencies != '{}'").all()
		const updateDeps = sqlite.prepare("UPDATE topics SET dependencies = ? WHERE owner_id = ? AND id = ?")
		for (const row of rows) {
			try {
				const deps = JSON.parse(row.dependencies)
				if (!deps || typeof deps !== "object") continue
				let changed = false
				const nextDeps = {}
				for (const [k, v] of Object.entries(deps)) {
					if (themeMap.has(k)) {
						nextDeps[themeMap.get(k)] = v
						changed = true
					} else {
						nextDeps[k] = v
					}
				}
				if (changed) {
					updateDeps.run(JSON.stringify(nextDeps), row.owner_id, row.id)
				}
			} catch {}
		}
	}
	if (tables.includes("watchlists")) {
		const rows = sqlite.prepare("SELECT id, topics FROM watchlists WHERE topics IS NOT NULL AND topics != ''").all()
		const updateWl = sqlite.prepare("UPDATE watchlists SET topics = ? WHERE id = ?")
		for (const row of rows) {
			try {
				const arr = JSON.parse(row.topics)
				if (!Array.isArray(arr)) continue
				let changed = false
				const nextArr = arr.map(function(item) {
					if (typeof item === "string" && themeMap.has(item)) {
						changed = true
						return themeMap.get(item)
					}
					if (item && typeof item === "object" && typeof item.topic === "string" && themeMap.has(item.topic)) {
						changed = true
						return { ...item, topic: themeMap.get(item.topic) }
					}
					return item
				})
				if (changed) {
					updateWl.run(JSON.stringify(nextArr), row.id)
				}
			} catch {}
		}
	}
}
