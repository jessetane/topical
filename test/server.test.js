import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "../server.js"
import { createHttpHandler } from "../http.js"
import { createDb } from "../db/index.js"
import { Engine } from "../index.js"

test("HTTP, Static Files & Magic Link Auth Suite", async function (t) {
	const testDb = createDb(":memory:")
	const server = createServer({
		db: testDb,
		appName: "Test App",
		appUrl: "http://127.0.0.1:8999",
		port: 8999,
		host: "127.0.0.1"
	})
	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`
	t.after(async function () {
		await server.close()
		testDb.close()
	})
	await t.test("GET /api/health returns ok", async function () {
		assert.equal(server.httpServer.keepAliveTimeout, 65000)
		assert.equal(server.httpServer.headersTimeout, 66000)
		const res = await fetch(`${baseUrl}/api/health`)
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.equal(data.status, "ok")
		assert.equal(data.service, "test-app")
		const engineDb = createDb(":memory:")
		const fakeEngine = {
			_loopDelay: { max: 12_000_000 },
			lastSlowPoll: { timestamp: 1794920000000, elapsed_ms: 4200, fetch_ms: 4100, ingest_ms: 50, backfill_ms: 50, cpu_ms: 40, loop_lag_max_ms: 12, fetched: 1, sources: [{ name: "RSS", ms: 4100 }] }
		}
		const engineServer = createServer({ db: engineDb, appName: "Test App", engine: fakeEngine, port: 0, host: "127.0.0.1" })
		const engineListen = await engineServer.listen(0, "127.0.0.1")
		try {
			const eRes = await fetch(`http://127.0.0.1:${engineListen.port}/api/health`)
			assert.equal(eRes.status, 200)
			const eData = await eRes.json()
			assert.equal(typeof eData.uptime_sec, "number")
			assert.equal(eData.loop_lag_max_ms, 12)
			assert.deepEqual(eData.last_slow_poll, fakeEngine.lastSlowPoll)
		} finally {
			await engineServer.close()
			engineDb.close()
		}
	})
	await t.test("Static files and SPA routes render with app variables", async function () {
		const homeRes = await fetch(`${baseUrl}/`, { headers: { "accept": "text/html" } })
		assert.equal(homeRes.status, 200)
		const homeHtml = await homeRes.text()
		assert.ok(homeHtml.includes("<h1>Test App</h1>"))
		assert.ok(homeHtml.includes("<body class=\"home-route\">"))
		assert.ok(!homeHtml.includes("Quantitative Intelligence"))
		assert.ok(!homeHtml.includes("/skill"))
		const watchlistsSpaRes = await fetch(`${baseUrl}/watchlists`, { headers: { "accept": "text/html" } })
		assert.equal(watchlistsSpaRes.status, 200)
		const watchlistsHtml = await watchlistsSpaRes.text()
		assert.ok(watchlistsHtml.includes("<h1>Test App</h1>"))
		const cssRes = await fetch(`${baseUrl}/index.css`)
		assert.equal(cssRes.status, 200)
		const cssText = await cssRes.text()
		assert.ok(cssText.includes("body.home-route .site-header"))
		assert.ok(cssText.includes("font-size: 16px"))
		assert.ok(cssText.includes("@media (min-width: 640px)"))
		assert.ok(!cssText.includes("@media (max-width"))
		const jsRes = await fetch(`${baseUrl}/index.js`)
		assert.equal(jsRes.status, 200)
		const jsText = await jsRes.text()
		assert.ok(jsText.includes("id=\"mcp-url\""))
		assert.ok(jsText.includes("Copied!"))
		assert.ok(jsText.includes("id=\"account-logout-btn\""))
		assert.ok(!jsText.includes("id=\"nav-logout-btn\""))
		assert.ok(!jsText.includes("id=\"home-logout\""))
		assert.ok(!jsText.includes("display_name"))
		assert.ok(jsText.includes("Add email address"))
		assert.ok(jsText.includes("x-watchlists"))
		assert.ok(jsText.includes("href=\"/watchlists\""))
		assert.ok(!jsText.includes("/skill"))
		assert.ok(!jsText.includes("/api/spec"))
	})
	await t.test("GET /api/auth returns unauthenticated / authenticated user details", async function () {
		const unauthRes = await fetch(`${baseUrl}/api/auth`)
		assert.equal(unauthRes.status, 200)
		const unauthData = await unauthRes.json()
		assert.equal(unauthData.authenticated, false)
		assert.equal(unauthData.mode, "public")
	})
	let authToken = null
	let sessionId = null
	await t.test("Challenge auth flow: POST /api/auth, GET /api/auth, and PATCH /api/auth", async function () {
		const signinRes = await fetch(`${baseUrl}/api/auth`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier: "analyst@example.com" })
		})
		assert.equal(signinRes.status, 200)
		const signinData = await signinRes.json()
		assert.equal(signinData.status, "pending")
		assert.ok(signinData.id)
		assert.ok(signinData.dev_code)
		sessionId = signinData.id
		// GET /api/auth?id=... inspects the challenge without verifying
		const getChallengeRes = await fetch(`${baseUrl}/api/auth?id=${encodeURIComponent(sessionId)}`)
		assert.equal(getChallengeRes.status, 200)
		const challengeInfo = await getChallengeRes.json()
		assert.equal(challengeInfo.status, "pending")
		assert.equal(challengeInfo.verified, false)
		// PATCH /api/auth verifies the 6-digit OTP code
		const verifyRes = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "accept": "application/json" },
			body: JSON.stringify({ id: sessionId, code: signinData.dev_code })
		})
		assert.equal(verifyRes.status, 200)
		const verifyData = await verifyRes.json()
		assert.ok(verifyData.token)
		assert.equal(verifyData.verified, true)
		assert.equal(verifyData.user.email, "analyst@example.com")
		authToken = verifyData.token
	})
	await t.test("GET /api/auth returns authenticated info when token provided", async function () {
		const authRes = await fetch(`${baseUrl}/api/auth`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(authRes.status, 200)
		const authData = await authRes.json()
		assert.equal(authData.authenticated, true)
		assert.equal(authData.user.email, "analyst@example.com")
		assert.equal(authData.user.display_name, undefined)
	})
	await t.test("GET /api/sessions, POST /api/sessions headless Bearer tokens, and DELETE /api/sessions", async function () {
		const res = await fetch(`${baseUrl}/api/sessions`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(res.status, 200)
		const sessionsList = await res.json()
		assert.equal(sessionsList.length, 1)
		assert.equal(sessionsList[0].token, undefined)
		const mintRes = await fetch(`${baseUrl}/api/sessions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ name: "market-muxer" })
		})
		assert.equal(mintRes.status, 201)
		const minted = await mintRes.json()
		assert.match(minted.id, /^tok_/)
		assert.match(minted.token, /^top_/)
		assert.notEqual(minted.id, minted.token)
		assert.equal(minted.name, "market-muxer")
		assert.equal(minted.expires_at, null)
		const daemonCheck = await fetch(`${baseUrl}/api/auth`, {
			headers: { "authorization": `Bearer ${minted.token}` }
		})
		assert.equal(daemonCheck.status, 200)
		const daemonData = await daemonCheck.json()
		assert.equal(daemonData.authenticated, true)
		assert.equal(daemonData.user.email, "analyst@example.com")
		const userObj = testDb.users.getByEmail("analyst@example.com")
		const extraCookie = testDb.sessions.create(userObj.id, { type: "cookie" })
		const revokeOthersRes = await fetch(`${baseUrl}/api/sessions?others=true`, {
			method: "DELETE",
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(revokeOthersRes.status, 200)
		const revokeOthersData = await revokeOthersRes.json()
		assert.equal(revokeOthersData.revoked_count, 1)
		assert.equal(testDb.sessions.get(extraCookie.token), null)
		assert.ok(testDb.sessions.get(minted.token))
		const afterAddRes = await fetch(`${baseUrl}/api/sessions`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		const afterAddData = await afterAddRes.json()
		assert.equal(afterAddData.length, 2)
		for (const sess of afterAddData) {
			assert.equal(sess.token, undefined)
		}
		const delIdRes = await fetch(`${baseUrl}/api/sessions/${minted.id}`, {
			method: "DELETE",
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(delIdRes.status, 200)
		const delIdData = await delIdRes.json()
		assert.equal(delIdData.ok, true)
		assert.equal(delIdData.deleted, minted.id)
		const afterDelRes = await fetch(`${baseUrl}/api/sessions`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		const afterDelData = await afterDelRes.json()
		assert.equal(afterDelData.length, 1)
	})
	await t.test("PATCH /api/account updates username and enforces collision safety", async function () {
		const patchRes = await fetch(`${baseUrl}/api/account`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ username: "senior_analyst" })
		})
		assert.equal(patchRes.status, 200)
		const updated = await patchRes.json()
		assert.equal(updated.username, "senior_analyst")
		assert.equal(updated.display_name, undefined)
		const otherUser = testDb.users.findOrCreateByEmail("taken_handle@example.com")
		const conflictRes = await fetch(`${baseUrl}/api/account`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ username: otherUser.username })
		})
		assert.equal(conflictRes.status, 400)
		const conflictBody = await conflictRes.json()
		assert.match(conflictBody.error, /already taken/)
	})
	await t.test("GET /api/topics and /api/topics/:id", async function () {
		testDb.topics.upsert({
			id: "SPY",
			name: "S&P 500 ETF",
			extends: "equity",
			meta: { tickers: ["SPY"] }
		})
		testDb.topicState.upsert({
			topic_id: "SPY",
			score: 0.35,
			confidence: 0.85,
			thesis: "Bullish trend supported by earnings."
		})
		// Unauthenticated requests MUST return 401
		const unauthList = await fetch(`${baseUrl}/api/topics`)
		assert.equal(unauthList.status, 401)
		const unauthDetail = await fetch(`${baseUrl}/api/topics/SPY`)
		assert.equal(unauthDetail.status, 401)
		// Authenticated requests return 200
		const listRes = await fetch(`${baseUrl}/api/topics`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(listRes.status, 200)
		const listData = await listRes.json()
		const spyTopic = listData.find(function(t) { return t.id === "SPY" })
		assert.ok(spyTopic)
		assert.equal(spyTopic.state, undefined, "GET /api/topics omits runtime state unless include=state")
		const listWithStateRes = await fetch(`${baseUrl}/api/topics?include=state`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(listWithStateRes.status, 200)
		const listWithState = await listWithStateRes.json()
		const spyWithState = listWithState.find(function(t) { return t.id === "SPY" })
		assert.equal(spyWithState.state.score, 0.35)
		const detailRes = await fetch(`${baseUrl}/api/topics/SPY`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(detailRes.status, 200)
		const detailData = await detailRes.json()
		assert.equal(detailData.id, "SPY")
		const fullRes = await fetch(`${baseUrl}/api/topics/SPY?include=state`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(fullRes.status, 200)
		const fullData = await fullRes.json()
		assert.equal(fullData.id, "SPY")
		assert.equal(fullData.state.score, 0.35)
	})
	await t.test("HTTP Custom Topic CRUD and Tenant Isolation (POST, PUT, GET, DELETE)", async function () {
		// 0. Unentitled user cannot create topic -> 403
		const unauthCreate = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ id: "FAIL_TOPIC", name: "Fail Topic" })
		})
		assert.equal(unauthCreate.status, 403)
		const failJson = await unauthCreate.json()
		assert.match(failJson.error, /paid account/)
		// Grant paid capability to analyst user
		const analystUser = testDb.users.getByEmail("analyst@example.com")
		testDb.users.grantCapability(analystUser.id, "paid")
		// 1. Create a custom private topic
		const createRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({
				id: "NYC_CONSTRUCTION",
				name: "NYC Construction Leads",
				is_public: false,
				sources: [
					"https://newyorkyimby.com/feed",
					"https://www.brownstoner.com/feed/"
				],
				description: "Tracks NYC residential developments for interior design art curation leads.",
				match: "Extract interior design art curation leads"
			})
		})
		assert.equal(createRes.status, 201)
		const createdTopic = await createRes.json()
		assert.equal(createdTopic.id, "NYC_CONSTRUCTION")
		assert.equal(createdTopic.is_public, false)
		assert.ok(createdTopic.sources.includes("https://newyorkyimby.com/feed"))
		assert.equal(createdTopic.description, "Tracks NYC residential developments for interior design art curation leads.")
		assert.equal(createdTopic.match, "Extract interior design art curation leads")
		// 2. Read created topic with owner token (using unprefixed path /api/topics/NYC_CONSTRUCTION and username-qualified path)
		const getRes = await fetch(`${baseUrl}/api/topics/NYC_CONSTRUCTION`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(getRes.status, 200)
		const getData = await getRes.json()
		assert.equal(getData.id, "NYC_CONSTRUCTION")
		assert.equal(getData.name, "NYC Construction Leads")
		assert.equal(getData.owner_username, "senior_analyst")
		const getByHandleRes = await fetch(`${baseUrl}/api/topics/senior_analyst/NYC_CONSTRUCTION`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(getByHandleRes.status, 200)
		// Create watchlist tracking user-owned topic (by username) and verify owner_username enrichment
		const wlCreateRes = await fetch(`${baseUrl}/api/watchlists`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({
				name: "NYC Leads Watchlist",
				topics: ["senior_analyst/NYC_CONSTRUCTION", "SPY"]
			})
		})
		assert.equal(wlCreateRes.status, 201)
		const wlCreated = await wlCreateRes.json()
		assert.equal(wlCreated.owner_username, "senior_analyst")
		const nycItemBefore = wlCreated.topics.find(function (item) { return item.id === "NYC_CONSTRUCTION" })
		assert.ok(nycItemBefore)
		assert.equal(nycItemBefore.owner_username, "senior_analyst")
		// Rename username and verify owned topic is immediately accessible under new username and reflects new owner_username in both /api/topics and /api/watchlists
		const renameAccRes = await fetch(`${baseUrl}/api/account`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ username: "chief_analyst" })
		})
		assert.equal(renameAccRes.status, 200)
		const getByNewHandleRes = await fetch(`${baseUrl}/api/topics/chief_analyst/NYC_CONSTRUCTION`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(getByNewHandleRes.status, 200)
		const renamedTopicData = await getByNewHandleRes.json()
		assert.equal(renamedTopicData.owner_username, "chief_analyst")
		const wlListRes = await fetch(`${baseUrl}/api/watchlists`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(wlListRes.status, 200)
		const wlList = await wlListRes.json()
		const renamedWl = wlList.find(function (w) { return w.id === wlCreated.id })
		assert.ok(renamedWl)
		assert.equal(renamedWl.owner_username, "chief_analyst")
		const nycItemAfter = renamedWl.topics.find(function (item) { return item.id === "NYC_CONSTRUCTION" })
		assert.ok(nycItemAfter)
		assert.equal(nycItemAfter.owner_username, "chief_analyst")
		const wlDeleteRes = await fetch(`${baseUrl}/api/watchlists/${wlCreated.id}`, {
			method: "DELETE",
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(wlDeleteRes.status, 200)
		// 3. Update topic (using unprefixed path)
		const updateRes = await fetch(`${baseUrl}/api/topics/NYC_CONSTRUCTION`, {
			method: "PUT",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({
				name: "NYC Construction & Design Leads (Updated)",
				description: "Updated description for NYC residential developments."
			})
		})
		assert.equal(updateRes.status, 200)
		const updatedTopic = await updateRes.json()
		assert.equal(updatedTopic.name, "NYC Construction & Design Leads (Updated)")
		assert.equal(updatedTopic.description, "Updated description for NYC residential developments.")
		// 4. Create second user and verify isolation
		const secondUser = testDb.users.findOrCreateByEmail("other_analyst@example.com")
		const secondSession = testDb.sessions.create(secondUser.id, { type: "bearer" })
		const otherToken = secondSession.token
		// Other user cannot read private topic
		const otherGetRes = await fetch(`${baseUrl}/api/topics/${createdTopic.owner_id}/NYC_CONSTRUCTION`, {
			headers: { "authorization": `Bearer ${otherToken}` }
		})
		assert.equal(otherGetRes.status, 403)
		// Other user cannot update private topic
		const otherPutRes = await fetch(`${baseUrl}/api/topics/${createdTopic.owner_id}/NYC_CONSTRUCTION`, {
			method: "PUT",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${otherToken}`
			},
			body: JSON.stringify({ name: "Hacked Name" })
		})
		assert.equal(otherPutRes.status, 403)
		// 5. Create a topic without specifying is_public (should default to 0)
		const implicitPrivateRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ id: "IMPLICIT_PRIVATE", name: "Implicit Private Topic", sources: ["sec"] })
		})
		assert.equal(implicitPrivateRes.status, 201)
		const implicitPrivateTopic = await implicitPrivateRes.json()
		assert.equal(implicitPrivateTopic.is_public, false)
		// 5b. Invalid topic template or stage returns 400
		const invalidTypeRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ id: "INVALID_TOPIC", extends: "INVALID_TEMPLATE" })
		})
		assert.equal(invalidTypeRes.status, 400)
		const invalidEvalRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ id: "INVALID_STAGE", extends: "equity", extract: "not-an-object" })
		})
		assert.equal(invalidEvalRes.status, 400)
		// 5c. GET /api/templates returns blueprint templates array
		const listTemplatesRes = await fetch(`${baseUrl}/api/templates`)
		assert.equal(listTemplatesRes.status, 200)
		const listTemplatesData = await listTemplatesRes.json()
		assert.ok(Array.isArray(listTemplatesData))
		assert.ok(listTemplatesData.length >= 2)
		const equityTemplateRes = await fetch(`${baseUrl}/api/templates/equity`)
		assert.equal(equityTemplateRes.status, 200)
		const equityTemplateData = await equityTemplateRes.json()
		assert.equal(equityTemplateData.id, "equity")
		assert.deepEqual(equityTemplateData.meta, { tickers: ["{ticker}"] })
		assert.ok(equityTemplateData.match.includes("Focus on corporate developments"))
		assert.ok(equityTemplateData.score.includes("Score expected fundamental and leadership impact"))
		const themeTemplateRes = await fetch(`${baseUrl}/api/templates/theme`)
		assert.equal(themeTemplateRes.status, 200)
		const themeTemplateData = await themeTemplateRes.json()
		assert.equal(themeTemplateData.id, "theme")
		assert.ok(themeTemplateData.match.includes("macroeconomic") || themeTemplateData.match.includes("thematic"))
		const invalidTemplateParamRes = await fetch(`${baseUrl}/api/templates/INVALID_TYPE`)
		assert.equal(invalidTemplateParamRes.status, 400)
		// 5d. Creating topic extending template without expected meta parameters returns 400
		const missingMetaRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({
				id: "INCOMPLETE_EQUITY",
				extends: "equity"
			})
		})
		assert.equal(missingMetaRes.status, 400)
		const missingMetaData = await missingMetaRes.json()
		assert.ok(missingMetaData.error.includes("which expects meta parameters"))
		// 5e. Creating under another namespace without admin returns 403
		const foreignNamespaceRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ id: "alice/STOLEN_TOPIC", type: "CUSTOM" })
		})
		assert.equal(foreignNamespaceRes.status, 403)
		// 6. Create a public custom topic as user 1
		const publicCreateRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({
				id: "COMMUNITY_AI",
				name: "Community AI Alpha",
				type: "CUSTOM",
				sources: ["sec"],
				is_public: true
			})
		})
		assert.equal(publicCreateRes.status, 201)
		const publicTopic = await publicCreateRes.json()
		assert.equal(publicTopic.is_public, true)
		// User 2 lists topics -> should see COMMUNITY_AI but NOT NYC_CONSTRUCTION
		const user2ListRes = await fetch(`${baseUrl}/api/topics`, {
			headers: { "authorization": `Bearer ${otherToken}` }
		})
		assert.equal(user2ListRes.status, 200)
		const user2Topics = await user2ListRes.json()
		assert.ok(user2Topics.some(function(t) { return t.id === "COMMUNITY_AI" }))
		assert.ok(!user2Topics.some(function(t) { return t.id === "NYC_CONSTRUCTION" }))
		// User 2 reads public topic by ID (both qualified and unprefixed) -> 200 OK
		const user2GetPublicRes = await fetch(`${baseUrl}/api/topics/${publicTopic.owner_id}/COMMUNITY_AI`, {
			headers: { "authorization": `Bearer ${otherToken}` }
		})
		assert.equal(user2GetPublicRes.status, 200)
		const user2GetData = await user2GetPublicRes.json()
		assert.equal(user2GetData.name, "Community AI Alpha")
		const user2GetUnprefixedPublicRes = await fetch(`${baseUrl}/api/topics/COMMUNITY_AI`, {
			headers: { "authorization": `Bearer ${otherToken}` }
		})
		assert.equal(user2GetUnprefixedPublicRes.status, 200)
		const user2GetUnprefixedData = await user2GetUnprefixedPublicRes.json()
		assert.equal(user2GetUnprefixedData.name, "Community AI Alpha")
		// Insert private shift event for user 1 topic
		testDb.logs.insert({
			event: "analyzed",
			topic_id: "NYC_CONSTRUCTION",
			owner_id: createdTopic.owner_id,
			old_score: 0.1,
			new_score: 0.5,
			score_delta: 0.4,
			reason: "Exclusive private construction lead shift"
		})
		// User 1 sees their private shift in global /api/shifts feed
		const user1ShiftsRes = await fetch(`${baseUrl}/api/shifts`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(user1ShiftsRes.status, 200)
		const user1Shifts = await user1ShiftsRes.json()
		assert.ok(user1Shifts.some(function(s) { return s.topic === `${createdTopic.owner_id}/NYC_CONSTRUCTION` }))
		// User 2 does NOT see user 1's private shift in global /api/shifts feed
		const user2ShiftsRes = await fetch(`${baseUrl}/api/shifts`, {
			headers: { "authorization": `Bearer ${otherToken}` }
		})
		assert.equal(user2ShiftsRes.status, 200)
		const user2Shifts = await user2ShiftsRes.json()
		assert.ok(!user2Shifts.some(function(s) { return s.topic === `${createdTopic.owner_id}/NYC_CONSTRUCTION` }))
		// 7. Non-admin cannot update or delete default topics
		const hackedDefaultPut = await fetch(`${baseUrl}/api/topics/SPY`, {
			method: "PUT",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ name: "Hacked Default SPY" })
		})
		assert.equal(hackedDefaultPut.status, 403)
		const hackedDefaultDelete = await fetch(`${baseUrl}/api/topics/SPY`, {
			method: "DELETE",
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(hackedDefaultDelete.status, 403)
		// 8. Delete topic as owner (using unprefixed path /api/topics/NYC_CONSTRUCTION)
		const deleteRes = await fetch(`${baseUrl}/api/topics/NYC_CONSTRUCTION`, {
			method: "DELETE",
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(deleteRes.status, 200)
		const deleteData = await deleteRes.json()
		assert.equal(deleteData.ok, true)
		// 8b. Access via tilde alias (~/ and ~)
		const tildeGetRes = await fetch(`${baseUrl}/api/topics/~/IMPLICIT_PRIVATE`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(tildeGetRes.status, 200)
		const tildeGetData = await tildeGetRes.json()
		assert.equal(tildeGetData.name, "Implicit Private Topic")
		const tildePutRes = await fetch(`${baseUrl}/api/topics/~/IMPLICIT_PRIVATE`, {
			method: "PUT",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ name: "Updated via Tilde" })
		})
		assert.equal(tildePutRes.status, 200)
		const tildePutData = await tildePutRes.json()
		assert.equal(tildePutData.name, "Updated via Tilde")
		// 10. Composite topic dependency resolution & qualification
		const leaf1Res = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${authToken}` },
			body: JSON.stringify({ id: "LEAF_ALPHA", name: "Leaf Alpha", sources: ["https://example.com/feed1"] })
		})
		assert.equal(leaf1Res.status, 201)
		const leaf2Res = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${authToken}` },
			body: JSON.stringify({ id: "LEAF_BETA", name: "Leaf Beta", sources: ["https://example.com/feed2"] })
		})
		assert.equal(leaf2Res.status, 201)
		// Creating composite with non-existent dependency -> 400
		const badCompRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${authToken}` },
			body: JSON.stringify({
				id: "BAD_COMPOSITE",
				dependencies: { "DOES_NOT_EXIST": 0.5 }
			})
		})
		assert.equal(badCompRes.status, 400)
		const badCompData = await badCompRes.json()
		assert.ok(badCompData.error.includes("does not exist"))
		// Creating composite with bare local dependency names -> successfully qualifies keys to user ID
		const goodCompRes = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${authToken}` },
			body: JSON.stringify({
				id: "USER_COMPOSITE",
				name: "User Composite Topic",
				dependencies: {
					"LEAF_ALPHA": 0.6,
					"LEAF_BETA": 0.4
				}
			})
		})
		assert.equal(goodCompRes.status, 201)
		const goodComp = await goodCompRes.json()
		assert.equal(goodComp.id, "USER_COMPOSITE")
		assert.equal(goodComp.dependencies[`${analystUser.id}/LEAF_ALPHA`], 0.6)
		assert.equal(goodComp.dependencies[`${analystUser.id}/LEAF_BETA`], 0.4)
	})
	await t.test("Admin User & Capability Management REST API Suite (GET, POST grant/revoke, PUT capabilities)", async function () {
		// Create an admin user and session
		const adminUser = testDb.users.findOrCreateByEmail("superadmin@example.com", { capabilities: ["admin"] })
		testDb.users.grantCapability(adminUser.id, "admin")
		const adminSession = testDb.sessions.create(adminUser.id, { type: "bearer" })
		const adminToken = adminSession.token
		// Create a regular user
		const regularUser = testDb.users.findOrCreateByEmail("regular@example.com")
		const regSession = testDb.sessions.create(regularUser.id, { type: "bearer" })
		const regToken = regSession.token
		// 1. Unauthenticated request to GET /api/users returns 401
		const unauthUsers = await fetch(`${baseUrl}/api/users`)
		assert.equal(unauthUsers.status, 401)
		// 2. Non-admin request to GET /api/users returns 403
		const nonAdminUsers = await fetch(`${baseUrl}/api/users`, {
			headers: { "authorization": `Bearer ${regToken}` }
		})
		assert.equal(nonAdminUsers.status, 403)
		// 3. Admin request to GET /api/users returns 200 list
		const listRes = await fetch(`${baseUrl}/api/users`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(listRes.status, 200)
		const listData = await listRes.json()
		assert.ok(Array.isArray(listData))
		assert.ok(listData.some(function(u) { return u.email === "regular@example.com" }))
		// 4. Admin GET /api/users/:id and /api/users/:email
		const getUserRes = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(getUserRes.status, 200)
		const userData = await getUserRes.json()
		assert.equal(userData.id, regularUser.id)
		assert.equal(userData.email, "regular@example.com")
		assert.deepEqual(userData.capabilities, [])
		const getUserByEmailRes = await fetch(`${baseUrl}/api/users/regular@example.com`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(getUserByEmailRes.status, 200)
		const userByEmailData = await getUserByEmailRes.json()
		assert.equal(userByEmailData.id, regularUser.id)
		// 5. Non-admin cannot set capabilities (403)
		const hackedGrant = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${regToken}`
			},
			body: JSON.stringify({ capabilities: ["admin"] })
		})
		assert.equal(hackedGrant.status, 403)
		// 6. Admin grants capability via PATCH /api/users/:id
		const grantRes = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${adminToken}`
			},
			body: JSON.stringify({ capabilities: ["admin"] })
		})
		assert.equal(grantRes.status, 200)
		const grantedUser = await grantRes.json()
		assert.ok(grantedUser.capabilities.includes("admin"))
		// 7. Admin revokes capability via PATCH /api/users/:id
		const revokeRes = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${adminToken}`
			},
			body: JSON.stringify({ capabilities: [] })
		})
		assert.equal(revokeRes.status, 200)
		const revokedUser = await revokeRes.json()
		assert.ok(!revokedUser.capabilities.includes("admin"))
		// 8. Admin sets capabilities via PATCH /api/users/:id
		const setCapsRes = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${adminToken}`
			},
			body: JSON.stringify({ capabilities: ["admin", "analyst"] })
		})
		assert.equal(setCapsRes.status, 200)
		const setCapsUser = await setCapsRes.json()
		assert.ok(setCapsUser.capabilities.includes("admin"))
		assert.ok(setCapsUser.capabilities.includes("analyst"))
		// 9. Unknown user returns 404
		const notFoundRes = await fetch(`${baseUrl}/api/users/nonexistent-user-id`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(notFoundRes.status, 404)
	})
	await t.test("HTTP Pipeline Execution Logs, Error Quarantine & Retry Suite", async function () {
		const adminUser = testDb.users.getByEmail("superadmin@example.com")
		const adminSession = testDb.sessions.list(adminUser.id)[0]
		const adminToken = adminSession.token
		// 1. Insert test evaluation log and error log
		testDb.logs.insert({
			event: "analyzed",
			article_id: "art_test_log_1",
			topic_id: "SPY",
			owner_id: "",
			old_score: 0.35,
			new_score: 0.45,
			score_delta: 0.10,
			reason: "Positive macro indicator",
			created_at: Date.now()
		})
		testDb.logs.insert({
			event: "error",
			article_id: "art_test_err_1",
			topic_id: "SPY",
			owner_id: "",
			old_score: 0.35,
			new_score: 0.35,
			score_delta: 0.0,
			reason: "LLM rate limit exceeded",
			created_at: Date.now()
		})
		// 2. Query logs via GET /api/logs
		const logsRes = await fetch(`${baseUrl}/api/logs?topics=SPY`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(logsRes.status, 200)
		const logsData = await logsRes.json()
		assert.ok(Array.isArray(logsData))
		assert.ok(logsData.some(function(l) { return l.article_id === "art_test_log_1" }))
		const shiftTs = Date.now()
		testDb.logs.insert({
			event: "analyzed",
			article_id: null,
			topic_id: "SPY",
			owner_id: "",
			old_score: 0.45,
			new_score: 0.70,
			score_delta: 0.25,
			reason: "Second SPY shift",
			created_at: shiftTs + 10
		})
		const shiftsFilteredRes = await fetch(`${baseUrl}/api/shifts?topics=SPY&min_delta=0.20&since=${shiftTs}&until=${shiftTs + 20}&limit=1&offset=0`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(shiftsFilteredRes.status, 200)
		const shiftsFiltered = await shiftsFilteredRes.json()
		assert.equal(shiftsFiltered.length, 1)
		assert.equal(shiftsFiltered[0].score_delta, 0.25)
		const topicShiftsPagedRes = await fetch(`${baseUrl}/api/shifts?topics=SPY&limit=1&offset=1`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(topicShiftsPagedRes.status, 200)
		const topicShiftsPaged = await topicShiftsPagedRes.json()
		assert.equal(topicShiftsPaged.length, 1)
		assert.equal(topicShiftsPaged[0].score_delta, 0.10)
		// 3. Query errors via GET /api/logs?event=error
		const errorsRes = await fetch(`${baseUrl}/api/logs?topics=SPY&event=error`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(errorsRes.status, 200)
		const errorsData = await errorsRes.json()
		assert.ok(Array.isArray(errorsData))
		assert.ok(errorsData.some(function(e) { return e.article_id === "art_test_err_1" }))
		// 4. Backfill topic endpoint check (returns 503 when engine is not mounted in standalone test)
		const backfillRes = await fetch(`${baseUrl}/api/topics/SPY/backfill`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${adminToken}`
			},
			body: JSON.stringify({ duration: "24h" })
		})
		assert.equal(backfillRes.status, 503)
		const backfillData = await backfillRes.json()
		assert.match(backfillData.error, /unavailable in standalone mode/)
	})
	await t.test("Account identity linking, MFA challenge verification, and 409 account merge HTTP flow", async function () {
		// 1. User A signs in
		const initA = await fetch(`${baseUrl}/api/auth`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier: "mfa_primary@example.com" })
		})
		const dataA = await initA.json()
		const verA = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: dataA.id, code: dataA.dev_code })
		})
		const tokenA = (await verA.json()).token
		// 2. User A links a second email identity
		const reqLink = await fetch(`${baseUrl}/api/account/identities`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ identifier: "mfa_secondary@example.com" })
		})
		assert.equal(reqLink.status, 200)
		const linkCh = await reqLink.json()
		const verLink = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ id: linkCh.id, code: linkCh.dev_code })
		})
		assert.equal(verLink.status, 200)
		const verLinkData = await verLink.json()
		assert.equal(verLinkData.status, "linked")
		assert.equal(verLinkData.identities.length, 2)
		const unsetAttempt = await fetch(`${baseUrl}/api/account/identities/${verLinkData.identities[0].id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ is_profile: false })
		})
		assert.equal(unsetAttempt.status, 400)
		// 3. Enable 2-factor MFA on User A
		const secRes = await fetch(`${baseUrl}/api/account`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ required_factors: 2 })
		})
		assert.equal(secRes.status, 200)
		assert.equal((await secRes.json()).required_factors, 2)
		// 4. Test 2-factor MFA challenge login
		const mfaLoginInit = await fetch(`${baseUrl}/api/auth`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier: "mfa_primary@example.com" })
		})
		const mfaCh1 = await mfaLoginInit.json()
		const mfaStep1 = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: mfaCh1.id, code: mfaCh1.dev_code })
		})
		const step1Data = await mfaStep1.json()
		assert.equal(step1Data.status, "mfa_required")
		assert.equal(step1Data.verified, false)
		assert.equal(step1Data.available_factors.length, 1)
		// Trigger factor 2 code
		const factor2Id = step1Data.available_factors[0].id
		const mfaSelect = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: mfaCh1.id, factor_id: factor2Id })
		})
		const selectData = await mfaSelect.json()
		assert.ok(selectData.dev_code)
		const mfaStep2 = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: mfaCh1.id, code: selectData.dev_code })
		})
		const step2Data = await mfaStep2.json()
		assert.equal(step2Data.status, "authenticated")
		assert.equal(step2Data.verified, true)
		assert.ok(step2Data.token)
		// 5. Create standalone User B, then link User B's email into User A (testing 409 conflict -> merge: true)
		testDb.users.findOrCreateByEmail("standalone_b@example.com", { capabilities: ["paid"] })
		const reqMerge = await fetch(`${baseUrl}/api/account/identities`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ identifier: "standalone_b@example.com" })
		})
		const mergeCh = await reqMerge.json()
		const conflictRes = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ id: mergeCh.id, code: mergeCh.dev_code, merge: false })
		})
		assert.equal(conflictRes.status, 409)
		const conflictJson = await conflictRes.json()
		assert.equal(conflictJson.conflict, true)
		const confirmMergeRes = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ id: mergeCh.id, code: mergeCh.dev_code, merge: true })
		})
		assert.equal(confirmMergeRes.status, 200)
		const mergedJson = await confirmMergeRes.json()
		assert.equal(mergedJson.status, "merged")
		assert.equal(mergedJson.identities.length, 3)
		assert.ok(mergedJson.user.capabilities.includes("paid"))
		// 6. Verify identity link ownership check (403 when another user tries to claim challenge) and MFA-protected merge check
		const victimUser = testDb.users.ensureUserAndIdentity("email", "victim1@example.com")
		testDb.users.ensureUserAndIdentity("email", "victim2@example.com", victimUser.id)
		testDb.users.updateSecuritySettings(victimUser.id, { required_factors: 2 })
		const attackerUser = testDb.users.ensureUserAndIdentity("email", "attacker@example.com")
		const attackerSession = testDb.sessions.create(attackerUser.id, { type: "bearer" })
		const attackerToken = attackerSession.token
		// Challenge belonging to User A cannot be verified by Attacker (403)
		const reqForA = await fetch(`${baseUrl}/api/account/identities`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${tokenA}` },
			body: JSON.stringify({ identifier: "extra_a@example.com" })
		})
		const chForA = await reqForA.json()
		const hijackRes = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ id: chForA.id, code: chForA.dev_code })
		})
		assert.equal(hijackRes.status, 403)
		// Merging a 2FA victim account with only 1 factor verified is blocked with 403 MFA_REQUIRED
		const reqMergeMfa = await fetch(`${baseUrl}/api/account/identities`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ identifier: "victim1@example.com" })
		})
		const mfaMergeCh = await reqMergeMfa.json()
		const mfaMergeBlocked = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ id: mfaMergeCh.id, code: mfaMergeCh.dev_code, merge: true })
		})
		assert.equal(mfaMergeBlocked.status, 403)
		const mfaBlockedJson = await mfaMergeBlocked.json()
		assert.equal(mfaBlockedJson.code, "MFA_REQUIRED")
		assert.equal(mfaBlockedJson.required_factors, 2)
		assert.equal(mfaBlockedJson.available_factors.length, 1)
		// Complete MFA-protected merge by selecting the secondary factor and verifying its OTP
		const mergeFactorId = mfaBlockedJson.available_factors[0].id
		const dispatchMergeFactor = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ id: mfaMergeCh.id, factor_id: mergeFactorId })
		})
		assert.equal(dispatchMergeFactor.status, 200)
		const factorDispatchJson = await dispatchMergeFactor.json()
		assert.ok(factorDispatchJson.dev_code)
		const completeMfaMerge = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ id: mfaMergeCh.id, code: factorDispatchJson.dev_code, merge: true })
		})
		assert.equal(completeMfaMerge.status, 200)
		const completeMergeJson = await completeMfaMerge.json()
		assert.equal(completeMergeJson.status, "merged")
		assert.equal(completeMergeJson.identities.length, 3)
	})
})

test("APP_NAME environment variable and option configurability suite", async function (t) {
	const prevAppName = process.env.APP_NAME
	process.env.APP_NAME = "CustomApp"
	t.after(function () {
		if (prevAppName !== undefined) {
			process.env.APP_NAME = prevAppName
		} else {
			delete process.env.APP_NAME
		}
	})
	await t.test("HTTP handler health and template rendering use APP_NAME", async function () {
		const db = createDb(":memory:")
		const handler = createHttpHandler({ db, appName: "CustomApp" })
		async function makeReq (path) {
			return new Promise(function (resolve) {
				const req = {
					method: "GET",
					url: path,
					headers: { "accept": "text/html, application/json, text/markdown" },
					on: function (event, cb) {
						if (event === "end") cb()
					}
				}
				const headers = {}
				let resBody = ""
				const res = {
					statusCode: 200,
					setHeader: function (k, v) { headers[k] = v },
					end: function (data) {
						if (data) resBody += data
						resolve({
							status: res.statusCode,
							body: resBody,
							json: function () { return JSON.parse(resBody) }
						})
					}
				}
				handler(req, res)
			})
		}
		const healthRes = await makeReq("/api/health")
		assert.equal(healthRes.status, 200)
		const healthData = healthRes.json()
		assert.equal(healthData.status, "ok")
		assert.equal(healthData.service, "customapp")
		const rootRes = await makeReq("/")
		assert.equal(rootRes.status, 200)
		assert.ok(rootRes.body.includes("<h1>CustomApp</h1>"))
		assert.ok(rootRes.body.includes("<title>CustomApp</title>"))
		db.close()
	})
})

test("Live SSE Stream (GET /api/sse) and Gapless Shift Cursors (GET /api/shifts?after_id=...)", async function (t) {
	const db = createDb(":memory:")
	const mockProvider = {
		async evaluateArticleMultiTopic (article, topicsList) {
			const out = new Map()
			for (const entry of topicsList) {
				const qId = entry.qualifiedTopic || entry.topicRef
				out.set(qId, {
					match: true,
					score_delta: 0.70,
					confidence: 0.9,
					reason: `Catalyst for ${qId}: ${article.title}`,
					summary: `Catalyst for ${qId}: ${article.title}`,
					entities: []
				})
			}
			return out
		}
	}
	db.topics.upsert({
		id: "SEMI_COMP",
		owner_id: "",
		name: "Semiconductor Composite",
		is_public: 1,
		dependencies: { NVDA: 0.6, AMD: 0.4 },
		synthesize: "Synthesize semiconductor composite."
	})
	const engine = new Engine({ db, topics: ["NVDA", "SEMI_COMP"], synthesizer: null })
	engine.scorer.provider = mockProvider
	const server = createServer({
		db,
		engine,
		appName: "Stream Test",
		host: "127.0.0.1",
		port: 0
	})
	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`
	t.after(async function () {
		await server.close()
		engine.stop()
	})
	const trader = db.users.create({ email: "quant@example.com", capabilities: ["paid"] })
	const other = db.users.create({ email: "private@example.com", capabilities: ["paid"] })
	db.topics.upsert({ id: "SECRET_ALPHA", owner_id: other.id, name: "Secret Alpha", score: "+1 good -1 bad", is_public: 0 })
	const daemonSess = db.sessions.create(trader.id, { type: "bearer", name: "market-muxer", client_id: "api", ttlDays: null })
	const daemonToken = daemonSess.token
	function parseSseChunks (rawText) {
		const frames = []
		const blocks = rawText.split("\n\n")
		for (const block of blocks) {
			const trimmed = block.trim()
			if (!trimmed || trimmed.startsWith(":")) continue
			let id = null
			let event = "message"
			let dataStr = ""
			for (const line of trimmed.split("\n")) {
				if (line.startsWith("id:")) id = Number(line.slice(3).trim())
				else if (line.startsWith("event:")) event = line.slice(6).trim()
				else if (line.startsWith("data:")) dataStr += line.slice(5).trim()
			}
			frames.push({ id, event, data: dataStr ? JSON.parse(dataStr) : null })
		}
		return frames
	}
	await t.test("enforces 401 when unauthenticated and 403 on unauthorized private topics", async function () {
		const unauth = await fetch(`${baseUrl}/api/sse?topics=SPX,NVDA`)
		assert.equal(unauth.status, 401)
		const forbidden = await fetch(`${baseUrl}/api/sse?topics=SPX,${other.id}/SECRET_ALPHA`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(forbidden.status, 403)
	})
	let firstShiftId = 0
	let secondShiftId = 0
	await t.test("supports multi-topic GET /api/shifts?topics=...&after_id=... in chronological ASC order", async function () {
		const now = Date.now()
		db.articles.insert({ id: "art_sse_1", title: "NVDA beats datacenter guidance", content: "Full Q3 release details.", url: "https://nvidianews.nvidia.com/q3", source: "rss:https://nvidianews.nvidia.com/releases.xml", published_at: now - 5000 })
		db.articles.insert({ id: "art_sse_2", title: "Fed signals rate hold", source: "rss:https://www.federalreserve.gov/feeds/press_monetary.xml", published_at: now - 3000 })
		firstShiftId = Number(db.logs.insert({
			event: "analyzed",
			article_id: "art_sse_1",
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.0,
			new_score: 0.22,
			score_delta: 0.22,
			confidence: 0.88,
			reason: "NVDA datacenter beat",
			entities: [{ name: "Rubin" }],
			metadata_json: {
				burst_factor: 0.85,
				jev: { raw_score: 3.1, score: { legend: "Verbose rubric prose that should never leak in canonical shift events" } }
			},
			created_at: now - 5000
		}))
		secondShiftId = Number(db.logs.insert({
			event: "analyzed",
			article_id: null,
			topic_id: "SEMI_COMP",
			owner_id: "",
			old_score: 0.0,
			new_score: 0.132,
			score_delta: 0.132,
			confidence: 0.85,
			reason: null,
			metadata_json: {
				gross_score: 0.132,
				conflict: 0.0,
				dispersion: 0.10,
				attribution_shift: 0.132,
				trigger_article_ids: ["art_sse_1"],
				previous_factor_attribution: { NVDA: { contribution: 0.0 } },
				factor_attribution: {
					NVDA: { norm_weight: 0.6, score: 0.22, contribution: 0.132, evaluated: true, thesis: "Long prose should be stripped in compact SSE" }
				}
			},
			created_at: now - 4900
		}))
		db.topicState.upsert({
			topic_id: "NVDA",
			owner_id: "",
			score: 0.22,
			confidence: 0.88,
			score_at_last_shift: 0.22,
			thesis: "Large prose thesis that compact mode omits",
			top_drivers: ["Driver 1"],
			last_article_id: "art_sse_1",
			updated_at: now - 5000
		})
		db.topicState.upsert({
			topic_id: "SEMI_COMP",
			owner_id: "",
			score: 0.132,
			confidence: 0.85,
			gross_score: 0.132,
			conflict: 0.0,
			dispersion: 0.10,
			score_at_last_shift: 0.132,
			thesis: "Composite prose thesis",
			factor_attribution: { NVDA: { norm_weight: 0.6, score: 0.22, contribution: 0.132, evaluated: true } },
			updated_at: now - 4900
		})
		const catchupRes = await fetch(`${baseUrl}/api/shifts?topics=NVDA,SEMI_COMP&after_id=0`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(catchupRes.status, 200)
		const catchup = await catchupRes.json()
		assert.equal(catchup.length, 2)
		assert.equal(catchup[0].id, firstShiftId)
		assert.equal(catchup[0].topic, "NVDA")
		assert.equal(catchup[0].type, "article")
		assert.equal(catchup[0].score, 0.22)
		assert.equal(catchup[0].old_score, 0.0)
		assert.equal(catchup[0].new_score, undefined, "Shifts expose canonical score instead of new_score")
		assert.equal(catchup[0].article_id, "art_sse_1")
		assert.equal(catchup[0].article, undefined, "Default /api/shifts skips LEFT JOIN articles unless include=article")
		assert.equal(catchup[0].article_title, undefined, "Flat article_title is eliminated in favor of ?include=article")
		assert.equal(catchup[0].topic_id, undefined, "REST /api/shifts must use canonical topic instead of raw topic_id")
		assert.equal(catchup[0].owner_id, undefined, "REST /api/shifts must omit raw owner_id")
		assert.equal(catchup[0].event, undefined, "REST /api/shifts must use type instead of raw event")
		assert.equal(catchup[0].metadata_json, undefined, "REST /api/shifts must omit internal metadata_json")
		assert.equal(catchup[0].burst_factor, 0.85)
		assert.equal(catchup[0].reason, "NVDA datacenter beat", "Default /api/shifts returns all base shift fields")
		assert.deepEqual(catchup[0].entities, [{ name: "Rubin" }])
		assert.equal(catchup[1].id, secondShiftId)
		assert.equal(catchup[1].topic, "SEMI_COMP")
		assert.equal(catchup[1].type, "rollup")
		assert.equal(catchup[1].gross_score, 0.132)
		assert.equal(catchup[1].conflict, 0.0)
		assert.equal(catchup[1].dispersion, 0.10)
		assert.equal(catchup[1].attribution_shift, 0.132)
		assert.deepEqual(catchup[1].trigger_article_ids, ["art_sse_1"])
		assert.equal(catchup[1].factor_attribution.NVDA.contribution, 0.132)
		assert.equal(catchup[1].factor_attribution.NVDA.thesis, undefined, "factor_attribution on shifts strips constituent factor thesis")
		const joinedArtRes = await fetch(`${baseUrl}/api/shifts?topics=NVDA,SEMI_COMP&after_id=0&include=article`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(joinedArtRes.status, 200)
		const joinedArtShifts = await joinedArtRes.json()
		assert.equal(joinedArtShifts.length, 2)
		assert.ok(joinedArtShifts[0].article, "include=article must join and attach full canonical article resource")
		assert.equal(joinedArtShifts[0].article.id, "art_sse_1")
		assert.equal(joinedArtShifts[0].article.title, "NVDA beats datacenter guidance")
		assert.equal(joinedArtShifts[0].article.content, "Full Q3 release details.")
		assert.equal(joinedArtShifts[0].article.url, "https://nvidianews.nvidia.com/q3")
		assert.equal(joinedArtShifts[0].article.raw, undefined, "Joined article must never leak internal raw blob")
		assert.equal(joinedArtShifts[1].article, undefined, "Rollup shift has no single article join")
		const sparseRes = await fetch(`${baseUrl}/api/shifts?topics=NVDA,SEMI_COMP&after_id=0&include=article&fields=id,topic,score_delta,article.title,article.url`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(sparseRes.status, 200)
		const sparseShifts = await sparseRes.json()
		assert.deepEqual(Object.keys(sparseShifts[0]).sort(), ["article", "id", "score_delta", "topic"])
		assert.deepEqual(Object.keys(sparseShifts[0].article).sort(), ["title", "url"])
		assert.equal(sparseShifts[0].reason, undefined, "fields= projection omits unselected base fields")
		assert.equal(sparseShifts[0].article.content, undefined, "fields=article.title,article.url omits unselected article.content")
		const topicSparseRes = await fetch(`${baseUrl}/api/topics/SEMI_COMP?include=state&fields=id,state.score,state.gross_score`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(topicSparseRes.status, 200)
		const topicSparse = await topicSparseRes.json()
		assert.deepEqual(topicSparse, { id: "SEMI_COMP", state: { score: 0.132, gross_score: 0.132 } }, "Generic fields= dot-path projection works across GET /api/topics/:topic?include=state")
		const singleTopicShiftsRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(singleTopicShiftsRes.status, 200)
		const topicShifts = await singleTopicShiftsRes.json()
		assert.equal(topicShifts.length, 1)
		assert.equal(topicShifts[0].topic, "SEMI_COMP")
		assert.equal(topicShifts[0].type, "rollup")
		assert.equal(topicShifts[0].gross_score, 0.132)
		assert.equal(topicShifts[0].factor_attribution.NVDA.thesis, undefined)
		const cursorRes = await fetch(`${baseUrl}/api/shifts?topics=NVDA,SEMI_COMP&after_id=${firstShiftId}`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		const cursorShifts = await cursorRes.json()
		assert.equal(cursorShifts.length, 1)
		assert.equal(cursorShifts[0].id, secondShiftId)
	})
	await t.test("streams Last-Event-ID replay, live Engine shifts, include=article + fields= projection, and empty keepalive comments", async function () {
		const ac = new AbortController()
		const res = await fetch(`${baseUrl}/api/sse?topics=SEMI_COMP,NVDA`, {
			headers: {
				"authorization": `Bearer ${daemonToken}`,
				"Last-Event-ID": String(firstShiftId)
			},
			signal: ac.signal
		})
		assert.equal(res.status, 200)
		assert.match(res.headers.get("content-type") || "", /text\/event-stream/)
		const reader = res.body.getReader()
		const decoder = new TextDecoder()
		let buffer = ""
		async function waitForFrames (predicate, timeoutMs = 4000) {
			const deadline = Date.now() + timeoutMs
			while (Date.now() < deadline) {
				const parsed = parseSseChunks(buffer)
				if (predicate(parsed)) return parsed
				const remaining = Math.max(20, deadline - Date.now())
				let timer
				const raceRes = await Promise.race([
					reader.read(),
					new Promise(function (resolve) {
						timer = setTimeout(function () { resolve({ timeout: true }) }, remaining)
					})
				])
				clearTimeout(timer)
				if (raceRes.timeout || raceRes.done) break
				buffer += decoder.decode(raceRes.value, { stream: true })
			}
			return parseSseChunks(buffer)
		}
		let frames = await waitForFrames(function (list) {
			return list.some(function (f) { return f.event === "shift" && f.id === secondShiftId })
		})
		assert.ok(buffer.includes(": keepalive\n\n"), "SSE stream must emit empty ': keepalive' comment")
		assert.equal(frames.length, 1, "Only missed shift frames are emitted on connect (no snapshot/state events)")
		const replayedRollup = frames[0]
		assert.equal(replayedRollup.event, "shift")
		assert.equal(replayedRollup.id, secondShiftId)
		assert.equal(replayedRollup.data.topic, "SEMI_COMP")
		assert.equal(replayedRollup.data.gross_score, 0.132)
		assert.equal(replayedRollup.data.factor_attribution.NVDA.thesis, undefined, "Rollup shift strips constituent prose")
		const acProj = new AbortController()
		const resProj = await fetch(`${baseUrl}/api/sse?topics=NVDA&include=article&fields=id,topic,score,score_delta,article.title`, {
			headers: { "authorization": `Bearer ${daemonToken}` },
			signal: acProj.signal
		})
		assert.equal(resProj.status, 200)
		const readerProj = resProj.body.getReader()
		let projBuffer = ""
		async function waitForProjFrames (predicate, timeoutMs = 4000) {
			const deadline = Date.now() + timeoutMs
			while (Date.now() < deadline) {
				const parsed = parseSseChunks(projBuffer)
				if (predicate(parsed)) return parsed
				const remaining = Math.max(20, deadline - Date.now())
				let timer
				const raceRes = await Promise.race([
					readerProj.read(),
					new Promise(function (resolve) {
						timer = setTimeout(function () { resolve({ timeout: true }) }, remaining)
					})
				])
				clearTimeout(timer)
				if (raceRes.timeout || raceRes.done) break
				projBuffer += decoder.decode(raceRes.value, { stream: true })
			}
			return parseSseChunks(projBuffer)
		}
		await waitForProjFrames(function () { return projBuffer.includes(": keepalive\n\n") })
		const liveArt = {
			id: "art_sse_live_3",
			title: "NVDA announces next-gen Rubin Ultra rack shipments",
			content: "Official release confirming volume rack shipments.",
			url: "https://nvidianews.nvidia.com/rubin-ultra",
			source: "Yahoo Finance RSS",
			source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
			source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US",
			sources: ["https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US"],
			published_at: Date.now()
		}
		db.articles.insert(liveArt)
		engine.subscriptionIndex.rebuild(await engine.getActiveLeafTopics(), db)
		await engine.routeArticles([db.articles.get("art_sse_live_3")])
		frames = await waitForFrames(function (list) {
			return list.filter(function (f) { return f.event === "shift" && f.id > secondShiftId }).length >= 2
		})
		assert.ok(frames.every(function (f) { return f.event === "shift" }), "SSE must only emit event: shift data frames")
		const liveNvda = frames.find(function (f) { return f.event === "shift" && f.id > secondShiftId && f.data.topic === "NVDA" })
		const liveComp = frames.find(function (f) { return f.event === "shift" && f.id > secondShiftId && f.data.topic === "SEMI_COMP" })
		assert.ok(liveNvda && liveNvda.id > secondShiftId, "Live leaf shift must stream immediately with monotonic log ID")
		assert.equal(liveNvda.data.article_id, "art_sse_live_3")
		assert.equal(liveNvda.data.article, undefined, "Live shift omits joined article unless include=article")
		assert.ok(typeof liveNvda.data.reason === "string" && liveNvda.data.reason.length > 0, "Default live shift includes base reason unless filtered via fields=")
		assert.ok(typeof liveNvda.data.burst_factor === "number" && liveNvda.data.burst_factor < 1.0, "Live SSE shift must preserve burst_factor to match REST /api/shifts")
		assert.ok(liveComp && liveComp.id > liveNvda.id, "Live composite Rollup shift must stream immediately after leaf shift")
		assert.ok(typeof liveComp.data.gross_score === "number")
		const projFrames = await waitForProjFrames(function (list) { return list.length >= 1 })
		assert.equal(projFrames.length, 1)
		assert.deepEqual(Object.keys(projFrames[0].data).sort(), ["article", "id", "score", "score_delta", "topic"])
		assert.deepEqual(projFrames[0].data.article, { title: "NVDA announces next-gen Rubin Ultra rack shipments" })
		acProj.abort()
		ac.abort()
		try {
			await readerProj.cancel()
		} catch {}
		try {
			await reader.cancel()
		} catch {}
	})
	await t.test("documents limit bounds/include in OpenAPI and enforces 5000 compact vs 500 prose limit caps", async function () {
		const specRes = await fetch(`${baseUrl}/api/openapi.json`)
		assert.equal(specRes.status, 200)
		const spec = await specRes.json()
		assert.equal(spec.paths["/api/events"], undefined, "Legacy /api/events must be removed in favor of /api/sse")
		assert.equal(spec.paths["/api/topics/{topic}/shifts"], undefined, "Duplicate /api/topics/:topic/shifts must be removed in favor of /api/shifts?topics=")
		assert.equal(spec.paths["/api/errors"], undefined, "Duplicate /api/errors must be removed in favor of /api/logs?event=error")
		assert.equal(spec.paths["/api/ingest"], undefined, "Duplicate /api/ingest must be removed in favor of POST /api/articles")
		const params = spec.paths["/api/shifts"].get.parameters
		const globalShiftParamNames = params.map(function (p) { return p.name })
		assert.ok(globalShiftParamNames.includes("topics"), "GET /api/shifts must expose topics param")
		assert.ok(!globalShiftParamNames.includes("topic"), "GET /api/shifts must not expose duplicate singular topic param")
		const limitParam = params.find(function (p) { return p.name === "limit" })
		const includeParam = params.find(function (p) { return p.name === "include" })
		assert.ok(limitParam, "/api/shifts must document limit")
		assert.equal(limitParam.schema.type, "integer")
		assert.equal(limitParam.schema.default, 20)
		assert.equal(limitParam.schema.minimum, 1)
		assert.equal(limitParam.schema.maximum, 5000)
		assert.ok(includeParam, "/api/shifts must document include")
		assert.equal(includeParam.schema.type, "string")
		const bulkNow = Date.now()
		const bulkLogs = []
		for (let i = 0; i < 650; i++) {
			bulkLogs.push({
				event: "analyzed",
				article_id: null,
				topic_id: "SEMI_COMP",
				owner_id: "",
				old_score: 0.0,
				new_score: 0.05,
				score_delta: 0.05,
				confidence: 0.8,
				reason: null,
				metadata_json: {
					gross_score: 0.05,
					conflict: 0.0,
					dispersion: 0.01
				},
				created_at: bulkNow + i
			})
		}
		db.logs.insertBatch(bulkLogs)
		const defaultLimitRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&after_id=0`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(defaultLimitRes.status, 200)
		assert.equal((await defaultLimitRes.json()).length, 20, "Default limit must remain 20")
		const compactBulkRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&after_id=0&limit=5000&fields=id,topic,type,score,score_delta,created_at`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(compactBulkRes.status, 200)
		const compactBulk = await compactBulkRes.json()
		assert.ok(compactBulk.length >= 652, "No-join default must return >500 shifts (up to 5000)")
		assert.equal(compactBulk[0].type, "rollup")
		assert.equal(typeof compactBulk[0].score, "number")
		assert.equal(compactBulk[0].reason, undefined, "fields= projection omits unselected reason")
		assert.equal(compactBulk[0].factor_attribution, undefined, "fields= projection omits unselected factor_attribution")
		const joinCappedRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&after_id=0&include=article&limit=5000`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(joinCappedRes.status, 200)
		const joinCapped = await joinCappedRes.json()
		assert.equal(joinCapped.length, 500, "include=article join must fall back to max limit 500 when article.content is included")
		assert.equal(joinCapped[0].type, "rollup")
		assert.equal(joinCapped[0].reason, undefined, "Rollup shifts omit synthetic reason strings")
		const sparseJoinBulkRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP,NVDA&after_id=0&include=article&fields=id,topic,type,score_delta,created_at,article.published_at&limit=5000`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(sparseJoinBulkRes.status, 200)
		const sparseJoinBulk = await sparseJoinBulkRes.json()
		assert.ok(sparseJoinBulk.length >= 654, "include=article with sparse fields omitting article.content must allow up to 5000 shifts")
		const sparseLeaf = sparseJoinBulk.find(function (s) { return s.topic === "NVDA" && s.type === "article" })
		assert.ok(sparseLeaf && typeof sparseLeaf.article?.published_at === "number", "Sparse article.published_at projection must populate published_at without content")
		assert.equal(sparseLeaf.article.content, undefined)
		const durSinceRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&since=1h&limit=5`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(durSinceRes.status, 200)
		assert.equal((await durSinceRes.json()).length, 5, "GET /api/shifts must support relative duration since=1h")
		const isoSinceRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&since=${encodeURIComponent(new Date(bulkNow - 60000).toISOString())}&limit=5`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(isoSinceRes.status, 200)
		assert.equal((await isoSinceRes.json()).length, 5, "GET /api/shifts must support ISO-8601 since timestamps")
		const limitZeroRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&after_id=0&limit=0`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(limitZeroRes.status, 200)
		assert.equal((await limitZeroRes.json()).length, 1, "limit=0 must clamp to 1 instead of silently falling back to 20")
		for (const badQuery of ["limit=abc", "limit=1.5", "offset=-1", "offset=abc", "min_delta=abc", "since=abc", "until=abc", "after_id=-1", "after_id=abc", "include=bogus", "include=prose", "include_prose=true", "fields=,,,", "fields=bad-field!", "topic=NVDA", "all=bogus", "topics=,,,"]) {
			const badRes = await fetch(`${baseUrl}/api/shifts?${badQuery}`, {
				headers: { "authorization": `Bearer ${daemonToken}` }
			})
			assert.equal(badRes.status, 400, `Malformed /api/shifts query '${badQuery}' must fail loud with 400`)
		}
		for (const badSseQuery of ["min_delta=abc", "include=bogus", "include=state", "include=prose", "include_prose=true", "fields=,,,", "fields=bad$field", "after_id=abc", "heartbeat=60", "topics=,,,"]) {
			const badEvRes = await fetch(`${baseUrl}/api/sse?${badSseQuery}`, {
				headers: { "authorization": `Bearer ${daemonToken}` }
			})
			assert.equal(badEvRes.status, 400, `Malformed /api/sse query '${badSseQuery}' must fail loud with 400`)
		}
		const nonAdminOwnerProbe = await fetch(`${baseUrl}/api/shifts?owner_id=nonexistent_user_probe`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(nonAdminOwnerProbe.status, 403, "Non-admin owner_id probe must fail with 403 before user lookup")
		const literalStarShifts = await fetch(`${baseUrl}/api/shifts?topics=*`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(literalStarShifts.status, 404, "topics=* on /api/shifts is treated as a literal topic reference, returning 404")
		const literalStarSse = await fetch(`${baseUrl}/api/sse?topics=*`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(literalStarSse.status, 404, "topics=* on /api/sse is treated as a literal topic reference, returning 404")
		db.logs.insert({
			event: "analyzed",
			article_id: "art_sse_2",
			topic_id: "SECRET_ALPHA",
			owner_id: other.id,
			old_score: 0.0,
			new_score: 0.4,
			score_delta: 0.4,
			confidence: 0.9,
			reason: "Private alpha shift",
			created_at: bulkNow + 900
		})
		const omittedTopicsRes = await fetch(`${baseUrl}/api/shifts?after_id=0&limit=5000`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(omittedTopicsRes.status, 200)
		const omittedTopicsShifts = await omittedTopicsRes.json()
		assert.ok(omittedTopicsShifts.some(function (s) { return s.topic === "NVDA" }))
		assert.ok(!omittedTopicsShifts.some(function (s) { return s.topic === `${other.id}/SECRET_ALPHA` }), "Omitting topics returns accessible shifts without leaking private topics")
		const { formatShift } = await import("../api/shifts.js")
		const legacySynthRollup = formatShift({
			id: 9991,
			event: "synthesized",
			article_id: null,
			topic_id: "SEMI_COMP",
			owner_id: "",
			old_score: 0.1,
			new_score: 0.25,
			score_delta: 0.15,
			confidence: 0.85,
			reason: "Legacy synthesized rollup",
			created_at: bulkNow + 950
		}, false)
		assert.ok(legacySynthRollup)
		assert.equal(legacySynthRollup.type, "rollup", "Legacy synthesized rollup with article_id=null must format as type: 'rollup'")
		const zeroDeltaLeaf = formatShift({
			id: 9992,
			event: "analyzed",
			article_id: "art_sse_1",
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.2,
			new_score: 0.2,
			score_delta: 0,
			confidence: 0.7,
			reason: "Matched with neutral 0.0000 score_delta",
			created_at: bulkNow + 960
		}, { includeArticle: true })
		assert.equal(zeroDeltaLeaf, null, "Zero-delta leaf matches must return null from formatShift even when includeArticle=true")
		const lateLeafShift = formatShift({
			id: 9993,
			event: "analyzed",
			article_id: "art_sse_1",
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.4,
			new_score: 0.45,
			score_delta: 0.05,
			confidence: 0.8,
			metadata_json: { age_factor: 0.5, burst_factor: 0.8 },
			created_at: bulkNow + 970
		})
		assert.equal(lateLeafShift.age_factor, 0.5, "formatShift must surface out-of-order age_factor")
		assert.equal(lateLeafShift.burst_factor, 0.8)
	})
})

test("HTTP Article Search (GET /api/articles), OpenAPI spec, boundary validation & topic ACLs", async function (t) {
	const testDb = createDb(":memory:")
	const server = createServer({
		db: testDb,
		appName: "Topical",
		appUrl: "http://127.0.0.1:9199",
		port: 0,
		host: "127.0.0.1"
	})
	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`
	t.after(async function () {
		await server.close()
		testDb.close()
	})
	const alice = testDb.users.create({ id: "art_alice", email: "alice@art.test", capabilities: ["paid"] })
	const bob = testDb.users.create({ id: "art_bob", email: "bob@art.test" })
	const admin = testDb.users.create({ id: "art_admin", email: "admin@art.test", capabilities: ["admin", "paid"] })
	const aliceToken = testDb.sessions.create(alice.id, { type: "bearer" }).token
	const bobToken = testDb.sessions.create(bob.id, { type: "bearer" }).token
	const adminToken = testDb.sessions.create(admin.id, { type: "bearer" }).token
	testDb.topics.upsert({ id: "ALICE_PRIVATE", owner_id: alice.id, name: "Alice Private", is_public: 0 })
	testDb.topics.upsert({ id: "ALICE_PUBLIC", owner_id: alice.id, name: "Alice Public", is_public: 1 })
	const baseTs = 1700000000000
	testDb.articles.insert({
		id: "http_art_1",
		title: "TSMC Arizona Fab Reaches Volume Production",
		content: "Advanced 4nm wafer manufacturing ramps ahead of schedule.",
		source: "Reuters",
		author: "Staff Writer",
		published_at: baseTs + 1000
	})
	testDb.articles.insert({
		id: "http_art_2",
		title: "Biotech COVID-19 Antiviral Trial Results",
		content: "Phase 3 endpoint met with strong safety profile; protocol node:sqlite telemetry.",
		source: "SEC EDGAR",
		published_at: baseTs + 2000
	})
	testDb.articles.insert({
		id: "http_art_3",
		title: "TSMC Packaging Expansion in Kyushu",
		content: "CoWoS capacity doubles for AI accelerators.",
		source: "Nikkei",
		published_at: baseTs + 3000
	})
	testDb.logs.insert({ event: "analyzed", article_id: "http_art_1", topic_id: "ALICE_PRIVATE", owner_id: alice.id, score_delta: 0.2, created_at: baseTs + 1500 })
	testDb.logs.insert({ event: "analyzed", article_id: "http_art_3", topic_id: "ALICE_PUBLIC", owner_id: alice.id, score_delta: 0.3, created_at: baseTs + 3500 })
	await t.test("Unauthenticated GET /api/articles returns 401 and OpenAPI documents search params", async function () {
		const unauth = await fetch(`${baseUrl}/api/articles?q=TSMC`)
		assert.equal(unauth.status, 401)
		const specRes = await fetch(`${baseUrl}/api/openapi.json`)
		assert.equal(specRes.status, 200)
		const spec = await specRes.json()
		const paramNames = spec.paths["/api/articles"].get.parameters.map(function (p) { return p.name })
		for (const expected of ["q", "topics", "source", "since", "until", "sort", "fields", "limit", "offset"]) {
			assert.ok(paramNames.includes(expected), `OpenAPI /api/articles must document ${expected}`)
		}
		assert.ok(!paramNames.includes("include"), "OpenAPI /api/articles must not expose internal include=raw")
	})
	await t.test("Authenticated users can search shared articles corpus with filters, pagination, and safe boundary handling", async function () {
		const res = await fetch(`${baseUrl}/api/articles?q=TSMC&source=reuters&since=${baseTs}&until=${baseTs + 2500}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(res.status, 200)
		const hits = await res.json()
		assert.equal(hits.length, 1)
		assert.equal(hits[0].id, "http_art_1")
		assert.equal(hits[0].content, "Advanced 4nm wafer manufacturing ramps ahead of schedule.")
		assert.equal(hits[0].raw, undefined, "REST response must never leak internal raw blob")
		assert.equal(hits[0].url_hash, undefined)
		assert.equal(hits[0].fingerprint, undefined)
		assert.equal(hits[0].seq, undefined)
		const recentSparseRes = await fetch(`${baseUrl}/api/articles?q=TSMC&sort=recent&fields=id,title,published_at&since=${encodeURIComponent(new Date(baseTs).toISOString())}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(recentSparseRes.status, 200)
		const recentSparseHits = await recentSparseRes.json()
		assert.equal(recentSparseHits.length, 2)
		assert.equal(recentSparseHits[0].id, "http_art_3", "sort=recent must return newest TSMC article first")
		assert.deepEqual(Object.keys(recentSparseHits[0]).sort(), ["id", "published_at", "title"], "fields=id,title,published_at must omit content and other unselected fields")
		const recentDurRes = await fetch(`${baseUrl}/api/articles?q=TSMC&since=24h`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(recentDurRes.status, 200)
		assert.equal((await recentDurRes.json()).length, 0)
		const badSortRes = await fetch(`${baseUrl}/api/articles?sort=bogus`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(badSortRes.status, 400)
		const badIncludeRes = await fetch(`${baseUrl}/api/articles?include=raw`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(badIncludeRes.status, 400, "include=raw on /api/articles must be rejected with 400")
		const pagedRes = await fetch(`${baseUrl}/api/articles?q=TSMC&limit=1&offset=1`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(pagedRes.status, 200)
		const paged = await pagedRes.json()
		assert.equal(paged.length, 1)
		for (const tricky of ["COVID-19", "node:sqlite", "\"unclosed", "TSMC\"Kyushu", "TSMC\u0000", "---", "   "]) {
			const trickyRes = await fetch(`${baseUrl}/api/articles?q=${encodeURIComponent(tricky)}`, {
				headers: { authorization: `Bearer ${bobToken}` }
			})
			assert.equal(trickyRes.status, 200, `Query ${tricky} must not error`)
			const body = await trickyRes.json()
			assert.ok(Array.isArray(body))
		}
		const limitZeroRes = await fetch(`${baseUrl}/api/articles?limit=0`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(limitZeroRes.status, 200)
		assert.equal((await limitZeroRes.json()).length, 1, "limit=0 must clamp to 1")
		const wsParamsRes = await fetch(`${baseUrl}/api/articles?limit=${encodeURIComponent("   ")}&since=${encodeURIComponent("  ")}&until=${encodeURIComponent("  ")}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(wsParamsRes.status, 200)
		assert.equal((await wsParamsRes.json()).length, 3, "Whitespace limit/since/until must be treated as omitted")
		const badSince = await fetch(`${baseUrl}/api/articles?since=not-a-timestamp`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(badSince.status, 400)
		const badLimit = await fetch(`${baseUrl}/api/articles?limit=abc`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(badLimit.status, 400)
		const floatLimit = await fetch(`${baseUrl}/api/articles?limit=1.5`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(floatLimit.status, 400)
		const boolRes = await fetch(`${baseUrl}/api/articles?since=true`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(boolRes.status, 400)
		const unsafeOffsetRes = await fetch(`${baseUrl}/api/articles?offset=1e20`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(unsafeOffsetRes.status, 400)
		const unsafeLimitRes = await fetch(`${baseUrl}/api/articles?limit=1e30`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(unsafeLimitRes.status, 400)
		for (const invalidTopic of ["~", "~/"]) {
			const badTopicRes = await fetch(`${baseUrl}/api/articles?topics=${encodeURIComponent(invalidTopic)}`, {
				headers: { authorization: `Bearer ${bobToken}` }
			})
			assert.equal(badTopicRes.status, 400, `Invalid topic '${invalidTopic}' must return 400, not 500`)
		}
	})
	await t.test("Topic filter enforces visibility ACLs (403 for private foreign topic, 200 for owner/public/admin)", async function () {
		const bobPrivate = await fetch(`${baseUrl}/api/articles?q=TSMC&topics=${encodeURIComponent(`${alice.username}/ALICE_PRIVATE`)}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(bobPrivate.status, 403)
		const aliceOwn = await fetch(`${baseUrl}/api/articles?q=TSMC&topics=${encodeURIComponent("~/ALICE_PRIVATE")}`, {
			headers: { authorization: `Bearer ${aliceToken}` }
		})
		assert.equal(aliceOwn.status, 200)
		const aliceOwnData = await aliceOwn.json()
		assert.equal(aliceOwnData.length, 1)
		assert.equal(aliceOwnData[0].id, "http_art_1")
		const bobPublic = await fetch(`${baseUrl}/api/articles?q=TSMC&topics=${encodeURIComponent(`${alice.username}/ALICE_PUBLIC`)}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(bobPublic.status, 200)
		const bobPublicData = await bobPublic.json()
		assert.equal(bobPublicData.length, 1)
		assert.equal(bobPublicData[0].id, "http_art_3")
		const adminPrivate = await fetch(`${baseUrl}/api/articles?q=TSMC&topics=${encodeURIComponent(`${alice.username}/ALICE_PRIVATE`)}`, {
			headers: { authorization: `Bearer ${adminToken}` }
		})
		assert.equal(adminPrivate.status, 200)
		assert.equal((await adminPrivate.json()).length, 1)
		const multiTopicsRes = await fetch(`${baseUrl}/api/articles?topics=${encodeURIComponent(`~/ALICE_PRIVATE,${alice.username}/ALICE_PUBLIC`)}`, {
			headers: { authorization: `Bearer ${aliceToken}` }
		})
		assert.equal(multiTopicsRes.status, 200)
		assert.equal((await multiTopicsRes.json()).length, 2, "GET /api/articles?topics=A,B must support multi-topic filtering")
	})
})

test("Canonical topic.state, decay-accurate ?since= deltas, topic list filters/sorting, and Migration 035 reason cleanup", async function (t) {
	const db = createDb(":memory:")
	const server = createServer({
		db,
		engine: null,
		appName: "Brief Test",
		host: "127.0.0.1",
		port: 0
	})
	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`
	t.after(async function () {
		await server.close()
		db.close()
	})
	const user = db.users.create({ email: "brief@example.com", username: "briefuser", capabilities: ["paid"] })
	const token = db.sessions.create(user.id, { type: "bearer", name: "brief-cli", client_id: "api", ttlDays: null }).token
	const now = Date.now()
	const hourMs = 3600000
	db.topics.upsert({
		id: "HC_THEME",
		owner_id: user.id,
		name: "Healthcare Theme",
		extends: "theme",
		is_public: 0,
		score: "+1 positive -1 negative"
	})
	db.topics.upsert({
		id: "ACME_EQ",
		owner_id: user.id,
		name: "Acme Equity",
		extends: "equity",
		is_public: 0,
		meta: { tickers: ["ACME"] },
		score: "+1 beat -1 miss"
	})
	db.topics.upsert({
		id: "RISK_GAUGE",
		owner_id: user.id,
		name: "Risk Gauge",
		extends: "theme",
		is_public: 0,
		score: "+1 elevated risk -1 calm"
	})
	db.topics.upsert({
		id: "MACRO_INDEX",
		owner_id: user.id,
		name: "Macro Index Composite",
		is_public: 0,
		dependencies: { "~/ACME_EQ": 0.6, "~/RISK_GAUGE": -0.4 },
		synthesize: "Synthesize macro index."
	})
	const dayMs = 86400000
	db.articles.insert({ id: "art_hc_old", title: "Major drug approval", source: "wire", published_at: now - 16 * dayMs })
	db.articles.insert({ id: "art_hc_morning", title: "Minor clinic opening", source: "wire", published_at: now - 1 * hourMs })
	db.articles.insert({ id: "art_acme_old", title: "Acme steady quarter", source: "wire", published_at: now - 20 * hourMs })
	db.articles.insert({ id: "art_acme_new", title: "Acme raises guidance", source: "wire", published_at: now - 2 * hourMs })
	db.articles.insert({ id: "art_risk_new", title: "Credit spreads widen", source: "wire", published_at: now - 2 * hourMs })
	db.logs.insert({
		event: "analyzed",
		article_id: "art_hc_old",
		topic_id: "HC_THEME",
		owner_id: user.id,
		old_score: 0.0,
		new_score: 0.80,
		score_delta: 0.80,
		confidence: 0.95,
		reason: "Positive catalyst for Healthcare Theme: Major drug approval",
		created_at: now - 16 * dayMs
	})
	// Simulate 16 days of time-decay (14d half-life -> 0.80 decays to ~0.3622), then a tiny +0.02 shift 1h ago -> ~0.3822
	const cutoffEpoch = now - 15 * dayMs
	const hcAtCutoff = db.topicState.getStateAt("HC_THEME", user.id, cutoffEpoch)
	const hcAtMorning = db.topicState.getStateAt("HC_THEME", user.id, now - 1 * hourMs)
	const hcPostMorningScore = Number((hcAtMorning.score + 0.02).toFixed(4))
	db.logs.insert({
		event: "analyzed",
		article_id: "art_hc_morning",
		topic_id: "HC_THEME",
		owner_id: user.id,
		old_score: hcAtMorning.score,
		new_score: hcPostMorningScore,
		score_delta: 0.02,
		confidence: 0.85,
		reason: null,
		created_at: now - 1 * hourMs
	})
	db.topicState.upsert({
		topic_id: "HC_THEME",
		owner_id: user.id,
		score: hcPostMorningScore,
		confidence: 0.85,
		score_at_last_synthesis: hcPostMorningScore,
		synthesized_at: now - 3 * hourMs,
		score_at_last_shift: hcPostMorningScore,
		thesis: "Healthcare momentum moderating from yesterday's peak.",
		top_drivers: ["FDA approval tailwinds fading"],
		last_article_id: "art_hc_morning",
		last_routed_seq: 42,
		updated_at: now - 1 * hourMs
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_acme_old",
		topic_id: "ACME_EQ",
		owner_id: user.id,
		old_score: 0.0,
		new_score: 0.20,
		score_delta: 0.20,
		confidence: 0.80,
		reason: null,
		created_at: now - 20 * hourMs
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_acme_new",
		topic_id: "ACME_EQ",
		owner_id: user.id,
		old_score: 0.12,
		new_score: 0.65,
		score_delta: 0.53,
		confidence: 0.92,
		reason: null,
		created_at: now - 2 * hourMs
	})
	db.topicState.upsert({
		topic_id: "ACME_EQ",
		owner_id: user.id,
		score: 0.65,
		confidence: 0.92,
		synthesized_at: now - 2 * hourMs,
		thesis: "Acme raised full-year guidance.",
		top_drivers: ["Full-year revenue guidance hike"],
		last_article_id: "art_acme_new",
		last_routed_seq: 99,
		updated_at: now - 2 * hourMs
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_risk_new",
		topic_id: "RISK_GAUGE",
		owner_id: user.id,
		old_score: 0.0,
		new_score: 0.50,
		score_delta: 0.50,
		confidence: 0.88,
		reason: null,
		created_at: now - 2 * hourMs
	})
	db.topicState.upsert({
		topic_id: "RISK_GAUGE",
		owner_id: user.id,
		score: 0.50,
		confidence: 0.88,
		thesis: "Credit spreads widened.",
		top_drivers: ["IG spread widening"],
		last_article_id: "art_risk_new",
		updated_at: now - 2 * hourMs
	})
	db.topicState.upsert({
		topic_id: "MACRO_INDEX",
		owner_id: user.id,
		score: 0.19,
		confidence: 0.90,
		synthesized_at: now - 2 * hourMs,
		thesis: "Acme strength partially offset by wider spreads.",
		top_drivers: ["Acme guidance expansion", "Credit spread headwind"],
		factor_attribution: {
			[`${user.id}/ACME_EQ`]: { raw_weight: 0.6, norm_weight: 0.6, score: 0.65, confidence: 0.92, contribution: 0.39, evaluated: true, thesis: "Bloated constituent thesis that must be stripped" },
			[`${user.id}/RISK_GAUGE`]: { raw_weight: -0.4, norm_weight: -0.4, score: 0.50, confidence: 0.88, contribution: -0.20, evaluated: true, thesis: "Another bloated constituent thesis" }
		},
		last_routed_seq: 105,
		updated_at: now - 2 * hourMs
	})
	await t.test("strips internal topic_state columns and constituent factor_attribution.thesis on GET /api/topics and /api/topics/:topic", async function () {
		const singleRes = await fetch(`${baseUrl}/api/topics/~/MACRO_INDEX?include=state`, {
			headers: { authorization: `Bearer ${token}` }
		})
		assert.equal(singleRes.status, 200)
		const macro = await singleRes.json()
		assert.ok(macro.state)
		assert.equal(macro.state.topic_id, undefined)
		assert.equal(macro.state.owner_id, undefined)
		assert.equal(macro.state.last_routed_seq, undefined)
		assert.equal(macro.state.score_at_last_synthesis, undefined)
		assert.equal(macro.state.score_at_last_shift, undefined)
		assert.equal(macro.state.synthesized_at, now - 2 * hourMs)
		assert.ok(typeof macro.state.gross_score === "number")
		assert.ok(typeof macro.state.conflict === "number")
		assert.ok(typeof macro.state.dispersion === "number")
		const acmeAttr = macro.state.factor_attribution[`${user.id}/ACME_EQ`]
		assert.ok(acmeAttr, "factor_attribution must be keyed by canonical qualified owner_id/topic_id")
		assert.equal(macro.state.factor_attribution["~/ACME_EQ"], undefined, "Shorthand ~/ key must never leak into factor_attribution")
		assert.equal(acmeAttr.thesis, undefined, "Constituent thesis must never be duplicated inside factor_attribution")
		assert.equal(acmeAttr.raw_weight, undefined, "Internal raw_weight must be omitted in canonical factor_attribution")
		assert.equal(typeof acmeAttr.contribution, "number")
		const listWithStateRes = await fetch(`${baseUrl}/api/topics?include=state`, {
			headers: { authorization: `Bearer ${token}` }
		})
		const listWithState = await listWithStateRes.json()
		const macroInList = listWithState.find(function (x) { return x.id === "MACRO_INDEX" })
		assert.ok(macroInList && macroInList.state)
		assert.equal(macroInList.state.last_routed_seq, undefined)
		const leafRes = await fetch(`${baseUrl}/api/topics/~/HC_THEME?include=state`, {
			headers: { authorization: `Bearer ${token}` }
		})
		const leaf = await leafRes.json()
		assert.equal(leaf.state.last_routed_seq, undefined)
		assert.equal(leaf.state.factor_attribution, undefined, "Leaf topic.state omits composite-only factor_attribution")
		assert.equal(leaf.state.gross_score, undefined, "Leaf topic.state omits composite-only gross_score")
		assert.equal(leaf.state.old_score, undefined, "old_score omitted when since is not passed")
		assert.equal(leaf.state.score_delta, undefined, "score_delta omitted when since is not passed")
	})
	await t.test("computes decay-accurate old_score and negative score_delta via ?include=state&since= even when discrete shifts were positive", async function () {
		const hcRes = await fetch(`${baseUrl}/api/topics/~/HC_THEME?include=state&since=${cutoffEpoch}`, {
			headers: { authorization: `Bearer ${token}` }
		})
		assert.equal(hcRes.status, 200)
		const hc = await hcRes.json()
		assert.equal(hc.state.old_score, hcAtCutoff.score)
		assert.ok(hc.state.old_score > 0.70, `Expected decayed score 1d after +0.80 peak to remain >0.70, got ${hc.state.old_score}`)
		assert.ok(hc.state.score < 0.45, `Expected current score after 16d decay + +0.02 tick to be <0.45, got ${hc.state.score}`)
		assert.ok(hc.state.score_delta < -0.30, `Net 15d score_delta must be negative (${hc.state.score_delta}) despite only having a +0.02 discrete shift in the window!`)
		assert.equal(hc.state.score_delta, Math.round((hc.state.score - hc.state.old_score) * 10000) / 10000)
		const compCutoff = now - 16 * hourMs
		const compRes = await fetch(`${baseUrl}/api/topics/~/MACRO_INDEX?include=state&since=${compCutoff}`, {
			headers: { authorization: `Bearer ${token}` }
		})
		assert.equal(compRes.status, 200)
		const comp = await compRes.json()
		assert.ok(typeof comp.state.old_score === "number" && comp.state.old_score > 0, "Composite old_score rolls up decayed historical constituent scores")
		assert.equal(comp.state.score_delta, Math.round((comp.state.score - comp.state.old_score) * 10000) / 10000)
	})
	await t.test("supports extends, min_delta, min_confidence, sort, order (asc|desc|abs), fields, limit, offset, and fails loud (400) on invalid combinations", async function () {
		db.topics.upsert({
			id: "BEAR_EQ",
			owner_id: user.id,
			name: "Bearish Corp",
			extends: "equity",
			meta: { tickers: ["BEAR"] },
			is_public: 0
		})
		db.topicState.upsert({
			topic_id: "BEAR_EQ",
			owner_id: user.id,
			score: -0.78,
			confidence: 0.91,
			thesis: "Severe guidance cut.",
			top_drivers: ["Guidance cut"],
			updated_at: now - 1 * hourMs
		})
		const sortedRes = await fetch(`${baseUrl}/api/topics?include=state&since=${cutoffEpoch}&extends=equity,theme&min_delta=0.10&min_confidence=0.80&sort=delta&fields=id,extends,state.score,state.old_score,state.score_delta`, {
			headers: { authorization: `Bearer ${token}` }
		})
		assert.equal(sortedRes.status, 200)
		const sorted = await sortedRes.json()
		const ownIds = sorted.map(function (x) { return x.id })
		assert.ok(ownIds.includes("ACME_EQ"))
		assert.ok(ownIds.includes("BEAR_EQ"))
		assert.ok(ownIds.includes("RISK_GAUGE"))
		assert.ok(ownIds.includes("HC_THEME"))
		assert.ok(!ownIds.includes("MACRO_INDEX"), "extends=equity,theme excludes composite without extends")
		for (let i = 1; i < sorted.length; i++) {
			assert.ok(Math.abs(sorted[i - 1].state.score_delta) >= Math.abs(sorted[i].state.score_delta), "sort=delta defaults to order=abs (|state.score_delta| DESC)")
		}
		assert.equal(sorted[0].state.thesis, undefined, "fields= dot-path projection strips unselected state.thesis")
		const scoreDescRes = await fetch(`${baseUrl}/api/topics?include=state&owner_id=${user.id}&is_template=false&sort=score&fields=id,state.score`, {
			headers: { authorization: `Bearer ${token}` }
		})
		assert.equal(scoreDescRes.status, 200)
		const scoreDesc = await scoreDescRes.json()
		assert.equal(scoreDesc[0].id, "ACME_EQ", "sort=score defaults to signed DESC (top bull first)")
		assert.equal(scoreDesc[scoreDesc.length - 1].id, "BEAR_EQ", "sort=score defaults to signed DESC (top bear last)")
		for (let i = 1; i < scoreDesc.length; i++) {
			assert.ok(scoreDesc[i - 1].state.score >= scoreDesc[i].state.score)
		}
		const scoreAscRes = await fetch(`${baseUrl}/api/topics?include=state&owner_id=${user.id}&is_template=false&sort=score&order=asc&fields=id,state.score`, {
			headers: { authorization: `Bearer ${token}` }
		})
		const scoreAsc = await scoreAscRes.json()
		assert.equal(scoreAsc[0].id, "BEAR_EQ", "sort=score&order=asc puts top bear (-0.78) first")
		const scoreAbsRes = await fetch(`${baseUrl}/api/topics?include=state&owner_id=${user.id}&is_template=false&sort=score&order=abs&fields=id,state.score`, {
			headers: { authorization: `Bearer ${token}` }
		})
		const scoreAbs = await scoreAbsRes.json()
		assert.equal(scoreAbs[0].id, "BEAR_EQ", "sort=score&order=abs puts largest |score| (-0.78 vs +0.65) first")
		assert.equal(scoreAbs[1].id, "ACME_EQ")
		const deltaAscRes = await fetch(`${baseUrl}/api/topics?include=state&since=${cutoffEpoch}&owner_id=${user.id}&is_template=false&sort=delta&order=asc&fields=id,state.score_delta`, {
			headers: { authorization: `Bearer ${token}` }
		})
		const deltaAsc = await deltaAscRes.json()
		for (let i = 1; i < deltaAsc.length; i++) {
			assert.ok(deltaAsc[i - 1].state.score_delta <= deltaAsc[i].state.score_delta, "sort=delta&order=asc sorts biggest negative movers first")
		}
		const pagedRes = await fetch(`${baseUrl}/api/topics?extends=theme&is_template=false&limit=1&offset=1`, {
			headers: { authorization: `Bearer ${token}` }
		})
		assert.equal(pagedRes.status, 200)
		assert.equal((await pagedRes.json()).length, 1)
		for (const badQuery of [
			"since=16h",
			"include=state&min_delta=0.1",
			"min_confidence=0.5",
			"sort=score",
			"include=state&sort=delta",
			"sort=bogus",
			"include=state&sort=score&order=bogus",
			"sort=id&order=abs",
			"include=state&sort=confidence&order=abs",
			"offset=-1",
			"extends=,,,"
		]) {
			const badRes = await fetch(`${baseUrl}/api/topics?${badQuery}`, {
				headers: { authorization: `Bearer ${token}` }
			})
			assert.equal(badRes.status, 400, `Expected 400 for /api/topics?${badQuery}, got ${badRes.status}`)
		}
		const badSingleSince = await fetch(`${baseUrl}/api/topics/~/HC_THEME?since=16h`, {
			headers: { authorization: `Bearer ${token}` }
		})
		assert.equal(badSingleSince.status, 400, "since without include=state on /api/topics/:topic must return 400")
	})
	await t.test("Migration 035 cleans historical synthetic Jev template reasons and Rollup strings while preserving genuine Stage-2 reasons", async function () {
		const realLogId = Number(db.logs.insert({
			event: "analyzed",
			article_id: "art_acme_new",
			topic_id: "RISK_GAUGE",
			owner_id: user.id,
			old_score: 0.0,
			new_score: 0.1,
			score_delta: 0.1,
			confidence: 0.9,
			reason: "Management raised FY27 gross margin target by 150bps.",
			created_at: now
		}))
		const rollupLogId = Number(db.logs.insert({
			event: "analyzed",
			article_id: null,
			topic_id: "MACRO_INDEX",
			owner_id: user.id,
			old_score: 0.0,
			new_score: 0.19,
			score_delta: 0.19,
			confidence: 0.9,
			reason: "Rollup",
			created_at: now
		}))
		const legacyRollupId = Number(db.logs.insert({
			event: "analyzed",
			article_id: null,
			topic_id: "MACRO_INDEX",
			owner_id: user.id,
			old_score: 0.0,
			new_score: 0.12,
			score_delta: 0.12,
			confidence: 0.9,
			reason: "Composite score moved to +0.12 on \"Acme Q3\"",
			created_at: now - 1000
		}))
		const m035 = await import("../db/migrations/035_clean_synthetic_log_reasons.js")
		m035.up({ sqlite: db.sqlite })
		const hcShiftRes = await fetch(`${baseUrl}/api/shifts?topics=${encodeURIComponent("~/HC_THEME")}`, {
			headers: { authorization: `Bearer ${token}` }
		})
		const hcShifts = await hcShiftRes.json()
		for (const s of hcShifts) {
			assert.equal(s.reason, undefined, "Cleaned Jev template reason must be omitted on /api/shifts")
		}
		const realRow = db.sqlite.prepare("SELECT reason FROM logs WHERE id = ?").get(realLogId)
		assert.equal(realRow.reason, "Management raised FY27 gross margin target by 150bps.", "Genuine Stage-2 reason must be preserved")
		const rollupRow = db.sqlite.prepare("SELECT reason FROM logs WHERE id = ?").get(rollupLogId)
		assert.equal(rollupRow.reason, null, "Historical 'Rollup' reason must be cleaned to NULL")
		const legacyRollupRow = db.sqlite.prepare("SELECT reason FROM logs WHERE id = ?").get(legacyRollupId)
		assert.equal(legacyRollupRow.reason, null, "Pre-Nov-4 composite rollup template reason must be cleaned to NULL")
		const storedMacroState = JSON.parse(db.sqlite.prepare("SELECT factor_attribution FROM topic_state WHERE owner_id = ? AND topic_id = 'MACRO_INDEX'").get(user.id).factor_attribution)
		assert.equal(storedMacroState[`${user.id}/ACME_EQ`].thesis, undefined, "Migration 035 strips factor_attribution.*.thesis from topic_state storage")
		assert.equal(storedMacroState[`${user.id}/ACME_EQ`].raw_weight, undefined, "Migration 035 strips factor_attribution.*.raw_weight from topic_state storage")
	})
})



