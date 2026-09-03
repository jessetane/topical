import test from "node:test"
import assert from "node:assert/strict"
import { WebSocket } from "ws"
import { createSentinelServer } from "../server.js"
import { createDb } from "../db/index.js"

test("HTTP, Static Files, Magic Link Auth & WebSocket Suite", async function (t) {
	const testDb = createDb(":memory:")
	const server = createSentinelServer({
		db: testDb,
		appName: "Sentinel Test",
		appUrl: "http://127.0.0.1:8999",
		port: 8999,
		host: "127.0.0.1"
	})

	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`
	const wsUrl = `ws://127.0.0.1:${listenInfo.port}/ws`

	t.after(async function () {
		await server.close()
		testDb.close()
	})

	await t.test("GET /api/health returns ok", async function () {
		const res = await fetch(`${baseUrl}/api/health`)
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.equal(data.status, "ok")
		assert.equal(data.service, "sentinel-test")
	})

	await t.test("GET /skill and /llms.txt renders with app variables", async function () {
		const res = await fetch(`${baseUrl}/skill`)
		assert.equal(res.status, 200)
		const text = await res.text()
		assert.ok(text.includes("Sentinel Test API Reference"))
		assert.ok(text.includes("/api/signin"))

		const llmsRes = await fetch(`${baseUrl}/llms.txt`)
		assert.equal(llmsRes.status, 200)
		const llmsText = await llmsRes.text()
		assert.ok(llmsText.includes("Sentinel Test"))

		const llmsAliasRes = await fetch(`${baseUrl}/llms`)
		assert.equal(llmsAliasRes.status, 200)
		const llmsAliasText = await llmsAliasRes.text()
		assert.ok(llmsAliasText.includes("Sentinel Test"))

		const openapiRes = await fetch(`${baseUrl}/openapi.json`)
		assert.equal(openapiRes.status, 200)
		const openapiJson = await openapiRes.json()
		assert.equal(openapiJson.openapi, "3.1.0")
		assert.equal(openapiJson.info.title, "Sentinel Test API")

		const chatgptRes = await fetch(`${baseUrl}/chatgpt`)
		assert.equal(chatgptRes.status, 200)
		const chatgptHtml = await chatgptRes.text()
		assert.ok(chatgptHtml.includes("ChatGPT Action Setup"))
	})

	let authToken = null
	let sessionId = null

	await t.test("Magic link flow: POST /api/signin, GET /api/verify/:id (form), and POST /api/verify/:id", async function () {
		const signinRes = await fetch(`${baseUrl}/api/signin`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ email: "analyst@example.com" })
		})
		assert.equal(signinRes.status, 200)
		const signinData = await signinRes.json()
		assert.equal(signinData.status, "pending")
		assert.ok(signinData.pollUrl)
		assert.equal(signinData.verifyUrl, undefined)

		sessionId = signinData.pollUrl.split("/api/signin/")[1]

		// GET should return the confirmation HTML form without verifying
		const getVerifyRes = await fetch(`${baseUrl}/api/verify/${sessionId}`)
		assert.equal(getVerifyRes.status, 200)
		const getVerifyHtml = await getVerifyRes.text()
		assert.ok(getVerifyHtml.includes("<form method=\"POST\">"))
		assert.ok(getVerifyHtml.includes("Verify &amp; Sign In"))
		assert.ok(getVerifyHtml.includes("analyst@example.com"))

		// Session should still not be verified
		const pendingPollRes = await fetch(`${baseUrl}/api/signin/${sessionId}`)
		assert.equal(pendingPollRes.status, 202)

		// POST should execute the verification
		const verifyRes = await fetch(`${baseUrl}/api/verify/${sessionId}`, {
			method: "POST",
			headers: { "accept": "application/json" }
		})
		assert.equal(verifyRes.status, 200)
		const verifyData = await verifyRes.json()
		assert.ok(verifyData.token)
		assert.equal(verifyData.user.email, "analyst@example.com")
		authToken = verifyData.token
	})

	await t.test("GET /api/sessions returns active sessions with Bearer token", async function () {
		const res = await fetch(`${baseUrl}/api/sessions`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.equal(data.user.email, "analyst@example.com")
		assert.equal(data.sessions.length, 1)
	})

	await t.test("GET /api/topics and /api/topic/:id", async function () {
		testDb.topics.upsert({
			id: "SPY",
			name: "S&P 500 ETF",
			type: "INDEX",
			queries_json: { tickers: ["SPY"] }
		})
		testDb.theses.upsert({
			topic_id: "SPY",
			score: 0.35,
			confidence: 0.85,
			thesis_summary: "Bullish trend supported by earnings."
		})

		// Unauthenticated requests MUST return 401
		const unauthList = await fetch(`${baseUrl}/api/topics`)
		assert.equal(unauthList.status, 401)

		const unauthDetail = await fetch(`${baseUrl}/api/topic/SPY`)
		assert.equal(unauthDetail.status, 401)

		// Authenticated requests return 200
		const listRes = await fetch(`${baseUrl}/api/topics`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(listRes.status, 200)
		const listData = await listRes.json()
		const spyTopic = listData.find(function(t) { return t.id === "SPY" })
		assert.ok(spyTopic)
		assert.equal(spyTopic.score, 0.35)

		const detailRes = await fetch(`${baseUrl}/api/topic/SPY`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(detailRes.status, 200)
		const detailData = await detailRes.json()
		assert.equal(detailData.topic.id, "SPY")
		assert.equal(detailData.thesis.score, 0.35)
	})

	await t.test("WebSocket connection, authentication, subscription and shift broadcasting", async function () {
		const ws = new WebSocket(wsUrl)

		await new Promise(function(resolve, reject) {
			ws.on("open", resolve)
			ws.on("error", reject)
		})

		const messages = []
		ws.on("message", function(data) {
			messages.push(JSON.parse(data.toString()))
		})

		ws.send(JSON.stringify({ action: "auth", token: authToken }))
		ws.send(JSON.stringify({ action: "subscribe", topics: ["global/NVDA", "global/SPY"] }))

		await new Promise(function(resolve) { setTimeout(resolve, 50) })

		server.wsServer.broadcast("global/NVDA", {
			event: "shift",
			topic: "global/NVDA",
			old_score: 0.20,
			new_score: 0.60,
			delta: 0.40,
			significance: "HIGH",
			summary: "Data center revenue beats expectations."
		})

		await new Promise(function(resolve) { setTimeout(resolve, 50) })

		const shiftMsg = messages.find(function(m) { return m.event === "shift" && m.topic === "global/NVDA" })
		assert.ok(shiftMsg)
		assert.equal(shiftMsg.delta, 0.40)

		ws.close()
	})
})
