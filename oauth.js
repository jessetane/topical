import crypto from "node:crypto"

const KNOWN_CLIENT_NAMES = {
	"antigravity.google": "Google Antigravity",
	"claude.ai": "Claude",
	"anthropic.com": "Anthropic",
	"chatgpt.com": "ChatGPT",
	"openai.com": "OpenAI",
	"cursor.sh": "Cursor",
	"cursor.com": "Cursor",
	"windsurf.com": "Windsurf",
	"codeium.com": "Codeium",
	"vscode.dev": "VS Code",
	"github.dev": "GitHub"
}

function getDb (ctx = {}) {
	if (!ctx || !ctx.db) throw new Error("Database instance (ctx.db) is required")
	return ctx.db
}

function deriveClientName (clientId, explicitName) {
	if (explicitName) return explicitName
	if (!clientId || typeof clientId !== "string" || !clientId.startsWith("https://")) return clientId
	let parsed
	try {
		parsed = new URL(clientId)
	} catch (e) {
		return clientId
	}
	const host = parsed.hostname.toLowerCase()
	for (const [domain, label] of Object.entries(KNOWN_CLIENT_NAMES)) {
		if (host === domain || host.endsWith("." + domain)) {
			return label
		}
	}
	return host
}

function parseBasicCredentials (req) {
	const header = req && req.headers && req.headers.authorization
	if (!header || typeof header !== "string" || !header.startsWith("Basic ")) return null
	const raw = Buffer.from(header.slice(6).trim(), "base64").toString("utf8")
	const idx = raw.indexOf(":")
	if (idx === -1) return null
	const rawId = raw.slice(0, idx)
	const rawSecret = raw.slice(idx + 1)
	let clientId = rawId
	let clientSecret = rawSecret
	try { clientId = decodeURIComponent(rawId) } catch (e) { clientId = rawId }
	try { clientSecret = decodeURIComponent(rawSecret) } catch (e) { clientSecret = rawSecret }
	return { clientId, clientSecret }
}

const DISALLOWED_REDIRECT_SCHEMES = new Set([
	"javascript:",
	"data:",
	"vbscript:",
	"file:",
	"blob:",
	"about:"
])

function isLoopbackHost (host) {
	return host === "localhost" || host === "127.0.0.1" || host === "[::1]"
}

function isSameDomainFamily (a, b) {
	return a === b || a.endsWith("." + b) || b.endsWith("." + a)
}

export function isAllowedRedirectUri (uri) {
	if (!uri || typeof uri !== "string") return false
	let parsed
	try {
		parsed = new URL(uri)
	} catch (e) {
		return false
	}
	if (parsed.hash) return false
	const protocol = parsed.protocol.toLowerCase()
	if (DISALLOWED_REDIRECT_SCHEMES.has(protocol)) return false
	const host = parsed.hostname.toLowerCase()
	if (protocol === "http:") {
		return isLoopbackHost(host)
	}
	if (protocol === "https:") {
		if (!host) return false
		if (isLoopbackHost(host)) {
			return true
		}
		const explicitDomains = process.env.ALLOWED_REDIRECT_DOMAINS && process.env.ALLOWED_REDIRECT_DOMAINS.trim()
		if (!explicitDomains) return true
		const allowedDomains = explicitDomains.split(",").map(function (d) { return d.trim().toLowerCase() }).filter(Boolean)
		for (const domain of allowedDomains) {
			if (host === domain || host.endsWith("." + domain)) {
				return true
			}
		}
		return false
	}
	return /^[a-z][a-z0-9+.-]*:$/.test(protocol)
}

export function getProtectedResourceMetadata (baseUrl) {
	const base = (baseUrl || process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "")
	return {
		resource: `${base}/mcp`,
		authorization_servers: [base],
		bearer_methods_supported: ["header"],
		scopes_supported: ["mcp"]
	}
}

