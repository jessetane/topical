import * as topics from "./topics.js"
import * as watchlists from "./watchlists.js"
import * as sources from "./sources.js"
import * as articles from "./articles.js"
import * as logs from "./logs.js"
import * as shifts from "./shifts.js"
import * as users from "./users.js"
import * as account from "./account.js"
import * as sessions from "./sessions.js"
import * as auth from "./auth.js"
import * as sse from "./sse.js"
import * as oauth from "../oauth.js"
import { parseFieldsOption, projectFields } from "../db/options.js"

const routes = []

function compilePathRegex (path) {
	const paramNames = []
	const pattern = path
		.replace(/:([a-zA-Z0-9_]+)/g, function (_, name) {
			paramNames.push(name)
			if (name === "topic") {
				return "([^/]+(?:/[^/]+)?)"
			}
			if (name === "resource" || name === "path") {
				return "([^/]+(?:/[^/]+)*)"
			}
			return "([^/]+)"
		})
	return {
		regex: new RegExp(`^${pattern}$`),
		paramNames
	}
}

export function addRoute (method, path, config) {
	const upperMethod = String(method).toUpperCase()
	const { regex, paramNames } = compilePathRegex(path)
	const route = {
		method: upperMethod,
		path,
		regex,
		paramNames,
		...config
	}
	routes.push(route)
	return route
}

export function getRoutes () {
	return routes.slice()
}

export function matchRoute (method, pathname) {
	const upperMethod = String(method).toUpperCase()
	const cleanPath = (pathname || "/").replace(/\/+$/, "") || "/"
	for (const route of routes) {
		if (route.method !== upperMethod) continue
		const match = route.regex.exec(cleanPath)
		if (match) {
			const params = {}
			for (let i = 0; i < route.paramNames.length; i++) {
				const rawVal = match[i + 1]
				params[route.paramNames[i]] = rawVal
					.split("/")
					.map(function (seg) {
						try { return decodeURIComponent(seg) } catch (e) { return seg }
					})
					.join("/")
			}
			return { route, params }
		}
	}
	return null
}

export async function executeRoute (route, params = {}, ctx = {}) {
	if (!ctx.db) {
		throw new Error("Database instance (ctx.db) is required")
	}
	const db = ctx.db
	const actor = ctx.actor || null
	if (!route.public && (!actor || (!actor.userId && !actor.id && !actor.isAdmin))) {
		const err = new Error("Unauthorized. Please provide a valid auth token or sign in first.")
		err.status = 401
		throw err
	}
	if ((route.method === "GET" || route.method === "DELETE") && route.schema && route.schema.properties) {
		const allowedKeys = new Set([
			...Object.keys(route.schema.properties),
			...(route.paramNames || []),
			...(route.method === "GET" ? ["fields"] : []),
			"_rawBody"
		])
		for (const key of Object.keys(params)) {
			if (!allowedKeys.has(key)) {
				const err = new Error(`Unknown query parameter: '${key}'.`)
				err.status = 400
				throw err
			}
		}
	}
	const fieldsTree = (route.method === "GET" && params.fields !== undefined) ? parseFieldsOption(params.fields) : null
	const fullCtx = {
		...ctx,
		db,
		actor,
		fieldsTree
	}
	const result = await route.handler(params, fullCtx)
	if (fieldsTree && result !== null && result !== undefined) {
		return projectFields(result, fieldsTree)
	}
	return result
}

