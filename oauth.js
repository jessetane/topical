import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash, randomUUID, randomBytes } from "node:crypto"

const __dirname = dirname(fileURLToPath(import.meta.url))
const publicDir = join(__dirname, "public")

export function createOAuthHandler (options = {}) {
	const db = options.db
	const appName = options.appName || process.env.APP_NAME || "Sentinel"
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"

	// Fallback in-memory map if db is not provided
	const authCodes = new Map()

	function base64UrlEncode (buffer) {
		return buffer.toString("base64")
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "")
	}

	function verifyPkce (codeVerifier, codeChallenge, method = "S256") {
		if (!codeChallenge) return true
		if (!codeVerifier) return false
		if (method === "plain") {
			return codeVerifier === codeChallenge
		}
		if (method === "S256") {
			const hash = createHash("sha256").update(codeVerifier).digest()
			const computed = base64UrlEncode(hash)
			return computed === codeChallenge
		}
		return false
	}

	function renderAuthorizeHtml (reqUrl) {
		const parsed = new URL(reqUrl, appUrl)
		const clientId = parsed.searchParams.get("client_id") || "Claude"
		const redirectUri = parsed.searchParams.get("redirect_uri") || ""
		const state = parsed.searchParams.get("state") || ""
		const codeChallenge = parsed.searchParams.get("code_challenge") || ""
		const codeChallengeMethod = parsed.searchParams.get("code_challenge_method") || "S256"

		const filePath = join(publicDir, "authorize.html")
		let template = ""
		if (existsSync(filePath)) {
			template = readFileSync(filePath, "utf8")
		} else {
			template = `<!DOCTYPE html><html><body><h1>{{APP_NAME}}</h1></body></html>`
		}

		return template
			.replaceAll("{{APP_NAME}}", appName)
			.replaceAll("{{APP_URL}}", appUrl)
			.replaceAll("{{CLIENT_ID}}", JSON.stringify(clientId))
			.replaceAll("{{REDIRECT_URI}}", JSON.stringify(redirectUri))
			.replaceAll("{{STATE}}", JSON.stringify(state))
			.replaceAll("{{CODE_CHALLENGE}}", JSON.stringify(codeChallenge))
			.replaceAll("{{CODE_CHALLENGE_METHOD}}", JSON.stringify(codeChallengeMethod))
	}

	return {
		getMetadata (req, res) {
			const metadata = {
				issuer: appUrl,
				authorization_endpoint: `${appUrl}/oauth/authorize`,
				token_endpoint: `${appUrl}/oauth/token`,
				registration_endpoint: `${appUrl}/oauth/register`,
				revocation_endpoint: `${appUrl}/oauth/revoke`,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				code_challenge_methods_supported: ["S256", "plain"],
				token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
				scopes_supported: ["mcp", "read", "write"]
			}
			res.statusCode = 200
			res.setHeader("content-type", "application/json; charset=utf-8")
			res.setHeader("cache-control", "public, max-age=3600")
			res.end(JSON.stringify(metadata, null, "\t"))
		},

		handleRegister (req, res, bodyStr) {
			try {
				const str = typeof bodyStr === "string" ? bodyStr : (bodyStr ? bodyStr.toString("utf8") : "")
				let body = {}
				try { body = JSON.parse(str) } catch (e) {}
				const clientId = body.client_name ? `${appSlugLower}-${randomUUID().slice(0, 8)}` : randomUUID()
				res.statusCode = 201
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify({
					client_id: clientId,
					client_name: body.client_name || "Claude",
					redirect_uris: body.redirect_uris || [],
					grant_types: ["authorization_code"],
					response_types: ["code"],
					token_endpoint_auth_method: "none"
				}))
			} catch (err) {
				res.statusCode = 500
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify({ error: "server_error", error_description: err.message }))
			}
		},

		handleAuthorize (req, res) {
			try {
				const html = renderAuthorizeHtml(req.url)
				res.statusCode = 200
				res.setHeader("content-type", "text/html; charset=utf-8")
				res.setHeader("cache-control", "no-cache")
				res.end(html)
			} catch (err) {
				res.statusCode = 500
				res.setHeader("content-type", "text/plain; charset=utf-8")
				res.end("Internal Server Error")
			}
		},

		async handleAuthorizePoll (req, res, bodyStr) {
			try {
				const str = typeof bodyStr === "string" ? bodyStr : (bodyStr ? bodyStr.toString("utf8") : "")
				let body = {}
				try { body = JSON.parse(str) } catch (e) {
					res.statusCode = 400
					res.setHeader("content-type", "application/json")
					res.end(JSON.stringify({ error: "invalid_request", error_description: "Invalid JSON" }))
					return
				}
				const { sessionId, redirect_uri, state, code_challenge, code_challenge_method, client_id } = body
				const session = db?.sessions?.get ? db.sessions.get(sessionId) : null
				if (session && session.verified) {
					const authCode = randomBytes(24).toString("hex")
					if (db?.sessions?.createAuthCode) {
						db.sessions.createAuthCode({
							code: authCode,
							sessionToken: session.token,
							userId: session.userId,
							clientId: client_id,
							redirectUri: redirect_uri,
							codeChallenge: code_challenge,
							codeChallengeMethod: code_challenge_method || "S256",
							ttlMs: 5 * 60 * 1000
						})
						if (db.sessions.pruneExpiredAuthCodes) {
							db.sessions.pruneExpiredAuthCodes()
						}
					} else {
						authCodes.set(authCode, {
							sessionToken: session.token,
							userId: session.userId,
							clientId: client_id,
							redirectUri: redirect_uri,
							codeChallenge: code_challenge,
							codeChallengeMethod: code_challenge_method || "S256",
							expiresAt: Date.now() + 5 * 60 * 1000
						})
					}

					const targetUrl = new URL(redirect_uri)
					targetUrl.searchParams.set("code", authCode)
					if (state) targetUrl.searchParams.set("state", state)

					res.statusCode = 200
					res.setHeader("content-type", "application/json")
					res.end(JSON.stringify({ redirect_to: targetUrl.toString() }))
					return
				}

				res.statusCode = 202
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify({ status: "pending" }))
			} catch (err) {
				res.statusCode = 500
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify({ error: "server_error", error_description: err.message }))
			}
		},

		async handleToken (req, res, bodyStr) {
			try {
				const str = typeof bodyStr === "string" ? bodyStr : (bodyStr ? bodyStr.toString("utf8") : "")
				let params = {}
				if (req.headers["content-type"]?.includes("application/x-www-form-urlencoded")) {
					const q = new URLSearchParams(str)
					for (const [k, v] of q.entries()) params[k] = v
				} else {
					try { params = JSON.parse(str) } catch (e) {}
				}

				const grantType = params.grant_type
				const code = params.code
				const codeVerifier = params.code_verifier

				if (grantType !== "authorization_code") {
					res.statusCode = 400
					res.setHeader("content-type", "application/json")
					res.end(JSON.stringify({ error: "unsupported_grant_type" }))
					return
				}

				let auth = null
				if (db?.sessions?.getAndConsumeAuthCode) {
					auth = db.sessions.getAndConsumeAuthCode(code)
				} else if (authCodes.has(code)) {
					const candidate = authCodes.get(code)
					authCodes.delete(code)
					if (candidate.expiresAt > Date.now()) {
						auth = candidate
					}
				}

				if (!auth) {
					res.statusCode = 400
					res.setHeader("content-type", "application/json")
					res.end(JSON.stringify({ error: "invalid_grant", error_description: "Invalid or expired authorization code" }))
					return
				}

				// Validate PKCE
				if (auth.codeChallenge) {
					const isValid = verifyPkce(codeVerifier, auth.codeChallenge, auth.codeChallengeMethod)
					if (!isValid) {
						res.statusCode = 400
						res.setHeader("content-type", "application/json")
						res.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE verification failed" }))
						return
					}
				}

				res.statusCode = 200
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.setHeader("cache-control", "no-store")
				res.end(JSON.stringify({
					access_token: auth.sessionToken,
					token_type: "Bearer",
					expires_in: 30 * 24 * 60 * 60,
					scope: "mcp"
				}))
			} catch (err) {
				res.statusCode = 500
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify({ error: "server_error", error_description: err.message }))
			}
		},

		async handleRevoke (req, res, bodyStr) {
			try {
				const str = typeof bodyStr === "string" ? bodyStr : (bodyStr ? bodyStr.toString("utf8") : "")
				let params = {}
				if (req.headers["content-type"]?.includes("application/x-www-form-urlencoded")) {
					const q = new URLSearchParams(str)
					for (const [k, v] of q.entries()) params[k] = v
				} else {
					try { params = JSON.parse(str) } catch (e) {}
				}
				const token = params.token
				if (token && db?.sessions?.deleteByToken) {
					db.sessions.deleteByToken(token)
				}
				res.statusCode = 200
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify({ ok: true }))
			} catch (err) {
				res.statusCode = 500
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify({ error: "server_error", error_description: err.message }))
			}
		}
	}
}
