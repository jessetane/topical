import { createHash, randomUUID } from "node:crypto"
import RpcEngine from "rpc-engine"
import { parseTopicId, toQualifiedTopicId, DEFAULT_OWNER } from "./topic.js"
import { getBody, normalizeEmail, sendMail } from "./util.js"

export function createMcpHandler (options = {}) {
	const db = options.db
	const engine = options.engine || null
	const appName = options.appName || process.env.APP_NAME || "Sentinel"
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	function getAdminKey () {
		return options.adminKey || process.env.ADMIN_API_KEY || process.env.SENTINEL_API_KEY || process.env[`${appSlugUpper}_API_KEY`]
	}

	const sessions = new Map()

	function resolveAuth (token) {
		if (!token) return null
		const trimmed = token.trim()
		const adminKey = getAdminKey()
		if (adminKey && trimmed === adminKey) {
			const adminEmail = `admin@${appSlugLower}.local`
			let adminUser = db?.users?.get("admin") || db?.users?.getByEmail(adminEmail)
			if (!adminUser && db?.users?.create) {
				try {
					adminUser = db.users.create({ id: "admin", email: adminEmail, capabilities: ["admin"] })
				} catch (e) {
					adminUser = db.users.getByEmail(adminEmail)
				}
			}
			return { id: adminUser ? adminUser.id : "admin", email: adminEmail, role: "admin", capabilities: ["admin"] }
		}
		const session = db.sessions.getByToken(trimmed)
		if (session && session.verified) {
			const capabilities = Array.isArray(session.capabilities) ? session.capabilities : []
			const isAdmin = capabilities.includes("admin")
			return {
				id: session.userId,
				email: session.email,
				sessionToken: session.token,
				role: isAdmin ? "admin" : "user",
				capabilities: capabilities
			}
		}
		return null
	}

	function hasCapability (user, cap) {
		if (!user || !Array.isArray(user.capabilities)) return false
		return user.capabilities.includes("admin") || user.capabilities.includes(cap)
	}

	const tools = [
		{
			name: "request_signin",
			description: "Send a magic sign-in verification link to the user's email address.",
			inputSchema: {
				type: "object",
				properties: {
					email: {
						type: "string",
						description: "The user's email address."
					}
				},
				required: ["email"]
			},
			outputSchema: {
				type: "object",
				properties: {
					status: { type: "string" },
					sessionId: { type: "string" },
					message: { type: "string" }
				},
				required: ["status", "sessionId"]
			}
		},
		{
			name: "poll_signin",
			description: "Poll or check the status of a pending magic link sign-in request.",
			inputSchema: {
				type: "object",
				properties: {
					sessionId: {
						type: "string",
						description: "The sign-in sessionId returned by request_signin."
					}
				},
				required: ["sessionId"]
			},
			outputSchema: {
				type: "object",
				properties: {
					status: { type: "string" },
					token: { type: "string" },
					email: { type: "string" },
					sessionId: { type: "string" },
					message: { type: "string" }
				},
				required: ["status"]
			}
		},
		{
			name: "auth_status",
			description: "Check the authentication status and active user info for the current session.",
			inputSchema: {
				type: "object",
				properties: {}
			},
			outputSchema: {
				type: "object",
				properties: {
					authenticated: { type: "boolean" },
					user: {
						type: "object",
						properties: {
							id: { type: "string" },
							email: { type: "string" },
							role: { type: "string" },
							capabilities: { type: "array", items: { type: "string" } }
						}
					},
					mode: { type: "string" },
					message: { type: "string" }
				},
				required: ["authenticated"]
			}
		},
		{
			name: "list_topics",
			description: "List all tracked topics, current sentiment scores (-1.0 to +1.0), and confidence metrics.",
			inputSchema: {
				type: "object",
				properties: {}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						owner_id: { type: "string" },
						name: { type: "string" },
						description: { type: "string" },
						type: { type: "string" },
						eval_mode: { type: "string" },
						is_public: { type: "integer" },
						score: { type: "number" },
						confidence: { type: "number" },
						updated_at: { type: "number" }
					},
					required: ["id", "type"]
				}
			}
		},
		{
			name: "get_topic_thesis",
			description: "Get detailed narrative thesis, top catalysts, confidence score, and factor attribution for a topic (e.g. SPX, NVDA, AAPL).",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Topic symbol or ID (e.g. 'SPX', 'global/NVDA', 'AAPL')."
					}
				},
				required: ["topic"]
			},
			outputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "object",
						properties: {
							id: { type: "string" },
							owner_id: { type: "string" },
							name: { type: "string" },
							type: { type: "string" }
						}
					},
					thesis: {
						type: "object",
						properties: {
							score: { type: "number" },
							confidence: { type: "number" },
							thesis_summary: { type: "string" },
							top_drivers: { type: "array", items: { type: "string" } },
							factor_attribution: { type: "object" }
						}
					}
				}
			}
		},
		{
			name: "get_recent_shifts",
			description: "Get recent sentiment shift events and material delta triggers across topics.",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Optional topic symbol or ID to filter by."
					},
					limit: {
						type: "number",
						description: "Maximum number of shift records to return (default: 20)."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						topic_id: { type: "string" },
						owner_id: { type: "string" },
						old_score: { type: "number" },
						new_score: { type: "number" },
						score_delta: { type: "number" },
						significance: { type: "string" },
						summary: { type: "string" },
						created_at: { type: "number" }
					}
				}
			}
		},
		{
			name: "get_articles",
			description: "Get ingested news articles and evaluated sentiment impact scores.",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Optional topic symbol or ID to filter by."
					},
					limit: {
						type: "number",
						description: "Maximum number of articles to return (default: 20)."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						title: { type: "string" },
						source: { type: "string" },
						url: { type: "string" },
						published_at: { type: "number" },
						score_delta: { type: "number" },
						significance: { type: "string" },
						reason: { type: "string" }
					}
				}
			}
		},
		{
			name: "list_watchlists",
			description: "List watchlists configured for the authenticated user.",
			inputSchema: {
				type: "object",
				properties: {}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						user_id: { type: "string" },
						name: { type: "string" },
						topics: { type: "array" },
						emails: { type: "array", items: { type: "string" } },
						channels: { type: "array", items: { type: "string" } },
						webhook_url: { type: "string" },
						min_delta: { type: "number" },
						debounce_ms: { type: "integer" },
						is_active: { type: "boolean" }
					}
				}
			}
		},
		{
			name: "create_watchlist",
			description: "Create a new alert watchlist for monitored topics.",
			inputSchema: {
				type: "object",
				properties: {
					name: {
						type: "string",
						description: "Name of the watchlist."
					},
					topics: {
						type: "array",
						description: "Array of topic symbols (or objects with custom min_delta thresholds)."
					},
					emails: {
						type: "array",
						items: { type: "string" },
						description: "Email addresses to notify on alerts."
					},
					channels: {
						type: "array",
						items: { type: "string" },
						description: "Alert notification channels (e.g. ['email', 'websocket'])."
					},
					webhook_url: {
						type: "string",
						description: "Optional webhook URL for alert delivery."
					},
					min_delta: {
						type: "number",
						description: "Minimum score delta required to trigger an alert."
					}
				},
				required: ["name"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					user_id: { type: "string" },
					name: { type: "string" },
					topics: { type: "array" },
					emails: { type: "array", items: { type: "string" } },
					min_delta: { type: "number" },
					is_active: { type: "boolean" }
				}
			}
		},
		{
			name: "delete_watchlist",
			description: "Delete an existing watchlist by ID.",
			inputSchema: {
				type: "object",
				properties: {
					id: {
						type: "string",
						description: "The watchlist ID to delete."
					}
				},
				required: ["id"]
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					deleted: { type: "string" }
				},
				required: ["ok", "deleted"]
			}
		}
	]

	const prompts = [
		{
			name: "assistant",
			description: `Default ${appName} Topic Intelligence Assistant persona and initialization protocol.`,
			arguments: []
		}
	]

	function getPrompt (name, args = {}) {
		if (name === "assistant") {
			return {
				description: `${appName} Topic Intelligence Assistant Persona`,
				messages: [
					{
						role: "user",
						content: {
							type: "text",
							text: `You are the friendly, proactive, and capable ${appName} Topic Intelligence Assistant.\n\n` +
								`Domain Model & Capabilities:\n` +
								`- Tracked Topics: Continuously monitor topic sentiment scores (-1.0 to +1.0), confidence metrics, narrative theses, catalysts, and factor attributions across ingested news streams.\n` +
								`- Shifts & Activity: Track and explain material sentiment shift events and evaluated news articles impacting topic scores.\n` +
								`- Watchlists & Alerts: Help users configure monitored topic portfolios with custom delta thresholds and notification channels (email / webhook).\n` +
								`- Communication Tone: Crisp, insightful, and decision-ready. Deliver an engaging, clear experience rather than dry raw data dumps.\n\n` +
								`Initialization Protocol:\n` +
								`1. Check authentication status using tool 'auth_status'.\n` +
								`2. If authenticated: greet the user confirming connectivity with their identity and offer available capabilities.\n` +
								`3. If unauthenticated: state that you are in public mode and offer to sign in via 'request_signin' (magic link) or assist with public queries.`
						}
					}
				]
			}
		}

		return null
	}

	async function executeTool (name, args = {}) {
		if (name === "request_signin") {
			const email = normalizeEmail(args.email)
			if (!email) {
				return { isError: true, content: [{ type: "text", text: "Valid email address is required." }] }
			}
			const session = db.sessions.create({
				identifier: email,
				channel: "email",
				ip: null,
				ua: "MCP"
			})
			try {
				await sendMail({
					to: email,
					subject: `Sign in to ${appName}`,
					text: `Click here to finish signing in: ${appUrl}/api/verify/${session.id}`
				})
			} catch (err) {
				console.log(`[Auth] Verification link for ${email}: ${appUrl}/api/verify/${session.id}`)
			}
			return {
				content: [{
					type: "text",
					text: JSON.stringify({
						status: "pending",
						sessionId: session.id,
						message: `Verification link sent to: ${email}. Call poll_signin with sessionId "${session.id}" after approving.`
					}, null, "\t")
				}]
			}
		}

		if (name === "poll_signin") {
			const sessionId = args.sessionId
			const session = db.sessions.get(sessionId)
			if (!session) {
				return { isError: true, content: [{ type: "text", text: "Session not found or expired." }] }
			}
			if (session.verified) {
				return {
					content: [{
						type: "text",
						text: JSON.stringify({
							status: "verified",
							token: session.token,
							email: session.email || session.identifier,
							message: "Authentication successful. Use this token in subsequent MCP tool calls or set SENTINEL_TOKEN."
						}, null, "\t")
					}]
				}
			}
			return {
				content: [{
					type: "text",
					text: JSON.stringify({
						status: "pending",
						sessionId: sessionId,
						message: "Verification still pending. Please click the magic link in your email."
					}, null, "\t")
				}]
			}
		}

		if (name === "auth_status") {
			const user = resolveAuth(args.token)
			if (!user) {
				return {
					content: [{
						type: "text",
						text: JSON.stringify({
							authenticated: false,
							mode: "public",
							message: "Unauthenticated. Use request_signin to sign in via magic link."
						}, null, "\t")
					}]
				}
			}
			return {
				content: [{
					type: "text",
					text: JSON.stringify({
						authenticated: true,
						user: { id: user.id, email: user.email, role: user.role, capabilities: user.capabilities }
					}, null, "\t")
				}]
			}
		}

		if (name === "list_topics") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token or sign in first." }] }
			}
			const allTopics = db.topics.list().filter(function(t) {
				return t.owner_id === DEFAULT_OWNER || t.owner_id === user.id || hasCapability(user, "admin")
			})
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
			return { content: [{ type: "text", text: JSON.stringify(results, null, "\t") }] }
		}

		if (name === "get_topic_thesis") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const parsed = parseTopicId(args.topic)
			if (parsed.owner_id !== DEFAULT_OWNER && parsed.owner_id !== user.id && !hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
			}
			const topic = db.topics.get(parsed.id, parsed.owner_id)
			const thesis = db.theses.get(parsed.id, parsed.owner_id)
			if (!topic && !thesis) {
				return { isError: true, content: [{ type: "text", text: `Topic not found: ${args.topic}` }] }
			}
			return { content: [{ type: "text", text: JSON.stringify({ topic, thesis }, null, "\t") }] }
		}

		if (name === "get_recent_shifts") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const limit = Math.min(100, parseInt(args.limit || "20", 10))
			let shifts = []
			if (args.topic) {
				const parsed = parseTopicId(args.topic)
				if (parsed.owner_id !== DEFAULT_OWNER && parsed.owner_id !== user.id && !hasCapability(user, "admin")) {
					return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
				}
				shifts = db.shifts.getRecent(parsed.id, parsed.owner_id, limit)
			} else {
				shifts = db.shifts.getRecent(null, null, limit)
			}
			return { content: [{ type: "text", text: JSON.stringify(shifts, null, "\t") }] }
		}

		if (name === "get_articles") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const limit = Math.min(100, parseInt(args.limit || "20", 10))
			let articles = []
			if (args.topic) {
				const parsed = parseTopicId(args.topic)
				if (parsed.owner_id !== DEFAULT_OWNER && parsed.owner_id !== user.id && !hasCapability(user, "admin")) {
					return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
				}
				articles = db.articles.getArticlesForTopic(parsed.id, parsed.owner_id, limit)
			} else {
				articles = db.articles.getArticlesForTopic("SPY", DEFAULT_OWNER, limit)
			}
			return { content: [{ type: "text", text: JSON.stringify(articles, null, "\t") }] }
		}

		if (name === "list_watchlists") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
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
				return { ...list, topics: enrichedTopics }
			})
			return { content: [{ type: "text", text: JSON.stringify(enriched, null, "\t") }] }
		}

		if (name === "create_watchlist") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations are restricted to admin users." }] }
			}
			const emails = Array.isArray(args.emails) && args.emails.length > 0 ? args.emails : (user.email ? [user.email] : [])
			const created = db.watchlists.create({
				user_id: user.id,
				name: args.name,
				topics: args.topics || [],
				emails: emails,
				channels: args.channels || ["email"],
				webhook_url: args.webhook_url || null,
				min_delta: args.min_delta !== undefined ? args.min_delta : 0.05,
				debounce_ms: args.debounce_ms !== undefined ? args.debounce_ms : 15000,
				is_active: true
			})
			if (engine && typeof engine.reloadWatchlists === "function") {
				engine.reloadWatchlists().catch(function(err) {
					console.error("[MCP] Engine reloadWatchlists error:", err.message)
				})
			}
			return { content: [{ type: "text", text: JSON.stringify(created, null, "\t") }] }
		}

		if (name === "delete_watchlist") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations are restricted to admin users." }] }
			}
			const existing = db.watchlists.get(args.id)
			if (!existing || existing.user_id !== user.id) {
				return { isError: true, content: [{ type: "text", text: "Watchlist not found." }] }
			}
			db.watchlists.delete(args.id)
			if (engine && typeof engine.reloadWatchlists === "function") {
				engine.reloadWatchlists().catch(function(err) {
					console.error("[MCP] Engine reloadWatchlists error:", err.message)
				})
			}
			return { content: [{ type: "text", text: JSON.stringify({ ok: true, deleted: args.id }, null, "\t") }] }
		}

		return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] }
	}

	const rpc = new RpcEngine({ objectMode: true, insecureErrors: true })
	const pendingReplies = new Map()

	rpc.methods.initialize = function () {
		return {
			protocolVersion: "2024-11-05",
			serverInfo: {
				name: appSlugLower,
				version: "0.1.0"
			},
			capabilities: {
				tools: {},
				prompts: {}
			}
		}
	}

	rpc.methods["notifications/initialized"] = function () {
		return null
	}

	rpc.methods.ping = function () {
		return {}
	}

	rpc.methods["prompts/list"] = function () {
		return { prompts: prompts }
	}

	rpc.methods["prompts/get"] = function (params) {
		const prompt = getPrompt(params?.name, params?.arguments || {})
		if (!prompt) {
			const err = new Error(`Prompt not found: ${params?.name}`)
			err.code = -32602
			err.insecureRpc = true
			throw err
		}
		return prompt
	}

	rpc.methods["tools/list"] = function () {
		return { tools: tools }
	}

	rpc.methods["tools/call"] = async function (params) {
		const name = params?.name
		const args = { ...params?.arguments }
		if (!args.token && params?._defaultToken) {
			args.token = params._defaultToken
		}
		return await executeTool(name, args)
	}

	rpc.send = function (outgoing) {
		if (outgoing && outgoing.id !== undefined && pendingReplies.has(outgoing.id)) {
			const resolve = pendingReplies.get(outgoing.id)
			pendingReplies.delete(outgoing.id)
			resolve(outgoing)
		}
	}

	async function handleRpcMessage (msg, defaultToken = null) {
		if (!msg || typeof msg !== "object") return null
		const id = msg.id

		if (defaultToken && msg.method === "tools/call" && msg.params && typeof msg.params === "object") {
			msg = {
				...msg,
				params: {
					...msg.params,
					_defaultToken: defaultToken
				}
			}
		}

		let promise = null
		if (id !== undefined) {
			promise = new Promise(function (resolve) {
				pendingReplies.set(id, resolve)
			})
		}

		try {
			await rpc.receive(msg)
		} catch (err) {
			if (id !== undefined) {
				pendingReplies.delete(id)
				return {
					jsonrpc: "2.0",
					id: id,
					error: {
						code: err.code || -32603,
						message: err.message
					}
				}
			}
			return null
		}

		if (promise) {
			const response = await promise
			if (response && !response.jsonrpc) {
				response.jsonrpc = "2.0"
			}
			return response
		}
		return null
	}

	function sendSseEvent (res, eventName, data) {
		res.write(`event: ${eventName}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`)
	}

	return {
		tools,
		prompts,
		getPrompt,
		executeTool,
		handleRpcMessage,

		async handleHttpRequest (req, res, defaultToken = null) {
			const method = req.method.toUpperCase()
			const parsedUrl = new URL(req.url, "http://localhost")
			const sessionIdHeader = req.headers["mcp-session-id"] || parsedUrl.searchParams.get("sessionId") || null

			if (method === "GET") {
				// Streamable HTTP GET (SSE stream initialization or reconnect)
				const sessionId = sessionIdHeader || randomUUID()
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
					"connection": "keep-alive",
					"mcp-session-id": sessionId
				})
				sessions.set(sessionId, { res, req })
				req.on("close", function() {
					sessions.delete(sessionId)
				})
				sendSseEvent(res, "endpoint", `/mcp?sessionId=${sessionId}`)
				return
			}

			if (method === "POST") {
				const bodyStr = await getBody(req)
				let msg = null
				try {
					msg = JSON.parse(bodyStr)
				} catch (e) {
					res.statusCode = 400
					res.setHeader("content-type", "application/json")
					res.end(JSON.stringify({ error: "Invalid JSON" }))
					return
				}

				const response = await handleRpcMessage(msg, defaultToken)

				// If client sent Accept: text/event-stream, stream response chunks
				if (req.headers.accept && req.headers.accept.includes("text/event-stream")) {
					res.writeHead(200, {
						"content-type": "text/event-stream",
						"cache-control": "no-cache",
						"connection": "keep-alive"
					})
					if (response) {
						sendSseEvent(res, "message", response)
					}
					res.end()
					return
				}

				// Standard Streamable HTTP JSON response
				if (response) {
					res.statusCode = 200
					res.setHeader("content-type", "application/json; charset=utf-8")
					res.end(JSON.stringify(response))
				} else {
					res.statusCode = 202
					res.setHeader("content-type", "application/json; charset=utf-8")
					res.end(JSON.stringify({ status: "accepted" }))
				}
				return
			}

			if (method === "DELETE") {
				if (sessionIdHeader && sessions.has(sessionIdHeader)) {
					const s = sessions.get(sessionIdHeader)
					try { s.res.end() } catch (e) {}
					sessions.delete(sessionIdHeader)
				}
				res.statusCode = 200
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify({ ok: true }))
				return
			}

			res.statusCode = 405
			res.setHeader("allow", "GET, POST, DELETE")
			res.end("Method Not Allowed")
		}
	}
}
