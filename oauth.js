import * as defaultDb from "./db/index.js"
import { resolveActorFromRequest } from "./api/auth.js"
import { parseJsonBody } from "./util.js"
import crypto from "node:crypto"

function getDb (ctx = {}) {
	return ctx.db || defaultDb
}

function getBaseUrl (req, options = {}) {
	if (options.appUrl) return options.appUrl.replace(/\/$/, "")
	if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "")
	const proto = (req && req.headers && req.headers["x-forwarded-proto"]) || "http"
	const host = (req && req.headers && (req.headers["x-forwarded-host"] || req.headers.host)) || "localhost:3000"
	return `${proto}://${host}`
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
		code_challenge_methods_supported: ["S256", "plain"],
		scopes_supported: ["mcp", "openid", "profile", "email"]
	}
}

export function verifyPkce (codeVerifier, codeChallenge, method = "S256") {
	if (!codeChallenge) return true
	if (!codeVerifier) return false
	if (method === "plain") {
		return codeVerifier === codeChallenge
	}
	if (method === "S256") {
		const hash = crypto.createHash("sha256").update(codeVerifier).digest("base64url")
		return hash === codeChallenge
	}
	return false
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
	const clientName = body.client_name || "MCP Client"
	const client = db.sessions.registerOAuthClient({
		client_id: body.client_id || null,
		client_secret: body.client_secret || null,
		client_name: clientName,
		redirect_uris: Array.isArray(redirectUris) ? redirectUris : [redirectUris],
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

export function getAuthorizeDetails (ctx, params = {}) {
	const db = getDb(ctx)
	const actor = ctx.actor || null
	const clientId = params.client_id || "mcp-client"
	const redirectUri = params.redirect_uri
	const responseType = params.response_type || "code"
	const scope = params.scope || "mcp"
	const state = params.state || null
	const codeChallenge = params.code_challenge || null
	const codeChallengeMethod = params.code_challenge_method || "S256"
	if (!redirectUri) {
		const err = new Error("invalid_request: redirect_uri is required")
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
	let client = db.sessions.getOAuthClient(clientId)
	if (!client) {
		client = {
			client_id: clientId,
			client_name: params.client_name || clientId,
			redirect_uris: [redirectUri]
		}
	}
	if (!actor || (!actor.userId && !actor.isAdmin)) {
		const err = new Error("Authentication required")
		err.status = 401
		throw err
	}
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
	if (!actor || (!actor.userId && !actor.isAdmin)) {
		const err = new Error("Authentication required")
		err.status = 401
		throw err
	}
	const clientId = body.client_id || "mcp-client"
	const redirectUri = body.redirect_uri
	const state = body.state || null
	const scope = body.scope || "mcp"
	const codeChallenge = body.code_challenge || null
	const codeChallengeMethod = body.code_challenge_method || "S256"
	const approve = body.approve !== false && body.decision !== "deny"
	if (!redirectUri) {
		const err = new Error("redirect_uri is required")
		err.status = 400
		throw err
	}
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
	if (authCode.code_challenge) {
		const ok = verifyPkce(body.code_verifier, authCode.code_challenge, authCode.code_challenge_method || "S256")
		if (!ok) {
			const err = new Error("invalid_grant: PKCE verification failed")
			err.status = 400
			err.oauthError = "invalid_grant"
			throw err
		}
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
		db.sessions.revokeToken(token)
	}
	return { ok: true }
}

export async function handleOAuthRequest (req, res, url, options = {}) {
	const pathname = url.pathname
	const method = req.method
	const baseUrl = getBaseUrl(req, options)
	const db = options.db || defaultDb
	const actor = resolveActorFromRequest(req, options)
	const ctx = {
		req,
		res,
		db,
		actor,
		appName: options.appName || process.env.APP_NAME || "Topical",
		appUrl: baseUrl,
		userAgent: req.headers && req.headers["user-agent"],
		ip: (req.headers && req.headers["x-forwarded-for"]) || (req.socket && req.socket.remoteAddress) || null
	}
	function sendJson (status, data) {
		res.statusCode = status
		res.setHeader("Content-Type", "application/json; charset=utf-8")
		res.end(JSON.stringify(data))
	}
	try {
		if (method === "GET" && pathname === "/.well-known/oauth-protected-resource") {
			sendJson(200, getProtectedResourceMetadata(baseUrl))
			return true
		}
		if (method === "GET" && (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration")) {
			sendJson(200, getServerMetadata(baseUrl))
			return true
		}
		if (method === "POST" && pathname === "/oauth/register") {
			const body = await parseJsonBody(req)
			const result = registerClient(ctx, body)
			sendJson(201, result)
			return true
		}
		if (method === "GET" && pathname === "/oauth/authorize") {
			const accept = (req.headers && req.headers.accept) || ""
			if (accept.includes("text/html") && !accept.includes("application/json")) {
				return false
			}
			const params = Object.fromEntries(url.searchParams.entries())
			const details = getAuthorizeDetails(ctx, params)
			sendJson(200, details)
			return true
		}
		if (method === "POST" && (pathname === "/oauth/authorize" || pathname === "/oauth/authorize/consent")) {
			const body = await parseJsonBody(req)
			const result = submitAuthorizeConsent(ctx, body)
			sendJson(200, result)
			return true
		}
		if (method === "POST" && pathname === "/oauth/token") {
			const body = await parseJsonBody(req)
			const result = exchangeToken(ctx, body)
			sendJson(200, result)
			return true
		}
		if (method === "POST" && pathname === "/oauth/revoke") {
			const body = await parseJsonBody(req)
			const result = revokeOAuthToken(ctx, body)
			sendJson(200, result)
			return true
		}
	} catch (err) {
		const status = err.status || 400
		if (err.oauthError) {
			sendJson(status, { error: err.oauthError, error_description: err.message })
		} else {
			sendJson(status, { error: err.message || "Bad Request" })
		}
		return true
	}
	return false
}