export function getApiSpec ({ appName = "Topical", appUrl = "http://localhost:3000" } = {}) {
	const paths = {}
	for (const r of routes) {
		const openApiPath = r.path.replace(/:([a-zA-Z0-9_]+)/g, "{$1}")
		if (!paths[openApiPath]) paths[openApiPath] = {}
		const methodLower = r.method.toLowerCase()
		const pathParamSet = new Set(r.paramNames)
		const parameters = r.paramNames.map(function (p) {
			return {
				name: p,
				in: "path",
				required: true,
				schema: { type: "string" }
			}
		})
		if ((r.method === "GET" || r.method === "DELETE") && r.schema && r.schema.properties) {
			const reqSet = new Set(Array.isArray(r.schema.required) ? r.schema.required : [])
			for (const [propName, propSchema] of Object.entries(r.schema.properties)) {
				if (pathParamSet.has(propName)) continue
				parameters.push({
					name: propName,
					in: "query",
					required: reqSet.has(propName),
					description: propSchema.description,
					schema: propSchema
				})
			}
			if (r.method === "GET" && !r.schema.properties.fields && r.path !== "/api/health") {
				parameters.push({
					name: "fields",
					in: "query",
					required: false,
					description: "Optional comma-separated sparse fieldset (supports nested dot-paths like `state.score` or `article.title`; returns all fields when omitted)",
					schema: { type: "string" }
				})
			}
		}
		const tagMatch = r.path.match(/^\/api\/([a-z]+)/)
		const op = {
			summary: r.description || `${r.method} ${r.path}`,
			tags: tagMatch ? [tagMatch[1]] : ["system"],
			parameters
		}
		if (!r.public) {
			op.security = [{ bearerAuth: [] }, { cookieAuth: [] }]
		}
		if (r.schema && (r.method === "POST" || r.method === "PUT" || r.method === "PATCH")) {
			op.requestBody = {
				required: false,
				content: {
					"application/json": {
						schema: r.schema
					}
				}
			}
		}
		op.responses = {
			"200": { description: "Successful response" }
		}
		paths[openApiPath][methodLower] = op
	}
	return {
		openapi: "3.0.3",
		info: {
			title: `${appName} API`,
			version: "2.0.0",
			description: `Declarative REST & MCP API specification for ${appName}. Every GET endpoint supports universal sparse fieldsets via \`fields=a,b,nested.c\` and performs zero relational joins by default unless requested via \`include=\` (\`include=state\` on \`/api/topics\` and \`/api/topics/:topic\`; \`include=article\` on \`/api/shifts\`, \`/api/logs\`, and \`/api/sse\`).`
		},
		servers: [{ url: appUrl }],
		components: {
			securitySchemes: {
				bearerAuth: { type: "http", scheme: "bearer" },
				cookieAuth: { type: "apiKey", in: "cookie", name: "session_id" }
			}
		},
		paths
	}
}

// --- Route Declarations ---

// 1. System & Health
addRoute("GET", "/api/health", {
	public: true,
	description: "Check service health status.",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		const appName = ctx.appName || process.env.APP_NAME || "Topical"
		const payload = {
			status: "ok",
			service: appName.toLowerCase().replace(/\s+/g, "-")
		}
		if (ctx.engine) {
			payload.uptime_sec = Math.round(process.uptime())
			if (ctx.engine._loopDelay) {
				payload.loop_lag_max_ms = Math.round(ctx.engine._loopDelay.max / 1e6)
			}
			if (ctx.engine.lastSlowPoll) {
				payload.last_slow_poll = ctx.engine.lastSlowPoll
			}
		}
		return payload
	}
})

// 2. Auth & Challenge State Machine
addRoute("GET", "/api/auth", {
	public: true,
	description: "Get current authentication status, active user profile, and enabled auth providers (or inspect an active authentication challenge when `id` is provided).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Optional challenge session ID to inspect" }
		}
	},
	handler: function (params, ctx) {
		if (!params.id) {
			return auth.status(ctx)
		}
		return auth.inspectChallenge({ ...ctx, id: params.id })
	}
})

addRoute("POST", "/api/auth", {
	public: true,
	description: "Initiate an authentication challenge (magic link & 6-digit OTP) via email or phone.",
	schema: {
		type: "object",
		properties: {
			identifier: { type: "string", description: "Email address or E.164 phone number" },
			channel: { type: "string", enum: ["email", "phone"] },
			return_to: { type: "string", description: "Relative path to redirect after magic link authentication" }
		},
		required: ["identifier"]
	},
	handler: async function (params, ctx) {
		return await auth.initiateChallenge({
			...ctx,
			identifier: params.identifier,
			channel: params.channel,
			return_to: params.return_to
		})
	}
})

addRoute("PATCH", "/api/auth", {
	public: true,
	description: "Verify a 6-digit OTP / magic link code or select a secondary MFA factor on an active challenge.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Challenge session ID" },
			code: { type: "string", description: "6-digit verification code" },
			factor_id: { type: "string", description: "Identity ID to trigger for MFA step" }
		},
		required: ["id"]
	},
	handler: async function (params, ctx) {
		return await auth.updateOrVerifyChallenge({
			...ctx,
			id: params.id,
			code: params.code,
			factor_id: params.factor_id
		})
	}
})

addRoute("DELETE", "/api/auth", {
	public: true,
	description: "Cancel and delete a pending authentication challenge.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Challenge session ID" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return auth.cancelChallenge({ ...ctx, id: params.id })
	}
})

// 3. OAuth 2.1 Discovery & Endpoints
addRoute("GET", "/.well-known/oauth-protected-resource", {
	public: true,
	description: "RFC 9728 OAuth 2.0 Protected Resource Metadata.",
	handler: function (params, ctx) {
		return oauth.getProtectedResourceMetadata(ctx.appUrl)
	}
})

addRoute("GET", "/.well-known/oauth-protected-resource/:resource", {
	public: true,
	description: "RFC 9728 OAuth 2.0 Protected Resource Metadata (path-suffixed).",
	handler: function (params, ctx) {
		return oauth.getProtectedResourceMetadata(ctx.appUrl)
	}
})

