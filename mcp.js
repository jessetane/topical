import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import RpcEngine from "rpc-engine"
import * as api from "./api/index.js"
import { getBody, normalizeEmail, sendMail } from "./util.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const llmsPath = join(__dirname, "public", "llms.txt")

function getMcpInstructions (appName, appSlugLower, appSlugUpper, appUrl) {
	try {
		if (existsSync(llmsPath)) {
			const raw = readFileSync(llmsPath, "utf8")
			const guideStart = raw.indexOf("## System Guide & Operator Mental Model")
			const apiRefStart = raw.indexOf("# {{APP_NAME}} API Reference")
			let guideText = ""
			if (guideStart !== -1) {
				guideText = apiRefStart !== -1 ? raw.slice(guideStart, apiRefStart).trim() : raw.slice(guideStart).trim()
			} else {
				guideText = raw
			}
			return guideText
				.replaceAll("{{APP_NAME}}", appName || "Topic Engine")
				.replaceAll("{{APP_SLUG_LOWER}}", appSlugLower || "app")
				.replaceAll("{{APP_SLUG_UPPER}}", appSlugUpper || "APP")
				.replaceAll("{{APP_URL}}", appUrl || "http://localhost:8080")
		}
	} catch (e) {}
	return `You are connected to ${appName || "Topic Engine"}, an event-driven quantitative intelligence and narrative monitoring engine.`
}

export function createMcpHandler (options = {}) {
	const db = options.db
	const engine = options.engine || null
	const appName = options.appName || process.env.APP_NAME || ""
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const instructions = getMcpInstructions(appName, appSlugLower, appSlugUpper, appUrl)
	function getAdminKey () {
		return options.adminKey || process.env.ADMIN_API_KEY || (appSlugUpper ? process.env[`${appSlugUpper}_API_KEY`] : null)
	}

	function resolveAuth (token) {
		return api.auth.resolveAuthToken({ db, token, adminKey: getAdminKey(), appSlugLower })
	}

	const tools = api.tools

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

		list_sessions (args, { actor }) {
			return api.auth.listSessions({ db, actor, ...args })
		},

		delete_session (args, { actor }) {
			return api.auth.deleteSession({ db, actor, sessionId: args.sessionId || args.id, token: args.token })
		},

		list_topics (args, { actor }) {
			return api.topics.list({ db, actor, ...args })
		},

		list_templates (args) {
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

		get_shifts (args, { actor }) {
			return api.logs.getShifts({ db, actor, topicRef: args.topic, limit: args.limit, ...args })
		},

		get_entities (args, { actor }) {
			return api.logs.getEntities({ db, actor, topicRef: args.topic, limit: args.limit })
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

		get_source (args, { actor }) {
			return api.sources.get({ db, actor, id: args.id, ...args })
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
			return api.watchlists.list({ db, actor, ...args })
		},

		get_watchlist (args, { actor }) {
			return api.watchlists.get({ db, actor, id: args.id, ...args })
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

		get_user (args, { actor }) {
			return api.users.get({ db, actor, id: args.user || args.id || args.email })
		},

		update_user (args, { actor }) {
			return api.users.updateUser({ db, actor, username: args.username, id: args.id })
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
				instructions: instructions,
				capabilities: {
					tools: {}
				}
			}
		},

		"notifications/initialized": function () {
			return null
		},

		ping: function () {
			return {}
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
