import RpcEngine from "rpc-engine"
import { resolveActorFromRequest } from "./api/auth.js"
import { matchRoute, executeRoute } from "./api/router.js"

const HTTP_API_TOOL = {
	name: "http_api",
	description: "Make HTTP requests to the Topical REST API. Automatically attaches your authenticated session.",
	inputSchema: {
		type: "object",
		properties: {
			url: {
				type: "string",
				description: "API path and optional query string (e.g. '/api/topics', '/api/topics/NVDA/state', '/api/watchlists', '/api/logs?topic=NVDA&limit=20')."
			},
			method: {
				type: "string",
				enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
				description: "HTTP method (defaults to GET)."
			},
			body: {
				type: ["object", "array", "null"],
				description: "Optional JSON request body for POST, PUT, PATCH, or DELETE."
			},
			headers: {
				type: "object",
				description: "Optional HTTP headers."
			}
		},
		required: ["url"]
	}
}

export function buildMcpInstructions (appName = "Topical") {
	return [
		`## ${appName} Overview & REST API Reference`,
		"",
		`${appName} ingests continuous feeds/webhooks and evaluates them against stateful **Topics** via two-stage routing (direct source subscribers + active \`themes\`), scoring (\`-1.0\` to \`+1.0\` with dynamic decay), optional structured entity extraction (\`extract\`), narrative synthesis (\`thesis\` / \`top_drivers\`), and weighted **Composite** rollups (\`dependencies\`).`,
		"",
		"### Topic Schema & Namespacing",
		"- **Flat Topic Fields**: `id`, `name`, `description`, `extends` (e.g. `equity`, `theme`), `is_public`, `sources` (RSS URLs, source IDs, or `{ url, primary: true, max_interval_ms }` objects), `themes` (e.g. `[\"technology\", \"monetary_policy\"]`), `meta` (template variables like `{ tickers: [\"NVDA\"] }`), `dependencies` (composite weights map, e.g. `{ \"A\": 0.6, \"B\": -0.4 }`), `match`, `score`, `score_formula`, `extract` (field-to-description map), `synthesize`.",
		"- **Scoping**: Platform topics use bare IDs (`NVDA`, `monetary_policy`). User-owned topics resolve via bare `MY_TOPIC`, `~/MY_TOPIC`, or `<username>/<id>`.",
		"- **Watchlists**: Bind `topics` to `triggers` (`{ min_delta, min_confidence, events: [\"analyzed\", \"synthesized\"] }`), `destinations` (`{ emails: [], webhooks: [] }`), and `delivery` (`{ cadence: \"realtime\", debounce_ms: 15000 }`). Always inspect existing watchlists (`GET /api/watchlists`) before creating or updating.",
		"",
		"### Endpoints (use via `http_api`)",
		"- **Topics & Templates**:",
		"  - `GET /api/templates` | `GET /api/templates/:template` — Inspect blueprint templates.",
		"  - `GET /api/topics` (`?is_template=`, admin: `?all=true&owner_id=`) | `POST /api/topics` — List or create topics.",
		"  - `GET /api/topics/:topic` (`?include=state`) | `PUT|PATCH /api/topics/:topic` | `DELETE /api/topics/:topic` (`?force=true`).",
		"  - `GET /api/topics/:topic/state` — Active `score`, `confidence`, `thesis`, `top_drivers`, and composite `gross_score`, `conflict`, `dispersion`, `factor_attribution`.",
		"  - `POST /api/topics/:topic/backfill` — Body: `{ duration: \"24h\", fetch_feeds: true, max_articles: 100, notify: false }`.",
		"  - `GET /api/topics/:topic/shifts` (`?after_id=&min_delta=&since=&until=&limit=20&offset=0`) | `GET /api/topics/:topic/entities` (`?limit=20`).",
		"- **Watchlists**:",
		"  - `GET /api/watchlists` (admin: `?all=true&user_id=`) | `POST /api/watchlists` | `GET|PUT|PATCH|DELETE /api/watchlists/:id`.",
		"- **Sources & Articles**:",
		"  - `GET /api/sources` (`?mode=push|pull`) | `POST /api/sources` (`{ id, name, mode: \"push\"|\"pull\", url, primary, max_interval_ms, is_public }`) | `GET|PUT|PATCH|DELETE /api/sources/:id`.",
		"  - `GET /api/articles` (`?q=&topic=&source=&since=7d&until=&sort=relevance|recent&include=raw&limit=20&offset=0`) | `POST /api/ingest` (`{ source, title, content, url, published_at }` or `{ articles: [...] }`).",
		"- **Live Stream, Logs, Shifts & Errors**:",
		"  - `GET /api/events` (`?topics=SPX,VIX,*&after_id=&heartbeat=60&min_delta=&include_prose=false`) — Outbound `text/event-stream` SSE stream (or one-shot snapshot/replay when called via `http_api`): emits `event: snapshot`, gapless `after_id` / `Last-Event-ID` catch-up `event: shift`, live push shifts, and periodic decayed `event: state` heartbeats.",
		"  - `GET /api/logs` (`?topic=&event=all|analyzed|synthesized|duplicate|error&article_id=&min_delta=&since=&until=&limit=50&offset=0`, admin: `&all=true&owner_id=`).",
		"  - `GET /api/shifts` (`?topic=&topics=SPX,VIX&after_id=&min_delta=&since=&until=&limit=20&offset=0`, admin: `&all=true&owner_id=`) | `GET /api/errors` (`?topic=&limit=50`).",
		"- **Account, Sessions & Headless API Tokens (IAM)**:",
		"  - `GET|PATCH /api/account` (`{ username }`) | `PATCH /api/account/security` (`{ required_factors }`).",
		"  - `GET /api/account/identities` | `POST /api/account/identities/request` | `POST /api/account/identities/verify` | `PATCH|DELETE /api/account/identities/:identityId`.",
		"  - `POST /api/sessions` (`{ name: \"market-muxer\", ttl_days }`) — Mint a long-lived headless `Bearer` API token (`top_...`, returned once on creation). `GET /api/sessions` (admin: `?scope=all`) | `DELETE /api/sessions/:id` | `DELETE /api/sessions/others`.",
		"  - `GET|PATCH /api/user` | `GET /api/users` (admin) | `GET|PATCH /api/users/:id` | `POST /api/users/:id/grant` (`{ capability: \"admin\"|\"paid\" }`) | `POST /api/users/:id/revoke` | `PUT /api/users/:id/capabilities` (`{ capabilities: [...] }`).",
		"- **System & OpenAPI**: `GET /api/health` | `GET /api/openapi.json` (full OpenAPI 3.0 parameter schemas)."
	].join("\n")
}

