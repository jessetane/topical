import crypto from "node:crypto"
import { normalizeCapabilities } from "./users.js"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
			token TEXT UNIQUE NOT NULL,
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
			created TEXT NOT NULL DEFAULT (datetime('now')),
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
	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
		CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
	`)
	const cols = db.prepare("PRAGMA table_info(sessions)").all().map(function (c) { return c.name })
	if (cols.includes("type")) {
		db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_type ON sessions(type);")
	}
}

function hydrateSessionUser (db, row, preloadedIdentities = null) {
	if (!row) return null
	let primaryEmail = row.email || null
	let primaryIdentifier = row.email || row.identifier || null
	let identities = preloadedIdentities
	if (!identities && db && row.user_id) {
		try {
			identities = db.prepare(`
				SELECT provider, identifier
				FROM user_identities
				WHERE user_id = ?
				ORDER BY is_profile DESC, is_contact DESC, created_at ASC
			`).all(row.user_id)
		} catch (e) {
			identities = []
		}
	}
	if (Array.isArray(identities) && identities.length > 0) {
		primaryIdentifier = identities[0].identifier
		const emailIdent = identities.find(function (i) { return i.provider === "email" })
		if (emailIdent) primaryEmail = emailIdent.identifier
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

export function get (db, sessionId) {
	if (!sessionId) return null
	const nowIso = new Date().toISOString()
	const row = db.prepare(`
		SELECT s.*, u.username, u.email, u.required_factors, u.capabilities
		FROM sessions s
		JOIN users u ON s.user_id = u.id
		WHERE (s.id = ? OR s.token = ?)
		  AND s.type IN ('cookie', 'bearer')
		  AND (s.expires_at IS NULL OR s.expires_at > ?)
	`).get(sessionId, sessionId, nowIso)
	return hydrateSessionUser(db, row)
}

export function create (db, userId, { type = "cookie", name = null, client_id = null, user_agent = null, ip = null, ttlDays = 30 } = {}) {
	const id = type === "bearer"
		? "tok_" + crypto.randomBytes(12).toString("hex")
		: crypto.randomBytes(24).toString("hex")
	const token = type === "bearer"
		? "top_" + crypto.randomBytes(24).toString("hex")
		: id
	const now = new Date()
	const nowIso = now.toISOString()
	const expiresAt = ttlDays ? new Date(now.getTime() + Number(ttlDays) * 86400 * 1000).toISOString() : null
	db.prepare(`
		INSERT INTO sessions (id, user_id, token, type, name, client_id, user_agent, ua, ip, created, verified, last_active_at, expires_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(id, userId, token, type, name, client_id, user_agent, user_agent, ip, nowIso, nowIso, nowIso, expiresAt, nowIso)
	return {
		id,
		user_id: userId,
		token,
		type,
		name,
		client_id,
		user_agent,
		ip,
		created_at: nowIso,
		expires_at: expiresAt
	}
}

export function touch (db, id) {
	if (!id) return
	const nowIso = new Date().toISOString()
	db.prepare("UPDATE sessions SET last_active_at = ? WHERE id = ? OR token = ?").run(nowIso, id, id)
}