addRoute("GET", "/.well-known/oauth-authorization-server", {
	public: true,
	description: "RFC 8414 OAuth 2.0 Authorization Server Metadata.",
	handler: function (params, ctx) {
		return oauth.getServerMetadata(ctx.appUrl)
	}
})

addRoute("GET", "/.well-known/oauth-authorization-server/:path", {
	public: true,
	description: "RFC 8414 OAuth 2.0 Authorization Server Metadata (path-suffixed).",
	handler: function (params, ctx) {
		return oauth.getServerMetadata(ctx.appUrl)
	}
})

addRoute("GET", "/.well-known/openid-configuration", {
	public: true,
	description: "OpenID Connect Discovery Metadata.",
	handler: function (params, ctx) {
		return oauth.getServerMetadata(ctx.appUrl)
	}
})

addRoute("GET", "/.well-known/openid-configuration/:path", {
	public: true,
	description: "OpenID Connect Discovery Metadata (path-suffixed).",
	handler: function (params, ctx) {
		return oauth.getServerMetadata(ctx.appUrl)
	}
})

addRoute("POST", "/oauth/register", {
	public: true,
	description: "RFC 7591 OAuth 2.0 Dynamic Client Registration.",
	handler: function (params, ctx) {
		const res = oauth.registerClient(ctx, params)
		if (ctx.res) ctx.res.statusCode = 201
		return res
	}
})

addRoute("GET", "/oauth/authorize", {
	public: true,
	description: "Inspect OAuth 2.1 authorization request details for the consent screen.",
	handler: function (params, ctx) {
		return oauth.getAuthorizeDetails(ctx, params)
	}
})

addRoute("POST", "/oauth/authorize", {
	public: true,
	description: "Approve or deny an OAuth 2.1 authorization request and issue an authorization code.",
	handler: function (params, ctx) {
		return oauth.submitAuthorizeConsent(ctx, params)
	}
})

addRoute("POST", "/oauth/token", {
	public: true,
	description: "OAuth 2.1 token endpoint (authorization_code + PKCE S256).",
	handler: function (params, ctx) {
		return oauth.exchangeToken(ctx, params)
	}
})

addRoute("POST", "/oauth/revoke", {
	public: true,
	description: "Revoke an OAuth 2.1 access token.",
	handler: function (params, ctx) {
		return oauth.revokeOAuthToken(ctx, params)
	}
})

// 4. Account & Identity Management
addRoute("GET", "/api/account", {
	public: false,
	description: "Get the current authenticated user's account profile, security settings, and linked identities.",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		return account.get(ctx)
	}
})

addRoute("PATCH", "/api/account", {
	public: false,
	description: "Update the current user's username and/or MFA security settings (`required_factors`).",
	schema: {
		type: "object",
		properties: {
			username: { type: "string", description: "New unique username (2-32 chars)" },
			required_factors: { type: "integer", description: "Number of authentication factors required on login (>= 1)" }
		}
	},
	handler: function (params, ctx) {
		return account.update({ ...ctx, ...params })
	}
})

addRoute("GET", "/api/account/identities", {
	public: false,
	description: "List all verified authentication identities (email, phone) linked to the current account.",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		return account.listIdentities(ctx)
	}
})

addRoute("POST", "/api/account/identities", {
	public: false,
	description: "Initiate a verification challenge to link a new email or phone identity to the current account.",
	schema: {
		type: "object",
		properties: {
			identifier: { type: "string", description: "Email address or phone number to link" },
			channel: { type: "string", enum: ["email", "phone"] }
		},
		required: ["identifier"]
	},
	handler: async function (params, ctx) {
		return await account.requestIdentityLink({ ...ctx, ...params })
	}
})

addRoute("PATCH", "/api/account/identities", {
	public: false,
	description: "Verify a challenge code to link an identity to the current account (or merge accounts if `merge=true`).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Challenge session ID" },
			code: { type: "string", description: "6-digit verification code" },
			factor_id: { type: "string", description: "Secondary factor ID when target account requires MFA before merging" },
			merge: { type: "boolean", description: "Set true to merge the existing account owning this identity into the current account" }
		},
		required: ["id"]
	},
	handler: async function (params, ctx) {
		return await account.verifyIdentityLink({ ...ctx, ...params })
	}
})

addRoute("PATCH", "/api/account/identities/:identityId", {
	public: false,
	description: "Update identity preferences (is_contact, is_profile, config).",
	schema: {
		type: "object",
		properties: {
			identityId: { type: "string", description: "Identity ID to update" },
			is_contact: { type: "boolean" },
			is_profile: { type: "boolean" },
			config: { type: "object" }
		}
	},
	handler: function (params, ctx) {
		return account.updateIdentity({ ...ctx, ...params })
	}
})

