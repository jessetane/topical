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

		CREATE TABLE IF NOT EXISTS auth_codes (
			code TEXT PRIMARY KEY,
			session_token TEXT NOT NULL,
			user_id TEXT,
			client_id TEXT,
			redirect_uri TEXT NOT NULL,
			code_challenge TEXT,
			code_challenge_method TEXT,
			created INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_auth_codes_expires_at ON auth_codes(expires_at);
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
		listAllVerified: function(maxAge) { return listAllVerified(db, maxAge) },
		deleteByToken: function(token) { return deleteByToken(db, token) },
		deleteById: function(id) { return deleteById(db, id) },
		delete: function(idOrToken) { return deleteSession(db, idOrToken) },
		createAuthCode: function(opts) { return createAuthCode(db, opts) },
		getAndConsumeAuthCode: function(code) { return getAndConsumeAuthCode(db, code) },
		pruneExpiredAuthCodes: function() { return pruneExpiredAuthCodes(db) }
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

export function listAllVerified (db, maxAge = 1000 * 60 * 60 * 24 * 90) {
	const minVerified = new Date(Date.now() - maxAge).toISOString()
	return db.prepare(`
		SELECT id, user_id AS userId, token, channel, identifier, ip, ua, created, verified
		FROM sessions
		WHERE verified IS NOT NULL AND verified > ?
		ORDER BY verified DESC
	`).all(minVerified)
}

export function deleteByToken (db, token) {
	db.prepare("DELETE FROM sessions WHERE token = ?").run(token)
}

export function deleteById (db, id) {
	db.prepare("DELETE FROM sessions WHERE id = ?").run(id)
}

export function deleteSession (db, idOrToken) {
	db.prepare("DELETE FROM sessions WHERE id = ? OR token = ?").run(idOrToken, idOrToken)
}

export function createAuthCode (db, { code, sessionToken, userId = null, clientId = null, redirectUri, codeChallenge = null, codeChallengeMethod = "S256", ttlMs = 300000 }) {
	const now = Date.now()
	const expiresAt = now + ttlMs
	db.prepare(`
		INSERT INTO auth_codes (code, session_token, user_id, client_id, redirect_uri, code_challenge, code_challenge_method, created, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(code, sessionToken, userId, clientId, redirectUri, codeChallenge, codeChallengeMethod, now, expiresAt)
	return { code, sessionToken, userId, clientId, redirectUri, codeChallenge, codeChallengeMethod, created: now, expiresAt }
}

export function getAndConsumeAuthCode (db, code) {
	if (!code) return null
	const now = Date.now()
	const row = db.prepare("SELECT * FROM auth_codes WHERE code = ?").get(code)
	if (!row) return null
	db.prepare("DELETE FROM auth_codes WHERE code = ?").run(code)
	if (row.expires_at < now) return null
	return {
		code: row.code,
		sessionToken: row.session_token,
		userId: row.user_id,
		clientId: row.client_id,
		redirectUri: row.redirect_uri,
		codeChallenge: row.code_challenge,
		codeChallengeMethod: row.code_challenge_method,
		created: row.created,
		expiresAt: row.expires_at
	}
}

export function pruneExpiredAuthCodes (db) {
	const now = Date.now()
	db.prepare("DELETE FROM auth_codes WHERE expires_at < ?").run(now)
}
