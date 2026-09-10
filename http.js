import ecstatic from "ecstatic"
import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import * as dbModule from "./db/index.js"
import { getBody, normalizeEmail, sendMail } from "./util.js"
import { parseTopicId, toQualifiedTopicId, formatTopic, validateTopicDefinition, DEFAULT_OWNER } from "./topic.js"
import { listTypeDefinitions, getTypeDefinition, TopicType } from "./types.js"
import { createMcpHandler } from "./mcp.js"
import { createOAuthHandler } from "./oauth.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const publicDir = join(__dirname, "public")

export function createHttpHandler (options = {}) {
	const db = options.db || dbModule
	const engine = options.engine || null
	const appName = options.appName || process.env.APP_NAME || "Sentinel"
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const adminKey = process.env.ADMIN_API_KEY || process.env.SENTINEL_API_KEY || process.env[`${appSlugUpper}_API_KEY`]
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
		if (!token) return null
		if (adminKey && token === adminKey) {
			return { id: "admin", email: `admin@${appSlugLower}.local`, capabilities: ["admin"] }
		}
		const session = db.sessions.getByToken(token)
		if (session && session.verified) {
			const capabilities = Array.isArray(session.capabilities) ? session.capabilities : []
			return {
				id: session.userId,
				email: session.email,
				sessionToken: session.token,
				capabilities: capabilities
			}
		}
		return null
	}

	function hasCapability (user, cap) {
		if (!user || !Array.isArray(user.capabilities)) return false
		return user.capabilities.includes("admin") || user.capabilities.includes(cap)
	}

	function isSubscribed (user) {
		if (!user) return false
		return hasCapability(user, "tester") || hasCapability(user, "subscribed") || hasCapability(user, "pro")
	}

	function resolveTopicRef (topicRef, user) {
		if (!topicRef) return null
		const raw = typeof topicRef === "string" ? topicRef.trim() : ""
		if (user && user.id && (raw.startsWith("~/") || raw.startsWith("~"))) {
			const id = raw.startsWith("~/") ? raw.slice(2).trim() : raw.slice(1).trim()
			if (!id) return null
			return {
				owner_id: user.id,
				id: id,
				full_id: `${user.id}/${id}`
			}
		}
		const parsed = parseTopicId(topicRef)
		if (parsed.owner_id === DEFAULT_OWNER) {
			if (db.topics.get(parsed.id, DEFAULT_OWNER)) {
				return parsed
			}
			if (user && user.id && db.topics.get(parsed.id, user.id)) {
				return {
					...parsed,
					owner_id: user.id,
					full_id: `${user.id}/${parsed.id}`
				}
			}
			const publicTopic = db.topics.getPublic ? db.topics.getPublic(parsed.id) : null
			if (publicTopic) {
				return {
					...parsed,
					owner_id: publicTopic.owner_id,
					full_id: `${publicTopic.owner_id}/${parsed.id}`
				}
			}
		}
		return parsed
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

			// 3. Magic link signin flow
			if (pathname === "/api/signin" && method === "POST") {
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				const email = normalizeEmail(body.email)
				if (!email) {
					sendJson(res, 400, { error: "Valid email address is required" })
					return
				}
				const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || null
				const ua = req.headers["user-agent"] || null
				const session = db.sessions.create({
					identifier: email,
					channel: "email",
					ip: ip,
					ua: ua
				})

				try {
					await sendMail({
						to: email,
						subject: `Sign in to ${appName}`,
						text: `Click here to finish signing in: ${appUrl}/api/verify/${session.id}`
					})
				} catch (mailErr) {
					// In local dev/testing where Mailgun is unconfigured, log banner
					console.log(`[Auth] Verification link for ${email}: ${appUrl}/api/verify/${session.id}`)
				}

				sendJson(res, 200, {
					status: "pending",
					pollUrl: `${appUrl}/api/signin/${session.id}`,
					message: `Verification link sent to: ${email}`
				})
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
					let user = db.users.getByEmail(session.identifier)
					if (!user) {
						user = db.users.findOrCreateByEmail(session.identifier)
					}
					db.sessions.verify({ id: session.id, userId: user.id })

					// Notify any long-poll waiter
					const waiter = signinWaiters.get(session.id)
					if (waiter) {
						waiter()
						signinWaiters.delete(session.id)
					}

					if (req.headers.accept && req.headers.accept.includes("application/json")) {
						sendJson(res, 200, { token: session.token, user: user })
						return
					}
					sendText(res, 200, `Signed in successfully as ${user.email}, you may close this window at any time.`)
					return
				}
				res.statusCode = 405
				res.setHeader("allow", "GET, POST")
				res.end("Method Not Allowed")
				return
			}

			// Session verification & listing
			if (pathname === "/api/sessions" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				const activeSessions = db.sessions.listVerifiedByUserId(user.id)
				sendJson(res, 200, { user: user, sessions: activeSessions })
				return
			}

			if (pathname === "/api/sessions" && method === "DELETE") {
				const user = await getAuth(req)
				if (!user || !user.sessionToken) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				db.sessions.deleteByToken(user.sessionToken)
				sendJson(res, 200, { ok: true, deleted: user.sessionToken })
				return
			}

			// User & Capability Management API (Admin only)
			if (pathname === "/api/users" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				if (!hasCapability(user, "admin")) {
					sendJson(res, 403, { error: "Forbidden: User management is restricted to admin users", code: "FORBIDDEN" })
					return
				}
				const usersList = db.users.list()
				sendJson(res, 200, usersList)
				return
			}

			if (pathname.startsWith("/api/users/")) {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				if (!hasCapability(user, "admin")) {
					sendJson(res, 403, { error: "Forbidden: User management is restricted to admin users", code: "FORBIDDEN" })
					return
				}
				const subPath = pathname.slice(11).trim()
				if (!subPath) {
					sendJson(res, 400, { error: "User ID or email is required" })
					return
				}
				if (method === "GET") {
					const target = decodeURIComponent(subPath)
					const targetUser = db.users.get(target) || db.users.getByEmail(target)
					if (!targetUser) {
						sendJson(res, 404, { error: `User not found: ${target}` })
						return
					}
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
					if (!cap || typeof cap !== "string" || !cap.trim()) {
						sendJson(res, 400, { error: "Capability name is required" })
						return
					}
					const updated = db.users.grantCapability(target, cap.trim())
					if (!updated) {
						sendJson(res, 404, { error: `User not found: ${target}` })
						return
					}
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
					if (!cap || typeof cap !== "string" || !cap.trim()) {
						sendJson(res, 400, { error: "Capability name is required" })
						return
					}
					const updated = db.users.revokeCapability(target, cap.trim())
					if (!updated) {
						sendJson(res, 404, { error: `User not found: ${target}` })
						return
					}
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
						updated = db.users.revokeCapability(target, cap)
					} else if (body.action === "grant" || body.grant) {
						const cap = body.capability || body.grant
						if (!cap) {
							sendJson(res, 400, { error: "Capability name is required to grant" })
							return
						}
						updated = db.users.grantCapability(target, cap)
					} else if (Array.isArray(body.capabilities)) {
						updated = db.users.setCapabilities(target, body.capabilities)
					} else if (body.capability) {
						updated = db.users.grantCapability(target, body.capability)
					} else {
						sendJson(res, 400, { error: "Provide 'capabilities' array or 'capability' with optional action ('grant'/'revoke')" })
						return
					}
					if (!updated) {
						sendJson(res, 404, { error: `User not found: ${target}` })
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
						updated = db.users.revokeCapability(target, cap)
					} else if (body.action === "grant" || body.grant) {
						const cap = body.capability || body.grant
						if (!cap) {
							sendJson(res, 400, { error: "Capability name is required to grant" })
							return
						}
						updated = db.users.grantCapability(target, cap)
					} else if (Array.isArray(body.capabilities)) {
						updated = db.users.setCapabilities(target, body.capabilities)
					} else if (body.capability) {
						updated = db.users.grantCapability(target, body.capability)
					} else {
						sendJson(res, 400, { error: "Provide 'capabilities' array or 'capability' with optional action ('grant'/'revoke')" })
						return
					}
					if (!updated) {
						sendJson(res, 404, { error: `User not found: ${target}` })
						return
					}
					sendJson(res, 200, updated)
					return
				}
				sendJson(res, 405, { error: "Method Not Allowed" })
				return
			}

			// 4. Watchlists API
			if (pathname === "/api/watchlists" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				const lists = db.watchlists.listForUser(user.id)
				const allTheses = db.theses.list()
				const thesesMap = new Map()
				for (const th of allTheses) {
					thesesMap.set(toQualifiedTopicId({ id: th.topic_id, owner_id: th.owner_id }), th)
				}

				const enriched = lists.map(function(list) {
					const enrichedTopics = list.topics.map(function(item) {
						const normalized = db.watchlists.normalizeTopicItem(item, list.min_delta)
						if (!normalized) return item
						const thesis = thesesMap.get(normalized.topic)
						return {
							...normalized,
							score: thesis ? thesis.score : 0.0,
							confidence: thesis ? thesis.confidence : 0.0,
							thesis_summary: thesis ? thesis.thesis_summary : null
						}
					})
					return {
						...list,
						topics: enrichedTopics
					}
				})
				sendJson(res, 200, enriched)
				return
			}

			if (pathname === "/api/watchlists" && method === "POST") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				if (!isSubscribed(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require an active subscription or tester access", code: "FORBIDDEN" })
					return
				}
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
				const emails = Array.isArray(body.emails) && body.emails.length > 0 ? body.emails : (user.email ? [user.email] : [])
				let created = null
				try {
					created = db.watchlists.create({
						user_id: user.id,
						name: body.name,
						topics: body.topics || [],
						emails: emails,
						channels: body.channels || ["email"],
						webhook_url: body.webhook_url || null,
						min_delta: body.min_delta !== undefined ? body.min_delta : 0.05,
						debounce_ms: body.debounce_ms !== undefined ? body.debounce_ms : 15000,
						is_active: body.is_active !== undefined ? body.is_active : true
					})
				} catch (err) {
					sendJson(res, 400, { error: err.message })
					return
				}
				if (engine) {
					if (typeof engine.reloadWatchlists === "function") {
						engine.reloadWatchlists().catch(function(err) {
							console.error("[HTTP] Engine reloadWatchlists error:", err.message)
						})
					} else if (typeof engine.loadActiveWatchlistTopics === "function") {
						engine.loadActiveWatchlistTopics()
					}
				}
				sendJson(res, 201, created)
				return
			}

			if (pathname.startsWith("/api/watchlists/") && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				const listId = pathname.slice(16)
				const list = db.watchlists.get(listId)
				if (!list || (list.user_id !== user.id && !hasCapability(user, "admin"))) {
					sendJson(res, 404, { error: "Watchlist not found" })
					return
				}
				sendJson(res, 200, list)
				return
			}

			if (pathname.startsWith("/api/watchlists/") && (method === "PUT" || method === "PATCH")) {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				if (!isSubscribed(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require an active subscription or tester access", code: "FORBIDDEN" })
					return
				}
				const listId = pathname.slice(16)
				const existing = db.watchlists.get(listId)
				if (!existing || (existing.user_id !== user.id && !hasCapability(user, "admin"))) {
					sendJson(res, 404, { error: "Watchlist not found" })
					return
				}
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				let updated = null
				try {
					updated = db.watchlists.update(listId, body)
				} catch (err) {
					sendJson(res, 400, { error: err.message })
					return
				}
				if (engine) {
					if (typeof engine.reloadWatchlists === "function") {
						engine.reloadWatchlists().catch(function(err) {
							console.error("[HTTP] Engine reloadWatchlists error:", err.message)
						})
					} else if (typeof engine.loadActiveWatchlistTopics === "function") {
						engine.loadActiveWatchlistTopics()
					}
				}
				sendJson(res, 200, updated)
				return
			}

			if (pathname.startsWith("/api/watchlists/") && method === "DELETE") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				if (!isSubscribed(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require an active subscription or tester access", code: "FORBIDDEN" })
					return
				}
				const listId = pathname.slice(16)
				const existing = db.watchlists.get(listId)
				if (!existing || (existing.user_id !== user.id && !hasCapability(user, "admin"))) {
					sendJson(res, 404, { error: "Watchlist not found" })
					return
				}
				db.watchlists.delete(listId)
				if (engine) {
					if (typeof engine.reloadWatchlists === "function") {
						engine.reloadWatchlists().catch(function(err) {
							console.error("[HTTP] Engine reloadWatchlists error:", err.message)
						})
					} else if (typeof engine.loadActiveWatchlistTopics === "function") {
						engine.loadActiveWatchlistTopics()
					}
				}
				sendJson(res, 200, { ok: true, deleted: listId })
				return
			}

			// 5. Topics API (Authenticated & Access Controlled)
			if (pathname === "/api/topics" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				const allTopics = hasCapability(user, "admin") ? db.topics.list() : db.topics.list({ owner_id: user.id })
				const allTheses = db.theses.list()
				const thesesMap = new Map()
				for (const th of allTheses) {
					thesesMap.set(toQualifiedTopicId({ id: th.topic_id, owner_id: th.owner_id }), th)
				}
				const results = allTopics.map(function(t) {
					const th = thesesMap.get(toQualifiedTopicId(t))
					return {
						...t,
						score: th ? th.score : 0.0,
						confidence: th ? th.confidence : 0.0,
						updated_at: th ? th.updated_at : t.updated_at
					}
				})
				sendJson(res, 200, results.map(formatTopic))
				return
			}

			if (pathname.startsWith("/api/types") && method === "GET") {
				const parts = pathname.split("/").filter(Boolean)
				const evalModeParam = parsedUrl.searchParams.get("eval_mode") || "sentiment"
				if (parts.length === 2) {
					sendJson(res, 200, { types: listTypeDefinitions(evalModeParam) })
					return
				}
				const typeParam = parts[2]
				const result = getTypeDefinition(typeParam, evalModeParam)
				if (!result) {
					sendJson(res, 400, { error: `Invalid topic type: '${typeParam}'. Expected one of: ${Object.values(TopicType).join(", ")}` })
					return
				}
				sendJson(res, 200, result)
				return
			}

			if (pathname === "/api/topics" && method === "POST") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				if (!isSubscribed(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require an active subscription or tester access", code: "FORBIDDEN" })
					return
				}
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				const rawId = (body.id || "").trim()
				if (!rawId) {
					sendJson(res, 400, { error: "Topic ID is required" })
					return
				}
				let targetOwner = user.id
				let topicId = rawId
				if (rawId.startsWith("~/") || rawId.startsWith("~")) {
					topicId = rawId.startsWith("~/") ? rawId.slice(2).trim() : rawId.slice(1).trim()
					targetOwner = user.id
				} else if (rawId.includes("/")) {
					const parsed = parseTopicId(rawId)
					topicId = parsed.id
					targetOwner = parsed.owner_id
				} else if (body.owner_id !== undefined) {
					targetOwner = body.owner_id
				}
				if (targetOwner !== user.id && !hasCapability(user, "admin")) {
					sendJson(res, 403, { error: `Forbidden: Cannot create topic under namespace '${targetOwner}'` })
					return
				}
				const ownerId = targetOwner
				const queries = {
					keywords: Array.isArray(body.keywords) ? body.keywords : [],
					tickers: Array.isArray(body.tickers) ? body.tickers : []
				}
				const sources = Array.isArray(body.sources) ? body.sources : null
				const prompts = (typeof body.prompts === "object" && body.prompts !== null) ? body.prompts : {}
				const dependencies = (typeof body.dependencies === "object" && body.dependencies !== null) ? body.dependencies : {}
				const config = (typeof body.config === "object" && body.config !== null) ? body.config : {}
				const isPublic = body.is_public ? 1 : 0
				const evalMode = body.eval_mode || "sentiment"
				const topicType = body.type || "CUSTOM"
				const topicDef = {
					id: topicId,
					owner_id: ownerId,
					name: body.name || topicId,
					description: body.description || "",
					type: topicType,
					eval_mode: evalMode,
					is_public: isPublic,
					keywords: queries.keywords,
					tickers: queries.tickers,
					sources: sources,
					prompts: prompts,
					dependencies: dependencies,
					config: config,
					queries_json: queries,
					sources_json: sources,
					prompts_json: prompts,
					dependencies_json: dependencies,
					config_json: config,
					updated_at: Date.now()
				}
				try {
					validateTopicDefinition(topicDef)
					let resultTopic
					if (engine && typeof engine.registerTopic === "function") {
						const reg = await engine.registerTopic(topicDef)
						resultTopic = reg.topic
					} else {
						resultTopic = db.topics.upsert(topicDef)
					}
					if (engine && engine.dagResolver?.clearCache) {
						engine.dagResolver.clearCache()
					}
					sendJson(res, 201, formatTopic(resultTopic))
				} catch (err) {
					sendJson(res, 400, { error: err.message })
				}
				return
			}

			if (pathname === "/api/topics" && (method === "PUT" || method === "DELETE")) {
				sendJson(res, 400, { error: "Topic ID is required in URL path (e.g. /api/topics/:id)" })
				return
			}

			if (pathname.startsWith("/api/topics/") && method === "PUT") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				if (!isSubscribed(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require an active subscription or tester access", code: "FORBIDDEN" })
					return
				}
				const topicRef = pathname.slice(12).trim()
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic ID or reference is required" })
					return
				}
				const parsed = resolveTopicRef(topicRef, user)
				if (!parsed || !parsed.id) {
					sendJson(res, 400, { error: `Invalid topic reference: ${topicRef}` })
					return
				}
				if (parsed.owner_id !== user.id && !hasCapability(user, "admin")) {
					sendJson(res, 403, { error: `Forbidden. Access to topic denied: ${topicRef}` })
					return
				}
				const existing = db.topics.get(parsed.id, parsed.owner_id)
				if (!existing) {
					sendJson(res, 404, { error: `Topic not found: ${topicRef}` })
					return
				}
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				const queries = {
					keywords: Array.isArray(body.keywords) ? body.keywords : (existing.queries_json?.keywords || []),
					tickers: Array.isArray(body.tickers) ? body.tickers : (existing.queries_json?.tickers || [])
				}
				const sources = body.sources !== undefined ? (Array.isArray(body.sources) ? body.sources : null) : existing.sources_json
				const prompts = body.prompts !== undefined ? body.prompts : existing.prompts_json
				const dependencies = body.dependencies !== undefined ? body.dependencies : existing.dependencies_json
				const config = body.config !== undefined ? body.config : existing.config_json
				const isPublic = body.is_public !== undefined ? (body.is_public ? 1 : 0) : existing.is_public
				const evalMode = body.eval_mode !== undefined ? body.eval_mode : existing.eval_mode
				const topicType = body.type !== undefined ? body.type : existing.type
				const topicDef = {
					id: parsed.id,
					owner_id: parsed.owner_id,
					name: body.name !== undefined ? body.name : existing.name,
					description: body.description !== undefined ? body.description : existing.description,
					type: topicType,
					eval_mode: evalMode,
					is_public: isPublic,
					keywords: queries.keywords,
					tickers: queries.tickers,
					sources: sources,
					prompts: prompts,
					dependencies: dependencies,
					config: config,
					queries_json: queries,
					sources_json: sources,
					prompts_json: prompts,
					dependencies_json: dependencies,
					config_json: config,
					updated_at: Date.now()
				}
				try {
					validateTopicDefinition(topicDef)
					let resultTopic
					if (engine && typeof engine.registerTopic === "function") {
						const reg = await engine.registerTopic(topicDef)
						resultTopic = reg.topic
					} else {
						resultTopic = db.topics.upsert(topicDef)
					}
					if (engine && engine.dagResolver?.clearCache) {
						engine.dagResolver.clearCache()
					}
					sendJson(res, 200, formatTopic(resultTopic))
				} catch (err) {
					sendJson(res, 400, { error: err.message })
				}
				return
			}

			if (pathname.startsWith("/api/topics/") && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				const topicRef = pathname.slice(12).trim()
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic ID or reference is required" })
					return
				}
				const parsed = resolveTopicRef(topicRef, user)
				if (!parsed || !parsed.id) {
					sendJson(res, 400, { error: `Invalid topic reference: ${topicRef}` })
					return
				}
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const thesis = db.theses.get(parsed.id, parsed.owner_id)
				if (!topic && !thesis) {
					sendJson(res, 404, { error: `Topic not found: ${topicRef}` })
					return
				}
				const isAllowed = topic?.is_public === 1 || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
					return
				}
				sendJson(res, 200, { topic: formatTopic(topic), thesis: thesis })
				return
			}

			if (pathname.startsWith("/api/topics/") && method === "DELETE") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				if (!isSubscribed(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require an active subscription or tester access", code: "FORBIDDEN" })
					return
				}
				const topicRef = pathname.slice(12).trim()
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic ID or reference is required" })
					return
				}
				const parsed = resolveTopicRef(topicRef, user)
				if (!parsed || !parsed.id) {
					sendJson(res, 400, { error: `Invalid topic reference: ${topicRef}` })
					return
				}
				if (parsed.owner_id !== user.id && !hasCapability(user, "admin")) {
					sendJson(res, 403, { error: `Forbidden. Access to delete topic denied: ${topicRef}` })
					return
				}
				const existing = db.topics.get(parsed.id, parsed.owner_id)
				if (!existing) {
					sendJson(res, 404, { error: `Topic not found: ${topicRef}` })
					return
				}
				const force = parsedUrl.searchParams.get("force") === "true" || parsedUrl.searchParams.get("force") === "1"
				try {
					if (engine && typeof engine.deleteTopic === "function") {
						await engine.deleteTopic(toQualifiedTopicId(parsed), { force: force })
					} else {
						db.topics.deleteTopic(parsed.id, parsed.owner_id, { force: force })
					}
					if (engine && engine.dagResolver?.clearCache) {
						engine.dagResolver.clearCache()
					}
					sendJson(res, 200, { ok: true, deleted: toQualifiedTopicId(parsed) })
				} catch (err) {
					sendJson(res, 400, { error: err.message })
				}
				return
			}

			if (pathname === "/api/shifts" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				const topicRef = parsedUrl.searchParams.get("topic")
				const limit = Math.min(100, parseInt(parsedUrl.searchParams.get("limit") || "20", 10))
				let shifts = []
				if (topicRef) {
					const parsed = resolveTopicRef(topicRef, user)
					const topic = db.topics.get(parsed.id, parsed.owner_id)
					const isAllowed = topic?.is_public === 1 || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
					if (!isAllowed) {
						sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
						return
					}
					shifts = db.shifts.getRecent(parsed.id, parsed.owner_id, limit)
				} else {
					shifts = db.shifts.getRecent(null, null, limit, { userId: user.id, isAdmin: hasCapability(user, "admin") })
				}
				sendJson(res, 200, shifts)
				return
			}

			if (pathname === "/api/articles" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				const topicRef = parsedUrl.searchParams.get("topic")
				const limit = Math.min(100, parseInt(parsedUrl.searchParams.get("limit") || "20", 10))
				let articles = []
				if (topicRef) {
					const parsed = resolveTopicRef(topicRef, user)
					const topic = db.topics.get(parsed.id, parsed.owner_id)
					const isAllowed = topic?.is_public === 1 || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
					if (!isAllowed) {
						sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
						return
					}
					articles = db.articles.getArticlesForTopic(parsed.id, parsed.owner_id, limit)
				} else {
					articles = db.articles.getRecent ? db.articles.getRecent(limit, { userId: user.id, isAdmin: hasCapability(user, "admin") }) : []
				}
				sendJson(res, 200, articles)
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
