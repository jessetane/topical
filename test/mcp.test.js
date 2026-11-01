import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "../server.js"
import { createMcpHandler } from "../mcp.js"
import { createDb } from "../db/index.js"

test("MCP JSON-RPC 2.0 Streamable HTTP, Domain Tool Bags, api_http & OpenAPI Resource Suite", async function (t) {
	const testDb = createDb(":memory:")
	const mockEngine = {
		backfillTopic: async function (topicId, opts) {
			return {
				ok: true,
				topic: topicId,
				window: opts.duration || "3d",
				total_fetched: 12,
				total_inserted: 4,
				total_routed: 3,
				total_scored: 2,
				thesis: { score: 0.42, confidence: 0.88, thesis: "Mock backfilled thesis" }
			}
		},
		ingestArticles: async function (articles) {
			for (const a of articles) {
				testDb.articles.insert(a)
			}
			return { routedCount: articles.length }
		}
	}
	const server = createServer({
		db: testDb,
		engine: mockEngine,
		appName: "Topical",
		appUrl: "http://127.0.0.1:9195",
		adminKey: "secret-mcp-admin-key",
		port: 9195,
		host: "127.0.0.1"
	})
	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`
	t.after(async function () {
		await server.close()
		testDb.close()
	})
	const analystUser = testDb.users.findOrCreateByEmail("analyst@example.com", { capabilities: ["paid"] })
	const analystSession = testDb.sessions.createSession(analystUser.id, { type: "bearer", name: "Analyst Token" })
	const analystToken = analystSession.token
	const freeUser = testDb.users.findOrCreateByEmail("free@example.com")
	const freeSession = testDb.sessions.createSession(freeUser.id, { type: "bearer", name: "Free Token" })
	const freeToken = freeSession.token
	const adminUser = testDb.users.findOrCreateByEmail("admin@example.com", { capabilities: ["admin", "paid"] })
	const adminSession = testDb.sessions.createSession(adminUser.id, { type: "bearer", name: "Admin Token" })
	const adminToken = adminSession.token
	const handler = createMcpHandler({
		db: testDb,
		engine: mockEngine,
		appName: "Topical",
		appUrl: baseUrl,
		adminKey: "secret-mcp-admin-key"
	})
	await t.test("POST /mcp enforces RFC 9728 401 when unauthenticated and 405 on authenticated GET /mcp", async function () {
		const unauthGetRes = await fetch(`${baseUrl}/mcp`)
		assert.equal(unauthGetRes.status, 401)
		const getRes = await fetch(`${baseUrl}/mcp`, {
			headers: { "authorization": `Bearer ${analystToken}` }
		})
		assert.equal(getRes.status, 405)
		const unauthPost = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
		})
		assert.equal(unauthPost.status, 401)
		const wwwAuth = unauthPost.headers.get("www-authenticate")
		assert.ok(wwwAuth.includes("resource_metadata="))
		assert.ok(wwwAuth.includes("authorization_uri="))
		const authInit = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${analystToken}`
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
		})
		assert.equal(authInit.status, 200)
		const initJson = await authInit.json()
		assert.equal(initJson.result.serverInfo.name, "topical")
		assert.ok(initJson.result.capabilities.tools)
		assert.ok(initJson.result.capabilities.resources)
	})
	await t.test("MCP tools/list exposes the 8 domain tool bags + api_http and resources/read serves mcp://api/spec", async function () {
		const listRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list"
		}, analystToken)
		const toolNames = listRes.result.tools.map(function (t) { return t.name })
		for (const expected of ["topics", "watchlists", "sources", "articles", "logs", "account", "sessions", "users", "api_http"]) {
			assert.ok(toolNames.includes(expected), `Expected tool '${expected}' in tools/list`)
		}
		assert.equal(toolNames.length, 9)
		const resList = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "resources/list"
		}, analystToken)
		const uris = resList.result.resources.map(function (r) { return r.uri })
		assert.ok(uris.includes("mcp://api/spec"))
		assert.ok(uris.includes("mcp://api/openapi.json"))
		const resRead = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 4,
			method: "resources/read",
			params: { uri: "mcp://api/spec" }
		}, analystToken)
		const spec = JSON.parse(resRead.result.contents[0].text)
		assert.equal(spec.openapi, "3.0.3")
		assert.ok(spec.paths["/api/topics"])
		assert.ok(spec.paths["/api/topics/{topic}/state"])
		assert.ok(spec.paths["/api/account"])
	})
	await t.test("MCP 'topics' tool bag: list_templates, get_template, create, get, get_state, update, backfill, delete", async function () {
		// 1. list_templates & get_template
		const tmplRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: { name: "topics", arguments: { action: "list_templates" } }
		}, analystToken)
		assert.equal(tmplRes.result.isError, false)
		const templates = JSON.parse(tmplRes.result.content[0].text)
		assert.ok(Array.isArray(templates))
		assert.ok(templates.some(function (t) { return t.id === "equity" }))
		const singleTmpl = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: { name: "topics", arguments: { action: "get_template", template: "equity" } }
		}, analystToken)
		assert.equal(JSON.parse(singleTmpl.result.content[0].text).id, "equity")
		// 2. Unentitled (free) user cannot create topic -> isError: true
		const freeCreate = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 12,
			method: "tools/call",
			params: {
				name: "topics",
				arguments: {
					action: "create",
					id: "FREE_FAIL",
					sources: ["https://example.com/rss"],
					match: "Match news"
				}
			}
		}, freeToken)
		assert.equal(freeCreate.result.isError, true)
		assert.match(freeCreate.result.content[0].text, /paid account/)
		// 3. Paid analyst creates a custom topic
		const createRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 13,
			method: "tools/call",
			params: {
				name: "topics",
				arguments: {
					action: "create",
					id: "AI_DATACENTERS",
					name: "AI Datacenter Capex",
					sources: ["https://example.com/datacenter-rss"],
					match: "Articles on hyperscaler AI datacenter capex",
					score_delta: "Score capex expansion (+1) vs cancellation (-1)",
					extract: { company: "string", mw_capacity: "number" }
				}
			}
		}, analystToken)
		assert.equal(createRes.result.isError, false)
		const created = JSON.parse(createRes.result.content[0].text)
		assert.equal(created.id, "AI_DATACENTERS")
		assert.equal(created.owner_id, analystUser.id)
		// 4. Get topic via ~/AI_DATACENTERS and bare AI_DATACENTERS
		const getRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 14,
			method: "tools/call",
			params: { name: "topics", arguments: { action: "get", topic: "~/AI_DATACENTERS" } }
		}, analystToken)
		assert.equal(getRes.result.isError, false)
		assert.equal(JSON.parse(getRes.result.content[0].text).id, "AI_DATACENTERS")
		// 5. Update topic
		const updRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 15,
			method: "tools/call",
			params: {
				name: "topics",
				arguments: {
					action: "update",
					topic: "AI_DATACENTERS",
					description: "Updated datacenter tracker"
				}
			}
		}, analystToken)
		assert.equal(updRes.result.isError, false)
		assert.equal(JSON.parse(updRes.result.content[0].text).description, "Updated datacenter tracker")
		// 6. Get topic state
		const stateRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 16,
			method: "tools/call",
			params: { name: "topics", arguments: { action: "get_state", topic: "AI_DATACENTERS" } }
		}, analystToken)
		assert.equal(stateRes.result.isError, false)
		assert.equal(JSON.parse(stateRes.result.content[0].text).topic_id, "AI_DATACENTERS")
		// 7. Backfill topic
		const bfRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 17,
			method: "tools/call",
			params: { name: "topics", arguments: { action: "backfill", topic: "AI_DATACENTERS", duration: "24h" } }
		}, analystToken)
		assert.equal(bfRes.result.isError, false)
		const bfData = JSON.parse(bfRes.result.content[0].text)
		assert.equal(bfData.ok, true)
		assert.equal(bfData.window, "24h")
		// 8. Delete topic
		const delRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 18,
			method: "tools/call",
			params: { name: "topics", arguments: { action: "delete", topic: "AI_DATACENTERS" } }
		}, analystToken)
		assert.equal(delRes.result.isError, false)
		assert.equal(JSON.parse(delRes.result.content[0].text).ok, true)
	})
	await t.test("MCP 'sources', 'articles', 'watchlists', and 'logs' tool bags", async function () {
		// 1. Create a push source
		const srcCreate = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 20,
			method: "tools/call",
			params: {
				name: "sources",
				arguments: {
					action: "create",
					id: "custom_wire",
					name: "Custom Push Wire",
					mode: "push"
				}
			}
		}, analystToken)
		assert.equal(srcCreate.result.isError, false)
		assert.equal(JSON.parse(srcCreate.result.content[0].text).id, "custom_wire")
		// 2. Ingest article into push source
		const ingestRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 21,
			method: "tools/call",
			params: {
				name: "articles",
				arguments: {
					action: "ingest",
					source: "custom_wire",
					title: "NVIDIA Announces Next-Gen Rubin Ultra Architecture",
					content: "NVIDIA unveiled Rubin Ultra rack-scale systems.",
					url: "https://example.com/nvda-rubin"
				}
			}
		}, analystToken)
		assert.equal(ingestRes.result.isError, false)
		assert.equal(JSON.parse(ingestRes.result.content[0].text).count, 1)
		// 3. List articles
		const artList = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 22,
			method: "tools/call",
			params: { name: "articles", arguments: { action: "list", limit: 5 } }
		}, analystToken)
		assert.equal(artList.result.isError, false)
		const arts = JSON.parse(artList.result.content[0].text)
		assert.ok(arts.some(function (a) { return a.title.includes("Rubin Ultra") }))
		// 4. Create, get, update, list, delete watchlist
		testDb.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA", is_public: 1, meta: { tickers: ["NVDA"] } })
		const wlCreate = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 23,
			method: "tools/call",
			params: {
				name: "watchlists",
				arguments: {
					action: "create",
					name: "Semiconductor Alerts",
					topics: ["NVDA"],
					triggers: { min_delta: 0.1 }
				}
			}
		}, analystToken)
		assert.equal(wlCreate.result.isError, false)
		const wl = JSON.parse(wlCreate.result.content[0].text)
		assert.equal(wl.name, "Semiconductor Alerts")
		const wlDel = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 24,
			method: "tools/call",
			params: { name: "watchlists", arguments: { action: "delete", id: wl.id } }
		}, analystToken)
		assert.equal(JSON.parse(wlDel.result.content[0].text).ok, true)
		// 5. Logs, shifts, entities, errors
		testDb.logs.insert({
			event: "analysis",
			topic_id: "NVDA",
			owner_id: "",
			score_delta: 0.25,
			reason: "Strong datacenter demand",
			entities: { product: "Rubin Ultra" },
			created_at: Date.now()
		})
		const shiftsRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 25,
			method: "tools/call",
			params: { name: "logs", arguments: { action: "shifts", topic: "NVDA" } }
		}, analystToken)
		assert.equal(shiftsRes.result.isError, false)
		assert.equal(JSON.parse(shiftsRes.result.content[0].text).length, 1)
		const entRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 26,
			method: "tools/call",
			params: { name: "logs", arguments: { action: "entities", topic: "NVDA" } }
		}, analystToken)
		assert.equal(entRes.result.isError, false)
		assert.equal(JSON.parse(entRes.result.content[0].text).length, 1)
	})
	await t.test("MCP 'account', 'sessions', 'users', and 'api_http' tools", async function () {
		// 1. Account get & update_profile
		const accGet = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 30,
			method: "tools/call",
			params: { name: "account", arguments: { action: "get" } }
		}, analystToken)
		assert.equal(accGet.result.isError, false)
		assert.equal(JSON.parse(accGet.result.content[0].text).email, "analyst@example.com")
		const accUpd = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 31,
			method: "tools/call",
			params: {
				name: "account",
				arguments: { action: "update_profile", username: "lead_analyst" }
			}
		}, analystToken)
		assert.equal(accUpd.result.isError, false)
		assert.equal(JSON.parse(accUpd.result.content[0].text).username, "lead_analyst")
		// 2. Sessions list
		const sessList = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 32,
			method: "tools/call",
			params: { name: "sessions", arguments: { action: "list" } }
		}, analystToken)
		assert.equal(sessList.result.isError, false)
		assert.ok(JSON.parse(sessList.result.content[0].text).sessions.length >= 1)
		// 3. Users admin capability management
		const grantRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 33,
			method: "tools/call",
			params: {
				name: "users",
				arguments: { action: "grant_capability", id: freeUser.id, capability: "paid" }
			}
		}, adminToken)
		assert.equal(grantRes.result.isError, false)
		assert.ok(JSON.parse(grantRes.result.content[0].text).capabilities.includes("paid"))
		// 4. Direct REST call via api_http tool
		const httpCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 34,
			method: "tools/call",
			params: {
				name: "api_http",
				arguments: {
					method: "GET",
					url: "/api/topics/NVDA/state"
				}
			}
		}, analystToken)
		assert.equal(httpCall.result.isError, false)
		assert.equal(JSON.parse(httpCall.result.content[0].text).topic_id, "NVDA")
	})
})
