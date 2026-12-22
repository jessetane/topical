import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "../server.js"
import { createMcpHandler } from "../mcp.js"
import { createDb } from "../db/index.js"

test("MCP JSON-RPC 2.0 Streamable HTTP & unified http_api Suite", async function (t) {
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
				state: { score: 0.42, confidence: 0.88, thesis: "Mock backfilled thesis" }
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
	const analystSession = testDb.sessions.create(analystUser.id, { type: "bearer", name: "Analyst Token" })
	const analystToken = analystSession.token
	const freeUser = testDb.users.findOrCreateByEmail("free@example.com")
	const freeSession = testDb.sessions.create(freeUser.id, { type: "bearer", name: "Free Token" })
	const freeToken = freeSession.token
	const adminUser = testDb.users.findOrCreateByEmail("admin@example.com", { capabilities: ["admin", "paid"] })
	const adminSession = testDb.sessions.create(adminUser.id, { type: "bearer", name: "Admin Token" })
	const adminToken = adminSession.token
	const handler = createMcpHandler({
		db: testDb,
		engine: mockEngine,
		appName: "Topical",
		appUrl: baseUrl,
		adminKey: "secret-mcp-admin-key"
	})
	async function callHttpApi (token, args, id = 100) {
		return await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name: "http_api", arguments: args }
		}, token)
	}
	await t.test("POST /mcp enforces RFC 9728 401 when unauthenticated, 405 on GET /mcp, and returns instructions on initialize", async function () {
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
		assert.equal(initJson.result.capabilities.resources, undefined)
		assert.ok(initJson.result.instructions.includes("http_api"))
		assert.ok(initJson.result.instructions.includes("/api/topics/:topic"))
		assert.ok(initJson.result.instructions.includes("/api/users/:id"))
		assert.ok(initJson.result.instructions.includes("/api/articles` (`?q=&topics=SPX,NVDA&source=&since=7d&until=&sort=relevance|recent&fields=id,title,url,source,published_at&limit=20&offset=0"))
		assert.ok(initJson.result.instructions.includes("System-1 Scoring vs. System-2 Synthesis"))
		assert.ok(initJson.result.instructions.includes("Universal `include=` & `fields=`"))
	})
	await t.test("MCP tools/list exposes only the unified http_api tool and rejects unknown tool names", async function () {
		const listRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list"
		}, analystToken)
		const toolNames = listRes.result.tools.map(function (tool) { return tool.name })
		assert.deepEqual(toolNames, ["http_api"])
		const unknownRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "topics", arguments: { action: "list" } }
		}, analystToken)
		assert.equal(unknownRes.result.isError, true)
		assert.match(unknownRes.result.content[0].text, /Unknown tool: topics/)
		const specRes = await callHttpApi(analystToken, { url: "/api/openapi.json" }, 4)
		assert.equal(specRes.result.isError, false)
		const spec = JSON.parse(specRes.result.content[0].text)
		assert.equal(spec.openapi, "3.0.3")
		assert.ok(spec.paths["/api/topics"])
		assert.ok(spec.paths["/api/topics/{topic}"])
		assert.ok(spec.paths["/api/shifts"])
		assert.ok(spec.paths["/api/sse"])
		assert.ok(spec.paths["/api/account"])
	})
	await t.test("http_api topics lifecycle: templates, create, get, state, update, backfill, delete (and relative path normalization)", async function () {
		const tmplRes = await callHttpApi(analystToken, { url: "/api/templates" }, 10)
		assert.equal(tmplRes.result.isError, false)
		const templates = JSON.parse(tmplRes.result.content[0].text)
		assert.ok(Array.isArray(templates))
		assert.ok(templates.some(function (tmpl) { return tmpl.id === "equity" }))
		const singleTmpl = await callHttpApi(analystToken, { url: "templates/equity" }, 11)
		assert.equal(JSON.parse(singleTmpl.result.content[0].text).id, "equity")
		const freeCreate = await callHttpApi(freeToken, {
			method: "POST",
			url: "/api/topics",
			body: {
				id: "FREE_FAIL",
				sources: ["https://example.com/rss"],
				match: "Match news"
			}
		}, 12)
		assert.equal(freeCreate.result.isError, true)
		assert.match(freeCreate.result.content[0].text, /paid account/)
		const createRes = await callHttpApi(analystToken, {
			method: "POST",
			url: "/api/topics",
			body: {
				id: "AI_DATACENTERS",
				name: "AI Datacenter Capex",
				sources: ["https://example.com/datacenter-rss"],
				match: "Articles on hyperscaler AI datacenter capex",
				score: "Score capex expansion (+1) vs cancellation (-1)",
				extract: { company: "string", mw_capacity: "number" }
			}
		}, 13)
		assert.equal(createRes.result.isError, false)
		const created = JSON.parse(createRes.result.content[0].text)
		assert.equal(created.id, "AI_DATACENTERS")
		assert.equal(created.owner_id, analystUser.id)
		const getRes = await callHttpApi(analystToken, { url: "/api/topics/~/AI_DATACENTERS" }, 14)
		assert.equal(getRes.result.isError, false)
		assert.equal(JSON.parse(getRes.result.content[0].text).id, "AI_DATACENTERS")
		const updRes = await callHttpApi(analystToken, {
			method: "PATCH",
			url: "/api/topics/AI_DATACENTERS",
			body: { description: "Updated datacenter tracker" }
		}, 15)
		assert.equal(updRes.result.isError, false)
		assert.equal(JSON.parse(updRes.result.content[0].text).description, "Updated datacenter tracker")
		const stateRes = await callHttpApi(analystToken, { url: "/api/topics/AI_DATACENTERS?include=state" }, 16)
		assert.equal(stateRes.result.isError, false)
		const statePayload = JSON.parse(stateRes.result.content[0].text)
		assert.equal(statePayload.id, "AI_DATACENTERS")
		assert.equal(statePayload.state.score, 0.0)
		assert.equal(statePayload.state.topic_id, undefined)
		const bfRes = await callHttpApi(analystToken, {
			method: "POST",
			url: "/api/topics/AI_DATACENTERS/backfill",
			body: { duration: "24h" }
		}, 17)
		assert.equal(bfRes.result.isError, false)
		const bfData = JSON.parse(bfRes.result.content[0].text)
		assert.equal(bfData.ok, true)
		assert.equal(bfData.window, "24h")
		const delRes = await callHttpApi(analystToken, {
			method: "DELETE",
			url: "/api/topics/AI_DATACENTERS"
		}, 18)
		assert.equal(delRes.result.isError, false)
		assert.equal(JSON.parse(delRes.result.content[0].text).ok, true)
	})
	await t.test("http_api sources, articles/ingest, watchlists, and logs/shifts/entities", async function () {
		const srcList = await callHttpApi(analystToken, {
			method: "GET",
			url: "/api/sources"
		}, 20)
		assert.equal(srcList.result.isError, false)
		const listBody = JSON.parse(srcList.result.content[0].text)
		assert.ok(listBody.some(function (s) { return s.id === "sec" }))
		const srcGet = await callHttpApi(analystToken, {
			method: "GET",
			url: "/api/sources/sec"
		}, 201)
		assert.equal(srcGet.result.isError, false)
		assert.equal(JSON.parse(srcGet.result.content[0].text).id, "sec")
		const srcTraversal = await callHttpApi(analystToken, {
			method: "GET",
			url: "/api/sources/..%2Fengine"
		}, 202)
		assert.equal(srcTraversal.result.isError, true)
		assert.match(srcTraversal.result.content[0].text, /404|not found/i)
		const forbiddenIngest = await callHttpApi(analystToken, {
			method: "POST",
			url: "/api/articles",
			body: [
				{
					source: "custom_wire",
					title: "Unauthorized Push",
					content: "Should require admin capability.",
					url: "https://example.com/unauth-push"
				}
			]
		}, 210)
		assert.equal(forbiddenIngest.result.isError, true)
		assert.match(forbiddenIngest.result.content[0].text, /403|Forbidden/)
		const ingestRes = await callHttpApi(adminToken, {
			method: "POST",
			url: "/api/articles",
			body: [
				{
					source: "custom_wire",
					title: "NVIDIA Announces Next-Gen Rubin Ultra Architecture",
					content: "NVIDIA unveiled Rubin Ultra rack-scale systems.",
					url: "https://example.com/nvda-rubin"
				}
			]
		}, 21)
		assert.equal(ingestRes.result.isError, false)
		assert.equal(JSON.parse(ingestRes.result.content[0].text).count, 1)
		const artList = await callHttpApi(analystToken, { url: "/api/articles?limit=5" }, 22)
		assert.equal(artList.result.isError, false)
		const arts = JSON.parse(artList.result.content[0].text)
		assert.ok(arts.some(function (a) { return a.title.includes("Rubin Ultra") }))
		const artSearch = await callHttpApi(analystToken, { url: "/api/articles?q=Rubin%20Ultra&source=custom_wire&limit=5" }, 221)
		assert.equal(artSearch.result.isError, false)
		const searchHits = JSON.parse(artSearch.result.content[0].text)
		assert.equal(searchHits.length, 1)
		assert.ok(searchHits[0].title.includes("Rubin Ultra"))
		testDb.topics.upsert({ id: "ADMIN_SECRET", owner_id: adminUser.id, name: "Admin Secret", is_public: 0 })
		const forbiddenTopicSearch = await callHttpApi(analystToken, { url: `/api/articles?q=Rubin&topics=${encodeURIComponent(`${adminUser.id}/ADMIN_SECRET`)}` }, 222)
		assert.equal(forbiddenTopicSearch.result.isError, true)
		assert.match(forbiddenTopicSearch.result.content[0].text, /403|Forbidden/)
		testDb.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA", is_public: 1, meta: { tickers: ["NVDA"] } })
		const wlCreate = await callHttpApi(analystToken, {
			method: "POST",
			url: "/api/watchlists",
			body: {
				name: "Semiconductor Alerts",
				topics: ["NVDA"],
				triggers: { min_delta: 0.1 }
			}
		}, 23)
		assert.equal(wlCreate.result.isError, false)
		const wl = JSON.parse(wlCreate.result.content[0].text)
		assert.equal(wl.name, "Semiconductor Alerts")
		const wlDel = await callHttpApi(analystToken, {
			method: "DELETE",
			url: `/api/watchlists/${wl.id}`
		}, 24)
		assert.equal(JSON.parse(wlDel.result.content[0].text).ok, true)
		testDb.logs.insert({
			event: "analyzed",
			article_id: "art_nvda_mcp_1",
			topic_id: "NVDA",
			owner_id: "",
			score_delta: 0.25,
			reason: "Strong datacenter demand",
			entities: { product: "Rubin Ultra" },
			created_at: Date.now()
		})
		const shiftsRes = await callHttpApi(analystToken, { url: "/api/shifts?topics=NVDA" }, 25)
		assert.equal(shiftsRes.result.isError, false)
		assert.equal(JSON.parse(shiftsRes.result.content[0].text).length, 1)
		const entRes = await callHttpApi(analystToken, { url: "/api/logs?topics=NVDA&has_entities=true" }, 26)
		assert.equal(entRes.result.isError, false)
		assert.equal(JSON.parse(entRes.result.content[0].text).length, 1)
		const sseViaMcp = await callHttpApi(analystToken, { url: "/api/sse?topics=SPX,NVDA" }, 27)
		assert.equal(sseViaMcp.result.isError, true)
		assert.match(sseViaMcp.result.content[0].text, /streaming HTTP connection/)
	})
	await t.test("http_api account, sessions, and admin users capability endpoints", async function () {
		const accGet = await callHttpApi(analystToken, { url: "/api/account" }, 30)
		assert.equal(accGet.result.isError, false)
		assert.equal(JSON.parse(accGet.result.content[0].text).email, "analyst@example.com")
		const accUpd = await callHttpApi(analystToken, {
			method: "PATCH",
			url: "/api/account",
			body: { username: "lead_analyst" }
		}, 31)
		assert.equal(accUpd.result.isError, false)
		assert.equal(JSON.parse(accUpd.result.content[0].text).username, "lead_analyst")
		const sessList = await callHttpApi(analystToken, { url: "/api/sessions" }, 32)
		assert.equal(sessList.result.isError, false)
		const parsedSessList = JSON.parse(sessList.result.content[0].text)
		assert.ok(parsedSessList.length >= 1)
		assert.equal(parsedSessList[0].token, undefined)
		const mintedViaMcp = await callHttpApi(analystToken, {
			method: "POST",
			url: "/api/sessions",
			body: { name: "mcp-headless-daemon" }
		}, 321)
		assert.equal(mintedViaMcp.result.isError, false)
		const mintedObj = JSON.parse(mintedViaMcp.result.content[0].text)
		assert.match(mintedObj.token, /^top_/)
		assert.equal(mintedObj.expires_at, null)
		const revokeViaMcp = await callHttpApi(analystToken, {
			method: "DELETE",
			url: `/api/sessions/${mintedObj.id}`
		}, 322)
		assert.equal(revokeViaMcp.result.isError, false)
		const adminSessList = await callHttpApi(adminToken, { url: "/api/sessions?all=true" }, 33)
		assert.equal(adminSessList.result.isError, false)
		assert.ok(JSON.parse(adminSessList.result.content[0].text).length >= 3)
		const grantRes = await callHttpApi(adminToken, {
			method: "PATCH",
			url: `/api/users/${freeUser.id}`,
			body: { capabilities: ["paid"] }
		}, 34)
		assert.equal(grantRes.result.isError, false)
		assert.ok(JSON.parse(grantRes.result.content[0].text).capabilities.includes("paid"))
		const usersList = await callHttpApi(adminToken, { url: "/api/users" }, 35)
		assert.equal(usersList.result.isError, false)
		assert.ok(JSON.parse(usersList.result.content[0].text).length >= 3)
	})
	await t.test("demand-driven state.active across watchlists, composite dependencies, subscribed themes, and MCP instructions", async function () {
		const { buildMcpInstructions } = await import("../mcp.js")
		const instructions = buildMcpInstructions("Topical")
		assert.ok(instructions.includes("demand-driven") && instructions.includes("state.active"), "MCP instructions must document demand-driven evaluation and state.active")
		const antIdle = JSON.parse((await callHttpApi(freeToken, { url: "/api/topics/ANT?include=state" }, 40)).result.content[0].text)
		assert.equal(antIdle.state.active, false, "Unwatched catalog topic ANT must report state.active=false")
		const fineArtIdle = JSON.parse((await callHttpApi(freeToken, { url: "/api/topics/fine_art?include=state" }, 41)).result.content[0].text)
		assert.equal(fineArtIdle.state.active, false, "Unwatched catalog theme fine_art must report state.active=false")
		const spxWlRes = await callHttpApi(analystToken, {
			method: "POST",
			url: "/api/watchlists",
			body: {
				name: "Index Radar",
				topics: ["SPX", "fine_art"],
				is_active: true
			}
		}, 42)
		assert.equal(spxWlRes.result.isError, false)
		const spxWl = JSON.parse(spxWlRes.result.content[0].text)
		const spxActive = JSON.parse((await callHttpApi(freeToken, { url: "/api/topics/SPX?include=state" }, 43)).result.content[0].text)
		assert.equal(spxActive.state.active, true, "Watched composite SPX must report state.active=true even to other users")
		const mpActive = JSON.parse((await callHttpApi(freeToken, { url: "/api/topics/monetary_policy?include=state&fields=id,state.active,state.score" }, 44)).result.content[0].text)
		assert.equal(mpActive.state.active, true, "Constituent dependency monetary_policy of watched SPX must report state.active=true")
		const cyberActive = JSON.parse((await callHttpApi(freeToken, { url: "/api/topics/cybersecurity?include=state" }, 45)).result.content[0].text)
		assert.equal(cyberActive.state.active, true, "Transitive subscribed theme cybersecurity of SPX constituents must report state.active=true")
		const listRes = JSON.parse((await callHttpApi(freeToken, { url: "/api/topics?include=state&fields=id,state.active" }, 46)).result.content[0].text)
		const byId = Object.fromEntries(listRes.map(function (item) { return [item.id, item.state?.active] }))
		assert.equal(byId.fine_art, true)
		assert.equal(byId.ANT, false)
		const bfWatched = JSON.parse((await callHttpApi(adminToken, { method: "POST", url: "/api/topics/fine_art/backfill", body: { duration: "24h" } }, 461)).result.content[0].text)
		assert.equal(bfWatched.state.active, true, "POST /api/topics/:topic/backfill must populate state.active=true for watched topic")
		await callHttpApi(analystToken, {
			method: "PATCH",
			url: `/api/watchlists/${spxWl.id}`,
			body: { is_active: false }
		}, 47)
		const fineArtPaused = JSON.parse((await callHttpApi(freeToken, { url: "/api/topics/fine_art?include=state" }, 48)).result.content[0].text)
		assert.equal(fineArtPaused.state.active, false, "Pausing watchlist must flip state.active back to false")
		const bfPaused = JSON.parse((await callHttpApi(adminToken, { method: "POST", url: "/api/topics/fine_art/backfill", body: { duration: "24h" } }, 49)).result.content[0].text)
		assert.equal(bfPaused.state.active, false, "POST /api/topics/:topic/backfill must report state.active=false when unwatched")
		testDb.topics.upsert({ id: "UNSCORED_LEADS", owner_id: analystUser.id, name: "Unscored Leads", is_public: 0, match: "Match leads.", extract: { company: "string" } })
		const bfUnscored = JSON.parse((await callHttpApi(analystToken, { method: "POST", url: "/api/topics/UNSCORED_LEADS/backfill", body: { duration: "24h" } }, 50)).result.content[0].text)
		assert.equal(bfUnscored.state, null, "POST /api/topics/:topic/backfill must omit score state on unscored extract-only topics")
	})
})
