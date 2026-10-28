import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as defaultDb from "./db/index.js"
import { parseJsonBody } from "./util.js"
import { resolveActorFromRequest } from "./api/auth.js"
import { matchRoute, executeRoute, getApiSpec } from "./api/router.js"
import { createMcpHandler } from "./mcp.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = path.join(__dirname, "public")

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon"
}

const SPA_ROUTES = new Set([
	"/",
	"/login",
	"/login/verify",
	"/auth",
	"/oauth/authorize",
	"/account",
	"/topics",
	"/watchlists"
])

function interpolateTemplate (content, { appName, appUrl }) {
	const slugLower = appName.toLowerCase().replace(/[^a-z0-9]+/g, "_")
	const slugUpper = slugLower.toUpperCase()
	return content
		.replace(/\{\{APP_NAME\}\}/g, appName)
		.replace(/\{\{APP_URL\}\}/g, appUrl)
		.replace(/\{\{APP_SLUG_LOWER\}\}/g, slugLower)
		.replace(/\{\{APP_SLUG_UPPER\}\}/g, slugUpper)
}

function getBaseUrl (req, options = {}) {
	if (options.appUrl) return options.appUrl.replace(/\/$/, "")
	if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "")
	const proto = (req && req.headers && req.headers["x-forwarded-proto"]) || "http"
	const host = (req && req.headers && (req.headers["x-forwarded-host"] || req.headers.host)) || "localhost:3000"
	return `${proto}://${host}`
}

