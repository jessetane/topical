import * as defaultDb from "./db/index.js"
import { resolveActorFromRequest } from "./api/auth.js"
import { getMcpToolBags, executeMcpToolBag, matchRoute, executeRoute, getApiSpec } from "./api/router.js"

const API_HTTP_TOOL = {
	name: "api_http",
	description: "Execute a direct HTTP request against the internal API router (read `mcp://api/spec` for the full OpenAPI 3.0 endpoint catalog).",
	inputSchema: {
		type: "object",
		properties: {
			method: {
				type: "string",
				enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
				description: "HTTP method (default: GET)"
			},
			url: {
				type: "string",
				description: "API path and optional query string (e.g. '/api/topics', '/api/topics/NVDA/state', '/api/watchlists')"
			},
			path: {
				type: "string",
				description: "Alias for url"
			},
			body: {
				type: ["object", "array", "null"],
				description: "Optional JSON request body for POST, PUT, PATCH, or DELETE"
			},
			headers: {
				type: "object",
				description: "Optional HTTP headers"
			}
		},
		required: ["url"]
	}
}

export function getToolDefinitions () {
	const bags = getMcpToolBags().map(function (b) {
		return {
			name: b.name,
			description: b.description,
			inputSchema: b.inputSchema
		}
	})
	return [...bags, API_HTTP_TOOL]
}

export function getResourceDefinitions (options = {}) {
	const appName = options.appName || process.env.APP_NAME || "Topical"
	return [
		{
			uri: "mcp://api/spec",
			name: `${appName} OpenAPI Specification`,
			description: `OpenAPI 3.0 specification for all ${appName} REST and MCP endpoints.`,
			mimeType: "application/json"
		},
		{
			uri: "mcp://api/openapi.json",
			name: `${appName} OpenAPI JSON`,
			description: `OpenAPI 3.0 specification JSON for ${appName}.`,
			mimeType: "application/json"
		}
	]
}

async function executeApiHttp (args = {}, ctx = {}) {
	const rawUrl = args.url || args.path || "/"
	const method = String(args.method || "GET").toUpperCase()
	const parsedUrl = new URL(rawUrl.startsWith("http") ? rawUrl : `http://localhost${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`)
	const matched = matchRoute(method, parsedUrl.pathname)
	if (!matched) {
		const err = new Error(`Route not found: ${method} ${parsedUrl.pathname}`)
		err.status = 404
		throw err
	}
	const queryParams = Object.fromEntries(parsedUrl.searchParams.entries())
	const bodyObj = (args.body && typeof args.body === "object" && !Array.isArray(args.body)) ? args.body : {}
	const mergedParams = {
		...queryParams,
		...bodyObj,
		...matched.params
	}
	if (args.body !== undefined) {
		mergedParams._rawBody = args.body
	}
	return await executeRoute(matched.route, mergedParams, ctx)
}

