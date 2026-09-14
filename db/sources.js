import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { CONFIG_DIR } from "../config.js"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sources (
			id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			name TEXT NOT NULL,
			description TEXT DEFAULT '',
			mode TEXT NOT NULL DEFAULT 'pull',
			url TEXT,
			parameters TEXT,
			is_public INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, id)
		);
		CREATE INDEX IF NOT EXISTS idx_sources_owner ON sources(owner_id, is_public);
	`)
	const sourcesDir = join(CONFIG_DIR, "sources")
	const defaultSources = []
	if (existsSync(sourcesDir)) {
		const files = readdirSync(sourcesDir).filter(function(f) { return f.endsWith(".json") })
		for (const file of files) {
			try {
				const content = JSON.parse(readFileSync(join(sourcesDir, file), "utf-8"))
				if (content && content.id && content.name) {
					defaultSources.push({
						id: content.id,
						owner_id: content.owner_id || "",
						name: content.name,
						description: content.description || "",
						mode: content.mode || "pull",
						url: content.url || null,
						parameters: content.parameters ? JSON.stringify(content.parameters) : null,
						is_public: content.is_public !== undefined ? (content.is_public ? 1 : 0) : 1
					})
				}
			} catch (e) {
				console.error(`[db/sources] Failed to read source config ${file}:`, e.message)
			}
		}
	}
	const now = Date.now()
	const insertSrcStmt = db.prepare(`
		INSERT OR IGNORE INTO sources (id, owner_id, name, description, mode, url, parameters, is_public, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`)
	for (const s of defaultSources) {
		insertSrcStmt.run(s.id, s.owner_id, s.name, s.description, s.mode, s.url, s.parameters, s.is_public, now, now)
	}
}

export function hydrate (row) {
	if (!row) return null
	const out = { ...row }
	if (out.parameters) {
		try {
			out.parameters = typeof out.parameters === "string" ? JSON.parse(out.parameters) : out.parameters
		} catch (e) {
			out.parameters = null
		}
	} else {
		out.parameters = null
	}
	out.is_public = out.is_public === 1
	return out
}

export function createSources (db) {
	init(db)
	return {
		hydrate: hydrate,
		create: function(data) { return create(db, data) },
		get: function(id, ownerId) { return get(db, id, ownerId) },
		update: function(id, ownerId, data) { return update(db, id, ownerId, data) },
		delete: function(id, ownerId) { return deleteSource(db, id, ownerId) },
		list: function(filter) { return list(db, filter) }
	}
}

export function create (db, data) {
	if (!data.id) throw new Error("Source id is required")
	if (!data.name) throw new Error("Source name is required")
	const ownerId = data.owner_id !== undefined && data.owner_id !== null ? data.owner_id : ""
	const mode = (data.mode || "pull").toLowerCase()
	const isPublic = data.is_public !== undefined ? (data.is_public ? 1 : 0) : 0
	const paramsStr = data.parameters ? (typeof data.parameters === "string" ? data.parameters : JSON.stringify(data.parameters)) : null
	const now = Date.now()
	db.prepare(`
		INSERT INTO sources (id, owner_id, name, description, mode, url, parameters, is_public, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		data.id,
		ownerId,
		data.name,
		data.description || "",
		mode,
		data.url || null,
		paramsStr,
		isPublic,
		now,
		now
	)
	return get(db, data.id, ownerId)
}

export function get (db, id, ownerId = "") {
	const row = db.prepare("SELECT * FROM sources WHERE id = ? AND owner_id = ?").get(id, ownerId)
	return hydrate(row)
}

export function update (db, id, ownerId = "", data = {}) {
	const existing = get(db, id, ownerId)
	if (!existing) return null
	const name = data.name !== undefined ? data.name : existing.name
	const description = data.description !== undefined ? data.description : existing.description
	const mode = data.mode !== undefined ? data.mode.toLowerCase() : existing.mode
	const url = data.url !== undefined ? data.url : existing.url
	const parameters = data.parameters !== undefined
		? (typeof data.parameters === "string" ? data.parameters : JSON.stringify(data.parameters))
		: (existing.parameters ? JSON.stringify(existing.parameters) : null)
	const isPublic = data.is_public !== undefined ? (data.is_public ? 1 : 0) : (existing.is_public ? 1 : 0)
	const now = Date.now()
	db.prepare(`
		UPDATE sources SET
			name = ?,
			description = ?,
			mode = ?,
			url = ?,
			parameters = ?,
			is_public = ?,
			updated_at = ?
		WHERE id = ? AND owner_id = ?
	`).run(
		name,
		description,
		mode,
		url,
		parameters,
		isPublic,
		now,
		id,
		ownerId
	)
	return get(db, id, ownerId)
}

export function deleteSource (db, id, ownerId = "") {
	const res = db.prepare("DELETE FROM sources WHERE id = ? AND owner_id = ?").run(id, ownerId)
	return res.changes > 0
}

export function list (db, filter = {}) {
	let query = "SELECT * FROM sources WHERE 1=1"
	const params = []
	if (filter.ownerId !== undefined && filter.ownerId !== null) {
		if (filter.isPublic) {
			query += " AND (owner_id = ? OR is_public = 1)"
			params.push(filter.ownerId)
		} else {
			query += " AND owner_id = ?"
			params.push(filter.ownerId)
		}
	} else if (filter.isPublic !== undefined) {
		query += " AND is_public = ?"
		params.push(filter.isPublic ? 1 : 0)
	}
	if (filter.mode) {
		query += " AND mode = ?"
		params.push(filter.mode.toLowerCase())
	}
	query += " ORDER BY created_at ASC"
	const rows = db.prepare(query).all(...params)
	return rows.map(hydrate)
}