export function createHttpHandler (options = {}) {
	const db = options.db || defaultDb
	const engine = options.engine || null
	const adminKey = options.adminKey !== undefined ? options.adminKey : process.env.ADMIN_API_KEY
	const notifier = options.notifier || null
	const authProviders = options.authProviders || undefined
	const mcpHandler = createMcpHandler({ db, engine, appName: options.appName, appUrl: options.appUrl, adminKey, notifier, authProviders })
	return async function handleHttpRequest (req, res) {
		const appName = options.appName || process.env.APP_NAME || "Topical"
		const baseUrl = getBaseUrl(req, options)
		const method = (req.method || "GET").toUpperCase()
		const url = new URL(req.url || "/", baseUrl)
		const pathname = url.pathname
		if (res.setHeader) {
			res.setHeader("Access-Control-Allow-Origin", (req.headers && req.headers.origin) || "*")
			res.setHeader("Access-Control-Allow-Credentials", "true")
			res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID")
			res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version")
		}
		if (method === "OPTIONS") {
			res.statusCode = 204
			res.end()
			return
		}
		function sendJson (status, data) {
			res.statusCode = status
			res.setHeader("Content-Type", "application/json; charset=utf-8")
			res.end(JSON.stringify(data))
		}
		// 1. MCP JSON-RPC Streamable HTTP (POST /mcp or POST /)
		if (pathname === "/mcp" || (method === "POST" && pathname === "/")) {
			const actor = resolveActorFromRequest(req, { db, adminKey })
			if (!actor || (!actor.userId && !actor.id && !actor.isAdmin)) {
				res.statusCode = 401
				res.setHeader(
					"WWW-Authenticate",
					`Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource", authorization_uri="${baseUrl}/oauth/authorize"`
				)
				res.setHeader("Content-Type", "application/json; charset=utf-8")
				res.end(JSON.stringify({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32001, message: "Unauthorized: Bearer token or session required" }
				}))
				return
			}
			if (pathname === "/mcp" && method !== "POST") {
				res.statusCode = 405
				res.setHeader("Allow", "POST, OPTIONS")
				sendJson(405, { error: "Method Not Allowed" })
				return
			}
			let rpcBody
			try {
				rpcBody = await parseJsonBody(req)
			} catch (err) {
				sendJson(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
				return
			}
			if (Array.isArray(rpcBody)) {
				const responses = []
				for (const item of rpcBody) {
					const r = await mcpHandler(item, req, res)
					if (r !== null) responses.push(r)
				}
				if (responses.length === 0) {
					res.statusCode = 202
					res.end()
					return
				}
				sendJson(200, responses)
				return
			}
			const rpcRes = await mcpHandler(rpcBody, req, res)
			if (rpcRes === null) {
				res.statusCode = 202
				res.end()
				return
			}
			sendJson(200, rpcRes)
			return
		}
		// 2. OpenAPI spec endpoint
		if (method === "GET" && (pathname === "/api/spec" || pathname === "/api/openapi.json")) {
			sendJson(200, getApiSpec({ appName, appUrl: baseUrl }))
			return
		}
		// 3. Skill / llms.txt documentation
		if (method === "GET" && (pathname === "/skill" || pathname === "/skill.md" || pathname === "/llms" || pathname === "/llms.txt")) {
			const llmsPath = path.join(PUBLIC_DIR, "llms.txt")
			if (fs.existsSync(llmsPath)) {
				const raw = fs.readFileSync(llmsPath, "utf8")
				const rendered = interpolateTemplate(raw, { appName, appUrl: baseUrl })
				res.statusCode = 200
				res.setHeader("Content-Type", pathname.endsWith(".txt") ? "text/plain; charset=utf-8" : "text/markdown; charset=utf-8")
				res.end(rendered)
				return
			}
		}
		// 4. Browser SPA navigation check for /oauth/authorize unless Accept: application/json
		const accept = (req.headers && req.headers.accept) || ""
		const isJsonApiRequest = accept.includes("application/json")
		if (method === "GET" && pathname === "/oauth/authorize" && !isJsonApiRequest) {
			const indexPath = path.join(PUBLIC_DIR, "index.html")
			if (fs.existsSync(indexPath)) {
				const html = interpolateTemplate(fs.readFileSync(indexPath, "utf8"), { appName, appUrl: baseUrl })
				res.statusCode = 200
				res.setHeader("Content-Type", "text/html; charset=utf-8")
				res.end(html)
				return
			}
		}
		// 5. Declarative API Router
		const matched = matchRoute(method, pathname)
		if (matched) {
			const actor = resolveActorFromRequest(req, { db, adminKey })
			let bodyParams = {}
			let rawBody
			if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
				try {
					rawBody = await parseJsonBody(req)
					if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)) {
						bodyParams = rawBody
					}
				} catch (err) {
					sendJson(err.status || 400, { error: err.message || "Invalid JSON body" })
					return
				}
			}
			const queryParams = Object.fromEntries(url.searchParams.entries())
			const mergedParams = {
				...queryParams,
				...bodyParams,
				...matched.params
			}
			if (rawBody !== undefined) {
				mergedParams._rawBody = rawBody
			}
			const ctx = {
				req,
				res,
				db,
				engine,
				actor,
				appName,
				appUrl: baseUrl,
				adminKey,
				notifier,
				authProviders,
				userAgent: req.headers && req.headers["user-agent"],
				ip: (req.headers && req.headers["x-forwarded-for"]) || (req.socket && req.socket.remoteAddress) || null
			}
			try {
				const result = await executeRoute(matched.route, mergedParams, ctx)
				const status = res.statusCode && res.statusCode !== 200 ? res.statusCode : 200
				sendJson(status, result)
			} catch (err) {
				const status = err.status || 400
				if (err.oauthError) {
					sendJson(status, { error: err.oauthError, error_description: err.message })
				} else {
					const payload = { error: err.message || "Request failed" }
					if (err.code && typeof err.code === "string") payload.code = err.code
					else if (status === 403) payload.code = "FORBIDDEN"
					else if (status === 401) payload.code = "UNAUTHORIZED"
					else if (status === 404) payload.code = "NOT_FOUND"
					if (err.conflict) payload.conflict = err.conflict
					if (err.existing_user_id) payload.existing_user_id = err.existing_user_id
					if (err.required_factors !== undefined) payload.required_factors = err.required_factors
					if (err.verified_count !== undefined) payload.verified_count = err.verified_count
					if (err.available_factors) payload.available_factors = err.available_factors
					sendJson(status, payload)
				}
			}
			return
		}
		// 7. Content negotiation on `/` for markdown/skill
		if (method === "GET" && pathname === "/" && accept.includes("text/markdown") && !accept.includes("text/html")) {
			const llmsPath = path.join(PUBLIC_DIR, "llms.txt")
			if (fs.existsSync(llmsPath)) {
				const rendered = interpolateTemplate(fs.readFileSync(llmsPath, "utf8"), { appName, appUrl: baseUrl })
				res.statusCode = 200
				res.setHeader("Content-Type", "text/markdown; charset=utf-8")
				res.end(rendered)
				return
			}
		}
		// 8. Static Assets & SPA History Fallback
		if (method === "GET") {
			if (SPA_ROUTES.has(pathname)) {
				const indexPath = path.join(PUBLIC_DIR, "index.html")
				if (fs.existsSync(indexPath)) {
					const html = interpolateTemplate(fs.readFileSync(indexPath, "utf8"), { appName, appUrl: baseUrl })
					res.statusCode = 200
					res.setHeader("Content-Type", "text/html; charset=utf-8")
					res.end(html)
					return
				}
			}
			const safeRel = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, "")
			const filePath = path.join(PUBLIC_DIR, safeRel)
			if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
				const ext = path.extname(filePath).toLowerCase()
				const mime = MIME_TYPES[ext] || "application/octet-stream"
				res.statusCode = 200
				res.setHeader("Content-Type", mime)
				if (ext === ".html" || ext === ".txt" || ext === ".md") {
					const text = fs.readFileSync(filePath, "utf8")
					res.end(interpolateTemplate(text, { appName, appUrl: baseUrl }))
				} else {
					res.end(fs.readFileSync(filePath))
				}
				return
			}
		}
		sendJson(404, { error: "Not Found" })
	}
}