addRoute("DELETE", "/api/account/identities/:identityId", {
	public: false,
	description: "Unlink an authentication identity from the current account (enforces required_factors minimum).",
	schema: {
		type: "object",
		properties: {
			identityId: { type: "string", description: "Identity ID to unlink" }
		}
	},
	handler: function (params, ctx) {
		return account.unlinkIdentity({ ...ctx, ...params })
	}
})

// 5. Sessions & Headless API Tokens
addRoute("GET", "/api/sessions", {
	public: false,
	description: "List active sessions and API tokens for the authenticated user (or across users with `all=true` / `owner_id=` for admins). Raw secret tokens are never returned in list responses.",
	schema: {
		type: "object",
		properties: {
			all: { type: "boolean", description: "Admin only: list sessions across all users" },
			owner_id: { type: "string", description: "Admin only: filter sessions by user ID or username" }
		}
	},
	handler: function (params, ctx) {
		return sessions.list({ ...ctx, ...params })
	}
})

addRoute("POST", "/api/sessions", {
	public: false,
	description: "Create a named headless Bearer API token for unattended services and daemons. Returns the secret `token` (`top_...`) once on creation (`201`); revoke anytime via `DELETE /api/sessions/:id`.",
	schema: {
		type: "object",
		properties: {
			name: { type: "string", description: "Human-readable token label (e.g. 'alert-worker')" },
			ttl_days: { type: "number", description: "Optional lifetime in days (0 or omitted = non-expiring)" },
			owner_id: { type: "string", description: "Admin only: target user ID, username, or email" }
		}
	},
	handler: function (params, ctx) {
		return sessions.create({ ...ctx, ...params })
	}
})

addRoute("DELETE", "/api/sessions/:id", {
	public: false,
	description: "Revoke a specific session or API token by ID.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Session ID to revoke" }
		}
	},
	handler: function (params, ctx) {
		return sessions.revoke({ ...ctx, ...params })
	}
})

addRoute("DELETE", "/api/sessions", {
	public: false,
	description: "Logout / revoke the current active session, or pass `others=true` to revoke all other browser/OAuth sessions (preserving headless API tokens unless `include_tokens=true`).",
	schema: {
		type: "object",
		properties: {
			others: { type: "boolean", description: "Revoke all other sessions except the current session" },
			include_tokens: { type: "boolean", description: "When others=true, also revoke named headless API tokens (default false)" }
		}
	},
	handler: function (params, ctx) {
		return sessions.revoke({ ...ctx, ...params })
	}
})

// 6. Users (Admin Directory)
addRoute("GET", "/api/users", {
	public: false,
	description: "List all registered users and their capabilities (admin only).",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		return users.list({ db: ctx.db, actor: ctx.actor })
	}
})

addRoute("GET", "/api/users/:id", {
	public: false,
	description: "Get a specific user by ID, email, or username (admin or self).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "User ID, email, or username" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return users.get({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("PATCH", "/api/users/:id", {
	public: false,
	description: "Update a user's `username` (admin or self) or replace `capabilities` (`[\"admin\", \"paid\"]`, admin only).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "User ID, email, or username" },
			username: { type: "string", description: "New unique username" },
			capabilities: { type: "array", items: { type: "string" }, description: "Admin only: full list of capabilities (e.g. ['paid'], ['admin', 'paid'])" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return users.update({ db: ctx.db, actor: ctx.actor, data: params, ...params })
	}
})

// 7. Templates & Topics
// Note: `/api/topics/:topic/backfill` MUST be registered before `/api/topics/:topic`
// so multi-segment `:topic` (`owner/id` or `~/id`) matches `/backfill` first!
addRoute("GET", "/api/templates", {
	public: true,
	description: "List supported topic blueprint templates (e.g. equity, theme).",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		return topics.listTemplates({ db: ctx.db })
	}
})

addRoute("GET", "/api/templates/:template", {
	public: true,
	description: "Get a specific topic blueprint template by ID.",
	schema: {
		type: "object",
		properties: {
			template: { type: "string", description: "Template ID (e.g. equity, theme)" }
		},
		required: ["template"]
	},
	handler: function (params, ctx) {
		return topics.getTemplate({ db: ctx.db, template: params.template })
	}
})

