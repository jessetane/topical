import * as defaultDb from "../db/index.js"
import * as topics from "./topics.js"
import * as watchlists from "./watchlists.js"
import * as sources from "./sources.js"
import * as articles from "./articles.js"
import * as logs from "./logs.js"
import * as users from "./users.js"
import * as account from "./account.js"
import * as sessions from "./sessions.js"
import * as auth from "./auth.js"
import * as oauth from "../oauth.js"

const routes = []
let cachedToolBags = null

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
	cachedToolBags = null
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
	const db = ctx.db || defaultDb
	const actor = ctx.actor || null
	if (!route.public && (!actor || (!actor.userId && !actor.id && !actor.isAdmin))) {
		const err = new Error("Unauthorized. Please provide a valid auth token or sign in first.")
		err.status = 401
		throw err
	}
	const fullCtx = {
		...ctx,
		db,
		actor
	}
	return await route.handler(params, fullCtx)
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
		}
		const op = {
			summary: r.description || `${r.method} ${r.path}`,
			tags: r.domain ? [r.domain] : ["system"],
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
			description: `Declarative REST & MCP API specification for ${appName}.`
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

const DOMAIN_DESCRIPTIONS = {
	topics: "Manage monitored intelligence topics, composite rollups, blueprint templates, runtime theses/scores, and historical backfills.",
	watchlists: "Manage alert watchlists, score shift triggers, lifecycle event subscriptions, and email/webhook delivery destinations.",
	sources: "Manage news, feed, and webhook data ingestion sources.",
	articles: "Query ingested news articles and push new articles/events into the intelligence pipeline.",
	logs: "Query 3-stage pipeline execution logs (routing, analysis, synthesis), material score shifts, extracted entities, and error quarantine.",
	account: "Manage current user profile, MFA security settings, and linked authentication identities (email/phone) including account merging.",
	sessions: "Inspect and revoke active browser cookies and API Bearer sessions.",
	users: "Inspect and administer user accounts and capabilities (admin, paid)."
}

export function getMcpToolBags () {
	if (cachedToolBags) return cachedToolBags
	const domainMap = new Map()
	const domainRoutesMap = new Map()
	for (const r of routes) {
		if (!r.domain || !r.action) continue
		if (!domainMap.has(r.domain)) {
			domainMap.set(r.domain, new Map())
			domainRoutesMap.set(r.domain, [])
		}
		domainRoutesMap.get(r.domain).push(r)
		const actions = domainMap.get(r.domain)
		if (!actions.has(r.action)) {
			actions.set(r.action, r)
		}
	}
	const bags = []
	for (const [domain, actions] of domainMap.entries()) {
		const actionNames = Array.from(actions.keys())
		const mergedProperties = {
			action: {
				type: "string",
				enum: actionNames,
				description: `Operation to perform on ${domain}: ${actionNames.join(", ")}`
			}
		}
		const actionHelp = []
		for (const [actionName, r] of actions.entries()) {
			actionHelp.push(`- ${actionName}: ${r.description || `${r.method} ${r.path}`}`)
		}
		for (const r of domainRoutesMap.get(domain)) {
			for (const p of r.paramNames) {
				if (!mergedProperties[p]) {
					mergedProperties[p] = { type: "string", description: `Path parameter '${p}'` }
				}
			}
			if (r.schema && r.schema.properties) {
				for (const [k, v] of Object.entries(r.schema.properties)) {
					if (!mergedProperties[k]) {
						mergedProperties[k] = v
					}
				}
			}
		}
		bags.push({
			name: domain,
			description: `${DOMAIN_DESCRIPTIONS[domain] || `Operations for ${domain}`}\nActions:\n${actionHelp.join("\n")}`,
			inputSchema: {
				type: "object",
				properties: mergedProperties,
				required: ["action"]
			},
			actions
		})
	}
	cachedToolBags = bags
	return bags
}

export async function executeMcpToolBag (domain, args = {}, ctx = {}) {
	const bags = getMcpToolBags()
	const bag = bags.find(function (b) { return b.name === domain })
	if (!bag) {
		const err = new Error(`Unknown MCP tool domain: ${domain}`)
		err.status = 404
		throw err
	}
	const action = args.action
	if (!action || !bag.actions.has(action)) {
		const valid = Array.from(bag.actions.keys()).join(", ")
		const err = new Error(`Invalid or missing action '${action || ""}' for tool '${domain}'. Valid actions: ${valid}`)
		err.status = 400
		throw err
	}
	const route = bag.actions.get(action)
	const { action: _omit, ...params } = args
	return await executeRoute(route, params, ctx)
}

// --- Route Declarations ---

// 1. System & Health
addRoute("GET", "/api/health", {
	public: true,
	description: "Check service health status.",
	handler: function (params, ctx) {
		const appName = ctx.appName || process.env.APP_NAME || "Topical"
		return {
			status: "ok",
			service: appName.toLowerCase().replace(/\s+/g, "-")
		}
	}
})

// 2. Auth & Challenge State Machine
addRoute("GET", "/api/auth/status", {
	public: true,
	description: "Get current authentication status, active user profile, and enabled auth providers.",
	handler: function (params, ctx) {
		return auth.status(ctx)
	}
})

addRoute("POST", "/api/auth", {
	public: true,
	description: "Initiate an authentication challenge (magic link & 6-digit OTP) via email or phone.",
	schema: {
		type: "object",
		properties: {
			identifier: { type: "string", description: "Email address or E.164 phone number" },
			email: { type: "string", description: "Alias for identifier" },
			channel: { type: "string", enum: ["email", "phone"] },
			return_to: { type: "string", description: "Relative path to redirect after magic link authentication" }
		}
	},
	handler: async function (params, ctx) {
		return await auth.initiateChallenge(ctx, {
			identifier: params.identifier || params.email || params.phone,
			channel: params.channel || params.provider,
			return_to: params.return_to
		})
	}
})

addRoute("GET", "/api/auth", {
	public: true,
	description: "Inspect an active authentication challenge or return session auth status if no challenge id is given.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Challenge session ID" }
		}
	},
	handler: function (params, ctx) {
		if (!params.id && !params.session_id) {
			return auth.status(ctx)
		}
		return auth.inspectChallenge(ctx, { id: params.id || params.session_id })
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
		return await auth.updateOrVerifyChallenge(ctx, {
			id: params.id || params.session_id,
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
		return auth.cancelChallenge(ctx, { id: params.id || params.session_id })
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

addRoute("POST", "/oauth/authorize/consent", {
	public: true,
	description: "Approve or deny an OAuth 2.1 authorization request and issue an authorization code.",
	handler: function (params, ctx) {
		return oauth.submitAuthorizeConsent(ctx, params)
	}
})

addRoute("POST", "/oauth/authorize", {
	public: true,
	description: "Approve or deny an OAuth 2.1 authorization request.",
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

// 4. Account & Identity Management (`account` tool bag)
addRoute("GET", "/api/account", {
	domain: "account",
	action: "get",
	public: false,
	description: "Get the current authenticated user's account profile, security settings, and linked identities.",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		return account.getAccount(ctx)
	}
})

addRoute("PATCH", "/api/account", {
	domain: "account",
	action: "update_profile",
	public: false,
	description: "Update the current user's username.",
	schema: {
		type: "object",
		properties: {
			username: { type: "string", description: "New unique username (2-32 chars)" }
		},
		required: ["username"]
	},
	handler: function (params, ctx) {
		return account.updateProfile(ctx, params)
	}
})

addRoute("PATCH", "/api/account/security", {
	domain: "account",
	action: "update_security",
	public: false,
	description: "Update account MFA security settings (required_factors).",
	schema: {
		type: "object",
		properties: {
			required_factors: { type: "integer", description: "Number of authentication factors required on login (>= 1)" }
		},
		required: ["required_factors"]
	},
	handler: function (params, ctx) {
		return account.updateSecurity(ctx, params)
	}
})

addRoute("GET", "/api/account/identities", {
	domain: "account",
	action: "list_identities",
	public: false,
	description: "List all verified authentication identities (email, phone) linked to the current account.",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		return account.listIdentities(ctx)
	}
})

addRoute("POST", "/api/account/identities/request", {
	domain: "account",
	action: "request_identity_link",
	public: false,
	description: "Send a verification challenge code to link a new email or phone identity to the current account.",
	schema: {
		type: "object",
		properties: {
			identifier: { type: "string", description: "Email address or phone number to link" },
			channel: { type: "string", enum: ["email", "phone"] }
		},
		required: ["identifier"]
	},
	handler: async function (params, ctx) {
		return await account.requestIdentityLink(ctx, params)
	}
})

addRoute("POST", "/api/account/identities/verify", {
	domain: "account",
	action: "verify_identity_link",
	public: false,
	description: "Verify a challenge code to link an identity to the current account (or merge accounts if merge=true).",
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
		return await account.verifyIdentityLink(ctx, params)
	}
})

addRoute("DELETE", "/api/account/identities/:identityId", {
	domain: "account",
	action: "unlink_identity",
	public: false,
	description: "Unlink an authentication identity from the current account (enforces required_factors minimum).",
	schema: {
		type: "object",
		properties: {
			identityId: { type: "string", description: "Identity ID to unlink" }
		}
	},
	handler: function (params, ctx) {
		return account.unlinkIdentity(ctx, params)
	}
})

addRoute("PATCH", "/api/account/identities/:identityId", {
	domain: "account",
	action: "update_identity",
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
		return account.updateIdentity(ctx, params)
	}
})

// 5. Sessions (`sessions` tool bag)
addRoute("GET", "/api/sessions", {
	domain: "sessions",
	action: "list",
	public: false,
	description: "List active sessions and API tokens for the authenticated user (or all users with scope='all' for admins).",
	schema: {
		type: "object",
		properties: {
			scope: { type: "string", description: "Optional: 'all' (admin only)" }
		}
	},
	handler: function (params, ctx) {
		return sessions.list(ctx, params)
	}
})

addRoute("DELETE", "/api/sessions/others", {
	domain: "sessions",
	action: "revoke_others",
	public: false,
	description: "Revoke all other sessions and tokens for the current user except the active session.",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		return sessions.revokeOthers(ctx)
	}
})

