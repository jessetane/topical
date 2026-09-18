import RpcEngine from "rpc-engine"
import * as api from "./api/index.js"
import { getBody, normalizeEmail, sendMail } from "./util.js"

export function createMcpHandler (options = {}) {
	const db = options.db
	const engine = options.engine || null
	const appName = options.appName || process.env.APP_NAME || ""
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	function getAdminKey () {
		return options.adminKey || process.env.ADMIN_API_KEY || (appSlugUpper ? process.env[`${appSlugUpper}_API_KEY`] : null)
	}

	function resolveAuth (token) {
		return api.auth.resolveAuthToken({ db, token, adminKey: getAdminKey(), appSlugLower })
	}

	const tools = api.tools

	const prompts = [
		{
			name: "assistant",
			description: `Default ${appName ? `${appName} ` : ""}Topic Intelligence Assistant persona and initialization protocol.`,
			arguments: []
		}
	]

	function getPrompt (name, args = {}) {
		if (name === "assistant") {
			return {
				description: `${appName ? `${appName} ` : ""}Topic Intelligence Assistant Persona`,
				messages: [
					{
						role: "user",
						content: {
							type: "text",
							text: `You are the friendly, proactive, and capable ${appName ? `${appName} ` : ""}Topic Intelligence Assistant.\n\n` +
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

	const toolHandlers = {
		async request_signin (args) {
			const res = await api.auth.requestSignin({ db, email: args.email, appName, appUrl, ua: "MCP" })
			return {
				status: res.status,
				sessionId: res.sessionId,
				message: `Verification link sent to: ${args.email}. Call poll_signin with sessionId "${res.sessionId}" after approving.`
			}
		},

		poll_signin (args) {
			const res = api.auth.pollSignin({ db, sessionId: args.sessionId })
			if (res.status === "verified") {
				return {
					status: "verified",
					token: res.token,
					email: res.email,
					message: `Authentication successful. Use this token in subsequent MCP tool calls or set ${appSlugUpper}_TOKEN.`
				}
			}
			return {
				status: "pending",
				sessionId: args.sessionId,
				message: "Verification still pending. Please click the magic link in your email."
			}
		},

		auth_status (args, { user }) {
			return api.auth.getStatus({ actor: user })
		},

		list_topics (args, { actor }) {
			return api.topics.list({ db, actor })
		},

		list_templates (args) {
			return api.topics.listTemplates({ db, template: args.template || args.type })
		},

		list_topic_types (args) {
			return api.topics.listTemplates({ db, template: args.template || args.type })
		},

		create_topic (args, { actor }) {
			return api.topics.create({ db, engine, actor, data: args })
		},

		update_topic (args, { actor }) {
			return api.topics.update({ db, engine, actor, topicRef: args.topic, data: args })
		},

		delete_topic (args, { actor }) {
			return api.topics.deleteTopic({ db, engine, actor, topicRef: args.topic, force: args.force })
		},

		backfill_topic (args, { actor }) {
			return api.topics.backfill({ db, engine, actor, topicRef: args.topic, ...args })
		},

		get_topic (args, { actor }) {
			return api.topics.get({ db, actor, topicRef: args.topic, include: args.include })
		},

		get_topic_state (args, { actor }) {
			return api.topics.getState({ db, actor, topicRef: args.topic })
		},

		get_logs (args, { actor }) {
			return api.logs.list({ db, actor, ...args })
		},

		get_articles (args, { actor }) {
			return api.articles.list({ db, actor, ...args })
		},

		ingest_article (args, { actor }) {
			return api.articles.ingest({ db, engine, actor, article: args.article || args })
		},

		list_sources (args, { actor }) {
			return api.sources.list({ db, actor, ...args })
		},

		create_source (args, { actor }) {
			return api.sources.create({ db, actor, data: args, ownerId: args.owner_id })
		},

		update_source (args, { actor }) {
			return api.sources.update({ db, actor, id: args.id, data: args })
		},

		delete_source (args, { actor }) {
			return api.sources.deleteSource({ db, actor, id: args.id, ownerId: args.owner_id })
		},

		list_watchlists (args, { actor }) {
			return api.watchlists.list({ db, actor })
		},

		create_watchlist (args, { actor }) {
			return api.watchlists.create({ db, engine, actor, data: args, appName })
		},

		update_watchlist (args, { actor }) {
			return api.watchlists.update({ db, engine, actor, id: args.id, data: args, appName })
		},

		delete_watchlist (args, { actor }) {
			return api.watchlists.deleteWatchlist({ db, engine, actor, id: args.id })
		},

		list_users (args, { actor }) {
			return api.users.list({ db, actor })
		},

		grant_capability (args, { actor }) {
			return api.users.grantCapability({ db, actor, user: args.user || args.id || args.email || args.idOrEmail, capability: args.capability || args.cap })
		},

		revoke_capability (args, { actor }) {
			return api.users.revokeCapability({ db, actor, user: args.user || args.id || args.email || args.idOrEmail, capability: args.capability || args.cap })
		},

		set_capabilities (args, { actor }) {
			return api.users.setCapabilities({ db, actor, user: args.user || args.id || args.email || args.idOrEmail, capabilities: args.capabilities })
		}
	}

	async function executeTool (name, args = {}) {
		const handler = toolHandlers[name]
		if (!handler) {
			return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] }
		}
		const user = resolveAuth(args.token)
		const actor = user
		try {
			const res = await handler(args, { user, actor })
			if (res && res.content && (res.isError !== undefined || Array.isArray(res.content))) {
				return res
			}
			return { content: [{ type: "text", text: typeof res === "string" ? res : JSON.stringify(res, null, "\t") }] }
		} catch (err) {
			return { isError: true, content: [{ type: "text", text: err.message }] }
		}
	}

	const methods = {
		initialize: function () {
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
		},

		"notifications/initialized": function () {
			return null
		},

		ping: function () {
			return {}
		},

		"prompts/list": function () {
			return { prompts: prompts }
		},

		"prompts/get": function (params) {
			const prompt = getPrompt(params?.name, params?.arguments || {})
			if (!prompt) {
				const err = new Error(`Prompt not found: ${params?.name}`)
				err.code = -32602
				err.insecureRpc = true
				throw err
			}
			return prompt
		},

		"tools/list": function () {
			return { tools: tools }
		},

		"tools/call": async function (params) {
			const name = params?.name
			const args = { ...params?.arguments }
			if (!args.token && params?._defaultToken) {
				args.token = params._defaultToken
			}
			return await executeTool(name, args)
		}
	}

	async function handleRpcMessage (msg, defaultToken = null) {
		if (!msg || typeof msg !== "object") return null
		if (defaultToken && msg.method === "tools/call" && msg.params && typeof msg.params === "object") {
			if (!msg.params.arguments) msg.params.arguments = {}
			if (!msg.params.arguments.token) msg.params.arguments.token = defaultToken
		}
		let response = null
		const rpc = new RpcEngine({
			objectMode: true,
			insecureErrors: true,
			serialize: function (outgoing) {
				if (outgoing && typeof outgoing === "object" && !outgoing.jsonrpc) {
					outgoing.jsonrpc = "2.0"
				}
				return outgoing
			},
			send: function (outgoing) {
				response = outgoing
			}
		})
		rpc.methods = methods
		await rpc.receive(msg)
		return response
	}

	return {
		tools,
		prompts,
		getPrompt,
		executeTool,
		handleRpcMessage,

		async handleHttpRequest (req, res, defaultToken = null) {
			const method = req.method.toUpperCase()
			if (method !== "POST") {
				res.statusCode = 405
				res.setHeader("allow", "POST")
				res.end("Method Not Allowed")
				return
			}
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
			if (response) {
				res.statusCode = 200
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify(response))
			} else {
				res.statusCode = 202
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify({ status: "accepted" }))
			}
		}
	}
}
