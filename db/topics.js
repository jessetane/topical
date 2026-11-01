import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseTopicId, toQualifiedTopicId, loadTopicsFromDir, normalizeFlatTopicFields, DEFAULT_OWNER } from "../topic.js"

export function normalizeKey (id, ownerId) {
	if (!id) throw new Error("Topic ID is required")
	if (ownerId !== undefined && ownerId !== null && !String(id).includes("/")) {
		return parseTopicId(ownerId ? `${ownerId}/${id}` : String(id))
	}
	return parseTopicId(String(id))
}

function seedBuiltinTemplates(db) {
	const topicCols = db.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (topicCols.includes("routing") || !topicCols.includes("match")) return
	const templatesDir = "config.d/topics/templates"
	if (!existsSync(templatesDir)) return
	const files = readdirSync(templatesDir).filter(function(f) { return f.endsWith(".json") })
	for (const file of files) {
		const fullPath = join(templatesDir, file)
		const content = JSON.parse(readFileSync(fullPath, "utf8"))
		if (!content || !content.id) continue
		upsert(db, {
			...content,
			id: String(content.id).toLowerCase().trim(),
			owner_id: "",
			is_template: 1,
			is_public: 1
		})
	}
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
			themes TEXT,
			meta TEXT,
			dependencies TEXT,
			match TEXT,
			score TEXT,
			score_formula TEXT,
			extract TEXT,
			synthesize TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, id)
		);
		CREATE INDEX IF NOT EXISTS idx_topics_owner ON topics(owner_id, is_public);
	`)
	const topicCols = db.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	const hasLegacyRouting = topicCols.includes("routing") || topicCols.includes("analysis") || topicCols.includes("synthesis")
	if (!topicCols.includes("meta")) {
		db.exec("ALTER TABLE topics ADD COLUMN meta TEXT;")
	}
	if (!topicCols.includes("themes")) {
		db.exec("ALTER TABLE topics ADD COLUMN themes TEXT;")
	}
	if (!hasLegacyRouting) {
		if (!topicCols.includes("match")) {
			db.exec("ALTER TABLE topics ADD COLUMN match TEXT;")
		}
		if (!topicCols.includes("score")) {
			db.exec("ALTER TABLE topics ADD COLUMN score TEXT;")
		}
		if (!topicCols.includes("score_formula")) {
			db.exec("ALTER TABLE topics ADD COLUMN score_formula TEXT;")
		}
		if (!topicCols.includes("extract")) {
			db.exec("ALTER TABLE topics ADD COLUMN extract TEXT;")
		}
		if (!topicCols.includes("synthesize")) {
			db.exec("ALTER TABLE topics ADD COLUMN synthesize TEXT;")
		}
	}
	if (topicCols.includes("is_template")) {
		db.exec("CREATE INDEX IF NOT EXISTS idx_topics_template ON topics(is_template);")
	}
	seedBuiltinTemplates(db)
}

export function hydrate (row) {
	if (!row) return null
	const out = normalizeFlatTopicFields({ ...row })
	out.sources = Array.isArray(out.sources) ? out.sources : null
	out.themes = Array.isArray(out.themes) ? out.themes : null
	out.meta = (out.meta && typeof out.meta === "object") ? out.meta : {}
	out.dependencies = (out.dependencies && typeof out.dependencies === "object") ? out.dependencies : {}
	out.match = typeof out.match === "string" ? out.match : null
	out.score = typeof out.score === "string" ? out.score : null
	out.score_formula = typeof out.score_formula === "string" ? out.score_formula : null
	out.extract = (out.extract && typeof out.extract === "object") ? out.extract : null
	out.synthesize = typeof out.synthesize === "string" ? out.synthesize : null
	out.is_template = out.is_template === 1 || out.is_template === true
	out.is_public = out.is_public === 1 || out.is_public === true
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
		delete: function(id, ownerId, options) { return deleteTopic(db, id, ownerId, options) },
		deleteTopic: function(id, ownerId, options) { return deleteTopic(db, id, ownerId, options) },
		seedStandardTopics: function(topicsDir) { return seedStandardTopics(db, topicsDir) }
	}
}

export function upsert (db, topic) {
	normalizeFlatTopicFields(topic)
	const parsed = normalizeKey(topic.id, topic.owner_id)
	const isTemplate = topic.is_template ? 1 : 0
	const extendsVal = topic.extends ? String(topic.extends).trim() : null
	const isPublic = topic.is_public !== undefined ? (topic.is_public ? 1 : 0) : (parsed.owner_id === DEFAULT_OWNER ? 1 : 0)
	const sourcesStr = topic.sources !== undefined && topic.sources !== null ? JSON.stringify(topic.sources) : null
	const themesStr = topic.themes !== undefined && topic.themes !== null ? JSON.stringify(topic.themes) : null
	const metaObj = (topic.meta && typeof topic.meta === "object") ? topic.meta : {}
	const metaStr = JSON.stringify(metaObj)
	const depsStr = JSON.stringify(topic.dependencies || {})
	const matchVal = topic.match !== undefined && topic.match !== null ? String(topic.match) : null
	const scoreVal = topic.score !== undefined && topic.score !== null ? String(topic.score) : null
	const scoreFormulaVal = topic.score_formula !== undefined && topic.score_formula !== null ? String(topic.score_formula) : null
	const extractStr = topic.extract !== undefined && topic.extract !== null ? (typeof topic.extract === "string" ? topic.extract : JSON.stringify(topic.extract)) : null
	const synthesizeVal = topic.synthesize !== undefined && topic.synthesize !== null ? String(topic.synthesize) : null
	const now = Date.now()
	const createdAt = topic.created_at || now
	const updatedAt = topic.updated_at || now
	db.prepare(`
		INSERT INTO topics (id, owner_id, name, description, is_template, extends, is_public, sources, themes, meta, dependencies, match, score, score_formula, extract, synthesize, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id, id) DO UPDATE SET
			name = excluded.name,
			description = excluded.description,
			is_template = excluded.is_template,
			extends = excluded.extends,
			is_public = excluded.is_public,
			sources = excluded.sources,
			themes = excluded.themes,
			meta = excluded.meta,
			dependencies = excluded.dependencies,
			match = excluded.match,
			score = excluded.score,
			score_formula = excluded.score_formula,
			extract = excluded.extract,
			synthesize = excluded.synthesize,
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
		themesStr,
		metaStr,
		depsStr,
		matchVal,
		scoreVal,
		scoreFormulaVal,
		extractStr,
		synthesizeVal,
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
		if (Array.isArray(t.themes) && t.themes.length > 0) {
			const themeKeys = t.themes.map(toQualifiedTopicId)
			if (themeKeys.includes(qualified)) {
				throw new Error(`Cannot delete topic "${qualified}": referenced as theme by topic "${toQualifiedTopicId(t)}"`)
			}
		}
	}
	if (!options.force) {
		const rows = db.prepare("SELECT id, name, topics FROM watchlists WHERE is_active = 1").all()
		for (const row of rows) {
			let topicsArr = []
			try { topicsArr = JSON.parse(row.topics || "[]") } catch {}
			const activeKeys = topicsArr.map(function(item) {
				try {
					const norm = parseTopicId(typeof item === "object" ? item.topic : item)
					return toQualifiedTopicId(norm)
				} catch {
					return ""
				}
			})
			if (activeKeys.includes(qualified) || activeKeys.includes(parsed.id)) {
				throw new Error(`Cannot delete topic "${qualified}": referenced in active watchlist "${row.name || row.id}" (use --force to delete anyway)`)
			}
		}
	}
	db.prepare("DELETE FROM topics WHERE owner_id = ? AND id = ?").run(parsed.owner_id, parsed.id)
	db.prepare("DELETE FROM topic_state WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
	return true
}

export function seedStandardTopics (db, topicsDir = undefined) {
	const topicCols = db.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (topicCols.includes("routing") || !topicCols.includes("match")) {
		return
	}
	const loaded = topicsDir ? loadTopicsFromDir(topicsDir) : loadTopicsFromDir()
	for (const topic of loaded) {
		upsert(db, topic)
	}
}