addRoute("DELETE", "/api/sessions/:id", {
	domain: "sessions",
	action: "revoke",
	public: false,
	description: "Revoke a specific session or API token by ID.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Session ID to revoke (omit to revoke current session)" }
		}
	},
	handler: function (params, ctx) {
		return sessions.revoke(ctx, params)
	}
})

addRoute("DELETE", "/api/sessions", {
	domain: "sessions",
	action: "revoke",
	public: false,
	description: "Logout / revoke the current active session or specified session ID.",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Optional session ID to revoke" }
		}
	},
	handler: function (params, ctx) {
		return sessions.revoke(ctx, params)
	}
})

// 6. Users & Capabilities (`users` tool bag)
addRoute("GET", "/api/users", {
	domain: "users",
	action: "list",
	public: false,
	description: "List all registered users and their capabilities (admin only).",
	schema: { type: "object", properties: {} },
	handler: function (params, ctx) {
		return users.list({ db: ctx.db, actor: ctx.actor })
	}
})

addRoute("GET", "/api/user", {
	domain: "users",
	action: "get",
	public: false,
	description: "Get user profile and capabilities (current user or specified id/email/username for admins).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Optional user ID, email, or username" }
		}
	},
	handler: function (params, ctx) {
		return users.get({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("PATCH", "/api/user", {
	domain: "users",
	action: "update",
	public: false,
	description: "Update user profile fields (username).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "Optional target user ID (admin only)" },
			username: { type: "string", description: "New username" }
		},
		required: ["username"]
	},
	handler: function (params, ctx) {
		return users.update({ db: ctx.db, actor: ctx.actor, data: params, ...params })
	}
})

addRoute("GET", "/api/users/:id", {
	domain: "users",
	action: "get",
	public: false,
	description: "Get a specific user by ID, email, or username (admin or self).",
	handler: function (params, ctx) {
		return users.get({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("PATCH", "/api/users/:id", {
	domain: "users",
	action: "update",
	public: false,
	description: "Update a specific user's profile (admin or self).",
	handler: function (params, ctx) {
		return users.update({ db: ctx.db, actor: ctx.actor, data: params, ...params })
	}
})

addRoute("POST", "/api/users/:id/grant", {
	domain: "users",
	action: "grant_capability",
	public: false,
	description: "Grant a capability ('admin', 'paid') to a user (admin only).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "User ID, email, or username" },
			capability: { type: "string", enum: ["admin", "paid"] }
		},
		required: ["id", "capability"]
	},
	handler: function (params, ctx) {
		return users.grantCapability({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("POST", "/api/users/:id/revoke", {
	domain: "users",
	action: "revoke_capability",
	public: false,
	description: "Revoke a capability ('admin', 'paid') from a user (admin only).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "User ID, email, or username" },
			capability: { type: "string", enum: ["admin", "paid"] }
		},
		required: ["id", "capability"]
	},
	handler: function (params, ctx) {
		return users.revokeCapability({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("PUT", "/api/users/:id/capabilities", {
	domain: "users",
	action: "set_capabilities",
	public: false,
	description: "Replace the full list of capabilities for a user (admin only).",
	schema: {
		type: "object",
		properties: {
			id: { type: "string", description: "User ID, email, or username" },
			capabilities: { type: "array", items: { type: "string" } }
		},
		required: ["id", "capabilities"]
	},
	handler: function (params, ctx) {
		return users.setCapabilities({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("POST", "/api/users/:id/capabilities", {
	domain: "users",
	action: "set_capabilities",
	public: false,
	description: "Set capabilities for a user (admin only).",
	handler: function (params, ctx) {
		return users.setCapabilities({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

// 7. Topics & Templates (`topics` tool bag)
// Note: sub-routes (/state, /backfill, /shifts, /entities) MUST be registered before /api/topics/:topic
// so multi-segment `:topic` (`owner/id` or `~/id`) matches sub-routes first!
addRoute("GET", "/api/templates", {
	domain: "topics",
	action: "list_templates",
	public: true,
	description: "List supported topic blueprint templates (e.g. TOPIC, MACRO, EQUITY) or inspect a specific template.",
	schema: {
		type: "object",
		properties: {
			template: { type: "string", description: "Optional template ID to inspect" }
		}
	},
	handler: function (params, ctx) {
		const res = topics.listTemplates({ db: ctx.db, template: params.template || params.type })
		if (Array.isArray(res) && ctx.req) {
			return { count: res.length, templates: res }
		}
		return res
	}
})

addRoute("GET", "/api/templates/:template", {
	domain: "topics",
	action: "get_template",
	public: true,
	description: "Get a specific topic blueprint template by ID.",
	schema: {
		type: "object",
		properties: {
			template: { type: "string", description: "Template ID (e.g. EQUITY, MACRO)" }
		},
		required: ["template"]
	},
	handler: function (params, ctx) {
		return topics.getTemplate({ db: ctx.db, template: params.template || params.type })
	}
})

addRoute("GET", "/api/topics", {
	domain: "topics",
	action: "list",
	public: false,
	description: "List tracked topics, sentiment scores (-1.0 to +1.0), and confidence metrics.",
	schema: {
		type: "object",
		properties: {
			all: { type: "boolean", description: "Admin only: list topics across all users" },
			owner_id: { type: "string", description: "Admin only: filter by owner ID" }
		}
	},
	handler: function (params, ctx) {
		return topics.list({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("POST", "/api/topics", {
	domain: "topics",
	action: "create",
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
			sources: { type: "array", items: { type: "string" } },
			meta: { type: "object" },
			dependencies: { type: "object" },
			match: { type: "string" },
			score_delta: { type: "string" },
			score_formula: { type: "string" },
			decay: { type: ["string", "number"] },
			extract: { type: "object" },
			max_words: { type: "number" },
			routing: { type: "object" },
			analysis: { type: "object" },
			synthesis: { type: "object" },
			config: { type: "object" }
		},
		required: ["id"]
	},
	handler: async function (params, ctx) {
		const res = await topics.create({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, data: params })
		if (ctx.res) ctx.res.statusCode = 201
		return res
	}
})

addRoute("GET", "/api/topics/:topic/state", {
	domain: "topics",
	action: "get_state",
	public: false,
	description: "Get active runtime state (score, confidence, thesis, top_drivers, factor_attribution) for a topic.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Topic symbol or reference (e.g. SPX, ~/MY_TOPIC, alice/TECH)" }
		},
		required: ["topic"]
	},
	handler: function (params, ctx) {
		return topics.getState({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, topic: params.topic || params.id })
	}
})

addRoute("POST", "/api/topics/:topic/backfill", {
	domain: "topics",
	action: "backfill",
	public: false,
	description: "Trigger an on-demand historical article backfill and thesis evaluation for a topic.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Topic identifier" },
			duration: { type: "string", description: "Lookback duration (e.g. '24h', '3d', '5d')" },
			fetch_feeds: { type: "boolean" },
			max_articles: { type: "integer" }
		},
		required: ["topic"]
	},
	handler: async function (params, ctx) {
		return await topics.backfill({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, ...params, topic: params.topic || params.id })
	}
})

addRoute("POST", "/api/backfill", {
	domain: "topics",
	action: "backfill",
	public: false,
	description: "Trigger an on-demand historical backfill for a topic.",
	handler: async function (params, ctx) {
		return await topics.backfill({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, ...params, topic: params.topic || params.id })
	}
})

addRoute("GET", "/api/topics/:topic/shifts", {
	domain: "logs",
	action: "shifts",
	public: false,
	description: "Get chronological sentiment score shifts for a specific topic.",
	handler: function (params, ctx) {
		return logs.getShifts({ db: ctx.db, actor: ctx.actor, ...params, topic: params.topic })
	}
})

addRoute("GET", "/api/topics/:topic/entities", {
	domain: "logs",
	action: "entities",
	public: false,
	description: "Get structured entities extracted during Stage 2 analysis for a specific topic.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Topic identifier" },
			limit: { type: "number" }
		},
		required: ["topic"]
	},
	handler: function (params, ctx) {
		return logs.getEntities({ db: ctx.db, actor: ctx.actor, ...params, topic: params.topic })
	}
})

addRoute("GET", "/api/topics/:topic", {
	domain: "topics",
	action: "get",
	public: false,
	description: "Get topic definition and pipeline configuration (pass include='state' to include runtime state).",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Topic identifier" },
			include: { type: "string", description: "Optional: 'state'" }
		},
		required: ["topic"]
	},
	handler: function (params, ctx) {
		return topics.get({ db: ctx.db, actor: ctx.actor, topic: params.topic || params.id, include: params.include })
	}
})

addRoute("PUT", "/api/topics/:topic", {
	domain: "topics",
	action: "update",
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
			sources: { type: "array", items: { type: "string" } },
			meta: { type: "object" },
			dependencies: { type: "object" },
			match: { type: "string" },
			score_delta: { type: "string" },
			score_formula: { type: "string" },
			decay: { type: ["string", "number"] },
			extract: { type: "object" },
			max_words: { type: "number" },
			routing: { type: "object" },
			analysis: { type: "object" },
			synthesis: { type: "object" },
			config: { type: "object" }
		},
		required: ["topic"]
	},
	handler: async function (params, ctx) {
		return await topics.update({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, topic: params.topic || params.id, data: params })
	}
})

addRoute("PATCH", "/api/topics/:topic", {
	domain: "topics",
	action: "update",
	public: false,
	description: "Update an existing topic's configuration.",
	handler: async function (params, ctx) {
		return await topics.update({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, topic: params.topic || params.id, data: params })
	}
})

addRoute("DELETE", "/api/topics/:topic", {
	domain: "topics",
	action: "delete",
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
		return await topics.deleteTopic({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, topic: params.topic || params.id, force: params.force === true || params.force === "true" })
	}
})

// 8. Watchlists (`watchlists` tool bag)
addRoute("GET", "/api/watchlists", {
	domain: "watchlists",
	action: "list",
	public: false,
	description: "List alert watchlists configured for the user (enriched with topic scores and theses).",
	schema: {
		type: "object",
		properties: {
			all: { type: "boolean", description: "Admin only: list watchlists across all users" },
			user_id: { type: "string", description: "Admin only: filter by user ID" }
		}
	},
	handler: function (params, ctx) {
		return watchlists.list({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("POST", "/api/watchlists", {
	domain: "watchlists",
	action: "create",
	public: false,
	description: "Create a new alert watchlist for monitored topics.",
	schema: {
		type: "object",
		properties: {
			name: { type: "string", description: "Watchlist name" },
			topics: { type: "array", description: "Array of topic IDs or objects with custom triggers" },
			triggers: { type: "object", description: "{ min_delta, min_confidence, events }" },
			destinations: { type: "object", description: "{ emails: [], webhooks: [] }" },
			delivery: { type: "object", description: "{ cadence, debounce_ms }" },
			emails: { type: "array", items: { type: "string" } },
			channels: { type: "array", items: { type: "string" } },
			webhook_url: { type: "string" },
			min_delta: { type: "number" },
			min_confidence: { type: "number" },
			debounce_ms: { type: "integer" },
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
	domain: "watchlists",
	action: "get",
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

addRoute("PUT", "/api/watchlists/:id", {
	domain: "watchlists",
	action: "update",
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
			emails: { type: "array", items: { type: "string" } },
			channels: { type: "array", items: { type: "string" } },
			webhook_url: { type: ["string", "null"] },
			min_delta: { type: ["number", "null"] },
			min_confidence: { type: ["number", "null"] },
			debounce_ms: { type: "integer" },
			is_active: { type: "boolean" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return watchlists.update({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, id: params.id, data: params, appName: ctx.appName })
	}
})

addRoute("PATCH", "/api/watchlists/:id", {
	domain: "watchlists",
	action: "update",
	public: false,
	description: "Update an existing alert watchlist.",
	handler: function (params, ctx) {
		return watchlists.update({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, id: params.id, data: params, appName: ctx.appName })
	}
})

addRoute("DELETE", "/api/watchlists/:id", {
	domain: "watchlists",
	action: "delete",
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
		return watchlists.deleteWatchlist({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, id: params.id })
	}
})

// 9. Sources (`sources` tool bag)
addRoute("GET", "/api/sources", {
	domain: "sources",
	action: "list",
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
	domain: "sources",
	action: "create",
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
			parameters: { type: "object" },
			is_public: { type: "boolean" }
		},
		required: ["id", "name"]
	},
	handler: function (params, ctx) {
		const res = sources.create({ db: ctx.db, actor: ctx.actor, data: params, ownerId: params.owner_id })
		if (ctx.res) ctx.res.statusCode = 201
		return res
	}
})

addRoute("GET", "/api/sources/:id", {
	domain: "sources",
	action: "get",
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

addRoute("PUT", "/api/sources/:id", {
	domain: "sources",
	action: "update",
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
			parameters: { type: "object" },
			is_public: { type: "boolean" }
		},
		required: ["id"]
	},
	handler: function (params, ctx) {
		return sources.update({ db: ctx.db, actor: ctx.actor, id: params.id, data: params, ownerId: params.owner_id })
	}
})

addRoute("PATCH", "/api/sources/:id", {
	domain: "sources",
	action: "update",
	public: false,
	description: "Update an existing ingestion source configuration.",
	handler: function (params, ctx) {
		return sources.update({ db: ctx.db, actor: ctx.actor, id: params.id, data: params, ownerId: params.owner_id })
	}
})

addRoute("DELETE", "/api/sources/:id", {
	domain: "sources",
	action: "delete",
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
		return sources.deleteSource({ db: ctx.db, actor: ctx.actor, id: params.id, ownerId: params.owner_id })
	}
})

// 10. Articles & Ingestion (`articles` tool bag)
addRoute("GET", "/api/articles", {
	domain: "articles",
	action: "list",
	public: false,
	description: "List ingested news articles with optional topic routing filter and pagination.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Optional topic ID filter" },
			limit: { type: "number" },
			offset: { type: "number" }
		}
	},
	handler: function (params, ctx) {
		return articles.list({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("POST", "/api/ingest", {
	domain: "articles",
	action: "ingest",
	public: false,
	description: "Ingest one or more news articles or CloudEvents/JSON Feed items for a registered push-mode source.",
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
		return await articles.ingest({ db: ctx.db, engine: ctx.engine, actor: ctx.actor, data: payload, articles: params.articles, article: payload })
	}
})

// 11. Execution Logs, Shifts, Entities & Errors (`logs` tool bag)
addRoute("GET", "/api/logs", {
	domain: "logs",
	action: "list",
	public: false,
	description: "Query pipeline execution logs across routing, analysis, synthesis, and error events.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string" },
			event: { type: "string", enum: ["all", "routing", "analysis", "synthesis", "error"] },
			stage: { type: "string", enum: ["all", "routing", "analysis", "synthesis", "error"] },
			article_id: { type: "string" },
			min_delta: { type: "number" },
			matched: { type: "boolean" },
			since: { type: "number" },
			until: { type: "number" },
			limit: { type: "number" },
			offset: { type: "number" },
			all: { type: "boolean" },
			owner_id: { type: "string" }
		}
	},
	handler: function (params, ctx) {
		return logs.list({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("GET", "/api/shifts", {
	domain: "logs",
	action: "shifts",
	public: false,
	description: "Query recent material sentiment shifts and score change events.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string", description: "Optional topic ID filter" },
			limit: { type: "number" },
			all: { type: "boolean" },
			owner_id: { type: "string" }
		}
	},
	handler: function (params, ctx) {
		return logs.getShifts({ db: ctx.db, actor: ctx.actor, ...params })
	}
})

addRoute("GET", "/api/errors", {
	domain: "logs",
	action: "errors",
	public: false,
	description: "Query quarantined pipeline execution errors.",
	schema: {
		type: "object",
		properties: {
			topic: { type: "string" },
			article_id: { type: "string" },
			limit: { type: "number" },
			offset: { type: "number" },
			all: { type: "boolean" },
			owner_id: { type: "string" }
		}
	},
	handler: function (params, ctx) {
		return logs.list({ db: ctx.db, actor: ctx.actor, ...params, event: "error" })
	}
})
