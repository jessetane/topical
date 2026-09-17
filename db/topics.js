import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseTopicId, toQualifiedTopicId, loadTopicsFromDir, DEFAULT_OWNER } from "../topic.js"

export function normalizeKey (id, ownerId) {
	if (!id) throw new Error("Topic ID is required")
	if (ownerId !== undefined && ownerId !== null && !String(id).includes("/")) {
		return parseTopicId(ownerId ? `${ownerId}/${id}` : String(id))
	}
	return parseTopicId(String(id))
}

function seedBuiltinTemplates(db) {
	try {
		const templatesDir = "config.d/topics/templates"
		if (!existsSync(templatesDir)) return
		const files = readdirSync(templatesDir).filter(function(f) { return f.endsWith(".json") })
		for (const file of files) {
			const fullPath = join(templatesDir, file)
			const content = JSON.parse(readFileSync(fullPath, "utf8"))
			if (!content || !content.id) continue
			const existing = db.prepare("SELECT id FROM topics WHERE owner_id = '' AND id = ?").get(content.id)
			if (!existing) {
				upsert(db, {
					...content,
					owner_id: "",
					is_template: 1,
					is_public: 1
				})
			}
		}
	} catch (e) {}
}

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS topics (
			id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			name TEXT,
			description TEXT,
			is_template INTEGER NOT NULL DEFAULT 0,
			extends TEXT,
			is_public INTEGER NOT NULL DEFAULT 0,
			sources TEXT,
			keywords TEXT,
			meta TEXT,
			tickers TEXT,
			dependencies TEXT,
			routing TEXT,
			analysis TEXT,
			synthesis TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, id)
		);
		CREATE INDEX IF NOT EXISTS idx_topics_owner ON topics(owner_id, is_public);
	`)
	const topicCols = db.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (!topicCols.includes("meta")) {
		db.exec("ALTER TABLE topics ADD COLUMN meta TEXT;")
	}
	if (topicCols.includes("is_template")) {
		db.exec("CREATE INDEX IF NOT EXISTS idx_topics_template ON topics(is_template);")
	}
	seedBuiltinTemplates(db)
}

export function hydrate (row) {
	if (!row) return null
	const out = { ...row }
	try { out.sources = row.sources ? JSON.parse(row.sources) : null } catch (e) { out.sources = null }
	try { out.keywords = row.keywords ? JSON.parse(row.keywords) : [] } catch (e) { out.keywords = [] }
	try { out.tickers = row.tickers ? JSON.parse(row.tickers) : [] } catch (e) { out.tickers = [] }
	try { out.meta = row.meta ? JSON.parse(row.meta) : (out.tickers.length > 0 ? { tickers: out.tickers } : {}) } catch (e) { out.meta = {} }
	if (!out.tickers || out.tickers.length === 0) {
		if (out.meta && Array.isArray(out.meta.tickers)) out.tickers = out.meta.tickers
	}
	try { out.dependencies = row.dependencies ? JSON.parse(row.dependencies) : {} } catch (e) { out.dependencies = {} }
	try { out.routing = row.routing ? JSON.parse(row.routing) : null } catch (e) { out.routing = null }
	try { out.analysis = row.analysis ? JSON.parse(row.analysis) : null } catch (e) { out.analysis = null }
	try { out.synthesis = row.synthesis ? JSON.parse(row.synthesis) : null } catch (e) { out.synthesis = null }
	out.is_template = out.is_template === 1
	out.is_public = out.is_public === 1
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
	const isTemplate = topic.is_template ? 1 : 0
	const extendsVal = topic.extends ? String(topic.extends).trim() : null
	const isPublic = topic.is_public !== undefined ? (topic.is_public ? 1 : 0) : (parsed.owner_id === DEFAULT_OWNER ? 1 : 0)
	const sourcesStr = topic.sources !== undefined && topic.sources !== null ? JSON.stringify(topic.sources) : null
	const keywordsStr = JSON.stringify(topic.keywords || [])
	const metaObj = topic.meta || (topic.tickers && topic.tickers.length > 0 ? { tickers: topic.tickers } : {})
	const metaStr = JSON.stringify(metaObj)
	const tickersArr = Array.isArray(topic.tickers) && topic.tickers.length > 0 ? topic.tickers : (metaObj.tickers || [])
	const tickersStr = JSON.stringify(tickersArr)
	const depsStr = JSON.stringify(topic.dependencies || {})
	const routingStr = topic.routing !== undefined && topic.routing !== null ? (typeof topic.routing === "string" ? topic.routing : JSON.stringify(topic.routing)) : null
	const analysisStr = topic.analysis !== undefined && topic.analysis !== null ? (typeof topic.analysis === "string" ? topic.analysis : JSON.stringify(topic.analysis)) : null
	const synthesisStr = topic.synthesis !== undefined && topic.synthesis !== null ? (typeof topic.synthesis === "string" ? topic.synthesis : JSON.stringify(topic.synthesis)) : null
	const now = Date.now()
	const createdAt = topic.created_at || now
	const updatedAt = topic.updated_at || now

	db.prepare(`
		INSERT INTO topics (id, owner_id, name, description, is_template, extends, is_public, sources, keywords, meta, tickers, dependencies, routing, analysis, synthesis, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id, id) DO UPDATE SET
			name = excluded.name,
			description = excluded.description,
			is_template = excluded.is_template,
			extends = excluded.extends,
			is_public = excluded.is_public,
			sources = excluded.sources,
			keywords = excluded.keywords,
			meta = excluded.meta,
			tickers = excluded.tickers,
			dependencies = excluded.dependencies,
			routing = excluded.routing,
			analysis = excluded.analysis,
			synthesis = excluded.synthesis,
			updated_at = excluded.updated_at
	`).run(
		parsed.id,
		parsed.owner_id,
		topic.name || parsed.id,
		topic.description || "",
		isTemplate,
		extendsVal,
		isPublic,
		sourcesStr,
		keywordsStr,
		metaStr,
		tickersStr,
		depsStr,
		routingStr,
		analysisStr,
		synthesisStr,
		createdAt,
		updatedAt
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
	let query = "SELECT * FROM topics WHERE 1=1"
	const params = []
	if (filter.is_template !== undefined) {
		query += " AND is_template = ?"
		params.push(filter.is_template ? 1 : 0)
	}
	if (filter.owner_id) {
		query += " AND (owner_id = ? OR is_public = 1)"
		params.push(filter.owner_id)
	}
	query += " ORDER BY owner_id ASC, id ASC"
	const rows = db.prepare(query).all(...params)
	return rows.map(hydrate)
}

export function deleteTopic (db, id, ownerId = DEFAULT_OWNER, options = {}) {
	const parsed = normalizeKey(id, ownerId)
	const qualified = toQualifiedTopicId(parsed)
	const allTopics = list(db)
	for (const t of allTopics) {
		if (t.dependencies && typeof t.dependencies === "object") {
			const depKeys = Object.keys(t.dependencies).map(toQualifiedTopicId)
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
	db.prepare("DELETE FROM topic_state WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
	return true
}

export function seedStandardTopics (db, topicsDir = undefined) {
	const topicCols = db.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (!topicCols.includes("routing")) {
		return
	}
	const loaded = topicsDir ? loadTopicsFromDir(topicsDir) : loadTopicsFromDir()
	for (const topic of loaded) {
		upsert(db, topic)
	}
}