export function createMcpHandler (options = {}) {
	const db = options.db || defaultDb
	const engine = options.engine || null
	const appName = options.appName || process.env.APP_NAME || "Topical"
	const appUrl = (options.appUrl || process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "")
	const adminKey = options.adminKey !== undefined ? options.adminKey : process.env.ADMIN_API_KEY
	const notifier = options.notifier || null
	const authProviders = options.authProviders || undefined
	async function handleMcpJsonRpc (rpcBody, reqOrActor = null, res = null) {
		if (!rpcBody || typeof rpcBody !== "object") {
			return {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: "Parse error" }
			}
		}
		const { id, method, params = {} } = rpcBody
		let req = null
		let actor = options.actor || null
		if (reqOrActor) {
			if (typeof reqOrActor === "string") {
				actor = resolveActorFromRequest({ headers: { authorization: `Bearer ${reqOrActor}` } }, { db, adminKey })
			} else if (reqOrActor.headers || reqOrActor.url || reqOrActor.method) {
				req = reqOrActor
				actor = resolveActorFromRequest(req, { db, adminKey })
			} else if (reqOrActor.id !== undefined || reqOrActor.userId !== undefined || reqOrActor.isAdmin !== undefined) {
				actor = {
					...reqOrActor,
					id: reqOrActor.id !== undefined ? reqOrActor.id : reqOrActor.userId,
					userId: reqOrActor.userId !== undefined ? reqOrActor.userId : reqOrActor.id
				}
			}
		}
		const ctx = {
			req,
			res,
			db,
			engine,
			actor,
			appName,
			appUrl,
			adminKey,
			notifier,
			authProviders,
			userAgent: req && req.headers ? req.headers["user-agent"] : null,
			ip: (req && req.headers && req.headers["x-forwarded-for"]) || (req && req.socket && req.socket.remoteAddress) || null
		}
		if (method === "notifications/initialized" || (id === undefined && method && method.startsWith("notifications/"))) {
			return null
		}
		if (method === "ping") {
			return { jsonrpc: "2.0", id: id ?? null, result: {} }
		}
		if (method === "initialize") {
			return {
				jsonrpc: "2.0",
				id: id ?? null,
				result: {
					protocolVersion: (params && params.protocolVersion) || "2025-03-26",
					capabilities: {
						tools: { listChanged: false },
						resources: { subscribe: false, listChanged: false }
					},
					serverInfo: {
						name: appName.toLowerCase().replace(/\s+/g, "-"),
						version: "2.0.0"
					}
				}
			}
		}
		if (method === "tools/list") {
			return {
				jsonrpc: "2.0",
				id: id ?? null,
				result: {
					tools: getToolDefinitions()
				}
			}
		}
		if (method === "resources/list") {
			return {
				jsonrpc: "2.0",
				id: id ?? null,
				result: {
					resources: getResourceDefinitions({ appName })
				}
			}
		}
		if (method === "resources/read") {
			const uri = params && params.uri
			if (uri === "mcp://api/spec" || uri === "mcp://api/openapi.json") {
				const spec = getApiSpec({ appName, appUrl })
				return {
					jsonrpc: "2.0",
					id: id ?? null,
					result: {
						contents: [
							{
								uri,
								mimeType: "application/json",
								text: JSON.stringify(spec, null, 2)
							}
						]
					}
				}
			}
			return {
				jsonrpc: "2.0",
				id: id ?? null,
				error: { code: -32602, message: `Resource not found: ${uri}` }
			}
		}
		if (method === "tools/call") {
			const toolName = params && params.name
			const toolArgs = (params && params.arguments) || {}
			if (!toolName) {
				return {
					jsonrpc: "2.0",
					id: id ?? null,
					error: { code: -32602, message: "Missing tool name" }
				}
			}
			try {
				let output
				if (toolName === "api_http") {
					output = await executeApiHttp(toolArgs, ctx)
				} else {
					output = await executeMcpToolBag(toolName, toolArgs, ctx)
				}
				const structuredContent = (output && typeof output === "object" && !Array.isArray(output))
					? output
					: { items: output }
				return {
					jsonrpc: "2.0",
					id: id ?? null,
					result: {
						content: [
							{
								type: "text",
								text: JSON.stringify(output, null, 2)
							}
						],
						structuredContent,
						isError: false
					}
				}
			} catch (err) {
				const errPayload = {
					error: err.message || "Tool execution failed",
					status: err.status || 400,
					...(err.code ? { code: err.code } : {}),
					...(err.conflict ? { conflict: err.conflict } : {})
				}
				return {
					jsonrpc: "2.0",
					id: id ?? null,
					result: {
						content: [
							{
								type: "text",
								text: JSON.stringify(errPayload)
							}
						],
						structuredContent: errPayload,
						isError: true
					}
				}
			}
		}
		return {
			jsonrpc: "2.0",
			id: id ?? null,
			error: { code: -32601, message: `Method not found: ${method}` }
		}
	}
	handleMcpJsonRpc.handleRpcMessage = handleMcpJsonRpc
	return handleMcpJsonRpc
}
