import RpcEngine from "rpc-engine"
import { resolveActorFromRequest } from "./api/auth.js"
import { matchRoute, executeRoute, getApiSpec } from "./api/router.js"

const HTTP_API_TOOL = {
	name: "http_api",
	description: "Make HTTP requests to the Topical REST API. Automatically attaches your authenticated session.",
	inputSchema: {
		type: "object",
		properties: {
			url: {
				type: "string",
				description: "API path and optional query string (e.g. '/api/topics', '/api/topics/fine_art?include=state', '/api/watchlists', '/api/shifts?topics=fine_art,climate&limit=20')."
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
		`${appName} is a **general-purpose, domain-agnostic intelligence engine** (powering cultural radars, fine art, architecture/urbanism, politics, climate, science, marketing, and custom user topics alongside macroeconomics and equities). It ingests continuous feeds/webhooks and evaluates them against stateful **Topics** via two-stage routing (direct source subscribers + active \`themes\`), continuous scoring (\`-1.0\` to \`+1.0\` with dynamic decay and burst damping), opt-in structured entity extraction (\`extract\`), narrative synthesis (\`thesis\` / \`top_drivers\`), and weighted **Composite** rollups (\`dependencies\`).`,
		"",
		"### Architecture & Query Conventions",
		"- **System-1 Scoring vs. System-2 Synthesis**:",
		"  - **System-1 (`Jev` probability head)**: Evaluates every candidate article in milliseconds for relevance (`match`) and directional impact (`score_delta`, `confidence`), damped by `burst_factor` during rapid news clusters. System-1 is non-generative — standard shifts do **not** carry per-article prose `reason` strings (`reason` and `entities` only appear on topics configured with a Stage-2 `extract` schema). Join `?include=article` on `/api/shifts` to read the underlying `article.title`, `article.content`, `article.source`, and `article.url`.",
		"  - **System-2 (`Gemini` synthesizer)**: Synthesizes grounded topic-level `state.thesis` and qualitative `state.top_drivers` whenever cumulative score drift crosses threshold (`state.synthesized_at` records when prose was last generated; `state.updated_at` records the latest score update; live numeric attribution lives in `state.factor_attribution`).",
		"- **Universal `include=` & `fields=` across ALL `GET` Endpoints**:",
		"  - **`include=` (opt-in relational joins — zero joins by default)**: Pass `include=state` on `GET /api/topics` or `GET /api/topics/:topic` to attach `state`; pass `include=article` on `GET /api/shifts`, `GET /api/logs`, or `GET /api/sse` to join the full `article` object.",
		"  - **`fields=` (sparse fieldsets with dot-paths)**: Supported on **every** `GET` endpoint (e.g. `GET /api/topics?include=state&since=16h&fields=id,name,state.score,state.old_score,state.score_delta,state.confidence` or `GET /api/shifts?include=article&fields=id,topic,score_delta,created_at,article.published_at,article.title`).",
		"- **`/api/shifts` vs. `/api/logs`**:",
		"  - **`GET /api/shifts`** returns only **non-zero score moves** (`type: \"article\"`) and **composite rollups** (`type: \"rollup\"`). Use `min_delta=` (e.g. `min_delta=0.05`) to filter micro-ticks, and group shifts sharing the same `article_id` (or `trigger_article_ids` on rollups) to spot single stories moving multiple topics at once.",
		"  - **`GET /api/logs`** is the raw pipeline execution ledger across `analyzed` (including `score_delta: 0` neutral matches that passed relevance gating without moving the score), `synthesized`, `duplicate`, and `error` events.",
		"",
		"### Canonical Resource Shapes",
		"- **Topic**: `id`, `owner_id`, `owner_username`, `name`, `description`, `is_template`, `extends` (`equity`, `theme`, ...), `is_public`, `meta` (`{ keywords: [\"gallery exhibition\"] }`, `{ tickers: [\"NVDA\"] }`), `sources` (RSS/Atom URLs, built-in source IDs, or streaming `at://`, `jetstream://`, and `https://bsky.app/profile/<actor>[/lists/<rkey>]` URLs; child `sources` replace inherited parent `sources`), `themes`, `dependencies` (`{ \"GRID_RELIABILITY\": 0.5, \"PORT_CONGESTION\": -0.3 }` or `{ \"NVDA\": 0.08, \"VIX\": -0.08 }`), `match`, `score`, `score_formula`, `extract`, `synthesize`, `created_at`, `updated_at`, plus optional `state` when `include=state`.",
		"- **Topic `state`** (`include=state`): `active` (`Boolean` — whether the topic is currently polled/evaluated via an active watchlist or watched composite DAG), `score`, optional `old_score` & `score_delta` (when `since=` is passed, accounting for both discrete shifts and continuous time-decay since cutoff), `confidence`, `thesis`, `top_drivers` (qualitative bullets), `last_article_id`, `synthesized_at`, `updated_at`, plus composite-only `gross_score`, `conflict`, `dispersion`, and `factor_attribution` (`{ [constituent]: { score, confidence, norm_weight, contribution, evaluated } }`).",
		"- **Shift** (`/api/shifts` & SSE `event: shift`): `id`, `topic`, `type` (`\"article\"` | `\"rollup\"`), `score`, `old_score`, `score_delta`, `confidence`, `created_at`; leaf fields `article_id`, optional `burst_factor` & `age_factor`, optional Stage-2 `reason` & `entities`, optional joined `article` (`include=article`); rollup fields `gross_score`, `conflict`, `dispersion`, `attribution_shift`, `trigger_article_ids`, `factor_attribution`.",
		"- **Article**: `id`, `url`, `title`, `content`, `source`, `author`, `published_at`, `ingested_at`.",
		"- **Scoping & Watchlists**: Platform topics use bare IDs (`fine_art`, `climate`, `monetary_policy`, `SPX`); user topics resolve via `MY_TOPIC`, `~/MY_TOPIC`, or `<username>/<id>`. Continuous background polling and scoring are **demand-driven**: a topic is only actively evaluated (`state.active: true`) when enrolled in an enabled watchlist (`is_active: true`) or depended on by a watched composite (`dependencies` / `themes`); unwatched topics remain idle (`state.active: false`, `updated_at: null`), and enrolling an uninitialized topic in an enabled watchlist automatically seeds its initial 24h state in the background (`notify: false`). Watchlists also bind `topics` to `triggers` (`{ min_delta, min_confidence }`), `destinations` (`{ emails, webhooks }`), and `delivery` (`{ cadence, debounce_ms }`). Always inspect `GET /api/watchlists` before creating or updating.",
		"",
		"### Endpoints (use via `http_api`)",
		"- **Topics & Templates**:",
		"  - `GET /api/templates` | `GET /api/templates/:template` — Inspect blueprint templates.",
		"  - `GET /api/topics` (`?include=state&since=16h&extends=equity,theme&is_template=false&min_delta=0.05&min_confidence=0.5&sort=id|score|delta|confidence|updated_at&order=asc|desc|abs&fields=...&limit=500&offset=0`, admin: `&all=true&owner_id=`) | `POST /api/topics`.",
		"  - `GET /api/topics/:topic` (`?include=state&since=24h&fields=...`) | `PUT|PATCH /api/topics/:topic` | `DELETE /api/topics/:topic` (`?force=true`).",
		"  - `POST /api/topics/:topic/backfill` — Body: `{ duration: \"24h\", fetch_feeds: true, max_articles: 100, notify: false }`.",
		"- **Watchlists**:",
		"  - `GET /api/watchlists` (admin: `?all=true&owner_id=`) | `POST /api/watchlists` | `GET|PUT|PATCH|DELETE /api/watchlists/:id`.",
		"- **Sources & Articles**:",
		"  - `GET /api/sources` (`?mode=pull|push|stream`) | `GET /api/sources/:id` — Read-only built-in platform source shorthands.",
		"  - `GET /api/articles` (`?q=&topics=SPX,NVDA&source=&since=7d&until=&sort=relevance|recent&fields=id,title,url,source,published_at&limit=20&offset=0`) | `POST /api/articles` (admin: `{ source, title, content, url, published_at }` or `{ articles: [...] }`).",
		"- **Shifts, Execution Logs & Live SSE**:",
		"  - `GET /api/shifts` (`?topics=fine_art,climate,SPX&after_id=&min_delta=0.05&since=16h&until=&include=article&fields=id,topic,type,score,old_score,score_delta,confidence,article_id,article.published_at,article.title,created_at&limit=20&offset=0`, admin: `&all=true&owner_id=`) — Up to `limit=5000` (`500` when `include=article` includes `article.content`).",
		"  - `GET /api/logs` (`?topics=fine_art,climate,SPX&event=all|analyzed|synthesized|duplicate|error&article_id=&has_entities=true&min_delta=&since=7d&until=&include=article&fields=...&limit=50&offset=0`, admin: `&all=true&owner_id=`).",
		"  - `GET /api/sse` (`?topics=fine_art,climate,SPX&after_id=&min_delta=&include=article&fields=id,topic,score,score_delta,created_at,article.published_at`; omit `topics` for all accessible scored topics) — Outbound HTTP `text/event-stream` SSE stream of `event: shift` frames (replays missed shifts after `after_id` / `Last-Event-ID` in `id ASC` order first, then streams live `event: shift` frames with empty `: keepalive` comments).",
		"- **Account, Sessions & Users (IAM)**:",
		"  - `GET|PATCH /api/account` (`{ username, required_factors }`) | `GET|POST|PATCH /api/account/identities` | `PATCH|DELETE /api/account/identities/:identityId`.",
		"  - `POST /api/sessions` (`{ name: \"alert-worker\", ttl_days }`) — Mint a long-lived headless `Bearer` API token (`top_...`, returned once on creation). `GET /api/sessions` (admin: `?all=true&owner_id=`) | `DELETE /api/sessions/:id` | `DELETE /api/sessions` (`?others=true&include_tokens=false`).",
		"  - `GET /api/users` (admin) | `GET|PATCH /api/users/:id` (`{ username, capabilities: [\"admin\", \"paid\"] }`).",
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
	if (method === "GET" && parsedUrl.pathname === "/api/openapi.json") {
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
	return handleMcpJsonRpc
}
