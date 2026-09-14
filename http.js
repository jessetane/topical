import ecstatic from "ecstatic"
import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import * as dbModule from "./db/index.js"
import { getBody, normalizeEmail, sendMail } from "./util.js"
import { parseTopicId, toQualifiedTopicId, formatTopic, validateTopicDefinition, DEFAULT_OWNER, listTemplates, getTemplate } from "./topic.js"
import { resolveTopicRef as resolveTopicRefUtil, validateAndQualifyWatchlistTopics as validateAndQualifyWatchlistTopicsUtil } from "./resolver.js"
import { createMcpHandler } from "./mcp.js"
import { createOAuthHandler } from "./oauth.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const publicDir = join(__dirname, "public")

export function createHttpHandler (options = {}) {
	const db = options.db || dbModule
	const engine = options.engine || null
	const appName = options.appName || process.env.APP_NAME || ""
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const adminKey = options.adminKey || process.env.ADMIN_API_KEY || (appSlugUpper ? process.env[`${appSlugUpper}_API_KEY`] : null)
	const mcpHandler = createMcpHandler({ db, engine, appName, appUrl })
	const oauthHandler = createOAuthHandler({ db, appName, appUrl })

	function resolveTopicRef (topicRef, user) {
		return resolveTopicRefUtil(topicRef, user, db)
	}

	function validateAndQualifyWatchlistTopics (topics, user) {
		return validateAndQualifyWatchlistTopicsUtil(topics, user, db)
	}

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

			// User profile update
			if (pathname === "/api/user" && method === "PATCH") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				if (body.username) {
					try {
						db.users.updateUsername(user.id, body.username)
					} catch (err) {
						sendJson(res, 400, { error: err.message })
						return
					}
				}
				const updatedUser = db.users.get(user.id)
				sendJson(res, 200, updatedUser)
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

			// Ingestion API (CloudEvents, JSON Feed, direct articles)
			if (pathname === "/api/ingest" && method === "POST") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
					return
				}
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				let articles = []
				if (Array.isArray(body)) {
					articles = body
				} else if (body.items && Array.isArray(body.items)) {
					articles = body.items.map(function(item) {
						return {
							id: item.id,
							title: item.title,
							content: item.content_text || item.content_html || item.content || item.summary || "",
							url: item.url || item.external_url || "",
							source: body.title || "json_feed",
							published_at: item.date_published ? new Date(item.date_published).getTime() : Date.now()
						}
					})
				} else if (body.specversion && body.data) {
					articles = Array.isArray(body.data) ? body.data : [body.data]
				} else if (body.title) {
					articles = [body]
				}
				if (articles.length === 0) {
					sendJson(res, 400, { error: "No articles found in payload" })
					return
				}
				const normalizedArticles = articles.map(function(a) {
					return {
						id: a.id || `art_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
						title: a.title || "",
						content: a.content || a.body || "",
						url: a.url || "",
						source: a.source || "ingest_api",
						published_at: a.published_at ? Number(a.published_at) : Date.now()
					}
				})
				let routedCount = 0
				if (engine && typeof engine.ingestArticles === "function") {
					const result = await engine.ingestArticles(normalizedArticles)
					routedCount = result?.routedCount || (Array.isArray(result) ? result.length : normalizedArticles.length)
				} else if (db.articles) {
					for (const art of normalizedArticles) {
						db.articles.insert(art)
					}
				}
				sendJson(res, 200, { ok: true, count: normalizedArticles.length, routed_count: routedCount })
				return
			}

			// Sources CRUD API
			if (pathname === "/api/sources" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				const isAdmin = hasCapability(user, "admin")
				const filter = {}
				const mode = parsedUrl.searchParams.get("mode") || parsedUrl.searchParams.get("type")
				if (mode) filter.mode = mode
				if (parsedUrl.searchParams.has("is_public")) filter.isPublic = parsedUrl.searchParams.get("is_public") === "true"
				if (!isAdmin) {
					filter.ownerId = user.id
					filter.isPublic = true
				}
				const sources = db.sources ? db.sources.list(filter) : []
				sendJson(res, 200, sources)
				return
			}

			if (pathname === "/api/sources" && method === "POST") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
					return
				}
				const bodyStr = await getBody(req)
				let body = {}
				try { body = JSON.parse(bodyStr) } catch (e) {
					sendJson(res, 400, { error: "Invalid JSON body" })
					return
				}
				if (!body.id || !body.name) {
					sendJson(res, 400, { error: "Source id and name are required" })
					return
				}
				const ownerId = (hasCapability(user, "admin") && body.owner_id !== undefined) ? body.owner_id : user.id
				try {
					const created = db.sources.create({
						id: body.id,
						owner_id: ownerId,
						name: body.name,
						description: body.description || "",
						mode: body.mode || "pull",
						url: body.url || null,
						parameters: body.parameters || null,
						is_public: body.is_public ? 1 : 0
					})
					sendJson(res, 201, created)
				} catch (err) {
					sendJson(res, 400, { error: err.message })
				}
				return
			}

			if (pathname.startsWith("/api/sources/")) {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized" })
					return
				}
				const sourceId = pathname.slice(13).trim()
				if (!sourceId) {
					sendJson(res, 400, { error: "Source ID is required" })
					return
				}
				const existing = db.sources.get(sourceId, user.id) || (db.sources.get(sourceId, "")?.is_public ? db.sources.get(sourceId, "") : null) || (hasCapability(user, "admin") ? db.sources.get(sourceId, "") : null)
				if (!existing && method === "GET") {
					sendJson(res, 404, { error: `Source not found: ${sourceId}` })
					return
				}
				if (method === "GET") {
					sendJson(res, 200, existing)
					return
				}
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
					return
				}
				const targetOwner = existing ? existing.owner_id : user.id
				if (targetOwner !== user.id && !hasCapability(user, "admin")) {
					sendJson(res, 403, { error: "Forbidden: Access denied" })
					return
				}
				if (method === "PUT" || method === "PATCH") {
					const bodyStr = await getBody(req)
					let body = {}
					try { body = JSON.parse(bodyStr) } catch (e) {
						sendJson(res, 400, { error: "Invalid JSON body" })
						return
					}
					const updated = db.sources.update(sourceId, targetOwner, body)
					if (!updated) {
						sendJson(res, 404, { error: `Source not found: ${sourceId}` })
						return
					}
					sendJson(res, 200, updated)
					return
				}
				if (method === "DELETE") {
					const deleted = db.sources.delete(sourceId, targetOwner)
					if (!deleted) {
						sendJson(res, 404, { error: `Source not found: ${sourceId}` })
						return
					}
					sendJson(res, 200, { ok: true, deleted: sourceId })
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
						const normalized = db.watchlists.normalizeTopicItem(item, list.triggers)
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
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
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
					const topics = body.topics !== undefined ? validateAndQualifyWatchlistTopics(body.topics, user) : []
					created = db.watchlists.create({
						user_id: user.id,
						name: body.name,
						topics: topics,
						emails: emails,
						channels: body.channels || ["email"],
						webhook_url: body.webhook_url || null,
						min_delta: body.min_delta !== undefined ? body.min_delta : null,
						min_confidence: body.min_confidence !== undefined ? body.min_confidence : null,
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
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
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
					if (body.topics !== undefined) {
						body.topics = validateAndQualifyWatchlistTopics(body.topics, user)
					}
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
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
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

			if ((pathname.startsWith("/api/templates") || pathname.startsWith("/api/types")) && method === "GET") {
				const parts = pathname.split("/").filter(Boolean)
				if (parts.length === 2) {
					sendJson(res, 200, { templates: listTemplates(db), types: listTemplates(db) })
					return
				}
				const templateParam = parts[2]
				const result = getTemplate(templateParam, db)
				if (!result) {
					sendJson(res, 400, { error: `Invalid topic template: '${templateParam}'` })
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
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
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
				let extendsRef = body.extends || (body.type && body.type !== "CUSTOM" ? body.type : null)
				if (extendsRef && (extendsRef === "CUSTOM" || extendsRef === "custom")) {
					extendsRef = null
				}
				if (extendsRef && !getTemplate(extendsRef, db)) {
					sendJson(res, 400, { error: `Invalid template reference: ${extendsRef}` })
					return
				}
				const sources = Array.isArray(body.sources) ? body.sources : null
				const dependencies = (typeof body.dependencies === "object" && body.dependencies !== null) ? body.dependencies : {}
				const config = (typeof body.config === "object" && body.config !== null) ? body.config : {}
				const isPublic = body.is_public ? 1 : 0
				let routing = body.routing !== undefined ? body.routing : null
				let processing = body.processing !== undefined ? body.processing : null
				let analysis = body.analysis !== undefined ? body.analysis : null
				let synthesis = body.synthesis !== undefined ? body.synthesis : null
				if (body.prompts && typeof body.prompts === "object") {
					if (body.prompts.routing_rules && !routing) routing = { rules: body.prompts.routing_rules }
					if (body.prompts.evaluation_rules && !analysis) analysis = { rules: body.prompts.evaluation_rules }
					if (body.prompts.extract && !processing) processing = { extract: body.prompts.extract }
				}
				if (body.eval_mode === "signal" && !processing) {
					processing = { rules: body.description || "" }
				}
				const topicDef = {
					id: topicId,
					owner_id: targetOwner,
					name: body.name || topicId,
					description: body.description || "",
					extends: extendsRef,
					is_template: body.is_template ? 1 : 0,
					is_public: isPublic,
					keywords: Array.isArray(body.keywords) ? body.keywords : [],
					tickers: Array.isArray(body.tickers) ? body.tickers : [],
					sources: sources,
					routing: routing,
					processing: processing,
					analysis: analysis,
					synthesis: synthesis,
					dependencies: dependencies,
					config: config,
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

			if (pathname.startsWith("/api/topics/") && pathname.endsWith("/entities") && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized." })
					return
				}
				const topicRef = pathname.slice(12, -9).trim()
				const parsed = resolveTopicRef(topicRef, user)
				if (!parsed || !parsed.id) {
					sendJson(res, 400, { error: `Invalid topic reference: ${topicRef}` })
					return
				}
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
					return
				}
				const limit = Math.min(100, parseInt(parsedUrl.searchParams.get("limit") || "20", 10))
				const entities = db.evaluations.getEntitiesForTopic(parsed.id, parsed.owner_id, { limit })
				sendJson(res, 200, entities)
				return
			}

			if (pathname.startsWith("/api/topics/") && pathname.endsWith("/shifts") && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized." })
					return
				}
				const topicRef = pathname.slice(12, -7).trim()
				const parsed = resolveTopicRef(topicRef, user)
				if (!parsed || !parsed.id) {
					sendJson(res, 400, { error: `Invalid topic reference: ${topicRef}` })
					return
				}
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
					return
				}
				const limit = Math.min(100, parseInt(parsedUrl.searchParams.get("limit") || "20", 10))
				const shifts = db.evaluations.getShifts(parsed.id, parsed.owner_id, limit)
				sendJson(res, 200, shifts)
				return
			}

			if (pathname.startsWith("/api/topics/") && method === "PUT") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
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
				let extendsRef = body.extends !== undefined ? body.extends : (body.type && body.type !== "CUSTOM" ? body.type : existing.extends)
				if (extendsRef && (extendsRef === "CUSTOM" || extendsRef === "custom")) {
					extendsRef = null
				}
				if (extendsRef && !getTemplate(extendsRef, db)) {
					sendJson(res, 400, { error: `Invalid template reference: ${extendsRef}` })
					return
				}
				const topicDef = {
					id: parsed.id,
					owner_id: parsed.owner_id,
					name: body.name !== undefined ? body.name : existing.name,
					description: body.description !== undefined ? body.description : existing.description,
					extends: extendsRef,
					is_template: body.is_template !== undefined ? (body.is_template ? 1 : 0) : (existing.is_template ? 1 : 0),
					is_public: body.is_public !== undefined ? (body.is_public ? 1 : 0) : (existing.is_public ? 1 : 0),
					keywords: body.keywords !== undefined ? (Array.isArray(body.keywords) ? body.keywords : []) : existing.keywords,
					tickers: body.tickers !== undefined ? (Array.isArray(body.tickers) ? body.tickers : []) : existing.tickers,
					sources: body.sources !== undefined ? (Array.isArray(body.sources) ? body.sources : null) : existing.sources,
					routing: body.routing !== undefined ? body.routing : existing.routing,
					processing: body.processing !== undefined ? body.processing : existing.processing,
					analysis: body.analysis !== undefined ? body.analysis : existing.analysis,
					synthesis: body.synthesis !== undefined ? body.synthesis : existing.synthesis,
					dependencies: body.dependencies !== undefined ? body.dependencies : existing.dependencies,
					config: body.config !== undefined ? body.config : existing.config,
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
				const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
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
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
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
					const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
					if (!isAllowed) {
						sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
						return
					}
					shifts = db.evaluations.getShifts(parsed.id, parsed.owner_id, limit)
				} else {
					shifts = db.evaluations.getShifts(null, null, limit, { userId: user.id, isAdmin: hasCapability(user, "admin") })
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
				const limit = Math.min(200, Math.max(1, parseInt(parsedUrl.searchParams.get("limit") || "20", 10)))
				const offset = Math.max(0, parseInt(parsedUrl.searchParams.get("offset") || "0", 10))
				let topicId = null
				let ownerId = null
				if (topicRef) {
					const parsed = resolveTopicRef(topicRef, user)
					const topic = db.topics.get(parsed.id, parsed.owner_id)
					const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
					if (!isAllowed) {
						sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
						return
					}
					topicId = parsed.id
					ownerId = parsed.owner_id
				}
				const articles = db.articles ? db.articles.getArticles({ topicId, ownerId, limit, offset }) : []
				sendJson(res, 200, articles)
				return
			}

			// Topic on-demand backfill
			if ((pathname.startsWith("/api/topics/") && pathname.endsWith("/backfill") && method === "POST") || (pathname === "/api/backfill" && method === "POST")) {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
					return
				}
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
				const parsed = resolveTopicRef(topicRef, user)
				if (!parsed || !parsed.id) {
					sendJson(res, 400, { error: `Invalid topic reference: ${topicRef}` })
					return
				}
				const existing = db.topics.get(parsed.id, parsed.owner_id)
				if (!existing) {
					sendJson(res, 404, { error: `Topic not found: ${topicRef}` })
					return
				}
				const isOwner = parsed.owner_id === user.id
				const isAdmin = hasCapability(user, "admin")
				if (parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === "") {
					if (!isAdmin) {
						sendJson(res, 403, { error: "Forbidden: Only admins can backfill shared/public topics." })
						return
					}
				} else if (!isOwner && !isAdmin) {
					sendJson(res, 403, { error: `Forbidden: Access to private topic denied: ${topicRef}` })
					return
				}
				const duration = body.duration || parsedUrl.searchParams.get("duration") || "3d"
				const fetchFeeds = body.fetch_feeds !== undefined ? Boolean(body.fetch_feeds) : (parsedUrl.searchParams.get("fetch_feeds") !== null ? parsedUrl.searchParams.get("fetch_feeds") !== "false" : true)
				const rawMax = body.max_articles || parsedUrl.searchParams.get("max_articles") || "100"
				const maxArticles = Math.min(100, Math.max(1, parseInt(rawMax, 10)))
				try {
					if (engine && typeof engine.backfillTopic === "function") {
						const result = await engine.backfillTopic(toQualifiedTopicId(parsed), {
							duration: duration,
							fetchFeeds: fetchFeeds,
							maxArticles: maxArticles
						})
						sendJson(res, 200, result)
						return
					}
					sendJson(res, 503, { error: "Engine backfill is unavailable in standalone mode." })
				} catch (err) {
					sendJson(res, 400, { error: err.message })
				}
				return
			}

			// Execution logs query across 4-stage pipeline
			if (pathname === "/api/logs" && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				const stage = parsedUrl.searchParams.get("stage") || "all"
				const limit = Math.min(200, Math.max(1, parseInt(parsedUrl.searchParams.get("limit") || "50", 10)))
				const offset = Math.max(0, parseInt(parsedUrl.searchParams.get("offset") || "0", 10))
				let topicId = null
				let ownerId = null
				const topicRef = parsedUrl.searchParams.get("topic")
				if (topicRef) {
					const parsed = resolveTopicRef(topicRef, user)
					const topic = db.topics.get(parsed.id, parsed.owner_id)
					const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
					if (!isAllowed) {
						sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
						return
					}
					topicId = parsed.id
					ownerId = parsed.owner_id
				}
				const minDeltaParam = parsedUrl.searchParams.get("min_delta")
				const matchedParam = parsedUrl.searchParams.get("matched")
				const sinceParam = parsedUrl.searchParams.get("since")
				const untilParam = parsedUrl.searchParams.get("until")
				const options = {
					topicId,
					ownerId,
					stage,
					articleId: parsedUrl.searchParams.get("article_id") || null,
					minDelta: minDeltaParam !== null ? parseFloat(minDeltaParam) : null,
					significance: parsedUrl.searchParams.get("significance") || null,
					matched: matchedParam !== null ? (matchedParam === "true" || matchedParam === "1") : null,
					since: sinceParam !== null ? parseInt(sinceParam, 10) : null,
					until: untilParam !== null ? parseInt(untilParam, 10) : null,
					limit,
					offset,
					userId: user.id,
					isAdmin: hasCapability(user, "admin")
				}
				let logs = []
				if (stage === "routing") {
					logs = db.routing ? db.routing.getLogs(options) : []
				} else if (stage === "processing" || stage === "analysis" || stage === "synthesis") {
					logs = db.evaluations ? db.evaluations.getLogs(options) : []
				} else {
					const routingLogs = db.routing ? db.routing.getLogs({ ...options, limit: limit + offset, offset: 0 }) : []
					const evalLogs = db.evaluations ? db.evaluations.getLogs({ ...options, limit: limit + offset, offset: 0 }) : []
					const merged = [...routingLogs, ...evalLogs].sort(function (a, b) {
						return (b.created_at || 0) - (a.created_at || 0)
					})
					logs = merged.slice(offset, offset + limit)
				}
				sendJson(res, 200, logs)
				return
			}

			// Execution errors query (quarantined/failed tasks)
			if ((pathname === "/api/errors" || pathname === "/api/execution-errors") && method === "GET") {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				const limit = Math.min(200, Math.max(1, parseInt(parsedUrl.searchParams.get("limit") || "50", 10)))
				const offset = Math.max(0, parseInt(parsedUrl.searchParams.get("offset") || "0", 10))
				const stage = parsedUrl.searchParams.get("stage") || "all"
				let topicId = null
				let ownerId = null
				const topicRef = parsedUrl.searchParams.get("topic")
				if (topicRef) {
					const parsed = resolveTopicRef(topicRef, user)
					const topic = db.topics.get(parsed.id, parsed.owner_id)
					const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
					if (!isAllowed) {
						sendJson(res, 403, { error: `Forbidden. Access to private topic denied: ${topicRef}` })
						return
					}
					topicId = parsed.id
					ownerId = parsed.owner_id
				}
				const options = {
					topicId,
					ownerId,
					stage: stage !== "all" ? stage : undefined,
					significance: "ERROR",
					articleId: parsedUrl.searchParams.get("article_id") || null,
					limit,
					offset,
					userId: user.id,
					isAdmin: hasCapability(user, "admin")
				}
				let logs = []
				if (stage === "routing") {
					logs = db.routing ? db.routing.getLogs(options) : []
				} else if (stage === "processing" || stage === "analysis" || stage === "synthesis") {
					logs = db.evaluations ? db.evaluations.getLogs(options) : []
				} else {
					logs = db.evaluations ? db.evaluations.getLogs(options) : []
				}
				sendJson(res, 200, logs)
				return
			}

			// Retry execution errors
			if (((pathname === "/api/errors/retry" || pathname === "/api/execution-errors/retry") && method === "POST") || (pathname.startsWith("/api/topics/") && pathname.endsWith("/retry") && method === "POST")) {
				const user = await getAuth(req)
				if (!user) {
					sendJson(res, 401, { error: "Unauthorized. Provide Authorization: Bearer <token> or X-API-Key." })
					return
				}
				if (!isPaid(user)) {
					sendJson(res, 403, { error: "Forbidden: Write operations require a paid account", code: "FORBIDDEN" })
					return
				}
				const bodyStr = await getBody(req)
				let body = {}
				if (bodyStr) {
					try { body = JSON.parse(bodyStr) } catch (e) {}
				}
				let topicRef = ""
				if (pathname.startsWith("/api/topics/") && pathname.endsWith("/retry")) {
					topicRef = pathname.slice(12, -6).trim()
				} else {
					topicRef = body.topic || parsedUrl.searchParams.get("topic") || ""
				}
				if (!topicRef) {
					sendJson(res, 400, { error: "Topic is required" })
					return
				}
				const parsed = resolveTopicRef(topicRef, user)
				if (!parsed || !parsed.id) {
					sendJson(res, 400, { error: `Invalid topic reference: ${topicRef}` })
					return
				}
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					sendJson(res, 403, { error: `Forbidden: Access to private topic denied: ${topicRef}` })
					return
				}
				const articleId = body.article_id || parsedUrl.searchParams.get("article_id") || null
				let retriedCount = 0
				if (engine && typeof engine.retryExecutionErrors === "function") {
					const resRetry = await engine.retryExecutionErrors(toQualifiedTopicId(parsed), articleId)
					retriedCount = resRetry ? resRetry.retried : 0
				} else {
					if (articleId) {
						const resDelete = db.evaluations.deleteForArticleTopic(articleId, parsed.id, parsed.owner_id)
						retriedCount = resDelete ? resDelete.changes : 0
					} else {
						const resDelete = db.evaluations.deleteFailedForTopic(parsed.id, parsed.owner_id)
						retriedCount = resDelete ? resDelete.changes : 0
					}
					if (engine && typeof engine.clearExecutionErrors === "function") {
						engine.clearExecutionErrors(toQualifiedTopicId(parsed), articleId)
					}
				}
				sendJson(res, 200, {
					ok: true,
					retried: retriedCount,
					message: `Retried ${retriedCount} execution error(s) for ${toQualifiedTopicId(parsed)}.`
				})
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
