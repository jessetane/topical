import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { createNotifier } from "../notify.js"
import { createHttpHandler } from "../http.js"
import { validateAndQualifyWatchlistTopics } from "../resolver.js"

test("Watchlists Database & Notifier Fan-out Suite", async function (t) {
	const db = createDb(":memory:")

	t.after(function () {
		db.close()
	})

	const user = db.users.findOrCreateByEmail("analyst@example.com")

	await t.test("Watchlist CRUD and topic normalization", function () {
		const list = db.watchlists.create({
			user_id: user.id,
			name: "Core Tech & Macro",
			topics: ["SPX", "ACI", { topic: "NVDA", min_delta: 0.20 }],
			emails: ["analyst@example.com"],
			channels: ["email", "websocket"],
			min_delta: 0.05,
			debounce_ms: 1000
		})

		assert.ok(list.id)
		assert.equal(list.name, "Core Tech & Macro")
		assert.equal(list.topics.length, 3)
		assert.equal(list.min_delta, 0.05)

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
		assert.equal(spxNorm.min_delta, 0.05) // Inherited list default

		const nvdaNorm = normTopics.find(function(t) { return t.id === "NVDA" })
		assert.ok(nvdaNorm)
		assert.equal(nvdaNorm.min_delta, 0.20) // Topic override

		// Update watchlist
		const updated = db.watchlists.update(list.id, {
			name: "Updated Core Tech",
			min_delta: 0.10
		})
		assert.equal(updated.name, "Updated Core Tech")
		assert.equal(updated.min_delta, 0.10)

		// Test removeTopicFromAll
		const modified = db.watchlists.removeTopicFromAll("NVDA")
		assert.equal(modified.length, 1)
		const refreshed = db.watchlists.get(list.id)
		assert.equal(refreshed.topics.length, 2)
		assert.equal(refreshed.topics.some(function(t) { return (typeof t === "object" ? t.topic : t) === "NVDA" }), false)
	})

	await t.test("Notifier dynamic evaluation with per-topic threshold overrides", async function () {
		const userB = db.users.findOrCreateByEmail("alex@example.com")

		// Create watchlist with specific overrides
		db.watchlists.create({
			id: "wl_alex",
			user_id: userB.id,
			name: "Dividend Watch",
			topics: ["ACI", { topic: "NVDA", min_delta: 0.25 }],
			emails: ["alex@example.com"],
			channels: ["email"],
			min_delta: 0.05,
			debounce_ms: 10
		})

		const dispatched = []
		const notifier = createNotifier({
			db: db,
			debounceMs: 10,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})

		// Seed a triggering article in the db for ACI
		db.articles.insert({
			id: "art_aci_123",
			title: "Albertsons Reports Strong Q3 Sales",
			url: "https://example.com/news/aci-q3-results",
			content: "Grocery sales rose across regional stores.",
			source: "MarketNews"
		})

		// Shift 1: NVDA delta = +0.15 (should be SKIPPED for Alex because Alex's NVDA min_delta is 0.25)
		notifier.handleShift({
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.10,
			new_score: 0.25,
			score_delta: 0.15,
			significance: "MODERATE",
			summary: "Minor chip upgrade"
		})

		// Shift 2: ACI delta = +0.08 (should TRIGGER for Alex because ACI inherits 0.05) with triggering article
		notifier.handleShift({
			topic_id: "ACI",
			owner_id: "",
			old_score: 0.00,
			new_score: 0.08,
			score_delta: 0.08,
			significance: "MODERATE",
			summary: "Grocery sales rise",
			trigger_article_ids: ["art_aci_123"]
		})

		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 1)
		assert.ok(dispatched[0].text.includes("Triggering Article:"))
		assert.ok(dispatched[0].text.includes("https://example.com/news/aci-q3-results"))
		assert.ok(dispatched[0].text.includes("Albertsons Reports Strong Q3 Sales"))
		assert.ok(!dispatched[0].text.includes("View Topic in Sentinel:"))
		assert.ok(!dispatched[0].text.includes("/api/topic/"))

		// Shift 3: NVDA delta = +0.30 (should TRIGGER for Alex because |0.30| >= 0.25) without article (e.g. composite or manual)
		notifier.handleShift({
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.25,
			new_score: 0.55,
			score_delta: 0.30,
			significance: "MAJOR",
			summary: "Major data center blowout earnings"
		})

		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 2)
		assert.ok(!dispatched[1].text.includes("Triggering Article:"))
		assert.ok(!dispatched[1].text.includes("/api/topic/"))
	})

	await t.test("Notifier formats constituent drivers for composite topic shifts", async function () {
		const userC = db.users.findOrCreateByEmail("macro@example.com")
		db.watchlists.create({
			id: "wl_macro",
			user_id: userC.id,
			name: "Index Alerts",
			topics: ["SPX"],
			emails: ["macro@example.com"],
			channels: ["email"],
			min_delta: 0.05,
			debounce_ms: 10
		})
		db.topics.upsert({
			id: "SPX",
			owner_id: "",
			name: "S&P 500 Index",
			type: "composite",
			dependencies_json: { "NVDA": 0.6, "ACI": 0.4 }
		})
		db.theses.upsert({
			topic_id: "NVDA",
			owner_id: "",
			score: 0.55,
			confidence: 0.90,
			thesis_summary: "Major data center compute demand"
		})
		db.theses.upsert({
			topic_id: "ACI",
			owner_id: "",
			score: 0.08,
			confidence: 0.80,
			thesis_summary: "Strong grocery sales"
		})
		db.shifts.insert({
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.25,
			new_score: 0.55,
			score_delta: 0.30,
			significance: "MAJOR",
			summary: "Major data center blowout earnings",
			created_at: Date.now() - 3600000
		})
		db.shifts.insert({
			topic_id: "ACI",
			owner_id: "",
			old_score: 0.00,
			new_score: 0.08,
			score_delta: 0.08,
			significance: "MODERATE",
			summary: "Strong grocery sales",
			created_at: Date.now() - 3600000
		})
		db.theses.upsert({
			topic_id: "SPX",
			owner_id: "",
			score: 0.362,
			confidence: 0.86,
			thesis_summary: "Composite index boosted by tech strength",
			factor_attribution: {
				"NVDA": { norm_weight: 0.6, score: 0.55, confidence: 0.9, contribution: 0.33, thesis_summary: "Major data center compute demand" },
				"ACI": { norm_weight: 0.4, score: 0.08, confidence: 0.8, contribution: 0.032, thesis_summary: "Strong grocery sales" }
			}
		})
		const dispatched = []
		const notifier = createNotifier({
			db: db,
			debounceMs: 10,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})
		notifier.handleShift({
			topic_id: "SPX",
			owner_id: "",
			old_score: 0.18,
			new_score: 0.362,
			score_delta: 0.182,
			significance: "ROLLUP",
			summary: "Composite index boosted by tech strength"
		})
		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 1)
		assert.ok(dispatched[0].text.includes("Constituent Drivers:"))
		assert.ok(dispatched[0].text.includes("NVDA"))
		assert.ok(dispatched[0].text.includes("Weight: 60.0%"))
		assert.ok(dispatched[0].text.includes("Major data center compute demand"))
		assert.ok(dispatched[0].text.includes("ACI"))
		assert.ok(dispatched[0].text.includes("Weight: 40.0%"))
	})

	await t.test("HTTP Watchlists Endpoints (GET, POST, PUT, DELETE)", async function () {
		const session = db.sessions.create({ identifier: "analyst@example.com" })
		db.sessions.verify({ id: session.id, userId: user.id })
		const authToken = session.token

		const handler = createHttpHandler({ db: db })

		// Mock helper for request handling
		async function makeReq(method, path, body = null) {
			return new Promise(function(resolve) {
				const req = {
					method: method,
					url: path,
					headers: {
						"authorization": `Bearer ${authToken}`,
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
		assert.match(forbiddenRes.json().error, /paid account/)

		// 2. Grant 'paid' capability to user -> write access enabled
		db.users.grantCapability(user.id, "paid")

		// 3. Paid user can create their own watchlist -> 201 Created
		const createRes = await makeReq("POST", "/api/watchlists", {
			name: "Tech Giants",
			topics: ["NVDA", "MSFT", { topic: "AAPL", min_delta: 0.12 }],
			min_delta: 0.08
		})
		assert.equal(createRes.status, 201)
		const createdData = createRes.json()
		assert.equal(createdData.name, "Tech Giants")
		assert.equal(createdData.user_id, user.id)
		const listId = createdData.id

		// 4. Another user cannot access or modify user's watchlist
		const otherUser = db.users.findOrCreateByEmail("other@example.com")
		const otherSession = db.sessions.create({ identifier: otherUser.email })
		db.sessions.verify({ id: otherSession.id, userId: otherUser.id })
		const makeOtherReq = async function(method, path, body = null) {
			return new Promise(function(resolve) {
				const req = {
					method: method,
					url: path,
					headers: {
						"authorization": `Bearer ${otherSession.token}`,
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
		db.users.grantCapability(otherUser.id, "paid")
		const otherGet = await makeOtherReq("GET", `/api/watchlists/${listId}`)
		assert.equal(otherGet.status, 404)
		const otherPatch = await makeOtherReq("PATCH", `/api/watchlists/${listId}`, { name: "Hacked Name" })
		assert.equal(otherPatch.status, 404)

		// 4. GET /api/watchlists (enriched)
		const listRes = await makeReq("GET", "/api/watchlists")
		assert.equal(listRes.status, 200)
		const listData = listRes.json()
		const found = listData.find(function(l) { return l.id === listId })
		assert.ok(found)
		assert.equal(found.topics.length, 3)

		// 5. PUT /api/watchlists/:id
		const updateRes = await makeReq("PUT", `/api/watchlists/${listId}`, {
			name: "Tech Giants & Chips",
			channels: ["email", "webhook"],
			webhook_url: "https://example.com/webhook",
			min_delta: 0.15
		})
		assert.equal(updateRes.status, 200)
		const updatedData = updateRes.json()
		assert.equal(updatedData.name, "Tech Giants & Chips")
		assert.deepEqual(updatedData.channels, ["email", "webhook"])
		assert.equal(updatedData.webhook_url, "https://example.com/webhook")
		assert.equal(updatedData.min_delta, 0.15)

		// 5b. PATCH /api/watchlists/:id (partial update notification channels & emails)
		const patchRes = await makeReq("PATCH", `/api/watchlists/${listId}`, {
			channels: ["webhook"],
			emails: ["new-alerts@example.com"]
		})
		assert.equal(patchRes.status, 200)
		const patchedData = patchRes.json()
		assert.equal(patchedData.name, "Tech Giants & Chips") // Preserved
		assert.deepEqual(patchedData.channels, ["webhook"])
		assert.deepEqual(patchedData.emails, ["new-alerts@example.com"])
		assert.equal(patchedData.webhook_url, "https://example.com/webhook")

		// 6. DELETE /api/watchlists/:id
		const deleteRes = await makeReq("DELETE", `/api/watchlists/${listId}`)
		assert.equal(deleteRes.status, 200)
		assert.equal(deleteRes.json().ok, true)

		// 7. DELETE /api/topics/:id safety checks (admin only)
		db.users.grantCapability(user.id, "admin")
		db.topics.upsert({
			id: "CUSTOM_TO_DELETE",
			owner_id: "",
			type: "EQUITY"
		})
		const wlWithCustom = db.watchlists.create({
			user_id: user.id,
			name: "Temp Watchlist",
			topics: ["CUSTOM_TO_DELETE"]
		})
		// Blocked because in active watchlist
		const deleteTopicBlocked = await makeReq("DELETE", "/api/topics/CUSTOM_TO_DELETE")
		assert.equal(deleteTopicBlocked.status, 400)
		assert.match(deleteTopicBlocked.json().error, /referenced in active watchlist/)

		// Succeeded with force=true
		const deleteTopicForced = await makeReq("DELETE", "/api/topics/CUSTOM_TO_DELETE?force=true")
		assert.equal(deleteTopicForced.status, 200)
		assert.equal(deleteTopicForced.json().ok, true)
		assert.equal(deleteTopicForced.json().deleted, "CUSTOM_TO_DELETE")
	})

	await t.test("Engine dynamically updates and recomputes watched topics when watchlists change", async function () {
		const { SentinelEngine } = await import("../index.js")
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("analyst@example.com")
		const engine = new SentinelEngine({
			topics: ["SPX"],
			dbPath: ":memory:"
		})
		engine.store.bundle = testDb
		engine.store.watchlists = testDb.watchlists

		// Initial: SPX (explicit)
		engine.loadActiveWatchlistTopics()
		assert.ok(engine.watchedTopics.has("SPX"))
		assert.equal(engine.watchedTopics.size, 1)

		// Create watchlist with NVDA and AAPL
		const list = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Growth",
			topics: ["NVDA", "AAPL"],
			emails: ["analyst@example.com"],
			channels: ["email"]
		})

		await engine.reloadWatchlists()
		assert.ok(engine.watchedTopics.has("SPX"))
		assert.ok(engine.watchedTopics.has("NVDA"))
		assert.ok(engine.watchedTopics.has("AAPL"))
		assert.equal(engine.watchedTopics.size, 3)

		// Update watchlist: remove NVDA, keep AAPL
		testDb.watchlists.update(list.id, {
			topics: ["AAPL"]
		})

		await engine.reloadWatchlists()
		assert.ok(engine.watchedTopics.has("SPX"))
		assert.ok(engine.watchedTopics.has("AAPL"))
		assert.ok(!engine.watchedTopics.has("NVDA"), "NVDA should be removed from watched topics after watchlist update")
		assert.equal(engine.watchedTopics.size, 2)

		// Calling getActiveLeafTopics also syncs/recomputes before poll
		testDb.watchlists.delete(list.id)
		await engine.getActiveLeafTopics()
		assert.ok(engine.watchedTopics.has("SPX"))
		assert.ok(!engine.watchedTopics.has("AAPL"), "AAPL should be removed after watchlist deletion")
		assert.equal(engine.watchedTopics.size, 1)

		testDb.close()
	})

	await t.test("Notifier handles signal evaluation events and watchlist name in subject header", async function () {
		const signalUser = db.users.findOrCreateByEmail("signals@example.com")
		db.watchlists.create({
			id: "wl_signals",
			user_id: signalUser.id,
			name: "Real Estate Leads",
			topics: ["alex/nyc_commercial_leads"],
			emails: ["signals@example.com"],
			channels: ["email"],
			debounce_ms: 10
		})

		const dispatched = []
		const notifier = createNotifier({
			db: db,
			debounceMs: 10,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})

		// 1. Positive Signal Match -> triggers notification with watchlist name in subject
		notifier.handleSignal({
			topic: "alex/nyc_commercial_leads",
			result: {
				match: true,
				confidence: 0.95,
				significance: "HIGH",
				reason: "Topping out reached for Gowanus development.",
				entities: {
					project_name: "The Mill Building",
					address: "450 Union St"
				}
			},
			article: {
				id: "art_signal_1",
				title: "Major Gowanus Project Reaches Topping Out",
				url: "https://example.com/gowanus-topout"
			}
		})

		// 2. Negative Signal Match (match = false) -> should NOT trigger notification
		notifier.handleSignal({
			topic: "alex/nyc_commercial_leads",
			result: {
				match: false,
				confidence: 0.99,
				reason: "Article does not match criteria."
			}
		})

		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 1)
		assert.equal(dispatched[0].to, "signals@example.com")
		assert.equal(dispatched[0].subject, "[Real Estate Leads] nyc_commercial_leads - Signal Detected (95% Conf)")
		assert.ok(dispatched[0].text.includes("Topic:        alex/nyc_commercial_leads"))
		assert.ok(dispatched[0].text.includes("Event:        Signal Detected"))
		assert.ok(dispatched[0].text.includes("Confidence:   95%"))
		assert.ok(!dispatched[0].text.includes("Significance:"))
		assert.ok(dispatched[0].text.includes("Extracted Data:"))
		assert.ok(dispatched[0].text.includes("project_name: The Mill Building"))
		assert.ok(dispatched[0].text.includes("Triggering Article:"))
		assert.ok(dispatched[0].text.includes("Major Gowanus Project Reaches Topping Out"))
		assert.ok(dispatched[0].text.includes("https://example.com/gowanus-topout"))
	})

	await t.test("Admin can create watchlist using unqualified ID for another user's private topic", async function () {
		const testDb = createDb(":memory:")
		const alex = testDb.users.findOrCreateByEmail("alex@example.com")
		const admin = testDb.users.findOrCreateByEmail("ops@example.com", { capabilities: ["admin", "paid"] })
		testDb.topics.upsert({
			id: "NYC_RE_PROJECTS",
			owner_id: alex.id,
			name: "NYC Real Estate Projects",
			type: "CUSTOM",
			eval_mode: "signal",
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
				{ topic: "SPX", min_delta: 0.20 },
				{ topic: "boston_leads", min_confidence: 0.95 }
			],
			emails: ["signals@example.com"],
			min_confidence: 0.85,
			min_delta: null,
			debounce_ms: 10
		})
		assert.equal(list.min_confidence, 0.85)
		assert.equal(list.min_delta, null)
		const active = testDb.watchlists.listActive()
		assert.equal(active.length, 1)
		const normTopics = active[0].normalized_topics
		const alexNorm = normTopics.find(function(t) { return t.id === "nyc_commercial_leads" })
		assert.equal(alexNorm.min_confidence, 0.85)
		assert.equal(alexNorm.min_delta, null)
		const spxNorm = normTopics.find(function(t) { return t.id === "SPX" })
		assert.equal(spxNorm.min_delta, 0.20)
		assert.equal(spxNorm.min_confidence, 0.85)
		const bostonNorm = normTopics.find(function(t) { return t.id === "boston_leads" })
		assert.equal(bostonNorm.min_confidence, 0.95)
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 5,
			sendMail: async function(opts) {
				dispatched.push(opts)
			}
		})
		notifier.handleSignal({
			topic: "alex/nyc_commercial_leads",
			result: { match: true, confidence: 0.80, entities: {} }
		})
		notifier.handleSignal({
			topic: "alex/nyc_commercial_leads",
			result: { match: true, confidence: 0.90, entities: {} }
		})
		notifier.handleSignal({
			topic: "boston_leads",
			result: { match: true, confidence: 0.90, entities: {} }
		})
		notifier.handleSignal({
			topic: "boston_leads",
			result: { match: true, confidence: 0.96, entities: {} }
		})
		notifier.handleShift({
			topic_id: "SPX",
			owner_id: "",
			score_delta: 0.10,
			significance: "INFO"
		})
		notifier.handleShift({
			topic_id: "SPX",
			owner_id: "",
			score_delta: 0.25,
			significance: "MAJOR"
		})
		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 3)
		assert.ok(dispatched.some(function(d) { return d.subject.includes("nyc_commercial_leads") }))
		assert.ok(dispatched.some(function(d) { return d.subject.includes("boston_leads") }))
		assert.ok(dispatched.some(function(d) { return d.subject.includes("SPX") }))
	})
})