export function getServerMetadata (baseUrl) {
	const base = (baseUrl || process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "")
	return {
		issuer: base,
		authorization_endpoint: `${base}/oauth/authorize`,
		token_endpoint: `${base}/oauth/token`,
		registration_endpoint: `${base}/oauth/register`,
		revocation_endpoint: `${base}/oauth/revoke`,
		response_types_supported: ["code"],
		response_modes_supported: ["query"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
		code_challenge_methods_supported: ["S256"],
		scopes_supported: ["mcp", "offline_access", "openid", "profile", "email"],
		client_id_metadata_document_supported: true
	}
}

export function verifyPkce (codeVerifier, codeChallenge, method = "S256") {
	if (!codeChallenge || typeof codeChallenge !== "string") return false
	if (method !== "S256") return false
	if (typeof codeVerifier !== "string" || codeVerifier.length < 43 || codeVerifier.length > 128) return false
	const hash = crypto.createHash("sha256").update(codeVerifier).digest("base64url")
	const bufA = Buffer.from(hash)
	const bufB = Buffer.from(codeChallenge)
	if (bufA.length !== bufB.length) return false
	return crypto.timingSafeEqual(bufA, bufB)
}

export function registerClient (ctx, body = {}) {
	const db = getDb(ctx)
	const redirectUris = body.redirect_uris
	if (!redirectUris || (Array.isArray(redirectUris) && redirectUris.length === 0)) {
		const err = new Error("invalid_client_metadata: redirect_uris is required")
		err.status = 400
		err.oauthError = "invalid_client_metadata"
		throw err
	}
	const uriList = Array.isArray(redirectUris) ? redirectUris : [redirectUris]
	for (const u of uriList) {
		if (!isAllowedRedirectUri(u)) {
			const err = new Error(`invalid_redirect_uri: '${u}' is not an allowed redirect URI`)
			err.status = 400
			err.oauthError = "invalid_redirect_uri"
			throw err
		}
	}
	const clientName = body.client_name || "MCP Client"
	const authMethod = body.token_endpoint_auth_method || "none"
	const requestedId = body.client_id && !db.sessions.getOAuthClient(body.client_id) ? body.client_id : null
	const finalClientId = requestedId || ("client_" + crypto.randomBytes(16).toString("hex"))
	const needsSecret = authMethod === "client_secret_basic" || authMethod === "client_secret_post"
	const finalClientSecret = body.client_secret || (needsSecret ? ("cs_" + crypto.randomBytes(24).toString("hex")) : null)
	const client = db.sessions.registerOAuthClient({
		client_id: finalClientId,
		client_secret: finalClientSecret,
		client_name: clientName,
		redirect_uris: uriList,
		grant_types: body.grant_types || ["authorization_code", "refresh_token"],
		response_types: body.response_types || ["code"],
		token_endpoint_auth_method: authMethod
	})
	const response = {
		client_id: client.client_id,
		client_name: client.client_name,
		redirect_uris: client.redirect_uris,
		grant_types: client.grant_types,
		response_types: client.response_types,
		token_endpoint_auth_method: client.token_endpoint_auth_method,
		client_id_issued_at: Math.floor(Date.now() / 1000)
	}
	if (client.client_secret) {
		response.client_secret = client.client_secret
		response.client_secret_expires_at = 0
	}
	return response
}

function validateAuthorizeParams (db, params = {}) {
	const clientId = params.client_id || "mcp-client"
	const redirectUri = params.redirect_uri
	const responseType = params.response_type || "code"
	const codeChallenge = params.code_challenge || null
	const codeChallengeMethod = params.code_challenge_method || "S256"
	if (!redirectUri) {
		const err = new Error("invalid_request: redirect_uri is required")
		err.status = 400
		err.oauthError = "invalid_request"
		throw err
	}
	if (!isAllowedRedirectUri(redirectUri)) {
		const err = new Error("Invalid or disallowed redirect_uri")
		err.status = 400
		err.oauthError = "invalid_request"
		throw err
	}
	if (responseType !== "code") {
		const err = new Error("unsupported_response_type: only 'code' is supported")
		err.status = 400
		err.oauthError = "unsupported_response_type"
		throw err
	}
	if (!codeChallenge) {
		const err = new Error("invalid_request: code_challenge is required for OAuth 2.1 PKCE")
		err.status = 400
		err.oauthError = "invalid_request"
		throw err
	}
	if (codeChallengeMethod !== "S256") {
		const err = new Error("invalid_request: code_challenge_method must be 'S256'")
		err.status = 400
		err.oauthError = "invalid_request"
		throw err
	}
	let client = db.sessions.getOAuthClient(clientId)
	if (client) {
		if (Array.isArray(client.redirect_uris) && client.redirect_uris.length > 0 && !client.redirect_uris.includes(redirectUri)) {
			const err = new Error("redirect_uri does not match registered client")
			err.status = 400
			err.oauthError = "invalid_request"
			throw err
		}
	} else {
		if (clientId.startsWith("https://") || clientId.startsWith("http://")) {
			const parsedRedirect = new URL(redirectUri)
			const redirectHost = parsedRedirect.hostname.toLowerCase()
			if (parsedRedirect.protocol.toLowerCase() === "https:" && !isLoopbackHost(redirectHost)) {
				let clientHost = null
				try {
					clientHost = new URL(clientId).hostname.toLowerCase()
				} catch {
					clientHost = null
				}
				if (!clientHost || !isSameDomainFamily(redirectHost, clientHost)) {
					const err = new Error("redirect_uri host does not match client_id domain")
					err.status = 400
					err.oauthError = "invalid_request"
					throw err
				}
			}
		}
		client = {
			client_id: clientId,
			client_name: deriveClientName(clientId, params.client_name),
			redirect_uris: [redirectUri]
		}
	}
	return { client, clientId, redirectUri, codeChallenge, codeChallengeMethod }
}

export function getAuthorizeDetails (ctx, params = {}) {
	const db = getDb(ctx)
	const actor = ctx.actor || null
	const { client, redirectUri, codeChallenge, codeChallengeMethod } = validateAuthorizeParams(db, params)
	if (!actor || (!actor.userId && !actor.isAdmin)) {
		const err = new Error("Authentication required")
		err.status = 401
		throw err
	}
	const scope = params.scope || "mcp"
	const state = params.state || null
	return {
		client: {
			client_id: client.client_id,
			client_name: client.client_name,
			redirect_uris: client.redirect_uris
		},
		redirect_uri: redirectUri,
		scope,
		state,
		code_challenge: codeChallenge,
		code_challenge_method: codeChallengeMethod,
		user: actor.userId ? db.users.get(actor.userId) : { id: "admin", username: "admin", email: null }
	}
}

export function submitAuthorizeConsent (ctx, body = {}) {
	const db = getDb(ctx)
	const actor = ctx.actor || null
	const { clientId, redirectUri, codeChallenge, codeChallengeMethod } = validateAuthorizeParams(db, body)
	if (!actor || (!actor.userId && !actor.isAdmin)) {
		const err = new Error("Authentication required")
		err.status = 401
		throw err
	}
	const state = body.state || null
	const scope = body.scope || "mcp"
	const approve = body.approve !== false && body.decision !== "deny"
	const redirectUrl = new URL(redirectUri)
	if (!approve) {
		redirectUrl.searchParams.set("error", "access_denied")
		if (state) redirectUrl.searchParams.set("state", state)
		return {
			approved: false,
			redirect_uri: redirectUrl.toString()
		}
	}
	let userId = actor.userId
	if (!userId && actor.isAdmin) {
		const adminUser = db.users.getByUsername("admin") || db.users.create({ username: "admin", capabilities: ["admin", "paid"] })
		userId = adminUser.id
	}
	const code = db.sessions.createAuthCode({
		client_id: clientId,
		user_id: userId,
		redirect_uri: redirectUri,
		code_challenge: codeChallenge,
		code_challenge_method: codeChallengeMethod,
		scope
	})
	redirectUrl.searchParams.set("code", code)
	if (state) redirectUrl.searchParams.set("state", state)
	return {
		approved: true,
		code,
		state,
		redirect_uri: redirectUrl.toString()
	}
}

function verifyClientSecret (ctx, registeredClient, suppliedClientSecret) {
	if (!registeredClient || !registeredClient.client_secret) return
	const expectedBuf = Buffer.from(String(registeredClient.client_secret))
	const actualBuf = Buffer.from(String(suppliedClientSecret || ""))
	if (!suppliedClientSecret || expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
		if (ctx.res && ctx.res.setHeader) {
			ctx.res.setHeader("WWW-Authenticate", 'Basic realm="oauth"')
		}
		const err = new Error("invalid_client: client authentication failed")
		err.status = 401
		err.oauthError = "invalid_client"
		throw err
	}
}

export function exchangeToken (ctx, body = {}) {
	const db = getDb(ctx)
	const grantType = body.grant_type
	const basic = parseBasicCredentials(ctx.req)
	const suppliedClientId = body.client_id || (basic && basic.clientId) || null
	const suppliedClientSecret = body.client_secret !== undefined ? body.client_secret : (basic ? basic.clientSecret : null)
	if (grantType === "refresh_token") {
		const refreshToken = body.refresh_token
		if (!refreshToken) {
			const err = new Error("invalid_request: refresh_token is required")
			err.status = 400
			err.oauthError = "invalid_request"
			throw err
		}
		const existing = db.sessions.getByRefreshToken(refreshToken)
		if (!existing) {
			const err = new Error("invalid_grant: refresh_token is invalid or expired")
			err.status = 400
			err.oauthError = "invalid_grant"
			throw err
		}
		if (suppliedClientId && existing.client_id && suppliedClientId !== existing.client_id) {
			const err = new Error("invalid_grant: client_id mismatch")
			err.status = 400
			err.oauthError = "invalid_grant"
			throw err
		}
		const effectiveClientId = suppliedClientId || existing.client_id
		if (effectiveClientId) {
			const regClient = db.sessions.getOAuthClient(effectiveClientId)
			verifyClientSecret(ctx, regClient, suppliedClientSecret)
		}
		const rotated = db.sessions.rotateRefreshToken(refreshToken, {
			userAgent: ctx.userAgent || null,
			ip: ctx.ip || null
		})
		if (!rotated) {
			const err = new Error("invalid_grant: refresh_token is invalid or expired")
			err.status = 400
			err.oauthError = "invalid_grant"
			throw err
		}
		if (ctx.res && ctx.res.setHeader) {
			ctx.res.setHeader("Cache-Control", "no-store")
			ctx.res.setHeader("Pragma", "no-cache")
		}
		return {
			access_token: rotated.token,
			refresh_token: rotated.refresh_token,
			token_type: "Bearer",
			expires_in: 90 * 86400,
			scope: body.scope || rotated.scope || "mcp"
		}
	}
	if (grantType !== "authorization_code") {
		const err = new Error("unsupported_grant_type")
		err.status = 400
		err.oauthError = "unsupported_grant_type"
		throw err
	}
	const code = body.code
	if (!code) {
		const err = new Error("invalid_request: code is required")
		err.status = 400
		err.oauthError = "invalid_request"
		throw err
	}
	const authCode = db.sessions.consumeAuthCode(code)
	if (!authCode) {
		const err = new Error("invalid_grant: authorization code is invalid or expired")
		err.status = 400
		err.oauthError = "invalid_grant"
		throw err
	}
	if (suppliedClientId && authCode.client_id && suppliedClientId !== authCode.client_id) {
		const err = new Error("invalid_grant: client_id mismatch")
		err.status = 400
		err.oauthError = "invalid_grant"
		throw err
	}
	const clientId = suppliedClientId || authCode.client_id || "oauth"
	const registeredClient = db.sessions.getOAuthClient(clientId)
	verifyClientSecret(ctx, registeredClient, suppliedClientSecret)
	if (body.redirect_uri && authCode.redirect_uri && body.redirect_uri !== authCode.redirect_uri) {
		const err = new Error("invalid_grant: redirect_uri mismatch")
		err.status = 400
		err.oauthError = "invalid_grant"
		throw err
	}
	const ok = verifyPkce(body.code_verifier, authCode.code_challenge, authCode.code_challenge_method || "S256")
	if (!ok) {
		const err = new Error("invalid_grant: PKCE verification failed")
		err.status = 400
		err.oauthError = "invalid_grant"
		throw err
	}
	if (ctx.res && ctx.res.setHeader) {
		ctx.res.setHeader("Cache-Control", "no-store")
		ctx.res.setHeader("Pragma", "no-cache")
	}
	const tokenObj = db.sessions.createToken(
		authCode.user_id,
		`OAuth (${clientId})`,
		clientId,
		ctx.userAgent || null,
		ctx.ip || null,
		authCode.scope || "mcp"
	)
	return {
		access_token: tokenObj.token,
		refresh_token: tokenObj.refresh_token,
		token_type: "Bearer",
		expires_in: 90 * 86400,
		scope: tokenObj.scope || authCode.scope || "mcp"
	}
}

export function revokeOAuthToken (ctx, body = {}) {
	const db = getDb(ctx)
	const token = body.token
	if (token) {
		db.sessions.delete(token)
	}
	return { ok: true }
}
