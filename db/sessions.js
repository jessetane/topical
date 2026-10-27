import crypto from "node:crypto"
import { normalizeCapabilities } from "./users.js"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
			token TEXT,
			type TEXT NOT NULL DEFAULT 'cookie',
			name TEXT,
			client_id TEXT,
			channel TEXT,
			identifier TEXT,
			verified_identities TEXT DEFAULT '[]',
			meta TEXT DEFAULT '{}',
			user_agent TEXT,
			ua TEXT,
			ip TEXT,
			created TEXT,
			verified TEXT,
			last_active_at DATETIME,
			expires_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);

		CREATE TABLE IF NOT EXISTS oauth_clients (
			client_id TEXT PRIMARY KEY,
			client_secret TEXT,
			client_name TEXT NOT NULL,
			redirect_uris TEXT NOT NULL,
			grant_types TEXT DEFAULT '["authorization_code"]',
			response_types TEXT DEFAULT '["code"]',
			token_endpoint_auth_method TEXT DEFAULT 'none',
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
	`)
	const cols = db.prepare("PRAGMA table_info(sessions)").all().map(function (c) { return c.name })
	const missingCols = [
		["type", "TEXT NOT NULL DEFAULT 'cookie'"],
		["name", "TEXT"],
		["client_id", "TEXT"],
		["verified_identities", "TEXT DEFAULT '[]'"],
		["meta", "TEXT DEFAULT '{}'"],
		["user_agent", "TEXT"],
		["ua", "TEXT"],
		["created", "TEXT"],
		["verified", "TEXT"],
		["last_active_at", "DATETIME"],
		["expires_at", "TEXT"],
		["created_at", "TEXT NOT NULL DEFAULT ''"]
	]
	for (const [colName, colDef] of missingCols) {
		if (!cols.includes(colName)) {
			db.exec(`ALTER TABLE sessions ADD COLUMN ${colName} ${colDef}`)
		}
	}
	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
		CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
		CREATE INDEX IF NOT EXISTS idx_sessions_type ON sessions(type);
	`)
}

function hydrateSessionUser (db, row) {
	if (!row) return null
	let primaryEmail = row.email || null
	let primaryIdentifier = row.email || row.identifier || null
	if (db && row.user_id) {
		try {
			const identities = db.prepare(`
				SELECT provider, identifier
				FROM user_identities
				WHERE user_id = ?
				ORDER BY is_profile DESC, is_contact DESC, created_at ASC
			`).all(row.user_id)
			if (identities.length > 0) {
				primaryIdentifier = identities[0].identifier
				const emailIdent = identities.find(function (i) { return i.provider === "email" })
				if (emailIdent) primaryEmail = emailIdent.identifier
			}
		} catch (e) {}
	}
	return {
		...row,
		userId: row.user_id || null,
		user_id: row.user_id || null,
		email: primaryEmail,
		identifier: primaryIdentifier,
		user_agent: row.user_agent || row.ua || null,
		ua: row.ua || row.user_agent || null,
		created_at: row.created_at || row.created || null,
		created: row.created || row.created_at || null,
		verified: row.verified || null,
		capabilities: normalizeCapabilities(row.capabilities)
	}
}

export function getSession (db, sessionId) {
	if (!sessionId) return null
	const nowIso = new Date().toISOString()
	const row = db.prepare(`
		SELECT s.*, u.username, u.email, u.display_name, u.required_factors, u.capabilities
		FROM sessions s
		JOIN users u ON s.user_id = u.id
		WHERE (s.id = ? OR s.token = ?)
		  AND (s.type IN ('cookie', 'bearer') OR s.verified IS NOT NULL)
		  AND (s.expires_at IS NULL OR s.expires_at > ?)
	`).get(sessionId, sessionId, nowIso)
	return hydrateSessionUser(db, row)
}