export function getToolDefinitions () {
	return [HTTP_API_TOOL]
}

async function executeHttpApi (args = {}, ctx = {}) {
	let rawUrl = String(args.url || "/").trim()
	if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
		if (!rawUrl.startsWith("/")) rawUrl = `/${rawUrl}`
		if (rawUrl !== "/api" && !rawUrl.startsWith("/api/") && !rawUrl.startsWith("/.well-known/") && !rawUrl.startsWith("/oauth/")) {
			rawUrl = `/api${rawUrl}`
		}
	}
	const method = String(args.method || "GET").toUpperCase()
	const parsedUrl = new URL(rawUrl.startsWith("http") ? rawUrl : `http://localhost${rawUrl}`)
	if (method === "GET" && (parsedUrl.pathname === "/api/spec" || parsedUrl.pathname === "/api/openapi.json")) {
		const { getApiSpec } = await import("./api/router.js")
		return getApiSpec({ appName: ctx.appName, appUrl: ctx.appUrl })
	}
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
	const db = options.db || (options.engine && options.engine.db)
	if (!db) throw new Error("Database instance (options.db) is required")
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
		if (rpcBody.id === undefined && rpcBody.method && rpcBody.method.startsWith("notifications/")) {
			return null
		}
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
		return new Promise(async function (resolve) {
			let settled = false
			const rpc = new RpcEngine({
				objectMode: true,
				insecureErrors: true,
				serialize: function (data) {
					return (data && typeof data === "object" && !data.jsonrpc)
						? { jsonrpc: "2.0", ...data }
						: data
				},
				send: function (data) {
					if (settled) return
					settled = true
					resolve(data || null)
				}
			})
			rpc.methods = {
				ping: function () {
					return {}
				},
				initialize: function (params = {}) {
					return {
						protocolVersion: params.protocolVersion || "2025-03-26",
						capabilities: {
							tools: { listChanged: false }
						},
						serverInfo: {
							name: appName.toLowerCase().replace(/\s+/g, "-"),
							version: "2.0.0"
						},
						instructions: buildMcpInstructions(appName)
					}
				},
				"tools/list": function () {
					return {
						tools: getToolDefinitions()
					}
				},
				"tools/call": async function (params = {}) {
					const toolName = params.name
					const toolArgs = params.arguments || {}
					if (!toolName) {
						const err = new RpcEngine.Error("Missing tool name")
						err.code = -32602
						throw err
					}
					if (toolName !== "http_api") {
						return {
							content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
							isError: true
						}
					}
					try {
						const output = await executeHttpApi(toolArgs, ctx)
						const structuredContent = (output && typeof output === "object" && !Array.isArray(output))
							? output
							: { items: output }
						return {
							content: [
								{
									type: "text",
									text: typeof output === "string" ? output : JSON.stringify(output, null, "\t")
								}
							],
							structuredContent,
							isError: false
						}
					} catch (err) {
						const errPayload = {
							error: err.message || "Request failed",
							status: err.status || 400,
							...(err.code ? { code: err.code } : {}),
							...(err.conflict ? { conflict: err.conflict } : {})
						}
						return {
							content: [
								{
									type: "text",
									text: JSON.stringify(errPayload, null, "\t")
								}
							],
							structuredContent: errPayload,
							isError: true
						}
					}
				}
			}
			await rpc.receive(rpcBody)
			if (!settled) {
				settled = true
				resolve(null)
			}
		})
	}
	handleMcpJsonRpc.handleRpcMessage = handleMcpJsonRpc
	return handleMcpJsonRpc
}
