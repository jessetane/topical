import test from "node:test"
import assert from "node:assert/strict"
import { startTestServer } from "./helpers.js"

test("HTTP Topics CRUD, Tenant Isolation & State API", async function (t) {
	const { db: testDb, baseUrl } = await startTestServer(t, {
		appName: "Test App",
		appUrl: "http://127.0.0.1:8999",
		port: 8999
	})
	const analyst = testDb.users.create({ email: "analyst@example.com", username: "senior_analyst" })
	const authToken = testDb.sessions.create(analyst.id, { type: "bearer" }).token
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
			body: JSON.stringify({ id: "alice/STOLEN_TOPIC" })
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
})

test("Canonical topic.state, decay-accurate ?since= deltas, and topic list filters/sorting", async function (t) {
	const { db, baseUrl } = await startTestServer(t, {
		engine: null,
		appName: "Brief Test"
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
})

test("Topics API create/update/remove invalidate engine subscriptions", async function () {
	const { createDb } = await import("../db/index.js")
	const { Engine } = await import("../index.js")
	const topicsApi = await import("../api/topics.js")
	const db = createDb(":memory:")
	const user = db.users.create({ email: "owner@example.com", capabilities: ["paid"] })
	const engine = new Engine({ db })
	let invalidations = 0
	const origInvalidate = engine.invalidateSubscriptions.bind(engine)
	engine.invalidateSubscriptions = function () {
		invalidations++
		return origInvalidate()
	}
	await topicsApi.create({
		db,
		engine,
		actor: user,
		data: { id: "CITY_TRANSIT", name: "City Transit", sources: ["https://transit.example.org/rss"] }
	})
	assert.equal(invalidations, 1, "topics.create must call engine.invalidateSubscriptions()")
	await topicsApi.update({
		db,
		engine,
		actor: user,
		topic: "~/CITY_TRANSIT",
		data: { sources: ["https://rail.example.org/rss"] }
	})
	assert.equal(invalidations, 2, "topics.update must call engine.invalidateSubscriptions()")
	await topicsApi.remove({
		db,
		engine,
		actor: user,
		topic: "~/CITY_TRANSIT"
	})
	assert.equal(invalidations, 3, "topics.remove must call engine.invalidateSubscriptions()")
	engine.stop()
})



