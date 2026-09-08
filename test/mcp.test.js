import test from "node:test"
import assert from "node:assert/strict"
import { createSentinelServer } from "../server.js"
import { createDb } from "../db/index.js"

test("MCP Server Suite (SSE, JSON-RPC, Magic-Link Auth, Tools)", async function (t) {
	const testDb = createDb(":memory:")
	const server = createSentinelServer({
		db: testDb,
		appName: "Sentinel Test",
		appUrl: "http://127.0.0.1:9199",
		port: 9199,
		host: "127.0.0.1"
	})

	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`

	t.after(async function () {
		await server.close()
		testDb.close()
	})

	// Populate test topic & thesis
	testDb.topics.upsert({
		id: "NVDA",
		name: "NVIDIA Corporation",
		type: "EQUITY",
		queries_json: { tickers: ["NVDA"] }
	})
	testDb.theses.upsert({
		topic_id: "NVDA",
		score: 0.65,
		confidence: 0.92,
		thesis_summary: "Strong enterprise datacenter AI demand.",
		top_catalysts: ["Blackwell chip shipments", "Enterprise LLM adoption"]
	})

	let sseSessionId = null
	let sseController = new AbortController()

	// 1. Establish SSE Connection
	await t.test("GET /sse establishes SSE session and sends endpoint event", async function () {
		const sseRes = await fetch(`${baseUrl}/sse`, {
			signal: sseController.signal,
			headers: { "accept": "text/event-stream" }
		})
		assert.equal(sseRes.status, 200)
		assert.equal(sseRes.headers.get("content-type"), "text/event-stream")

		const reader = sseRes.body.getReader()
		const decoder = new TextDecoder()
		let chunk = ""

		while (true) {
			const { value, done } = await reader.read()
			if (done) break
			chunk += decoder.decode(value, { stream: true })
			if (chunk.includes("event: endpoint")) {
				const match = chunk.match(/data: \/messages\?sessionId=([a-zA-Z0-9-]+)/)
				assert.ok(match)
				sseSessionId = match[1]
				break
			}
		}
		assert.ok(sseSessionId)
	})

	// 2. Streamable HTTP Transport (/mcp)
	await t.test("POST /mcp handles Streamable HTTP JSON-RPC directly", async function () {
		const initRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 100,
				method: "initialize",
				params: {}
			})
		})
		assert.equal(initRes.status, 200)
		const initData = await initRes.json()
		assert.equal(initData.id, 100)
		assert.ok(initData.result.capabilities.tools)
		assert.ok(initData.result.capabilities.prompts)

		const toolsRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 101,
				method: "tools/list",
				params: {}
			})
		})
		assert.equal(toolsRes.status, 200)
		const toolsData = await toolsRes.json()
		assert.ok(toolsData.result.tools.length > 0)
	})

	// Helper to send JSON-RPC to MCP
	async function sendRpc (message) {
		const res = await fetch(`${baseUrl}/messages?sessionId=${sseSessionId}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(message)
		})
		assert.equal(res.status, 202)
	}

	await t.test("MCP initialize and prompts/list & prompts/get return assistant workflows", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		const initRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {}
		})
		assert.equal(initRes.id, 1)
		assert.ok(initRes.result.capabilities.prompts)
		assert.ok(initRes.result.capabilities.tools)

		const promptsList = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "prompts/list",
			params: {}
		})
		assert.ok(Array.isArray(promptsList.result.prompts))
		const promptNames = promptsList.result.prompts.map(function (p) { return p.name })
		assert.ok(promptNames.includes("market_assistant"))
		assert.ok(promptNames.includes("market_brief"))
		assert.ok(promptNames.includes("thesis_deep_dive"))

		const promptGet = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "prompts/get",
			params: { name: "market_assistant" }
		})
		assert.ok(promptGet.result.messages[0].content.text.includes("Sentinel Test Market & Intelligence Assistant"))
		assert.ok(promptGet.result.messages[0].content.text.includes("Initialization Protocol"))

		const thesisPromptGet = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 4,
			method: "prompts/get",
			params: { name: "thesis_deep_dive", arguments: { topic: "NVDA" } }
		})
		assert.ok(thesisPromptGet.result.messages[0].content.text.includes("NVDA"))
	})

	await t.test("MCP tools/list returns list of registered tools", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		const res = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/list",
			params: {}
		})
		assert.equal(res.id, 5)
		assert.ok(Array.isArray(res.result.tools))
		const toolNames = res.result.tools.map(function (tool) { return tool.name })
		assert.ok(toolNames.includes("request_signin"))
		assert.ok(toolNames.includes("poll_signin"))
		assert.ok(toolNames.includes("auth_status"))
		assert.ok(toolNames.includes("list_topics"))
		assert.ok(toolNames.includes("get_topic_thesis"))
		assert.ok(toolNames.includes("list_watchlists"))
		assert.ok(toolNames.includes("create_watchlist"))
	})

	let authToken = null
	let pollSessionId = null

	await t.test("MCP Magic Link Auth Flow via Tools", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		// Check auth status (unauthenticated)
		const unauth = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "auth_status", arguments: {} }
		})
		const unauthPayload = JSON.parse(unauth.result.content[0].text)
		assert.equal(unauthPayload.authenticated, false)
		assert.equal(unauthPayload.mode, "public")

		// 1. Request signin
		const signinCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "request_signin", arguments: { email: "trader@market.io" } }
		})
		const signinPayload = JSON.parse(signinCall.result.content[0].text)
		assert.equal(signinPayload.status, "pending")
		assert.ok(signinPayload.sessionId)
		pollSessionId = signinPayload.sessionId

		// 2. Poll before verification -> pending
		const pendingPoll = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "poll_signin", arguments: { sessionId: pollSessionId } }
		})
		const pendingPayload = JSON.parse(pendingPoll.result.content[0].text)
		assert.equal(pendingPayload.status, "pending")

		// 3. Simulate user clicking magic link via POST /api/verify/:id
		const verifyRes = await fetch(`${baseUrl}/api/verify/${pollSessionId}`, {
			method: "POST",
			headers: { "accept": "application/json" }
		})
		assert.equal(verifyRes.status, 200)

		// 4. Poll again -> verified with token!
		const verifiedPoll = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: "poll_signin", arguments: { sessionId: pollSessionId } }
		})
		const verifiedPayload = JSON.parse(verifiedPoll.result.content[0].text)
		assert.equal(verifiedPayload.status, "verified")
		assert.ok(verifiedPayload.token)
		assert.equal(verifiedPayload.email, "trader@market.io")
		authToken = verifiedPayload.token

		// 5. Auth status is now authenticated
		const authStatus = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: { name: "auth_status", arguments: { token: authToken } }
		})
		const authStatusPayload = JSON.parse(authStatus.result.content[0].text)
		assert.equal(authStatusPayload.authenticated, true)
		assert.equal(authStatusPayload.user.email, "trader@market.io")
	})

	await t.test("MCP Domain Tools (topics, theses, watchlists)", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		// List topics
		const topicsCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "list_topics", arguments: { token: authToken } }
		})
		const topics = JSON.parse(topicsCall.result.content[0].text)
		assert.ok(Array.isArray(topics))
		const nvda = topics.find(function (t) { return t.id === "NVDA" })
		assert.ok(nvda)
		assert.equal(nvda.score, 0.65)

		// Get topic thesis
		const thesisCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "get_topic_thesis", arguments: { topic: "NVDA", token: authToken } }
		})
		const thesisData = JSON.parse(thesisCall.result.content[0].text)
		assert.equal(thesisData.topic.id, "NVDA")
		assert.equal(thesisData.thesis.score, 0.65)
		assert.equal(thesisData.thesis.thesis_summary, "Strong enterprise datacenter AI demand.")

		// Create watchlist (admin token check)
		// Upgrade session to admin or use adminKey
		process.env.ADMIN_API_KEY = "test-admin-secret"
		const adminHandler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		const createWl = await adminHandler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 9,
			method: "tools/call",
			params: {
				name: "create_watchlist",
				arguments: {
					name: "AI Equities",
					topics: ["NVDA"],
					token: "test-admin-secret"
				}
			}
		})
		const createdWl = JSON.parse(createWl.result.content[0].text)
		assert.equal(createdWl.name, "AI Equities")

		const listWl = await adminHandler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: { name: "list_watchlists", arguments: { token: "test-admin-secret" } }
		})
		const watchlists = JSON.parse(listWl.result.content[0].text)
		assert.equal(watchlists.length, 1)
		assert.equal(watchlists[0].name, "AI Equities")
		assert.equal(watchlists[0].topics[0].score, 0.65)
	})

	sseController.abort()
})
