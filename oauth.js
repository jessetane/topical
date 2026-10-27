import * as defaultDb from "./db/index.js"
import crypto from "node:crypto"

function getDb (ctx = {}) {
	return ctx.db || defaultDb
}

export function isAllowedRedirectUri (uri) {
	if (!uri || typeof uri !== "string") return false
	let parsed
	try {
		parsed = new URL(uri)
	} catch (e) {
		return false
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
	const host = parsed.hostname.toLowerCase()
	if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
		return true
	}
	if (parsed.protocol !== "https:") return false
	const rawDomains = process.env.ALLOWED_REDIRECT_DOMAINS || "claude.ai,anthropic.com,chatgpt.com,openai.com"
	const allowedDomains = rawDomains.split(",").map(function (d) { return d.trim().toLowerCase() }).filter(Boolean)
	for (const domain of allowedDomains) {
		if (host === domain || host.endsWith("." + domain)) {
			return true
		}
	}
	return false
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
		grant_types_supported: ["authorization_code"],
		token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
		code_challenge_methods_supported: ["S256"],
		scopes_supported: ["mcp", "openid", "profile", "email"]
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
	const client = db.sessions.registerOAuthClient({
		client_id: body.client_id || null,
		client_secret: body.client_secret || null,
		client_name: clientName,
		redirect_uris: uriList,
		grant_types: body.grant_types || ["authorization_code"],
		response_types: body.response_types || ["code"],
		token_endpoint_auth_method: body.token_endpoint_auth_method || "none"
	})
	return {
		client_id: client.client_id,
		client_secret: client.client_secret || undefined,
		client_name: client.client_name,
		redirect_uris: client.redirect_uris,
		grant_types: client.grant_types,
		response_types: client.response_types,
		token_endpoint_auth_method: client.token_endpoint_auth_method,
		client_id_issued_at: Math.floor(Date.now() / 1000)
	}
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
		client = {
			client_id: clientId,
			client_name: params.client_name || clientId,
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

export function exchangeToken (ctx, body = {}) {
	const db = getDb(ctx)
	const grantType = body.grant_type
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
	const clientId = body.client_id || authCode.client_id || "oauth"
	const tokenObj = db.sessions.createToken(
		authCode.user_id,
		`OAuth (${clientId})`,
		clientId,
		ctx.userAgent || null,
		ctx.ip || null
	)
	return {
		access_token: tokenObj.token,
		token_type: "Bearer",
		expires_in: 90 * 86400,
		scope: authCode.scope || "mcp"
	}
}

export function revokeOAuthToken (ctx, body = {}) {
	const db = getDb(ctx)
	const token = body.token
	if (token) {
		db.sessions.deleteSession(token)
	}
	return { ok: true }
}