export function list (db, userId = null, { all = false } = {}) {
	const nowIso = new Date().toISOString()
	let rows
	if (all || !userId) {
		rows = db.prepare(`
			SELECT s.id, s.user_id, s.token, s.type, s.name, s.client_id, s.channel, s.identifier, s.user_agent, s.ua, s.ip, s.created_at, s.created, s.verified, s.last_active_at, s.expires_at,
			       u.username, u.email, u.required_factors, u.capabilities
			FROM sessions s
			LEFT JOIN users u ON s.user_id = u.id
			WHERE s.type IN ('cookie', 'bearer')
			  AND (s.expires_at IS NULL OR s.expires_at > ?)
			ORDER BY COALESCE(s.created_at, s.created) DESC
		`).all(nowIso)
	} else {
		rows = db.prepare(`
			SELECT s.id, s.user_id, s.token, s.type, s.name, s.client_id, s.channel, s.identifier, s.user_agent, s.ua, s.ip, s.created_at, s.created, s.verified, s.last_active_at, s.expires_at,
			       u.username, u.email, u.required_factors, u.capabilities
			FROM sessions s
			LEFT JOIN users u ON s.user_id = u.id
			WHERE s.user_id = ?
			  AND s.type IN ('cookie', 'bearer')
			  AND (s.expires_at IS NULL OR s.expires_at > ?)
			ORDER BY COALESCE(s.created_at, s.created) DESC
		`).all(userId, nowIso)
	}
	const identityMap = new Map()
	try {
		const identRows = (all || !userId)
			? db.prepare(`
				SELECT user_id, provider, identifier
				FROM user_identities
				ORDER BY is_profile DESC, is_contact DESC, created_at ASC
			`).all()
			: db.prepare(`
				SELECT user_id, provider, identifier
				FROM user_identities
				WHERE user_id = ?
				ORDER BY is_profile DESC, is_contact DESC, created_at ASC
			`).all(userId)
		for (const ident of identRows) {
			if (!identityMap.has(ident.user_id)) {
				identityMap.set(ident.user_id, [])
			}
			identityMap.get(ident.user_id).push(ident)
		}
	} catch (e) {}
	return rows.map(function (r) {
		const hydrated = hydrateSessionUser(db, r, identityMap.get(r.user_id) || [])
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

export function remove (db, sessionId, userId = null) {
	if (!sessionId) return { changes: 0 }
	if (userId) {
		return db.prepare("DELETE FROM sessions WHERE (id = ? OR token = ? OR json_extract(meta, '$.refresh_token') = ?) AND user_id = ?").run(sessionId, sessionId, sessionId, userId)
	}
	return db.prepare("DELETE FROM sessions WHERE id = ? OR token = ? OR json_extract(meta, '$.refresh_token') = ?").run(sessionId, sessionId, sessionId)
}

export function deleteOthers (db, userId, currentSessionId, { includeTokens = false } = {}) {
	if (!userId) return { changes: 0 }
	const typeClause = includeTokens
		? "type IN ('cookie', 'bearer')"
		: "(type = 'cookie' OR (type = 'bearer' AND client_id IS NOT NULL AND client_id != 'api'))"
	if (currentSessionId) {
		return db.prepare(`DELETE FROM sessions WHERE user_id = ? AND id != ? AND (token IS NULL OR token != ?) AND ${typeClause}`).run(userId, currentSessionId, currentSessionId)
	}
	return db.prepare(`DELETE FROM sessions WHERE user_id = ? AND ${typeClause}`).run(userId)
}

export function deleteAllForUser (db, userId) {
	if (!userId) return { changes: 0 }
	return db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId)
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
		INSERT INTO sessions (id, token, user_id, type, client_id, meta, expires_at, created_at, created)
		VALUES (?, ?, ?, 'oauth_code', ?, ?, ?, ?, ?)
	`).run(finalCode, finalCode, user_id, client_id, meta, finalExpiresAt, nowIso, nowIso)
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

export function createToken (db, userId, name = "API Token", clientId = "cli", userAgent = null, ip = null, scope = "mcp") {
	const rawToken = "mcp_" + crypto.randomBytes(24).toString("hex")
	const refreshToken = "mcp_rt_" + crypto.randomBytes(24).toString("hex")
	const now = new Date()
	const nowIso = now.toISOString()
	const expiresAt = new Date(now.getTime() + 90 * 86400 * 1000).toISOString()
	const finalScope = scope || "mcp"
	const meta = JSON.stringify({ refresh_token: refreshToken, scope: finalScope })
	db.prepare(`
		INSERT INTO sessions (id, user_id, token, type, name, client_id, meta, user_agent, ua, ip, created, verified, last_active_at, expires_at, created_at)
		VALUES (?, ?, ?, 'bearer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(rawToken, userId, rawToken, name, clientId, meta, userAgent, userAgent, ip, nowIso, nowIso, nowIso, expiresAt, nowIso)
	return { token: rawToken, refresh_token: refreshToken, scope: finalScope, id: rawToken, user_id: userId, name, client_id: clientId, expires_at: expiresAt }
}

export function getByRefreshToken (db, refreshToken) {
	if (!refreshToken || typeof refreshToken !== "string") return null
	const nowIso = new Date().toISOString()
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE type = 'bearer'
		  AND json_extract(meta, '$.refresh_token') = ?
		  AND (expires_at IS NULL OR expires_at > ?)
	`).get(refreshToken, nowIso)
	if (!row) return null
	let parsedMeta = {}
	try { parsedMeta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { parsedMeta = {} }
	return {
		...row,
		refresh_token: parsedMeta.refresh_token || refreshToken,
		scope: parsedMeta.scope || "mcp",
		meta: parsedMeta
	}
}

export function rotateRefreshToken (db, refreshToken, { userAgent = null, ip = null } = {}) {
	const existing = getByRefreshToken(db, refreshToken)
	if (!existing) return null
	const now = new Date()
	const nowIso = now.toISOString()
	const newToken = "mcp_" + crypto.randomBytes(24).toString("hex")
	const newRefreshToken = "mcp_rt_" + crypto.randomBytes(24).toString("hex")
	const expiresAt = new Date(now.getTime() + 90 * 86400 * 1000).toISOString()
	const nextMeta = { ...existing.meta, refresh_token: newRefreshToken, scope: existing.scope || "mcp" }
	const metaJson = JSON.stringify(nextMeta)
	db.prepare(`
		UPDATE sessions
		SET id = ?, token = ?, meta = ?, user_agent = COALESCE(?, user_agent), ua = COALESCE(?, ua), ip = COALESCE(?, ip), last_active_at = ?, expires_at = ?
		WHERE id = ?
	`).run(newToken, newToken, metaJson, userAgent, userAgent, ip, nowIso, expiresAt, existing.id)
	return {
		token: newToken,
		refresh_token: newRefreshToken,
		scope: nextMeta.scope,
		id: newToken,
		user_id: existing.user_id,
		name: existing.name,
		client_id: existing.client_id,
		expires_at: expiresAt
	}
}

export function cleanExpired (db) {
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
			client_secret = COALESCE(excluded.client_secret, oauth_clients.client_secret),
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

export function createChallenge (db, { id = null, user_id = null, channel, identifier, meta = {}, user_agent = null, ip = null, expires_at = null } = {}) {
	const sessionId = id || crypto.randomBytes(24).toString("hex")
	const now = new Date()
	const nowIso = now.toISOString()
	const finalExpiresAt = expires_at || new Date(now.getTime() + 15 * 60 * 1000).toISOString()
	const metaStr = typeof meta === "string" ? meta : JSON.stringify(meta || {})
	db.prepare(`
		INSERT INTO sessions (id, user_id, token, type, channel, identifier, verified_identities, meta, user_agent, ua, ip, created, created_at, expires_at)
		VALUES (?, ?, ?, 'challenge', ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?)
	`).run(
		sessionId,
		user_id || null,
		sessionId,
		channel,
		identifier,
		metaStr,
		user_agent || null,
		user_agent || null,
		ip || null,
		nowIso,
		nowIso,
		finalExpiresAt
	)
	return { id: sessionId, expires_at: finalExpiresAt }
}

export function getRaw (db, id) {
	if (!id) return null
	return db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) || null
}

export function updateChallenge (db, id, updates = {}) {
	if (!id) return null
	const sets = []
	const params = []
	if (updates.user_id !== undefined) {
		sets.push("user_id = ?")
		params.push(updates.user_id)
	}
	if (updates.channel !== undefined) {
		sets.push("channel = ?")
		params.push(updates.channel)
	}
	if (updates.identifier !== undefined) {
		sets.push("identifier = ?")
		params.push(updates.identifier)
	}
	if (updates.verified_identities !== undefined) {
		sets.push("verified_identities = ?")
		params.push(typeof updates.verified_identities === "string" ? updates.verified_identities : JSON.stringify(updates.verified_identities))
	}
	if (updates.meta !== undefined) {
		sets.push("meta = ?")
		params.push(typeof updates.meta === "string" ? updates.meta : JSON.stringify(updates.meta))
	}
	if (sets.length === 0) return null
	params.push(id)
	return db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...params)
}

export function promoteChallengeToCookie (db, id, { user_id, token, verified_identities = [], ttlDays = 30 } = {}) {
	const now = new Date()
	const nowIso = now.toISOString()
	const expiresAt = new Date(now.getTime() + ttlDays * 86400 * 1000).toISOString()
	const finalToken = token || id
	const verifiedStr = typeof verified_identities === "string" ? verified_identities : JSON.stringify(verified_identities)
	db.prepare(`
		UPDATE sessions
		SET user_id = ?, token = ?, type = 'cookie', verified = ?, last_active_at = ?, expires_at = ?, verified_identities = ?, meta = '{}'
		WHERE id = ?
	`).run(user_id, finalToken, nowIso, nowIso, expiresAt, verifiedStr, id)
	return { id, token: finalToken, expires_at: expiresAt }
}

export function deleteChallenge (db, id) {
	if (!id) return { changes: 0 }
	return db.prepare("DELETE FROM sessions WHERE id = ? AND type = 'challenge'").run(id)
}

export function createSessions (db) {
	init(db)
	return {
		cleanExpired: function () { return cleanExpired(db) },
		get: function (sessionId) { return get(db, sessionId) },
		create: function (userId, opts) { return create(db, userId, opts) },
		touch: function (id) { return touch(db, id) },
		list: function (userId, opts) { return list(db, userId, opts) },
		delete: function (sessionId, userId) { return remove(db, sessionId, userId) },
		deleteOthers: function (userId, currentSessionId, opts) { return deleteOthers(db, userId, currentSessionId, opts) },
		deleteAllForUser: function (userId) { return deleteAllForUser(db, userId) },
		createChallenge: function (data) { return createChallenge(db, data) },
		getRaw: function (id) { return getRaw(db, id) },
		updateChallenge: function (id, updates) { return updateChallenge(db, id, updates) },
		promoteChallengeToCookie: function (id, data) { return promoteChallengeToCookie(db, id, data) },
		deleteChallenge: function (id) { return deleteChallenge(db, id) },
		createAuthCode: function (data) { return createAuthCode(db, data) },
		consumeAuthCode: function (code) { return consumeAuthCode(db, code) },
		createToken: function (userId, name, clientId, ua, ip, scope) { return createToken(db, userId, name, clientId, ua, ip, scope) },
		getByRefreshToken: function (rt) { return getByRefreshToken(db, rt) },
		rotateRefreshToken: function (rt, opts) { return rotateRefreshToken(db, rt, opts) },
		registerOAuthClient: function (data) { return registerOAuthClient(db, data) },
		getOAuthClient: function (clientId) { return getOAuthClient(db, clientId) }
	}
}