addRoute("GET", "/api/topics", {
	public: false,
	description: "List tracked topic definitions. Pass `include=state` to attach canonical runtime `state` (`active`, `score`, `confidence`, `thesis`, `top_drivers`, `last_article_id`, `synthesized_at`, `updated_at`, plus composite `gross_score`, `conflict`, `dispersion`, `factor_attribution`; `state.active` indicates whether the topic is currently polled/evaluated via an active watchlist or watched composite dependency), and combine with `since=` (e.g. `since=16h`) to compute decay-accurate `state.old_score` and `state.score_delta`. Supports `extends`, `min_delta`, `min_confidence`, `sort`, `fields`, `limit`, and `offset`.",
	schema: {
		type: "object",
		properties: {
			is_template: { type: "boolean", description: "Filter by template blueprint status" },
			extends: { type: "string", description: "Optional comma-separated template filter (e.g. 'equity', 'theme')" },
			include: { type: "string", description: "Optional comma-separated relations to join ('state')" },
			since: { type: ["number", "string"], description: "Requires include=state. Cutoff timestamp/duration (epoch ms, ISO-8601, or e.g. '16h', '24h') to attach decay-accurate `state.old_score` and `state.score_delta`" },
			min_delta: { type: "number", description: "Requires include=state and since. Minimum absolute `state.score_delta` filter" },
			min_confidence: { type: "number", description: "Requires include=state. Minimum `state.confidence` filter (0.0-1.0)" },
			sort: { type: "string", enum: ["id", "score", "delta", "confidence", "updated_at"], description: "Sort field ('id' default; 'score' signed +1.0..-1.0; 'delta' by |state.score_delta|; 'confidence'; 'updated_at')" },
			order: { type: "string", enum: ["asc", "desc", "abs"], description: "Sort direction ('desc' default for score/confidence/updated_at; 'abs' default for delta; 'asc' default for id; use sort=score&order=asc for most negative scores or sort=score&order=abs for |score|)" },
			limit: { type: "integer", default: 500, minimum: 1, maximum: 500, description: "Maximum topics to return (1-500, default 500)" },
			offset: { type: "integer", default: 0, minimum: 0, description: "Pagination offset (default 0)" },
			all: { type: "boolean", description: "Admin only: list topics across all users" },
			owner_id: { type: "string", description: "Admin only: filter by owner user ID or username" }
		}
	},
	handler: function (params, ctx) {
		return topics.list({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, ...params })
	}
})

addRoute("POST", "/api/topics", {
	public: false,
	description: "Create a custom monitored topic with 3-stage pipeline config or composite dependencies.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Unique topic identifier (e.g. CLEAN_ENERGY)" },
			name: { type: "string" },
			description: { type: "string" },
			extends: { type: "string" },
			is_template: { type: "boolean" },
			is_public: { type: "boolean" },
			sources: { type: "array", description: "Array of source URL/ID strings or { url, max_interval_ms } objects" },
			themes: { type: "array", items: { type: "string" } },
			meta: { type: "object" },
			dependencies: { type: "object" },
			match: { type: "string" },
			score: { type: "string" },
			score_formula: { type: "string" },
			extract: { type: "object" },
			synthesize: { type: "string" }
		},
		required: ["id"]
	},
	handler: async function (params, ctx) {
		const res = await topics.create({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, data: params })
		if (ctx.res) ctx.res.statusCode = 201
		return res
	}
})

addRoute("POST", "/api/topics/:topic/backfill", {
	public: false,
	description: "Trigger an on-demand historical article backfill and thesis evaluation for a topic.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Topic identifier" },
			duration: { type: "string", description: "Lookback duration (e.g. '24h', '3d', '5d')" },
			fetch_feeds: { type: "boolean" },
			max_articles: { type: "integer" },
			notify: { type: "boolean", description: "Emit notification events for watchlist delivery (default: false)" }
		},
		required: ["topic"]
	},
	handler: async function (params, ctx) {
		return await topics.backfill({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, ...params })
	}
})

addRoute("GET", "/api/topics/:topic", {
	public: false,
	description: "Get topic definition and pipeline configuration. Pass `include=state` to attach canonical runtime `state` (`active`, `score`, `confidence`, `thesis`, `top_drivers`, `last_article_id`, `synthesized_at`, `updated_at`, and composite `gross_score`, `conflict`, `dispersion`, `factor_attribution`; `state.active` is `false` when no enabled watchlist or watched composite currently tracks the topic), and optional `since=` (e.g. `since=24h`) to compute decay-accurate `state.old_score` and `state.score_delta`.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Topic identifier (e.g. 'fine_art', 'climate', 'SPX', '~/MY_TOPIC')" },
			include: { type: "string", description: "Optional comma-separated relations to join ('state')" },
			since: { type: ["number", "string"], description: "Requires include=state. Cutoff timestamp/duration (epoch ms, ISO-8601, or e.g. '16h', '24h') to attach decay-accurate `state.old_score` and `state.score_delta`" }
		},
		required: ["topic"]
	},
	handler: async function (params, ctx) {
		return await topics.get({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, topic: params.topic, include: params.include, since: params.since })
	}
})

