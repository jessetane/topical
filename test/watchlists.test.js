import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { createNotifier } from "../notify.js"
import { createHttpHandler } from "../http.js"
import { validateAndQualifyWatchlistTopics } from "../resolver.js"

test("Watchlists Database, HTTP & Isolation Suite", async function (t) {
	const db = createDb(":memory:")
	t.after(function () {
		db.close()
	})
	const user = db.users.findOrCreateByEmail("analyst@example.com")
	await t.test("Watchlist CRUD and topic normalization", function () {
		const list = db.watchlists.create({
			user_id: user.id,
			name: "Core Tech & Macro",
			topics: ["SPX", "ACI", { topic: "NVDA", triggers: { min_delta: 0.20 } }],
			destinations: {
				emails: ["analyst@example.com"]
			},
			triggers: {
				min_delta: 0.05
			},
			delivery: {
				cadence: "realtime",
				debounce_ms: 10
			}
		})
		assert.ok(list.id)
		assert.equal(list.name, "Core Tech & Macro")
		assert.equal(list.topics.length, 3)
		assert.equal(list.triggers.min_delta, 0.05)
		// Verify listForUser
		const userLists = db.watchlists.listForUser(user.id)
		assert.equal(userLists.length, 1)
		assert.equal(userLists[0].id, list.id)
		// Verify listActive normalization
		const active = db.watchlists.listActive()
		assert.equal(active.length, 1)
		const normTopics = active[0].normalized_topics
		assert.equal(normTopics.length, 3)
		const spxNorm = normTopics.find(function(t) { return t.id === "SPX" })
		assert.ok(spxNorm)
		assert.equal(spxNorm.triggers.min_delta, 0.05) // Inherited list default
		const nvdaNorm = normTopics.find(function(t) { return t.id === "NVDA" })
		assert.ok(nvdaNorm)
		assert.equal(nvdaNorm.triggers.min_delta, 0.20) // Topic override
		// Update watchlist
		const updated = db.watchlists.update(list.id, {
			name: "Updated Core Tech",
			topics: ["SPX", "monetary_policy"],
			triggers: {
				min_delta: 0.10
			}
		})
		assert.equal(updated.name, "Updated Core Tech")
		assert.equal(updated.triggers.min_delta, 0.10)
		assert.equal(updated.topics.length, 2)
	})
	await t.test("HTTP Watchlists Endpoints (GET, POST, PUT, DELETE)", async function () {
		const session = db.sessions.create(user.id, { type: "bearer" })
		const authToken = session.token
		const handler = createHttpHandler({ db: db })
		async function makeReq(method, path, body = null, token = authToken) {
			return new Promise(function(resolve) {
				const req = {
					method: method,
					url: path,
					headers: {
						"authorization": `Bearer ${token}`,
						"content-type": "application/json",
						"accept": "application/json"
					},
					on: function(event, cb) {
						if (event === "data" && body) cb(Buffer.from(JSON.stringify(body)))
						if (event === "end") cb()
					}
				}
				const headers = {}
				let resBody = ""
				const res = {
					statusCode: 200,
					setHeader: function(k, v) { headers[k] = v },
					end: function(data) {
						if (data) resBody += data
						resolve({
							status: res.statusCode,
							json: function() { return JSON.parse(resBody) }
						})
					}
				}
				handler(req, res)
			})
		}
		// 1. Unentitled user attempts POST /api/watchlists -> 403 Forbidden
		const forbiddenRes = await makeReq("POST", "/api/watchlists", {
			name: "Tech Giants",
			topics: ["NVDA", "MSFT"]
		})
		assert.equal(forbiddenRes.status, 403)
		assert.equal(forbiddenRes.json().code, "FORBIDDEN")
		// 2. Grant 'paid' capability to user -> write access enabled
		db.users.grantCapability(user.id, "paid")
		// 3. Paid user can create their own watchlist -> 201 Created
		const createRes = await makeReq("POST", "/api/watchlists", {
			name: "Tech Giants",
			topics: ["NVDA", "MSFT", { topic: "AAPL", triggers: { min_delta: 0.12 } }],
			triggers: { min_delta: 0.08 }
		})
		assert.equal(createRes.status, 201)
		const createdData = createRes.json()
		assert.equal(createdData.name, "Tech Giants")
		assert.equal(createdData.user_id, user.id)
		const listId = createdData.id
		// 4. Another user cannot access or modify user's watchlist
		const otherUser = db.users.findOrCreateByEmail("other@example.com")
		const otherSession = db.sessions.create(otherUser.id, { type: "bearer" })
		db.users.grantCapability(otherUser.id, "paid")
		const otherGet = await makeReq("GET", `/api/watchlists/${listId}`, null, otherSession.token)
		assert.equal(otherGet.status, 404)
		const otherPatch = await makeReq("PATCH", `/api/watchlists/${listId}`, { name: "Hacked Name" }, otherSession.token)
		assert.equal(otherPatch.status, 404)
		// 5. GET /api/watchlists (lean, omits internal topic_state)
		const listRes = await makeReq("GET", "/api/watchlists")
		assert.equal(listRes.status, 200)
		const listData = listRes.json()
		const found = listData.find(function(l) { return l.id === listId })
		assert.ok(found)
		assert.equal(found.topics.length, 3)
		assert.equal(found.topic_state, undefined, "API watchlist must omit internal topic_state baseline map")
		assert.equal(found.topics[0].state, undefined, "API watchlist topics omit unrequested state joins")
		// 6. PUT /api/watchlists/:id
		const updateRes = await makeReq("PUT", `/api/watchlists/${listId}`, {
			name: "Tech Giants & Chips",
			destinations: {
				emails: ["analyst@example.com"],
				webhooks: ["https://example.com/webhook"]
			},
			triggers: { min_delta: 0.15 }
		})
		assert.equal(updateRes.status, 200)
		const updatedData = updateRes.json()
		assert.equal(updatedData.name, "Tech Giants & Chips")
		assert.deepEqual(updatedData.destinations.webhooks, ["https://example.com/webhook"])
		assert.equal(updatedData.triggers.min_delta, 0.15)
		// 7. DELETE /api/watchlists/:id
		const deleteRes = await makeReq("DELETE", `/api/watchlists/${listId}`)
		assert.equal(deleteRes.status, 200)
		assert.equal(deleteRes.json().ok, true)
	})
	await t.test("Engine dynamically updates and recomputes watched topics when watchlists change", async function () {
		const { Engine } = await import("../index.js")
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("analyst@example.com")
		const engine = new Engine({
			topics: ["SPX"],
			db: testDb
		})
		engine.loadActiveWatchlistTopics()
		assert.ok(engine.watchedTopics.has("SPX"))
		assert.equal(engine.watchedTopics.size, 1)
		const list = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Growth",
			topics: ["NVDA", "AAPL"],
			destinations: { emails: ["analyst@example.com"] }
		})
		await engine.reloadWatchlists()
		assert.ok(engine.watchedTopics.has("SPX"))
		assert.ok(engine.watchedTopics.has("NVDA"))
		assert.ok(engine.watchedTopics.has("AAPL"))
		assert.equal(engine.watchedTopics.size, 3)
		testDb.watchlists.update(list.id, { topics: ["AAPL"] })
		await engine.reloadWatchlists()
		assert.ok(engine.watchedTopics.has("SPX"))
		assert.ok(engine.watchedTopics.has("AAPL"))
		assert.ok(!engine.watchedTopics.has("NVDA"))
		assert.equal(engine.watchedTopics.size, 2)
		testDb.watchlists.delete(list.id)
		await engine.getActiveLeafTopics()
		assert.ok(engine.watchedTopics.has("SPX"))
		assert.ok(!engine.watchedTopics.has("AAPL"))
		assert.equal(engine.watchedTopics.size, 1)
		engine.stop()
	})
	await t.test("Admin can create watchlist using unqualified ID for another user's private topic", async function () {
		const testDb = createDb(":memory:")
		const alex = testDb.users.findOrCreateByEmail("alex@example.com")
		const admin = testDb.users.findOrCreateByEmail("ops@example.com", { capabilities: ["admin", "paid"] })
		testDb.topics.upsert({
			id: "NYC_RE_PROJECTS",
			owner_id: alex.id,
			name: "NYC Real Estate Projects",
			is_public: 0
		})
		const topics = validateAndQualifyWatchlistTopics(["NYC_RE_PROJECTS"], admin, testDb)
		assert.deepEqual(topics, [`${alex.id}/NYC_RE_PROJECTS`])
		const regularUser = testDb.users.findOrCreateByEmail("regular@example.com", { capabilities: ["paid"] })
		assert.throws(function () {
			validateAndQualifyWatchlistTopics(["NYC_RE_PROJECTS"], regularUser, testDb)
		}, /Topic not found/)
	})
	await t.test("Watchlists support min_confidence and nullable min_delta at list and topic levels", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("signals@example.com", { capabilities: ["paid"] })
		const list = testDb.watchlists.create({
			user_id: testUser.id,
			name: "CRE Leads & Shifts",
			topics: [
				"alex/nyc_commercial_leads",
				{ topic: "SPX", triggers: { min_delta: 0.20 } },
				{ topic: "boston_leads", triggers: { min_confidence: 0.95 } }
			],
			destinations: { emails: ["signals@example.com"] },
			triggers: {
				min_confidence: 0.85,
				min_delta: null
			},
			delivery: {
				cadence: "realtime",
				debounce_ms: 5
			}
		})
		assert.equal(list.triggers.min_confidence, 0.85)
		assert.equal(list.triggers.min_delta, 0)
		const active = testDb.watchlists.listActive()
		assert.equal(active.length, 1)
		const normTopics = active[0].normalized_topics
		const alexNorm = normTopics.find(function(t) { return t.id === "nyc_commercial_leads" })
		assert.equal(alexNorm.triggers.min_confidence, 0.85)
		const spxNorm = normTopics.find(function(t) { return t.id === "SPX" })
		assert.equal(spxNorm.triggers.min_delta, 0.20)
		assert.equal(spxNorm.triggers.min_confidence, 0.85)
		const bostonNorm = normTopics.find(function(t) { return t.id === "boston_leads" })
		assert.equal(bostonNorm.triggers.min_confidence, 0.95)
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 5,
			sendMail: async function(opts) {
				dispatched.push(opts)
			}
		})
		notifier.handleEvent("analyzed", {
			topic: "alex/nyc_commercial_leads",
			match: true,
			confidence: 0.80,
			entities: []
		})
		notifier.handleEvent("analyzed", {
			topic: "alex/nyc_commercial_leads",
			match: true,
			confidence: 0.90,
			entities: []
		})
		notifier.handleEvent("analyzed", {
			topic: "boston_leads",
			match: true,
			confidence: 0.90,
			entities: []
		})
		notifier.handleEvent("analyzed", {
			topic: "boston_leads",
			match: true,
			confidence: 0.96,
			entities: []
		})
		notifier.handleEvent("analyzed", {
			topic_id: "SPX",
			owner_id: "",
			score_delta: 0.10
		})
		notifier.handleEvent("analyzed", {
			topic_id: "SPX",
			owner_id: "",
			score_delta: 0.25
		})
		await notifier.flush()
		assert.equal(dispatched.length, 3)
		assert.ok(dispatched.some(function(d) { return d.subject.includes("nyc_commercial_leads") }))
		assert.ok(dispatched.some(function(d) { return d.subject.includes("boston_leads") }))
		assert.ok(dispatched.some(function(d) { return d.subject.includes("SPX") }))
	})
	await t.test("Watchlist rejects non-realtime cadence and notifier skips non-realtime", function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("cadence@example.com")
		assert.throws(function() {
			testDb.watchlists.create({
				user_id: testUser.id,
				name: "Batch Watchlist",
				topics: ["SPX"],
				delivery: { cadence: "daily" }
			})
		}, /Only "realtime" cadence is supported/)
		testDb.close()
	})
	await t.test("Watchlist creation with no topics sends notification channel confirmation email", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("empty@example.com")
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			appName: "Test App",
			sendMail: async function(opts) {
				dispatched.push(opts)
			}
		})
		const list = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Pending Setup",
			topics: [],
			destinations: {
				emails: ["empty@example.com"]
			}
		})
		await notifier.handleWatchlistCreate(list)
		assert.equal(dispatched.length, 1)
		assert.equal(dispatched[0].to, "empty@example.com")
		assert.equal(dispatched[0].subject, "[Pending Setup] Notification Channel Configured")
		assert.ok(dispatched[0].text.includes("Test App Intelligence Alert"))
		assert.ok(dispatched[0].text.includes("Watchlist:    Pending Setup"))
		assert.ok(dispatched[0].text.includes("Status:       Notifications Active"))
		assert.ok(dispatched[0].text.includes("Your notification channel has been configured for this watchlist."))
		testDb.close()
	})
	await t.test("Watchlist creation with active topics sends welcome and initial state digest", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("digest@example.com")
		testDb.topics.upsert({
			id: "NVDA",
			owner_id: "",
			name: "NVIDIA Corp"
		})
		testDb.topicState.upsert({
			topic_id: "NVDA",
			owner_id: "",
			score: 0.45,
			confidence: 0.92,
			thesis: "Surging datacenter demand and next-gen GPU architecture cycle.",
			top_drivers: ["Data Center revenue acceleration", "Cloud hyperscaler CAPEX growth"]
		})
		testDb.topics.upsert({
			id: "AMD",
			owner_id: "",
			name: "Advanced Micro Devices"
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			appName: "Test App",
			sendMail: async function(opts) {
				dispatched.push(opts)
			}
		})
		const list = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Semiconductors",
			topics: ["NVDA", "AMD"],
			destinations: {
				emails: ["digest@example.com"]
			}
		})
		await notifier.handleWatchlistCreate(list)
		assert.equal(dispatched.length, 1)
		assert.equal(dispatched[0].to, "digest@example.com")
		assert.equal(dispatched[0].subject, "[Semiconductors] Welcome & Initial State Digest")
		assert.ok(dispatched[0].text.includes("Watchlist:    Semiconductors"))
		assert.ok(dispatched[0].text.includes("Welcome! Your notification channel has been configured"))
		assert.ok(dispatched[0].text.includes("Topic:        NVDA (NVIDIA Corp)"))
		assert.ok(dispatched[0].text.includes("Score:        +0.45"))
		assert.ok(dispatched[0].text.includes("Confidence:   92%"))
		assert.ok(dispatched[0].text.includes("Surging datacenter demand"))
		assert.ok(dispatched[0].text.includes("Data Center revenue acceleration"))
		assert.ok(dispatched[0].text.includes("Topic:        AMD (Advanced Micro Devices)"))
		assert.ok(dispatched[0].text.includes("Score:        Pending initial evaluation"))
		testDb.close()
	})
	await t.test("Watchlist destination email updates trigger onboarding digest for added email addresses", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("primary@example.com")
		testDb.topicState.upsert({
			topic_id: "NVDA",
			owner_id: "",
			score: 0.60,
			confidence: 0.90,
			thesis: "Strong AI momentum."
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			appName: "Test App",
			sendMail: async function(opts) {
				dispatched.push(opts)
			}
		})
		const list = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Core Tech",
			topics: ["NVDA"],
			destinations: {
				emails: ["primary@example.com"]
			}
		})
		const updated = testDb.watchlists.update(list.id, {
			destinations: {
				emails: ["primary@example.com", "secondary@example.com"]
			}
		})
		await notifier.handleWatchlistUpdate(list, updated)
		assert.equal(dispatched.length, 1)
		assert.equal(dispatched[0].to, "secondary@example.com")
		assert.equal(dispatched[0].subject, "[Core Tech] Welcome & Initial State Digest")
		assert.ok(dispatched[0].text.includes("Topic:        NVDA"))
		assert.ok(dispatched[0].text.includes("Score:        +0.60"))
		testDb.close()
	})
	await t.test("Watchlist topic additions trigger state digest to existing destination emails", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("team@example.com")
		testDb.topicState.upsert({
			topic_id: "AAPL",
			owner_id: "",
			score: 0.20,
			confidence: 0.85,
			thesis: "New hardware cycle launch."
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			appName: "Test App",
			sendMail: async function(opts) {
				dispatched.push(opts)
			}
		})
		const list = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Portfolio",
			topics: ["NVDA"],
			destinations: {
				emails: ["team@example.com"]
			}
		})
		const updated = testDb.watchlists.update(list.id, {
			topics: ["NVDA", "AAPL"]
		})
		await notifier.handleWatchlistUpdate(list, updated)
		assert.equal(dispatched.length, 1)
		assert.equal(dispatched[0].to, "team@example.com")
		assert.equal(dispatched[0].subject, "[Portfolio] Welcome & Initial State Digest")
		assert.ok(dispatched[0].text.includes("Topic:        AAPL"))
		assert.ok(dispatched[0].text.includes("Score:        +0.20"))
		assert.ok(dispatched[0].text.includes("New hardware cycle launch."))
		testDb.close()
	})
	await t.test("Multi-tenant isolation: private topic shifts do not leak to other users via bare ID or wildcard watchlists", async function () {
		const testDb = createDb(":memory:")
		const alice = testDb.users.findOrCreateByEmail("alice@example.com", { capabilities: ["paid"] })
		const bob = testDb.users.findOrCreateByEmail("bob@example.com", { capabilities: ["paid"] })
		testDb.topics.upsert({
			id: "SECRET_DEAL",
			owner_id: alice.id,
			name: "Alice Private M&A Deal",
			is_public: false,
			sources: ["https://example.com/alice-feed"]
		})
		testDb.topics.upsert({
			id: "SECRET_DEAL",
			owner_id: bob.id,
			name: "Bob Private M&A Deal",
			is_public: false,
			sources: ["https://example.com/bob-feed"]
		})
		testDb.watchlists.create({
			user_id: alice.id,
			name: "Alice Watch",
			topics: [`${alice.id}/SECRET_DEAL`],
			destinations: { emails: ["alice@example.com"] },
			delivery: { cadence: "realtime", debounce_ms: 10 }
		})
		testDb.watchlists.create({
			user_id: bob.id,
			name: "Bob Watch",
			topics: ["*", `${bob.id}/SECRET_DEAL`],
			destinations: { emails: ["bob@example.com"] },
			delivery: { cadence: "realtime", debounce_ms: 10 }
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 10,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})
		notifier.handleEvent("analyzed", {
			topic_id: "SECRET_DEAL",
			owner_id: alice.id,
			old_score: 0.0,
			new_score: 0.6,
			score_delta: 0.6,
			reason: "Confidential acquisition target identified"
		})
		await notifier.flush()
		assert.equal(dispatched.length, 1, "Only Alice should receive notification for Alice's private topic")
		assert.equal(dispatched[0].to, "alice@example.com")
		testDb.close()
	})
})
