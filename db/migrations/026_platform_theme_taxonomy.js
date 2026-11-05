function migrateAttributionObject (attr, renameMap) {
	if (!attr || typeof attr !== "object" || Array.isArray(attr)) return { changed: false, nextAttr: attr }
	let changed = false
	const nextAttr = {}
	for (const [k, v] of Object.entries(attr)) {
		if (k === "spx_direct") {
			changed = true
			continue
		}
		if (renameMap.has(k)) {
			nextAttr[renameMap.get(k)] = v
			changed = true
		} else {
			nextAttr[k] = v
		}
	}
	return { changed, nextAttr }
}

export async function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	const renamePairs = [
		["fed_rates", "monetary_policy"],
		["oil_energy", "energy"],
		["vix", "VIX"]
	]
	const renameMap = new Map(renamePairs)
	for (const [oldId, newId] of renamePairs) {
		if (tables.includes("topics")) {
			const hasNew = sqlite.prepare("SELECT 1 FROM topics WHERE owner_id = '' AND id = ?").get(newId)
			if (hasNew) {
				sqlite.prepare("DELETE FROM topics WHERE owner_id = '' AND id = ?").run(oldId)
			} else {
				sqlite.prepare("UPDATE topics SET id = ? WHERE owner_id = '' AND id = ?").run(newId, oldId)
			}
		}
		if (tables.includes("topic_state")) {
			const oldState = sqlite.prepare("SELECT * FROM topic_state WHERE owner_id = '' AND topic_id = ?").get(oldId)
			const newState = sqlite.prepare("SELECT * FROM topic_state WHERE owner_id = '' AND topic_id = ?").get(newId)
			if (oldState && newState) {
				sqlite.prepare("DELETE FROM topic_state WHERE owner_id = '' AND topic_id = ?").run(newId)
				sqlite.prepare("UPDATE topic_state SET topic_id = ? WHERE owner_id = '' AND topic_id = ?").run(newId, oldId)
			} else if (oldState && !newState) {
				sqlite.prepare("UPDATE topic_state SET topic_id = ? WHERE owner_id = '' AND topic_id = ?").run(newId, oldId)
			}
		}
		if (tables.includes("logs")) {
			sqlite.prepare("DELETE FROM logs WHERE owner_id = '' AND topic_id = ? AND EXISTS (SELECT 1 FROM logs l2 WHERE l2.owner_id = '' AND l2.topic_id = ? AND l2.article_id = logs.article_id AND l2.event = logs.event)").run(oldId, newId)
			sqlite.prepare("UPDATE logs SET topic_id = ? WHERE owner_id = '' AND topic_id = ?").run(newId, oldId)
		}
	}
	if (tables.includes("topics")) {
		sqlite.prepare("DELETE FROM topics WHERE owner_id = '' AND id = 'spx_direct'").run()
	}
	if (tables.includes("topic_state")) {
		sqlite.prepare("DELETE FROM topic_state WHERE owner_id = '' AND topic_id = 'spx_direct'").run()
	}
	if (tables.includes("logs")) {
		sqlite.prepare("DELETE FROM logs WHERE owner_id = '' AND topic_id = 'spx_direct'").run()
	}
	if (tables.includes("topics")) {
		const depRows = sqlite.prepare("SELECT owner_id, id, dependencies FROM topics WHERE dependencies IS NOT NULL AND dependencies != '' AND dependencies != '{}'").all()
		const updateDeps = sqlite.prepare("UPDATE topics SET dependencies = ? WHERE owner_id = ? AND id = ?")
		for (const row of depRows) {
			const deps = JSON.parse(row.dependencies)
			if (!deps || typeof deps !== "object") continue
			const { changed, nextAttr } = migrateAttributionObject(deps, renameMap)
			if (changed) {
				updateDeps.run(JSON.stringify(nextAttr), row.owner_id, row.id)
			}
		}
		const themeRows = sqlite.prepare("SELECT owner_id, id, themes FROM topics WHERE themes IS NOT NULL AND themes != '' AND themes != '[]'").all()
		const updateThemes = sqlite.prepare("UPDATE topics SET themes = ? WHERE owner_id = ? AND id = ?")
		for (const row of themeRows) {
			const arr = JSON.parse(row.themes)
			if (!Array.isArray(arr)) continue
			let changed = false
			const nextThemes = []
			for (const item of arr) {
				if (typeof item !== "string") continue
				if (item === "vix" || item === "VIX" || item === "spx_direct") {
					changed = true
					continue
				}
				const mapped = (item === "fed_rates" || item === "oil_energy") ? renameMap.get(item) : item
				if (mapped !== item) changed = true
				if (!nextThemes.includes(mapped)) {
					nextThemes.push(mapped)
				} else {
					changed = true
				}
			}
			if (changed) {
				updateThemes.run(nextThemes.length > 0 ? JSON.stringify(nextThemes) : null, row.owner_id, row.id)
			}
		}
	}
	if (tables.includes("topic_state")) {
		const attrRows = sqlite.prepare("SELECT owner_id, topic_id, factor_attribution FROM topic_state WHERE factor_attribution IS NOT NULL AND factor_attribution != '' AND factor_attribution != '{}'").all()
		const updateAttr = sqlite.prepare("UPDATE topic_state SET factor_attribution = ? WHERE owner_id = ? AND topic_id = ?")
		for (const row of attrRows) {
			const attr = JSON.parse(row.factor_attribution)
			const { changed, nextAttr } = migrateAttributionObject(attr, renameMap)
			if (changed) {
				updateAttr.run(JSON.stringify(nextAttr), row.owner_id, row.topic_id)
			}
		}
	}
	if (tables.includes("logs")) {
		const synthRows = sqlite.prepare("SELECT id, metadata_json FROM logs WHERE event = 'synthesized' AND metadata_json IS NOT NULL AND metadata_json != ''").all()
		const updateSynthMeta = sqlite.prepare("UPDATE logs SET metadata_json = ? WHERE id = ?")
		for (const row of synthRows) {
			const meta = JSON.parse(row.metadata_json)
			if (!meta || typeof meta !== "object" || !meta.factor_attribution) continue
			const { changed, nextAttr } = migrateAttributionObject(meta.factor_attribution, renameMap)
			if (changed) {
				updateSynthMeta.run(JSON.stringify({ ...meta, factor_attribution: nextAttr }), row.id)
			}
		}
	}
	if (tables.includes("watchlists")) {
		const rows = sqlite.prepare("SELECT id, topics FROM watchlists WHERE topics IS NOT NULL AND topics != ''").all()
		const updateWl = sqlite.prepare("UPDATE watchlists SET topics = ? WHERE id = ?")
		for (const row of rows) {
			const arr = JSON.parse(row.topics)
			if (!Array.isArray(arr)) continue
			let changed = false
			const nextArr = []
			const seenTopics = new Set()
			for (const item of arr) {
				if (typeof item === "string") {
					if (item === "spx_direct") {
						changed = true
						continue
					}
					const mapped = renameMap.has(item) ? renameMap.get(item) : item
					if (mapped !== item) changed = true
					if (seenTopics.has(mapped)) {
						changed = true
						continue
					}
					seenTopics.add(mapped)
					nextArr.push(mapped)
				} else if (item && typeof item === "object" && typeof item.topic === "string") {
					if (item.topic === "spx_direct") {
						changed = true
						continue
					}
					const mapped = renameMap.has(item.topic) ? renameMap.get(item.topic) : item.topic
					if (mapped !== item.topic) changed = true
					if (seenTopics.has(mapped)) {
						changed = true
						continue
					}
					seenTopics.add(mapped)
					nextArr.push(mapped !== item.topic ? { ...item, topic: mapped } : item)
				} else {
					nextArr.push(item)
				}
			}
			if (changed) {
				updateWl.run(JSON.stringify(nextArr), row.id)
			}
		}
	}
}
