import { randomUUID } from "node:crypto"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			user_id TEXT,
			token TEXT UNIQUE NOT NULL,
			channel TEXT,
			identifier TEXT,
			ip TEXT,
			ua TEXT,
			created TEXT NOT NULL,
			verified TEXT,
			FOREIGN KEY(user_id) REFERENCES users(id)
		);
		CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
		CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
	`)
}

export function createSessions (db) {
	init(db)
	return {
		create: function(opts) { return create(db, opts) },
		get: function(id) { return get(db, id) },
		getByToken: function(token) { return getByToken(db, token) },
		verify: function(opts) { return verify(db, opts) },
		listVerifiedByUserId: function(userId, maxAge) { return listVerifiedByUserId(db, userId, maxAge) },
		deleteByToken: function(token) { return deleteByToken(db, token) }
	}
}

export function create (db, { id = randomUUID(), token = randomUUID(), user_id = null, channel = "email", identifier, ip = null, ua = null }) {
	const created = new Date().toISOString()
	db.prepare(`
		INSERT INTO sessions (id, user_id, token, channel, identifier, ip, ua, created, verified)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
	`).run(id, user_id, token, channel, identifier, ip, ua, created)
	return { id, user_id, token, channel, identifier, ip, ua, created, verified: null }
}

function parseCapabilities (val) {
	if (Array.isArray(val)) return val
	if (typeof val === "string") {
		try {
			const parsed = JSON.parse(val)
			if (Array.isArray(parsed)) return parsed
		} catch (e) {
			return []
		}
	}
	return []
}

function normalizeSession (row) {
	if (!row) return row
	return {
		...row,
		capabilities: parseCapabilities(row.capabilities)
	}
}

export function get (db, id) {
	const row = db.prepare(`
		SELECT sessions.id, sessions.user_id AS userId, sessions.token, sessions.channel, sessions.identifier, sessions.ip, sessions.ua, sessions.created, sessions.verified, users.email, users.capabilities
		FROM sessions
		LEFT JOIN users ON sessions.user_id = users.id
		WHERE sessions.id = ?
	`).get(id)
	return normalizeSession(row)
}

export function getByToken (db, token) {
	const row = db.prepare(`
		SELECT sessions.id, sessions.user_id AS userId, sessions.token, sessions.channel, sessions.identifier, sessions.ip, sessions.ua, sessions.created, sessions.verified, users.email, users.capabilities
		FROM sessions
		LEFT JOIN users ON sessions.user_id = users.id
		WHERE sessions.token = ?
	`).get(token)
	return normalizeSession(row)
}

export function verify (db, { id, userId }) {
	const now = new Date().toISOString()
	db.prepare("UPDATE sessions SET user_id = ?, verified = ? WHERE id = ?").run(userId, now, id)
	return get(db, id)
}

export function listVerifiedByUserId (db, userId, maxAge = 1000 * 60 * 60 * 24 * 90) {
	const minVerified = new Date(Date.now() - maxAge).toISOString()
	return db.prepare(`
		SELECT id, token, channel, identifier, ip, ua, created, verified
		FROM sessions
		WHERE user_id = ? AND verified IS NOT NULL AND verified > ?
	`).all(userId, minVerified)
}

export function deleteByToken (db, token) {
	db.prepare("DELETE FROM sessions WHERE token = ?").run(token)
}
