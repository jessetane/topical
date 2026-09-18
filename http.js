import ecstatic from "ecstatic"
import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import * as dbModule from "./db/index.js"
import { getBody, normalizeEmail, sendMail } from "./util.js"
import * as api from "./api/index.js"
import { createMcpHandler } from "./mcp.js"
import { createOAuthHandler } from "./oauth.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const publicDir = join(__dirname, "public")

export function createHttpHandler (options = {}) {
	const db = options.db || dbModule
	const engine = options.engine || null
	const notifier = options.notifier || null
	const appName = options.appName || process.env.APP_NAME || ""
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const adminKey = options.adminKey || process.env.ADMIN_API_KEY || (appSlugUpper ? process.env[`${appSlugUpper}_API_KEY`] : null)
	const mcpHandler = createMcpHandler({ db, engine, appName, appUrl })
	const oauthHandler = createOAuthHandler({ db, appName, appUrl })

	const statics = ecstatic(publicDir, {
		cache: "no-cache",
		handleError: false,
		mime: {
			"application/javascript": ["js", "mjs"]
		}
	})

	const signinWaiters = new Map()

	function renderTemplate (str, extraVars = {}) {
		let rendered = str
			.replaceAll("{{APP_NAME}}", appName)
			.replaceAll("{{APP_SLUG_LOWER}}", appSlugLower)
			.replaceAll("{{APP_SLUG_UPPER}}", appSlugUpper)
			.replaceAll("{{APP_URL}}", appUrl)
		for (const [k, v] of Object.entries(extraVars)) {
			rendered = rendered.replaceAll(`{{${k}}}`, String(v))
		}
		return rendered
	}

	async function getAuth (req) {
		const authHeader = req.headers.authorization || req.headers["x-api-key"] || ""
		let token = ""
		if (authHeader.startsWith("Bearer ")) {
			token = authHeader.slice(7).trim()
		} else if (authHeader) {
			token = authHeader.trim()
		}
		if (!token && req.headers.cookie) {
			const cookies = Object.fromEntries(req.headers.cookie.split(";").map(function(c) { return c.trim().split("=") }))
			token = cookies.session || cookies.token || ""
		}
		if (!token && req.url.includes("?")) {
			const q = new URLSearchParams(req.url.split("?")[1])
			token = q.get("authorization") || q.get("token") || ""
		}
		return api.auth.resolveAuthToken({ db, token, adminKey, appSlugLower })
	}

	function hasCapability (user, cap) {
		if (!user || !Array.isArray(user.capabilities)) return false
		return user.capabilities.includes("admin") || user.capabilities.includes(cap)
	}

	function isPaid (user) {
		if (!user) return false
		return hasCapability(user, "paid")
	}

	function sendJson (res, statusCode, data) {
		res.statusCode = statusCode
		res.setHeader("content-type", "application/json; charset=utf-8")
		res.setHeader("cache-control", "no-cache")
		res.end(JSON.stringify(data))
	}

	function sendText (res, statusCode, text, contentType = "text/plain; charset=utf-8") {
		res.statusCode = statusCode
		res.setHeader("content-type", contentType)
		res.end(text)
	}

	function sendRendered (req, res, content, contentType = "text/plain; charset=utf-8") {
		const etag = `"${createHash("md5").update(content).digest("hex")}"`
		res.setHeader("cache-control", "no-cache")
		res.setHeader("etag", etag)
		if (req.headers["if-none-match"] === etag) {
			res.statusCode = 304
			res.end()
			return
		}
		sendText(res, 200, content, contentType)
	}

	function handleApiError (res, err) {
		const status = err.statusCode || err.status || 400
		const body = { error: err.message }
		if (status === 403) body.code = "FORBIDDEN"
		sendJson(res, status, body)
	}

	// --- HTTP Request Logger (API endpoints only) ---
	function logRequest (req, res, startTime, pathname) {
		if (!pathname.startsWith("/api/")) return
		function printLog () {
			const duration = (performance.now() - startTime).toFixed(1)
			const status = res.statusCode || 200
			const method = req.method || "GET"
			const url = req.url || pathname
			console.log(`[HTTP] ${method} ${url} ${status} - ${duration}ms`)
		}
		if (typeof res.on === "function") {
			res.on("finish", printLog)
		} else if (typeof res.end === "function") {
			const originalEnd = res.end
			res.end = function (...args) {
				const result = originalEnd.apply(this, args)
				printLog()
				return result
			}
		}
	}

	return async function handleHttpRequest (req, res) {
		const startTime = performance.now()
		const parsedUrl = new URL(req.url, "http://localhost")
		const pathname = parsedUrl.pathname.replace(/(.+)\/$/, "$1")
		const method = req.method.toUpperCase()

		// Request logger: comment out this line to disable
		logRequest(req, res, startTime, pathname)
		try {
			res.setHeader("access-control-allow-origin", "*")
			res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			res.setHeader("access-control-allow-headers", "authorization, content-type, mcp-session-id, x-api-key, accept")

			if (method === "OPTIONS") {
				res.statusCode = 204
				res.end()
				return
			}
			// 1. Static & Agentic Skill endpoints
			if (pathname === "" || pathname === "/") {
				const indexPath = join(publicDir, "index.html")
				if (existsSync(indexPath)) {
					const html = readFileSync(indexPath, "utf8")
					sendRendered(req, res, renderTemplate(html), "text/html; charset=utf-8")
					return
				}
			}

			if (pathname === "/skill" || pathname === "/llms.txt" || pathname === "/llms") {
				const llmsPath = join(publicDir, "llms.txt")
				if (existsSync(llmsPath)) {
					const md = readFileSync(llmsPath, "utf8")
					sendRendered(req, res, renderTemplate(md), "text/markdown; charset=utf-8")
					return
				}
				sendText(res, 404, "llms.txt file not found")
				return
			}

			// 2. OAuth 2.1 & RFC 8414 Authorization Server Metadata (for Claude, Cursor, ChatGPT)
			if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration") {
				oauthHandler.getMetadata(req, res)
				return
			}

			if (pathname === "/oauth/authorize" && method === "GET") {
				oauthHandler.handleAuthorize(req, res)
				return
			}

			if (pathname === "/oauth/authorize/poll" && method === "POST") {
				const bodyStr = await getBody(req)
				await oauthHandler.handleAuthorizePoll(req, res, bodyStr)
				return
			}

			if (pathname === "/oauth/token" && method === "POST") {
				const bodyStr = await getBody(req)
				await oauthHandler.handleToken(req, res, bodyStr)
				return
			}

			if (pathname === "/oauth/register" && method === "POST") {
				const bodyStr = await getBody(req)
				oauthHandler.handleRegister(req, res, bodyStr)
				return
			}

			if (pathname === "/oauth/revoke" && method === "POST") {
				const bodyStr = await getBody(req)
				await oauthHandler.handleRevoke(req, res, bodyStr)
				return
			}

			// 3. Model Context Protocol (MCP) Streamable HTTP
			if (pathname === "/mcp") {
				const auth = await getAuth(req)
				await mcpHandler.handleHttpRequest(req, res, auth ? (auth.sessionToken || adminKey) : null)
				return
			}

			// 3. Health check
			if (pathname === "/api/health") {
				sendJson(res, 200, { status: "ok", service: appSlugLower, time: Date.now() })
				return
			}

			// Auth status
			if ((pathname === "/api/auth/status" || pathname === "/api/auth") && method === "GET") {
				const user = await getAuth(req)
				sendJson(res, 200, api.auth.getStatus({ actor: user }))
				return
			}

			// 3. Magic link signin flow
			if (pathname === "/api/signin" && method === "POST") {
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || null
				const ua = req.headers["user-agent"] || null
				try {
					const result = await api.auth.requestSignin({ db, email: body.email, appName, appUrl, ip, ua })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// Polling endpoint for signin
			if (pathname.startsWith("/api/signin/") && method === "GET") {
				const sessionId = pathname.slice(12)
				const session = db.sessions.get(sessionId)
				if (!session) {
					sendJson(res, 404, { error: "Session not found" })
					return
				}
				if (session.verified) {
					sendJson(res, 200, { token: session.token, email: session.email || session.identifier })
					return
				}

				// Long-poll wait for up to 15 seconds
				await new Promise(function(resolve) {
					const timer = setTimeout(function() {
						signinWaiters.delete(sessionId)
						resolve()
					}, 15000)
					signinWaiters.set(sessionId, function() {
						clearTimeout(timer)
						resolve()
					})
				})

				const fresh = db.sessions.get(sessionId)
				if (fresh && fresh.verified) {
					sendJson(res, 200, { token: fresh.token, email: fresh.email || fresh.identifier })
				} else {
					sendJson(res, 202, { status: "pending" })
				}
				return
			}

			// Magic link verification endpoint
			if (pathname.startsWith("/api/verify/")) {
				const sessionId = pathname.slice(12)
				const session = db.sessions.get(sessionId)
				if (!session) {
					sendText(res, 404, "Invalid or expired verification link.")
					return
				}
				if (method === "GET") {
					const verifyPath = join(publicDir, "verify.html")
					if (existsSync(verifyPath)) {
						const html = readFileSync(verifyPath, "utf8")
						const email = session.identifier || session.email || ""
						sendText(res, 200, renderTemplate(html, { EMAIL: email }), "text/html; charset=utf-8")
						return
					}
					sendText(res, 200, "Please submit a POST request to verify your sign-in.")
					return
				}
				if (method === "POST") {
					try {
						const verified = api.auth.verifySession({ db, sessionId })
						// Notify any long-poll waiter
						const waiter = signinWaiters.get(sessionId)
						if (waiter) {
							waiter()
							signinWaiters.delete(sessionId)
						}

						if (req.headers.accept && req.headers.accept.includes("application/json")) {
							sendJson(res, 200, { token: verified.token, user: verified.user })
							return
						}
						sendText(res, 200, `Signed in successfully as ${verified.user.email}, you may close this window at any time.`)
						return
					} catch (err) {
						handleApiError(res, err)
						return
					}
				}
				res.statusCode = 405
				res.setHeader("allow", "GET, POST")
				res.end("Method Not Allowed")
				return
			}

			// Session verification & listing
			if (pathname === "/api/sessions" && method === "GET") {
				const user = await getAuth(req)
				try {
					const all = parsedUrl.searchParams.get("all") === "true" || parsedUrl.searchParams.get("all_users") === "true"
					const userId = parsedUrl.searchParams.get("user_id") || parsedUrl.searchParams.get("user") || parsedUrl.searchParams.get("userId")
					const activeSessions = api.auth.listSessions({ db, actor: user, all, userId })
					sendJson(res, 200, { user: user, sessions: activeSessions })
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/sessions/") && method === "DELETE") {
				const user = await getAuth(req)
				const targetSessionId = pathname.slice(14).trim()
				try {
					const result = api.auth.deleteSession({ db, actor: user, sessionId: targetSessionId })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname === "/api/sessions" && method === "DELETE") {
				const user = await getAuth(req)
				const targetSessionId = parsedUrl.searchParams.get("id") || parsedUrl.searchParams.get("sessionId") || parsedUrl.searchParams.get("session_id")
				const targetToken = parsedUrl.searchParams.get("token")
				try {
					const result = api.auth.deleteSession({ db, actor: user, sessionId: targetSessionId, token: targetToken })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// User profile update
			if (pathname === "/api/user" && method === "PATCH") {
				const user = await getAuth(req)
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				try {
					const updatedUser = api.users.updateUser({ db, actor: user, username: body.username })
					sendJson(res, 200, updatedUser)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// User & Capability Management API (Admin only)
			if (pathname === "/api/users" && method === "GET") {
				const user = await getAuth(req)
				try {
					const usersList = api.users.list({ db, actor: user })
					sendJson(res, 200, usersList)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/users/")) {
				const user = await getAuth(req)
				const subPath = pathname.slice(11).trim()
				if (!subPath) {
					sendJson(res, 400, { error: "User ID or email is required" })
					return
				}
				try {
					if (method === "GET") {
						const target = decodeURIComponent(subPath)
						const targetUser = api.users.get({ db, actor: user, id: target })
						sendJson(res, 200, targetUser)
						return
					}
					if (subPath.endsWith("/grant") && method === "POST") {
						const target = decodeURIComponent(subPath.slice(0, -6).trim())
						const bodyStr = await getBody(req)
						let body = {}
						try { body = JSON.parse(bodyStr) } catch (e) {
							sendJson(res, 400, { error: "Invalid JSON body" })
							return
						}
						const cap = body.capability || body.cap
						const updated = api.users.grantCapability({ db, actor: user, user: target, capability: cap })
						sendJson(res, 200, updated)
						return
					}
					if (subPath.endsWith("/revoke") && method === "POST") {
						const target = decodeURIComponent(subPath.slice(0, -7).trim())
						const bodyStr = await getBody(req)
						let body = {}
						try { body = JSON.parse(bodyStr) } catch (e) {
							sendJson(res, 400, { error: "Invalid JSON body" })
							return
						}
						const cap = body.capability || body.cap
						const updated = api.users.revokeCapability({ db, actor: user, user: target, capability: cap })
						sendJson(res, 200, updated)
						return
					}
					if (subPath.endsWith("/capabilities") && (method === "PUT" || method === "POST")) {
						const target = decodeURIComponent(subPath.slice(0, -13).trim())
						const bodyStr = await getBody(req)
						let body = {}
						try { body = JSON.parse(bodyStr) } catch (e) {
							sendJson(res, 400, { error: "Invalid JSON body" })
							return
						}
						let updated = null
						if (body.action === "revoke" || body.revoke) {
							const cap = body.capability || body.revoke
							if (!cap) {
								sendJson(res, 400, { error: "Capability name is required to revoke" })
								return
							}
							updated = api.users.revokeCapability({ db, actor: user, user: target, capability: cap })
						} else if (body.action === "grant" || body.grant) {
							const cap = body.capability || body.grant
							if (!cap) {
								sendJson(res, 400, { error: "Capability name is required to grant" })
								return
							}
							updated = api.users.grantCapability({ db, actor: user, user: target, capability: cap })
						} else if (Array.isArray(body.capabilities)) {
							updated = api.users.setCapabilities({ db, actor: user, user: target, capabilities: body.capabilities })
						} else if (body.capability) {
							updated = api.users.grantCapability({ db, actor: user, user: target, capability: body.capability })
						} else {
							sendJson(res, 400, { error: "Provide 'capabilities' array or 'capability' with optional action ('grant'/'revoke')" })
							return
						}
						sendJson(res, 200, updated)
						return
					}
					if (method === "PUT" || method === "POST") {
						const target = decodeURIComponent(subPath)
						const bodyStr = await getBody(req)
						let body = {}
						try { body = JSON.parse(bodyStr) } catch (e) {
							sendJson(res, 400, { error: "Invalid JSON body" })
							return
						}
						let updated = null
						if (body.action === "revoke" || body.revoke) {
							const cap = body.capability || body.revoke
							if (!cap) {
								sendJson(res, 400, { error: "Capability name is required to revoke" })
								return
							}
							updated = api.users.revokeCapability({ db, actor: user, user: target, capability: cap })
						} else if (body.action === "grant" || body.grant) {
							const cap = body.capability || body.grant
							if (!cap) {
								sendJson(res, 400, { error: "Capability name is required to grant" })
								return
							}
							updated = api.users.grantCapability({ db, actor: user, user: target, capability: cap })
						} else if (Array.isArray(body.capabilities)) {
							updated = api.users.setCapabilities({ db, actor: user, user: target, capabilities: body.capabilities })
						} else if (body.capability) {
							updated = api.users.grantCapability({ db, actor: user, user: target, capability: body.capability })
						} else {
							sendJson(res, 400, { error: "Provide 'capabilities' array or 'capability' with optional action ('grant'/'revoke')" })
							return
						}
						sendJson(res, 200, updated)
						return
					}
					sendJson(res, 405, { error: "Method Not Allowed" })
					return
				} catch (err) {
					handleApiError(res, err)
					return
				}
			}

			// Ingestion API (CloudEvents, JSON Feed, direct articles)
			if (pathname === "/api/ingest" && method === "POST") {
				const user = await getAuth(req)
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				try {
					const result = await api.articles.ingest({ db, engine, actor: user, data: body })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// Sources CRUD API
			if (pathname === "/api/sources" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				try {
					const mode = parsedUrl.searchParams.get("mode") || parsedUrl.searchParams.get("type")
					const isPublic = parsedUrl.searchParams.has("is_public") ? parsedUrl.searchParams.get("is_public") === "true" : undefined
					const all = parsedUrl.searchParams.get("all") === "true" || parsedUrl.searchParams.get("all_users") === "true"
					const ownerId = parsedUrl.searchParams.get("owner_id") || parsedUrl.searchParams.get("owner") || parsedUrl.searchParams.get("user_id") || parsedUrl.searchParams.get("user")
					const sources = api.sources.list({ db, actor: user, mode, isPublic, all, ownerId })
					sendJson(res, 200, sources)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname === "/api/sources" && method === "POST") {
				const user = await getAuth(req)
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				try {
					const created = api.sources.create({ db, actor: user, data: body })
					sendJson(res, 201, created)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/sources/")) {
				const user = await getAuth(req)
				const sourceId = pathname.slice(13).trim()
				if (!sourceId) {
					sendJson(res, 400, { error: "Source ID is required" })
					return
				}
				try {
					if (method === "GET") {
						const existing = api.sources.get({ db, actor: user, id: sourceId })
						sendJson(res, 200, existing)
						return
					}
					if (method === "PUT" || method === "PATCH") {
						const bodyStr = await getBody(req)
						let body = {}
						try { body = JSON.parse(bodyStr) } catch (e) {
							sendJson(res, 400, { error: "Invalid JSON body" })
							return
						}
						const updated = api.sources.update({ db, actor: user, id: sourceId, data: body })
						sendJson(res, 200, updated)
						return
					}
					if (method === "DELETE") {
						const result = api.sources.deleteSource({ db, actor: user, id: sourceId })
						sendJson(res, 200, result)
						return
					}
					sendJson(res, 405, { error: "Method Not Allowed" })
					return
				} catch (err) {
					handleApiError(res, err)
					return
				}
			}

			// 4. Watchlists API
			if (pathname === "/api/watchlists" && method === "GET") {
				const user = await getAuth(req)
				try {
					const all = parsedUrl.searchParams.get("all") === "true" || parsedUrl.searchParams.get("all_users") === "true"
					const userId = parsedUrl.searchParams.get("user_id") || parsedUrl.searchParams.get("user") || parsedUrl.searchParams.get("userId")
					const enriched = api.watchlists.list({ db, actor: user, all, userId })
					sendJson(res, 200, enriched)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname === "/api/watchlists" && method === "POST") {
				const user = await getAuth(req)
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				if (!body.name || !body.name.trim()) {
					sendJson(res, 400, { error: "Watchlist name is required" })
					return
				}
				try {
					const created = api.watchlists.create({ db, engine, actor: user, data: body, appName })
					sendJson(res, 201, created)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/watchlists/") && method === "GET") {
				const user = await getAuth(req)
				const listId = pathname.slice(16)
				try {
					const list = api.watchlists.get({ db, actor: user, id: listId })
					sendJson(res, 200, list)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/watchlists/") && (method === "PUT" || method === "PATCH")) {
				const user = await getAuth(req)
				const listId = pathname.slice(16)
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				try {
					const updated = api.watchlists.update({ db, engine, actor: user, id: listId, data: body, appName })
					sendJson(res, 200, updated)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/watchlists/") && method === "DELETE") {
				const user = await getAuth(req)
				const listId = pathname.slice(16)
				try {
					const result = api.watchlists.deleteWatchlist({ db, engine, actor: user, id: listId })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// 5. Topics API (Authenticated & Access Controlled)
			if (pathname === "/api/topics" && method === "GET") {
				const user = await getAuth(req)
				try {
					const all = parsedUrl.searchParams.get("all") === "true" || parsedUrl.searchParams.get("all_users") === "true"
					const ownerId = parsedUrl.searchParams.get("owner_id") || parsedUrl.searchParams.get("owner") || parsedUrl.searchParams.get("user_id") || parsedUrl.searchParams.get("user")
					const results = api.topics.list({ db, actor: user, all, owner_id: ownerId })
					sendJson(res, 200, results)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/templates") && method === "GET") {
				const parts = pathname.split("/").filter(Boolean)
				if (parts.length === 2) {
					const templates = api.topics.listTemplates({ db })
					sendJson(res, 200, { templates: templates })
					return
				}
				const templateParam = parts[2]
				try {
					const result = api.topics.getTemplate({ db, template: templateParam })
					sendJson(res, 200, result)
				} catch (err) {
					sendJson(res, 400, { error: `Invalid topic template: '${templateParam}'` })
				}
				return
			}

			if (pathname === "/api/topics" && method === "POST") {
				const user = await getAuth(req)
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				try {
					const result = await api.topics.create({ db, engine, actor: user, data: body })
					sendJson(res, 201, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname === "/api/topics" && (method === "PUT" || method === "DELETE")) {
				sendJson(res, 400, { error: "Topic ID is required in URL path (e.g. /api/topics/:id)" })
				return
			}

			if (pathname.startsWith("/api/topics/") && pathname.endsWith("/entities") && method === "GET") {
				const user = await getAuth(req)
				const topicRef = pathname.slice(12, -9).trim()
				const limit = Math.min(100, parseInt(parsedUrl.searchParams.get("limit") || "20", 10))
				try {
					const entities = api.logs.getEntities({ db, actor: user, topicRef, limit })
					sendJson(res, 200, entities)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/topics/") && pathname.endsWith("/shifts") && method === "GET") {
				const user = await getAuth(req)
				const topicRef = pathname.slice(12, -7).trim()
				const limit = Math.min(100, parseInt(parsedUrl.searchParams.get("limit") || "20", 10))
				try {
					const shifts = api.logs.getShifts({ db, actor: user, topicRef, limit })
					sendJson(res, 200, shifts)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/topics/") && method === "PUT") {
				const user = await getAuth(req)
				const topicRef = pathname.slice(12).trim()
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic ID or reference is required" })
					return
				}
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				try {
					const result = await api.topics.update({ db, engine, actor: user, topicRef, data: body })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/topics/") && pathname.endsWith("/state") && method === "GET") {
				const user = await getAuth(req)
				const topicRef = pathname.slice(12, -6).trim()
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic ID or reference is required" })
					return
				}
				try {
					const result = api.topics.getState({ db, actor: user, topicRef })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/topics/") && method === "GET") {
				const user = await getAuth(req)
				const topicRef = pathname.slice(12).trim()
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic ID or reference is required" })
					return
				}
				const include = parsedUrl.searchParams.get("include")
				try {
					const result = api.topics.get({ db, actor: user, topicRef, include })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname.startsWith("/api/topics/") && method === "DELETE") {
				const user = await getAuth(req)
				const topicRef = pathname.slice(12).trim()
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic ID or reference is required" })
					return
				}
				const force = parsedUrl.searchParams.get("force") === "true" || parsedUrl.searchParams.get("force") === "1"
				try {
					const result = await api.topics.deleteTopic({ db, engine, actor: user, topicRef, force })
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname === "/api/shifts" && method === "GET") {
				const user = await getAuth(req)
				const topicRef = parsedUrl.searchParams.get("topic")
				const limit = Math.min(100, parseInt(parsedUrl.searchParams.get("limit") || "20", 10))
				const all = parsedUrl.searchParams.get("all") === "true" || parsedUrl.searchParams.get("all_users") === "true"
				const ownerId = parsedUrl.searchParams.get("owner_id") || parsedUrl.searchParams.get("owner") || parsedUrl.searchParams.get("user_id") || parsedUrl.searchParams.get("user")
				try {
					const shifts = api.logs.getShifts({ db, actor: user, topicRef, limit, all, ownerId })
					sendJson(res, 200, shifts)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			if (pathname === "/api/articles" && method === "GET") {
				const user = await getAuth(req)
				const topicRef = parsedUrl.searchParams.get("topic")
				const limit = Math.min(200, Math.max(1, parseInt(parsedUrl.searchParams.get("limit") || "20", 10)))
				const offset = Math.max(0, parseInt(parsedUrl.searchParams.get("offset") || "0", 10))
				try {
					const articles = api.articles.list({ db, actor: user, topicRef, limit, offset })
					sendJson(res, 200, articles)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// Topic on-demand backfill
			if ((pathname.startsWith("/api/topics/") && pathname.endsWith("/backfill") && method === "POST") || (pathname === "/api/backfill" && method === "POST")) {
				const user = await getAuth(req)
				let topicRef = ""
				let body = {}
				const bodyStr = await getBody(req)
				if (bodyStr) {
					try { body = JSON.parse(bodyStr) } catch (e) {}
				}
				if (pathname === "/api/backfill") {
					topicRef = body.topic || parsedUrl.searchParams.get("topic") || ""
				} else {
					topicRef = pathname.slice(12, -9).trim()
				}
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic ID or reference is required" })
					return
				}
				const duration = body.duration || parsedUrl.searchParams.get("duration") || "3d"
				const fetchFeeds = body.fetch_feeds !== undefined ? Boolean(body.fetch_feeds) : (parsedUrl.searchParams.get("fetch_feeds") !== null ? parsedUrl.searchParams.get("fetch_feeds") !== "false" : true)
				const rawMax = body.max_articles || parsedUrl.searchParams.get("max_articles") || "100"
				const maxArticles = Math.min(100, Math.max(1, parseInt(rawMax, 10)))
				try {
					const result = await api.topics.backfill({
						db,
						engine,
						actor: user,
						topicRef,
						duration,
						fetchFeeds,
						maxArticles
					})
					sendJson(res, 200, result)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// Execution logs query across 3-stage pipeline
			if (pathname === "/api/logs" && method === "GET") {
				const user = await getAuth(req)
				const stage = parsedUrl.searchParams.get("stage") || "all"
				const limit = Math.min(200, Math.max(1, parseInt(parsedUrl.searchParams.get("limit") || "50", 10)))
				const offset = Math.max(0, parseInt(parsedUrl.searchParams.get("offset") || "0", 10))
				const topicRef = parsedUrl.searchParams.get("topic")
				const minDeltaParam = parsedUrl.searchParams.get("min_delta")
				const matchedParam = parsedUrl.searchParams.get("matched")
				const sinceParam = parsedUrl.searchParams.get("since")
				const untilParam = parsedUrl.searchParams.get("until")
				const all = parsedUrl.searchParams.get("all") === "true" || parsedUrl.searchParams.get("all_users") === "true"
				const ownerId = parsedUrl.searchParams.get("owner_id") || parsedUrl.searchParams.get("owner") || parsedUrl.searchParams.get("user_id") || parsedUrl.searchParams.get("user")
				try {
					const logs = api.logs.list({
						db,
						actor: user,
						topicRef,
						stage,
						articleId: parsedUrl.searchParams.get("article_id") || null,
						minDelta: minDeltaParam !== null ? parseFloat(minDeltaParam) : undefined,
						matched: matchedParam !== null ? (matchedParam === "true" || matchedParam === "1") : undefined,
						since: sinceParam !== null ? parseInt(sinceParam, 10) : undefined,
						until: untilParam !== null ? parseInt(untilParam, 10) : undefined,
						limit,
						offset,
						all,
						ownerId
					})
					sendJson(res, 200, logs)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// Execution errors query (quarantined/failed tasks)
			if (pathname === "/api/errors" && method === "GET") {
				const user = await getAuth(req)
				const limit = Math.min(200, Math.max(1, parseInt(parsedUrl.searchParams.get("limit") || "50", 10)))
				const offset = Math.max(0, parseInt(parsedUrl.searchParams.get("offset") || "0", 10))
				const topicRef = parsedUrl.searchParams.get("topic")
				try {
					const logs = api.logs.list({
						db,
						actor: user,
						topicRef,
						event: "error",
						articleId: parsedUrl.searchParams.get("article_id") || null,
						limit,
						offset
					})
					sendJson(res, 200, logs)
				} catch (err) {
					handleApiError(res, err)
				}
				return
			}

			// Fallback to ecstatic static files
			statics(req, res, function() {
				sendJson(res, 404, { error: "Not Found" })
			})
		} catch (err) {
			console.error("[HTTP Error]", err)
			sendJson(res, 500, { error: err.message })
		}
	}
}