export function createSession (db, userId, { type = "cookie", name = null, client_id = null, user_agent = null, ip = null, ttlDays = 30 } = {}) {
	const id = crypto.randomBytes(24).toString("hex")
	const now = new Date()
	const nowIso = now.toISOString()
	const expiresAt = ttlDays ? new Date(now.getTime() + ttlDays * 86400 * 1000).toISOString() : null
	db.prepare(`
		INSERT INTO sessions (id, user_id, token, type, name, client_id, user_agent, ua, ip, created, verified, last_active_at, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(id, userId, id, type, name, client_id, user_agent, user_agent, ip, nowIso, nowIso, nowIso, expiresAt, nowIso)
	return {
		id,
		user_id: userId,
		token: id,
		type,
		name,
		client_id,
		user_agent,
		ip,
		created_at: nowIso,
		expires_at: expiresAt
	}
}

export function listSessions (db, userId) {
	const nowIso = new Date().toISOString()
	const rows = db.prepare(`
		SELECT s.id, s.user_id, s.token, s.type, s.name, s.client_id, s.channel, s.identifier, s.user_agent, s.ua, s.ip, s.created_at, s.created, s.verified, s.last_active_at, s.expires_at,
		       u.username, u.email, u.display_name, u.required_factors, u.capabilities
		FROM sessions s
		LEFT JOIN users u ON s.user_id = u.id
		WHERE s.user_id = ?
		  AND (s.type IN ('cookie', 'bearer') OR s.verified IS NOT NULL)
		  AND (s.expires_at IS NULL OR s.expires_at > ?)
		ORDER BY COALESCE(s.created_at, s.created) DESC
	`).all(userId, nowIso)
	return rows.map(function (r) {
		const hydrated = hydrateSessionUser(db, r)
		return {
			...hydrated,
			type: r.type || "cookie",
			name: r.name || null,
			client_id: r.client_id || null,
			verified: r.verified || r.created_at || null,
			last_active_at: r.last_active_at || r.created_at || r.created || null,
			expires_at: r.expires_at || null
		}
	})
}

export function deleteSession (db, sessionId, userId = null) {
	if (!sessionId) return { changes: 0 }
	if (userId) {
		return db.prepare("DELETE FROM sessions WHERE (id = ? OR token = ?) AND user_id = ?").run(sessionId, sessionId, userId)
	}
	return db.prepare("DELETE FROM sessions WHERE id = ? OR token = ?").run(sessionId, sessionId)
}

export function deleteOtherSessions (db, userId, currentSessionId) {
	if (!userId) return { changes: 0 }
	if (currentSessionId) {
		return db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ? AND (token IS NULL OR token != ?) AND type IN ('cookie', 'bearer')").run(userId, currentSessionId, currentSessionId)
	}
	return db.prepare("DELETE FROM sessions WHERE user_id = ? AND type IN ('cookie', 'bearer')").run(userId)
}

export function logout (db, sessionId) {
	if (!sessionId) return { changes: 0 }
	return db.prepare("DELETE FROM sessions WHERE id = ? OR token = ?").run(sessionId, sessionId)
}

export function createConsentSession (db, userId, clientId, { redirect_uri, scope = "mcp", state = null, code_challenge = null, code_challenge_method = "S256" } = {}) {
	const id = crypto.randomBytes(24).toString("hex")
	const now = new Date()
	const nowIso = now.toISOString()
	const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString()
	const meta = JSON.stringify({ redirect_uri, scope, state, code_challenge, code_challenge_method })
	db.prepare(`
		INSERT INTO sessions (id, user_id, type, client_id, meta, expires_at, created_at, created)
		VALUES (?, ?, 'oauth_consent', ?, ?, ?, ?, ?)
	`).run(id, userId, clientId, meta, expiresAt, nowIso, nowIso)
	return id
}

export function getConsentSession (db, id) {
	if (!id) return null
	const nowIso = new Date().toISOString()
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE id = ? AND type = 'oauth_consent' AND (expires_at IS NULL OR expires_at > ?)
	`).get(id, nowIso)
	if (!row) return null
	let meta = {}
	try { meta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { meta = {} }
	return {
		...row,
		...meta
	}
}

export function createAuthCode (db, { code = null, client_id, user_id, redirect_uri, code_challenge = null, code_challenge_method = "S256", scope = "mcp", expires_at = null } = {}) {
	const finalCode = code || crypto.randomBytes(24).toString("hex")
	const now = new Date()
	const nowIso = now.toISOString()
	const finalExpiresAt = expires_at
		? (typeof expires_at === "number" ? new Date(expires_at).toISOString() : String(expires_at))
		: new Date(now.getTime() + 10 * 60 * 1000).toISOString()
	const meta = JSON.stringify({ redirect_uri, code_challenge, code_challenge_method, scope })
	db.prepare(`
		INSERT INTO sessions (id, user_id, type, client_id, meta, expires_at, created_at, created)
		VALUES (?, ?, 'oauth_code', ?, ?, ?, ?, ?)
	`).run(finalCode, user_id, client_id, meta, finalExpiresAt, nowIso, nowIso)
	return finalCode
}

export function consumeAuthCode (db, code) {
	if (!code) return null
	const nowIso = new Date().toISOString()
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE id = ? AND type = 'oauth_code'
	`).get(code)
	if (!row) return null
	db.prepare("DELETE FROM sessions WHERE id = ? AND type = 'oauth_code'").run(code)
	if (row.expires_at && row.expires_at <= nowIso) {
		return null
	}
	let meta = {}
	try { meta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { meta = {} }
	return {
		code: row.id,
		user_id: row.user_id,
		client_id: row.client_id,
		expires_at: row.expires_at,
		...meta
	}
}

export function createToken (db, userId, name = "API Token", clientId = "cli", userAgent = null, ip = null) {
	const rawToken = "mcp_" + crypto.randomBytes(24).toString("hex")
	const now = new Date()
	const nowIso = now.toISOString()
	const expiresAt = new Date(now.getTime() + 90 * 86400 * 1000).toISOString()
	db.prepare(`
		INSERT INTO sessions (id, user_id, token, type, name, client_id, user_agent, ua, ip, created, verified, last_active_at, expires_at, created_at)
		VALUES (?, ?, ?, 'bearer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(rawToken, userId, rawToken, name, clientId, userAgent, userAgent, ip, nowIso, nowIso, nowIso, expiresAt, nowIso)
	return { token: rawToken, id: rawToken, user_id: userId, name, client_id: clientId, expires_at: expiresAt }
}

export function getToken (db, rawToken) {
	if (!rawToken) return null
	return getSession(db, rawToken)
}

export function touchToken (db, id) {
	if (!id) return
	const nowIso = new Date().toISOString()
	db.prepare("UPDATE sessions SET last_active_at = ? WHERE id = ? OR token = ?").run(nowIso, id, id)
}

export function revokeToken (db, id, userId = null) {
	return deleteSession(db, id, userId)
}

export function listTokensByUser (db, userId) {
	return listSessions(db, userId).filter(function (s) { return s.type === "bearer" })
}

export function cleanExpiredSessions (db) {
	const nowIso = new Date().toISOString()
	return db.prepare("DELETE FROM sessions WHERE expires_at IS NOT NULL AND expires_at <= ?").run(nowIso)
}

export function registerOAuthClient (db, { client_id = null, client_secret = null, client_name, redirect_uris, grant_types = ["authorization_code"], response_types = ["code"], token_endpoint_auth_method = "none" }) {
	const id = client_id || ("client_" + crypto.randomBytes(16).toString("hex"))
	const urisJson = JSON.stringify(Array.isArray(redirect_uris) ? redirect_uris : [redirect_uris])
	const grantsJson = JSON.stringify(Array.isArray(grant_types) ? grant_types : ["authorization_code"])
	const respJson = JSON.stringify(Array.isArray(response_types) ? response_types : ["code"])
	db.prepare(`
		INSERT INTO oauth_clients (client_id, client_secret, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(client_id) DO UPDATE SET
			client_name = excluded.client_name,
			redirect_uris = excluded.redirect_uris,
			grant_types = excluded.grant_types,
			response_types = excluded.response_types,
			token_endpoint_auth_method = excluded.token_endpoint_auth_method
	`).run(id, client_secret, client_name || "OAuth Client", urisJson, grantsJson, respJson, token_endpoint_auth_method || "none")
	return getOAuthClient(db, id)
}

export function getOAuthClient (db, clientId) {
	if (!clientId) return null
	const row = db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId)
	if (!row) return null
	let redirect_uris = []
	let grant_types = ["authorization_code"]
	let response_types = ["code"]
	try { redirect_uris = JSON.parse(row.redirect_uris) } catch (e) { redirect_uris = [] }
	try { grant_types = JSON.parse(row.grant_types) } catch (e) { grant_types = ["authorization_code"] }
	try { response_types = JSON.parse(row.response_types) } catch (e) { response_types = ["code"] }
	return {
		...row,
		redirect_uris,
		grant_types,
		response_types
	}
}

export function create (db, { id, channel = "email", identifier, ua, ip, token: customToken = null, type = "challenge" }) {
	const sessionId = id || crypto.randomUUID()
	const token = customToken || crypto.randomBytes(24).toString("hex")
	const now = new Date()
	const nowIso = now.toISOString()
	const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString()
	db.prepare(`
		INSERT INTO sessions (id, token, type, channel, identifier, user_agent, ua, ip, created, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(sessionId, token, type, channel, identifier, ua || null, ua || null, ip || null, nowIso, nowIso, expiresAt)
	return get(db, sessionId)
}

export function get (db, id) {
	if (!id) return null
	const row = db.prepare(`
		SELECT s.*, u.username, u.email, u.display_name, u.required_factors, u.capabilities
		FROM sessions s
		LEFT JOIN users u ON s.user_id = u.id
		WHERE s.id = ?
	`).get(id)
	if (!row) return null
	return hydrateSessionUser(db, row)
}

export function getByToken (db, token) {
	if (!token) return undefined
	const nowIso = new Date().toISOString()
	const row = db.prepare(`
		SELECT s.*, u.username, u.email, u.display_name, u.required_factors, u.capabilities
		FROM sessions s
		LEFT JOIN users u ON s.user_id = u.id
		WHERE (s.token = ? OR s.id = ?)
		  AND (s.expires_at IS NULL OR s.expires_at > ?)
	`).get(token, token, nowIso)
	if (!row) return undefined
	return hydrateSessionUser(db, row)
}

export function verify (db, { id, userId, token }) {
	const existing = get(db, id)
	const verifiedAt = new Date().toISOString()
	const finalToken = token || (existing && existing.token) || id
	db.prepare(`
		UPDATE sessions
		SET user_id = ?, token = ?, type = 'bearer', verified = ?, last_active_at = ?, expires_at = NULL
		WHERE id = ?
	`).run(userId, finalToken, verifiedAt, verifiedAt, id)
	return get(db, id)
}

export function listVerifiedByUserId (db, userId) {
	return listSessions(db, userId)
}

export function listAllVerified (db) {
	const nowIso = new Date().toISOString()
	const rows = db.prepare(`
		SELECT s.*, u.username, u.email, u.display_name, u.required_factors, u.capabilities
		FROM sessions s
		LEFT JOIN users u ON s.user_id = u.id
		WHERE (s.type IN ('cookie', 'bearer') OR s.verified IS NOT NULL)
		  AND (s.expires_at IS NULL OR s.expires_at > ?)
		ORDER BY COALESCE(s.verified, s.created_at, s.created) DESC
	`).all(nowIso)
	return rows.map(function (r) { return hydrateSessionUser(db, r) })
}

export function deleteByToken (db, token) {
	return deleteSession(db, token)
}

export function deleteById (db, id, userId = null) {
	return deleteSession(db, id, userId)
}

export function createSessions (db) {
	init(db)
	return {
		getSession: function (sessionId) { return getSession(db, sessionId) },
		createSession: function (userId, opts) { return createSession(db, userId, opts) },
		listSessions: function (userId) { return listSessions(db, userId) },
		deleteSession: function (sessionId, userId) { return deleteSession(db, sessionId, userId) },
		deleteOtherSessions: function (userId, currentSessionId) { return deleteOtherSessions(db, userId, currentSessionId) },
		logout: function (sessionId) { return logout(db, sessionId) },
		createConsentSession: function (userId, clientId, opts) { return createConsentSession(db, userId, clientId, opts) },
		getConsentSession: function (id) { return getConsentSession(db, id) },
		createAuthCode: function (data) { return createAuthCode(db, data) },
		consumeAuthCode: function (code) { return consumeAuthCode(db, code) },
		createToken: function (userId, name, clientId, ua, ip) { return createToken(db, userId, name, clientId, ua, ip) },
		getToken: function (rawToken) { return getToken(db, rawToken) },
		touchToken: function (id) { return touchToken(db, id) },
		revokeToken: function (id, userId) { return revokeToken(db, id, userId) },
		listTokensByUser: function (userId) { return listTokensByUser(db, userId) },
		cleanExpiredSessions: function () { return cleanExpiredSessions(db) },
		registerOAuthClient: function (data) { return registerOAuthClient(db, data) },
		getOAuthClient: function (clientId) { return getOAuthClient(db, clientId) },
		create: function (data) { return create(db, data) },
		get: function (id) { return get(db, id) },
		getByToken: function (token) { return getByToken(db, token) },
		verify: function (data) { return verify(db, data) },
		listVerifiedByUserId: function (userId) { return listVerifiedByUserId(db, userId) },
		listAllVerified: function () { return listAllVerified(db) },
		deleteByToken: function (token) { return deleteByToken(db, token) },
		deleteById: function (id, userId) { return deleteById(db, id, userId) }
	}
}