const TOPIC_UPDATE_ROUTE = {
	public: false,
	description: "Update an existing topic's configuration, pipeline stages, or dependencies.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Topic identifier to update" },
			name: { type: "string" },
			description: { type: "string" },
			extends: { type: "string" },
			is_public: { type: "boolean" },
			sources: { type: "array", description: "Array of source URL/ID strings or { url, max_interval_ms } objects" },
			themes: { type: "array", items: { type: "string" } },
			meta: { type: "object" },
			dependencies: { type: "object" },
			match: { type: "string" },
			score: { type: "string" },
			score_formula: { type: "string" },
			extract: { type: "object" },
			synthesize: { type: "string" }
		},
		required: ["topic"]
	},
	handler: async function (params, ctx) {
		return await topics.update({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, topic: params.topic, data: params })
	}
}
addRoute("PUT", "/api/topics/:topic", TOPIC_UPDATE_ROUTE)
addRoute("PATCH", "/api/topics/:topic", TOPIC_UPDATE_ROUTE)

addRoute("DELETE", "/api/topics/:topic", {
	public: false,
	description: "Delete a custom topic and its associated state.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Topic identifier to delete" },
			force: { type: "boolean", description: "Force delete even if referenced in active watchlists" }
		},
		required: ["topic"]
	},
	handler: async function (params, ctx) {
		return await topics.remove({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, topic: params.topic, force: params.force })
	}
})

