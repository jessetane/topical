import { parseTopicId, toQualifiedTopicId, loadTopicsFromDir, DEFAULT_OWNER } from "../topic.js"

export function normalizeKey (id, ownerId) {
	if (!id) throw new Error("Topic ID is required")
	if (ownerId !== undefined && ownerId !== null && !String(id).includes("/")) {
		return parseTopicId(ownerId ? `${ownerId}/${id}` : String(id))
	}
	return parseTopicId(String(id))
}

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS topics (
			id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			name TEXT,
			description TEXT,
			type TEXT NOT NULL,
			eval_mode TEXT,
			is_public INTEGER NOT NULL DEFAULT 1,
			queries_json TEXT,
			sources_json TEXT,
			prompts_json TEXT,
			dependencies_json TEXT,
			config_json TEXT,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, id)
		);
		CREATE INDEX IF NOT EXISTS idx_topics_owner ON topics(owner_id, is_public);
	`)
	const topicCols = db.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (!topicCols.includes("sources_json")) {
		db.exec("ALTER TABLE topics ADD COLUMN sources_json TEXT;")
	}
	if (!topicCols.includes("eval_mode")) {
		db.exec("ALTER TABLE topics ADD COLUMN eval_mode TEXT;")
	}
}

export function hydrate (row) {
	if (!row) return null
	const out = { ...row }
	try { out.queries_json = JSON.parse(row.queries_json || "{}") } catch (e) { out.queries_json = {} }
	try { out.sources_json = JSON.parse(row.sources_json || "null") } catch (e) { out.sources_json = null }
	try { out.prompts_json = JSON.parse(row.prompts_json || "{}") } catch (e) { out.prompts_json = {} }
	try { out.dependencies_json = JSON.parse(row.dependencies_json || "{}") } catch (e) { out.dependencies_json = {} }
	try { out.config_json = JSON.parse(row.config_json || "{}") } catch (e) { out.config_json = {} }
	if (!out.eval_mode) {
		out.eval_mode = "sentiment"
	}
	out.keywords = out.queries_json.keywords || []
	out.tickers = out.queries_json.tickers || []
	out.sources = out.sources_json
	out.prompts = out.prompts_json
	out.dependencies = out.dependencies_json
	out.config = out.config_json
	return out
}

export function createTopics (db) {
	init(db)
	return {
		normalizeKey: normalizeKey,
		hydrate: hydrate,
		upsert: function(topic) { return upsert(db, topic) },
		get: function(id, ownerId) { return get(db, id, ownerId) },
		getPublic: function(id) { return getPublic(db, id) },
		list: function(filter) { return list(db, filter) },
		deleteTopic: function(id, ownerId, options) { return deleteTopic(db, id, ownerId, options) },
		seedStandardTopics: function(topicsDir) { return seedStandardTopics(db, topicsDir) }
	}
}

export function upsert (db, topic) {
	const parsed = normalizeKey(topic.id, topic.owner_id)
	const evalMode = (topic.eval_mode || "sentiment").toLowerCase()
	const queries = (Array.isArray(topic.keywords) || Array.isArray(topic.tickers))
		? { keywords: topic.keywords || [], tickers: topic.tickers || [] }
		: (typeof topic.queries_json === "string" ? (function() { try { return JSON.parse(topic.queries_json) } catch (e) { return {} } })() : (topic.queries_json || {}))
	const queriesStr = JSON.stringify(queries)
	const sourcesObj = topic.sources !== undefined ? topic.sources : (topic.sources_json !== undefined ? topic.sources_json : null)
	const sourcesStr = sourcesObj !== null && sourcesObj !== undefined
		? (typeof sourcesObj === "string" ? sourcesObj : JSON.stringify(sourcesObj))
		: null
	const promptsObj = topic.prompts !== undefined ? topic.prompts : (topic.prompts_json || {})
	const promptsStr = typeof promptsObj === "string" ? promptsObj : JSON.stringify(promptsObj)
	const depsObj = topic.dependencies !== undefined ? topic.dependencies : (topic.dependencies_json || {})
	const depsStr = typeof depsObj === "string" ? depsObj : JSON.stringify(depsObj)
	const configObj = topic.config !== undefined ? topic.config : (topic.config_json || {})
	const configStr = typeof configObj === "string" ? configObj : JSON.stringify(configObj)
	const isPublic = topic.is_public !== undefined ? (topic.is_public ? 1 : 0) : (parsed.owner_id === DEFAULT_OWNER ? 1 : 0)
	const now = topic.updated_at || Date.now()
	db.prepare(`
		INSERT INTO topics (id, owner_id, name, description, type, eval_mode, is_public, queries_json, sources_json, prompts_json, dependencies_json, config_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id, id) DO UPDATE SET
			name = excluded.name,
			description = excluded.description,
			type = excluded.type,
			eval_mode = excluded.eval_mode,
			is_public = excluded.is_public,
			queries_json = excluded.queries_json,
			sources_json = excluded.sources_json,
			prompts_json = excluded.prompts_json,
			dependencies_json = excluded.dependencies_json,
			config_json = excluded.config_json,
			updated_at = excluded.updated_at
	`).run(
		parsed.id,
		parsed.owner_id,
		topic.name || parsed.id,
		topic.description || "",
		topic.type,
		evalMode,
		isPublic,
		queriesStr,
		sourcesStr,
		promptsStr,
		depsStr,
		configStr,
		now
	)
	return get(db, parsed.id, parsed.owner_id)
}

export function get (db, id, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(id, ownerId)
	const row = db.prepare("SELECT * FROM topics WHERE owner_id = ? AND id = ?").get(parsed.owner_id, parsed.id)
	return hydrate(row)
}

export function getPublic (db, id) {
	if (!id) return null
	const row = db.prepare("SELECT * FROM topics WHERE id = ? AND is_public = 1 LIMIT 1").get(String(id).trim())
	return hydrate(row)
}

export function list (db, filter = {}) {
	let rows
	if (filter.owner_id) {
		rows = db.prepare("SELECT * FROM topics WHERE owner_id = ? OR is_public = 1 ORDER BY owner_id ASC, id ASC").all(filter.owner_id)
	} else {
		rows = db.prepare("SELECT * FROM topics ORDER BY owner_id ASC, id ASC").all()
	}
	return rows.map(hydrate)
}

export function deleteTopic (db, id, ownerId = DEFAULT_OWNER, options = {}) {
	const parsed = normalizeKey(id, ownerId)
	const qualified = toQualifiedTopicId(parsed)
	const allTopics = list(db)
	for (const t of allTopics) {
		if (t.dependencies_json && typeof t.dependencies_json === "object") {
			const depKeys = Object.keys(t.dependencies_json).map(toQualifiedTopicId)
			if (depKeys.includes(qualified)) {
				throw new Error(`Cannot delete topic "${qualified}": referenced as dependency by topic "${toQualifiedTopicId(t)}"`)
			}
		}
	}
	if (!options.force) {
		try {
			const rows = db.prepare("SELECT id, name, topics FROM watchlists WHERE is_active = 1").all()
			for (const row of rows) {
				let topicsArr = []
				try { topicsArr = JSON.parse(row.topics || "[]") } catch (e) {}
				const activeKeys = topicsArr.map(function(item) {
					try {
						const norm = parseTopicId(typeof item === "object" ? item.topic : item)
						return toQualifiedTopicId(norm)
					} catch (e) {
						return ""
					}
				})
				if (activeKeys.includes(qualified) || activeKeys.includes(parsed.id)) {
					throw new Error(`Cannot delete topic "${qualified}": referenced in active watchlist "${row.name || row.id}" (use --force to delete anyway)`)
				}
			}
		} catch (err) {
			if (err.message && err.message.startsWith("Cannot delete topic")) {
				throw err
			}
		}
	}
	db.prepare("DELETE FROM topics WHERE owner_id = ? AND id = ?").run(parsed.owner_id, parsed.id)
	db.prepare("DELETE FROM theses WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
	db.prepare("DELETE FROM shift_events WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
	return true
}

export function seedStandardTopics (db, topicsDir = undefined) {
	const topics = topicsDir ? loadTopicsFromDir(topicsDir) : loadTopicsFromDir()
	const insertStmt = db.prepare(`
		INSERT INTO topics (id, owner_id, name, description, type, eval_mode, is_public, queries_json, sources_json, prompts_json, dependencies_json, config_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id, id) DO UPDATE SET
			name = excluded.name,
			description = excluded.description,
			type = excluded.type,
			eval_mode = excluded.eval_mode,
			is_public = excluded.is_public,
			queries_json = excluded.queries_json,
			sources_json = excluded.sources_json,
			prompts_json = excluded.prompts_json,
			dependencies_json = excluded.dependencies_json,
			config_json = excluded.config_json,
			updated_at = excluded.updated_at
	`)
	const now = Date.now()
	for (const topic of topics) {
		const evalMode = topic.eval_mode || "sentiment"
		const queriesStr = typeof topic.queries_json === "string" ? topic.queries_json : JSON.stringify(topic.queries_json || {})
		const sourcesStr = topic.sources_json !== undefined && topic.sources_json !== null
			? (typeof topic.sources_json === "string" ? topic.sources_json : JSON.stringify(topic.sources_json))
			: (topic.sources !== undefined && topic.sources !== null ? JSON.stringify(topic.sources) : null)
		const promptsStr = typeof topic.prompts_json === "string" ? topic.prompts_json : JSON.stringify(topic.prompts_json || {})
		const depsStr = typeof topic.dependencies_json === "string" ? topic.dependencies_json : JSON.stringify(topic.dependencies_json || {})
		const configStr = typeof topic.config_json === "string" ? topic.config_json : JSON.stringify(topic.config_json || {})
		insertStmt.run(
			topic.id,
			topic.owner_id !== undefined && topic.owner_id !== null ? topic.owner_id : DEFAULT_OWNER,
			topic.name || topic.id,
			topic.description || "",
			topic.type,
			evalMode,
			topic.is_public !== undefined ? topic.is_public : 1,
			queriesStr,
			sourcesStr,
			promptsStr,
			depsStr,
			configStr,
			now
		)
	}
}