// 8. Watchlists
addRoute("GET", "/api/watchlists", {
	public: false,
	description: "List alert watchlists configured for the user. Continuous background feed polling and scoring are demand-driven from enabled watchlists (`is_active: true`) and their transitive composite `dependencies` / `themes`.",
	schema: {
		type: "object",
		properties: {
			all: { type: "boolean", description: "Admin only: list watchlists across all users" },
			owner_id: { type: "string", description: "Admin only: filter by owner user ID or username" }
		}
	},
	handler: function (params, ctx) {
		return watchlists.list({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("POST", "/api/watchlists", {
	public: false,
	description: "Create a new alert watchlist for monitored topics.",
	schema: {
		type: "object",
		properties: {
			name: { type: "string", description: "Watchlist name" },
			topics: { type: "array", description: "Array of topic IDs or objects with custom triggers" },
			triggers: { type: "object", description: "{ min_delta, min_confidence }" },
			destinations: { type: "object", description: "{ emails: [], webhooks: [] }" },
			delivery: { type: "object", description: "{ cadence, debounce_ms }" },
			is_active: { type: "boolean" }
		},
		required: ["name"]
	},
	handler: function (params, ctx) {
		const res = watchlists.create({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, data: params, appName: ctx.appName })
		if (ctx.res) ctx.res.statusCode = 201
		return res
	}
})

addRoute("GET", "/api/watchlists/:id", {
	public: false,
	description: "Get a specific watchlist configuration by ID.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Watchlist ID" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return watchlists.get({ db: ctx.db, actor: ctx.actor, id: params.id })
	}
})

const WATCHLIST_UPDATE_ROUTE = {
	public: false,
	description: "Update an existing alert watchlist.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Watchlist ID" },
			name: { type: "string" },
			topics: { type: "array" },
			triggers: { type: "object" },
			destinations: { type: "object" },
			delivery: { type: "object" },
			is_active: { type: "boolean" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return watchlists.update({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, id: params.id, data: params, appName: ctx.appName })
	}
}
addRoute("PUT", "/api/watchlists/:id", WATCHLIST_UPDATE_ROUTE)
addRoute("PATCH", "/api/watchlists/:id", WATCHLIST_UPDATE_ROUTE)

addRoute("DELETE", "/api/watchlists/:id", {
	public: false,
	description: "Delete a watchlist by ID.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Watchlist ID" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return watchlists.remove({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, id: params.id })
	}
})

// 9. Sources
addRoute("GET", "/api/sources", {
	public: true,
	description: "List configured news/data ingestion sources.",
	schema: {
		type: "object",
		properties: {
			mode: { type: "string", description: "'pull' or 'push'" },
			is_public: { type: "boolean" },
			all: { type: "boolean" },
			owner_id: { type: "string" }
		}
	},
	handler: function (params, ctx) {
		return sources.list({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("POST", "/api/sources", {
	public: false,
	description: "Register a stateful ingestion source (e.g. push webhook or authenticated feed).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Unique source ID" },
			name: { type: "string", description: "Display name" },
			description: { type: "string" },
			mode: { type: "string", enum: ["pull", "push"] },
			url: { type: "string" },
			max_interval_ms: { type: "number", description: "Maximum adaptive poll interval in milliseconds" },
			parameters: { type: "object" },
			is_public: { type: "boolean" }
		},
		required: ["id", "name"]
	},
	handler: function (params, ctx) {
		const res = sources.create({ db: ctx.db, actor: ctx.actor, data: params, owner_id: params.owner_id })
		if (ctx.res) ctx.res.statusCode = 201
		return res
	}
})

addRoute("GET", "/api/sources/:id", {
	public: true,
	description: "Get an ingestion source configuration by ID.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Source ID" },
			owner_id: { type: "string" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return sources.get({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

const SOURCE_UPDATE_ROUTE = {
	public: false,
	description: "Update an existing ingestion source configuration.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Source ID" },
			name: { type: "string" },
			description: { type: "string" },
			mode: { type: "string", enum: ["pull", "push"] },
			url: { type: ["string", "null"] },
			max_interval_ms: { type: ["number", "null"] },
			parameters: { type: "object" },
			is_public: { type: "boolean" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return sources.update({ db: ctx.db, actor: ctx.actor, id: params.id, data: params, owner_id: params.owner_id })
	}
}
addRoute("PUT", "/api/sources/:id", SOURCE_UPDATE_ROUTE)
addRoute("PATCH", "/api/sources/:id", SOURCE_UPDATE_ROUTE)

addRoute("DELETE", "/api/sources/:id", {
	public: false,
	description: "Delete an ingestion source configuration by ID.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Source ID" },
			owner_id: { type: "string" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return sources.remove({ db: ctx.db, actor: ctx.actor, id: params.id, owner_id: params.owner_id })
	}
})

// 10. Articles
addRoute("GET", "/api/articles", {
	public: false,
	description: "Search and list ingested news articles with SQLite FTS5 full-text search, optional topic/source/time filters, sparse `fields` projection, and pagination.",
	schema: {
		type: "object",
		properties: {
			q: { type: "string", description: "Full-text search query across article title, content, and author" },
			topics: { type: "string", description: "Optional comma-separated topic references (e.g. 'fine_art,climate', '~/MY_TOPIC', 'SPX,NVDA')" },
			source: { type: "string", description: "Optional source name filter (case-insensitive exact match)" },
			since: { type: ["number", "string"], description: "Lower-bound published_at: epoch ms, ISO-8601 date (e.g. '2026-11-12'), or relative duration (e.g. '24h', '7d')" },
			until: { type: ["number", "string"], description: "Upper-bound published_at: epoch ms, ISO-8601 date, or relative duration" },
			sort: { type: "string", enum: ["relevance", "recent"], description: "Sort order ('relevance' default when q is provided, 'recent' for chronological published_at DESC)" },
			limit: { type: "integer", default: 20, minimum: 1, maximum: 200, description: "Maximum results to return (1-200, default 20)" },
			offset: { type: "integer", default: 0, minimum: 0, description: "Pagination offset (default 0)" }
		}
	},
	handler: function (params, ctx) {
		return articles.list({ db: ctx.db, actor: ctx.actor, fieldsTree: ctx.fieldsTree, ...params })
	}
})

addRoute("POST", "/api/articles", {
	public: false,
	description: "Admin only: ingest one or more news articles or CloudEvents/JSON Feed items into the shared article pool for a registered source.",
	schema: {
		type: "object",
		properties: {
			source: { type: "string", description: "Registered push-mode source ID" },
			title: { type: "string", description: "Article headline" },
			content: { type: "string", description: "Article body text" },
			url: { type: "string", description: "Article URL" },
			published_at: { type: "number", description: "Epoch ms timestamp" },
			articles: { type: "array", description: "Optional batch of article objects" }
		}
	},
	handler: async function (params, ctx) {
		const payload = params._rawBody !== undefined ? params._rawBody : params
		return await articles.create({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, data: payload, articles: params.articles, article: payload })
	}
})

// 11. Shifts, Execution Logs & Live SSE Stream
addRoute("GET", "/api/shifts", {
	public: false,
	description: "Query non-zero score shifts and composite rollup events (`id`, `topic`, `type: \"article\" | \"rollup\"`, `score`, `old_score`, `score_delta`, `confidence`, `created_at`, leaf `article_id`/`burst_factor`/`age_factor`, optional Stage-2 `reason`/`entities`, or rollup `gross_score`/`conflict`/`dispersion`/`attribution_shift`/`trigger_article_ids`/`factor_attribution`). Multiple shifts sharing the same `article_id` indicate a single breaking story moving multiple topics simultaneously. Pass `min_delta=` (e.g. `0.05`) to filter out micro-ticks, `include=article` to join `article` metadata (e.g. `include=article&fields=id,topic,score,score_delta,created_at,article.published_at` up to `limit=5000`), and `fields=...` for sparse fieldsets.",
	schema: {
		type: "object",
		properties: {
			topics: { type: "string", description: "Optional comma-separated topic references (e.g. 'fine_art,climate,monetary_policy,SPX'); omit for all accessible topics" },
			after_id: { type: "integer", description: "Monotonic log ID cursor (`id > after_id`, returns chronological ASC order for gapless catch-up)" },
			min_delta: { type: "number", description: "Optional minimum absolute `score_delta` filter (e.g. 0.05 to filter micro-ticks)" },
			since: { type: ["number", "string"], description: "Lower-bound `created_at`: epoch ms, ISO-8601 date, or relative duration (e.g. '24h', '7d')" },
			until: { type: ["number", "string"], description: "Upper-bound `created_at`: epoch ms, ISO-8601 date, or relative duration" },
			include: { type: "string", description: "Optional comma-separated relations to join ('article' to attach full `article` object; omitted by default)" },
			limit: { type: "integer", default: 20, minimum: 1, maximum: 5000, description: "Maximum shifts to return (default 20; max 5000, or 500 when include=article includes article.content)" },
			offset: { type: "integer", default: 0, minimum: 0, description: "Pagination offset (default 0)" },
			all: { type: "boolean", description: "Admin only: include private shifts across all users" },
			owner_id: { type: "string", description: "Admin only: filter shifts by owner user ID or username" }
		}
	},
	handler: function (params, ctx) {
		return shifts.list({ db: ctx.db, actor: ctx.actor, fieldsTree: ctx.fieldsTree, ...params })
	}
})

addRoute("GET", "/api/logs", {
	public: false,
	description: "Query raw pipeline execution ledger across `analyzed` (including `score_delta: 0` neutral matches that passed relevance gating without moving the score), `synthesized`, `duplicate`, and `error` events. For non-zero score moves and composite rollups, prefer `GET /api/shifts`. Note: `entities` (`has_entities=true`) are only populated on topics configured with an `extract` schema.",
	schema: {
		type: "object",
		properties: {
			topics: { type: "string", description: "Optional comma-separated topic references (e.g. 'fine_art,climate', 'SPX,VIX')" },
			event: { type: "string", enum: ["all", "analyzed", "synthesized", "duplicate", "error"], description: "Filter by pipeline event type (default 'all')" },
			article_id: { type: "string", description: "Filter by article ID" },
			has_entities: { type: "boolean", description: "Filter to evaluations with extracted structured entities" },
			min_delta: { type: "number", description: "Optional minimum absolute score delta filter" },
			since: { type: ["number", "string"], description: "Lower-bound `created_at`: epoch ms, ISO-8601 date, or relative duration (e.g. '24h', '7d')" },
			until: { type: ["number", "string"], description: "Upper-bound `created_at`: epoch ms, ISO-8601 date, or relative duration" },
			include: { type: "string", description: "Optional comma-separated relations to join ('article' to attach full `article` object)" },
			limit: { type: "integer", default: 50, minimum: 1, maximum: 200, description: "Maximum logs to return (1-200, default 50)" },
			offset: { type: "integer", default: 0, minimum: 0, description: "Pagination offset (default 0)" },
			all: { type: "boolean", description: "Admin only: include private logs across all users" },
			owner_id: { type: "string", description: "Admin only: filter logs by owner user ID or username" }
		}
	},
	handler: function (params, ctx) {
		return logs.list({ db: ctx.db, actor: ctx.actor, fieldsTree: ctx.fieldsTree, ...params })
	}
})

addRoute("GET", "/api/sse", {
	public: false,
	description: "Real-time outbound Server-Sent Events (`text/event-stream`) stream of `event: shift` frames (with empty `: keepalive` comments). When `after_id` or `Last-Event-ID` is provided, replays missed shifts in chronological `id ASC` order first, then transitions seamlessly to live `event: shift` frames. Supports sparse joined projections such as `include=article&fields=id,topic,score,score_delta,created_at,article.published_at`.",
	schema: {
		type: "object",
		properties: {
			topics: { type: "string", description: "Optional comma-separated topic references (e.g. 'fine_art,climate,monetary_policy,SPX'); omit for all accessible scored topics" },
			after_id: { type: "integer", description: "Optional monotonic log ID cursor to replay missed shifts before live streaming (also accepts `Last-Event-ID` HTTP header)" },
			min_delta: { type: "number", description: "Optional minimum absolute `score_delta` filter for `shift` events" },
			include: { type: "string", description: "Optional comma-separated relations to join ('article' to attach `article` object on `shift` events; pair with `fields=...,article.published_at` for compact projections)" },
			all: { type: "boolean", description: "Admin only: subscribe across all users' private scored topics when `topics` is omitted" }
		}
	},
	handler: function (params, ctx) {
		return sse.stream({ ...ctx, ...params })
	}
})
