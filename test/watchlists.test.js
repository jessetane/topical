import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import crypto from "node:crypto"
import { createDb } from "../db/index.js"
import { createNotifier, formatWatchlistWelcomeEmail, dispatchWatchlistWelcomeEmail, handleWatchlistCreate, handleWatchlistUpdate } from "../notify.js"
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
	await t.test("Notifier dynamic evaluation with per-topic threshold overrides", async function () {
		const userB = db.users.findOrCreateByEmail("alex@example.com")
		db.watchlists.create({
			id: "wl_alex",
			user_id: userB.id,
			name: "Dividend Watch",
			topics: ["ACI", { topic: "NVDA", triggers: { min_delta: 0.25 } }],
			destinations: {
				emails: ["alex@example.com"]
			},
			triggers: {
				min_delta: 0.05
			},
			delivery: {
				cadence: "realtime",
				debounce_ms: 10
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
		db.articles.insert({
			id: "art_aci_123",
			title: "Albertsons Reports Strong Q3 Sales",
			url: "https://example.com/news/aci-q3-results",
			content: "Grocery sales rose across regional stores.",
			source: "MarketNews"
		})
		// Eval 1: NVDA delta = +0.15 (should be SKIPPED for Alex because Alex's NVDA min_delta is 0.25)
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.10,
			new_score: 0.25,
			score_delta: 0.15,
			significance: "MODERATE",
			reason: "Minor chip upgrade"
		})
		// Eval 2: ACI delta = +0.08 (should TRIGGER for Alex because ACI inherits 0.05) with triggering article
		notifier.handleEvent("analyzed", {
			topic_id: "ACI",
			owner_id: "",
			old_score: 0.00,
			new_score: 0.08,
			score_delta: 0.08,
			significance: "MODERATE",
			reason: "Grocery sales rise",
			trigger_article_ids: ["art_aci_123"]
		})
		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 1)
		assert.ok(dispatched[0].text.includes("Triggering Article:"))
		assert.ok(dispatched[0].text.includes("https://example.com/news/aci-q3-results"))
		assert.ok(dispatched[0].text.includes("Albertsons Reports Strong Q3 Sales"))
		// Eval 3: NVDA delta = +0.30 (should TRIGGER for Alex because |0.30| >= 0.25)
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.25,
			new_score: 0.55,
			score_delta: 0.30,
			significance: "MAJOR",
			reason: "Major data center blowout earnings"
		})
		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 2)
	})
	await t.test("Notifier formats constituent drivers for composite topic shifts", async function () {
		const testDb = createDb(":memory:")
		const userC = testDb.users.findOrCreateByEmail("macro@example.com")
		testDb.watchlists.create({
			id: "wl_macro",
			user_id: userC.id,
			name: "Index Alerts",
			topics: ["SPX"],
			destinations: {
				emails: ["macro@example.com"]
			},
			triggers: {
				min_delta: 0.05
			},
			delivery: {
				cadence: "realtime",
				debounce_ms: 10
			}
		})
		testDb.topics.upsert({
			id: "SPX",
			owner_id: "",
			name: "S&P 500 Index",
			dependencies: { "NVDA": 0.6, "ACI": 0.4 }
		})
		testDb.topicState.upsert({
			topic_id: "NVDA",
			owner_id: "",
			score: 0.55,
			confidence: 0.90,
			thesis: "Major data center compute demand"
		})
		testDb.topicState.upsert({
			topic_id: "ACI",
			owner_id: "",
			score: 0.08,
			confidence: 0.80,
			thesis: "Strong grocery sales"
		})
		testDb.logs.insert({
			event: "analyzed",
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.25,
			new_score: 0.55,
			score_delta: 0.30,
			reason: "Major data center blowout earnings",
			created_at: Date.now() - 3600000
		})
		testDb.logs.insert({
			event: "analyzed",
			topic_id: "ACI",
			owner_id: "",
			old_score: 0.00,
			new_score: 0.08,
			score_delta: 0.08,
			reason: "Strong grocery sales",
			created_at: Date.now() - 3600000
		})
		testDb.topicState.upsert({
			topic_id: "SPX",
			owner_id: "",
			score: 0.362,
			confidence: 0.86,
			thesis: "Composite index boosted by tech strength",
			factor_attribution: {
				"NVDA": { norm_weight: 0.6, score: 0.55, confidence: 0.9, contribution: 0.33, thesis: "Major data center compute demand" },
				"ACI": { norm_weight: 0.4, score: 0.08, confidence: 0.8, contribution: 0.032, thesis: "Strong grocery sales" }
			}
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 10,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})
		notifier.handleEvent("synthesized", {
			topic_id: "SPX",
			owner_id: "",
			state: {
				score: 0.362,
				confidence: 0.86,
				thesis: "Composite index boosted by tech strength"
			}
		})
		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 1)
		assert.ok(dispatched[0].text.includes("Constituents:"))
		assert.ok(dispatched[0].text.includes("NVDA"))
		assert.ok(dispatched[0].text.includes("Weight: 60.0%"))
		assert.ok(dispatched[0].text.includes("ACI"))
		assert.ok(dispatched[0].text.includes("Weight: 40.0%"))
		testDb.close()
	})
	await t.test("Notifier analyzed email for composite Rollup shift highlights shift-specific constituent drivers sorted by impact magnitude", async function () {
		const testDb = createDb(":memory:")
		const userD = testDb.users.findOrCreateByEmail("rollup_driver@example.com")
		testDb.watchlists.create({
			id: "wl_rollup_driver",
			user_id: userD.id,
			name: "Composite Shift Watch",
			topics: ["SPX"],
			destinations: {
				emails: ["rollup_driver@example.com"]
			},
			triggers: {
				min_delta: 0.02
			},
			delivery: {
				cadence: "realtime",
				debounce_ms: 10
			}
		})
		testDb.topics.upsert({
			id: "SPX",
			owner_id: "",
			name: "S&P 500 Index",
			dependencies: { "NVDA": 0.5, "AAPL": 0.3, "VIX": -0.2 }
		})
		testDb.logs.insert({
			event: "analyzed",
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.10,
			new_score: 0.80,
			score_delta: 0.70,
			reason: "Earlier 24h rally in NVDA",
			created_at: Date.now() - 3600000 * 12
		})
		const previousAttribution = {
			"NVDA": { norm_weight: 0.5, score: 0.80, confidence: 0.9, contribution: 0.40, thesis: "AI rally" },
			"AAPL": { norm_weight: 0.3, score: 0.20, confidence: 0.8, contribution: 0.06, thesis: "Steady iPhone" },
			"VIX": { norm_weight: -0.2, score: 0.00, confidence: 0.8, contribution: 0.00, thesis: "Calm vol" }
		}
		const currentAttribution = {
			"NVDA": { norm_weight: 0.5, score: 0.80, confidence: 0.9, contribution: 0.40, thesis: "AI rally" },
			"AAPL": { norm_weight: 0.3, score: -0.10, confidence: 0.8, contribution: -0.03, thesis: "Supply chain warning" },
			"VIX": { norm_weight: -0.2, score: 0.00, confidence: 0.8, contribution: 0.00, thesis: "Calm vol" }
		}
		testDb.topicState.upsert({
			topic_id: "SPX",
			owner_id: "",
			score: 0.37,
			confidence: 0.85,
			factor_attribution: currentAttribution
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
			topic_id: "SPX",
			owner_id: "",
			old_score: 0.46,
			new_score: 0.37,
			score_delta: -0.09,
			confidence: 0.85,
			reason: "Rollup",
			factor_attribution: currentAttribution,
			previous_factor_attribution: previousAttribution
		})
		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 1)
		const emailText = dispatched[0].text
		assert.ok(emailText.includes("Constituent Drivers:"), "Must include Constituent Drivers section")
		assert.ok(emailText.includes("AAPL (-0.30 | +0.20 → -0.10) [Weight: 30.0%, Impact: -0.090] [TOP NEGATIVE DRIVER]"), "Must show AAPL as the shift driver that caused the -0.09 drop")
		assert.ok(!emailText.includes("NVDA (+0.70"), "Must NOT show stale 24h NVDA move when NVDA did not move in this shift")
		testDb.close()
	})
	await t.test("HTTP Watchlists Endpoints (GET, POST, PUT, DELETE)", async function () {
		const session = db.sessions.create(user.id, { type: "bearer" })
		const authToken = session.token
		const handler = createHttpHandler({ db: db })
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
	await t.test("Notifier handles routed/analyzed evaluation events and watchlist name in subject header", async function () {
		const signalUser = db.users.findOrCreateByEmail("signals@example.com")
		db.watchlists.create({
			id: "wl_signals",
			user_id: signalUser.id,
			name: "Real Estate Leads",
			topics: ["alex/nyc_commercial_leads"],
			destinations: { emails: ["signals@example.com"] },
			delivery: { cadence: "realtime", debounce_ms: 10 }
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
		notifier.handleEvent("analyzed", {
			topic: "alex/nyc_commercial_leads",
			result: {
				match: true,
				confidence: 0.95,
				reason: "Topping out reached for Gowanus development.",
				entities: {
					project_name: "The Mill Building",
					address: "450 Union St",
					developer: null,
					interior_designer: undefined,
					common_areas: ""
				}
			},
			article: {
				id: "art_signal_1",
				title: "Major Gowanus Project Reaches Topping Out",
				url: "https://example.com/gowanus-topout"
			}
		})
		// 2. Negative Signal Match (match = false) -> should NOT trigger notification
		notifier.handleEvent("analyzed", {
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
		assert.ok(dispatched[0].text.includes("Confidence:   95%"))
		assert.ok(dispatched[0].text.includes("Extracted Data:"))
		assert.ok(dispatched[0].text.includes("project_name: The Mill Building"))
		assert.ok(!dispatched[0].text.includes("developer:"))
		assert.ok(!dispatched[0].text.includes("interior_designer:"))
		assert.ok(!dispatched[0].text.includes("common_areas:"))
		assert.ok(dispatched[0].text.includes("Triggering Article:"))
		assert.ok(dispatched[0].text.includes("Major Gowanus Project Reaches Topping Out"))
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
			result: { match: true, confidence: 0.80, entities: [] }
		})
		notifier.handleEvent("analyzed", {
			topic: "alex/nyc_commercial_leads",
			result: { match: true, confidence: 0.90, entities: [] }
		})
		notifier.handleEvent("analyzed", {
			topic: "boston_leads",
			result: { match: true, confidence: 0.90, entities: [] }
		})
		notifier.handleEvent("analyzed", {
			topic: "boston_leads",
			result: { match: true, confidence: 0.96, entities: [] }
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
		await new Promise(function(resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 3)
		assert.ok(dispatched.some(function(d) { return d.subject.includes("nyc_commercial_leads") }))
		assert.ok(dispatched.some(function(d) { return d.subject.includes("boston_leads") }))
		assert.ok(dispatched.some(function(d) { return d.subject.includes("SPX") }))
	})
	await t.test("Webhook delivery dispatches HMAC-SHA256 signature in X-Signature", async function () {
		const webhookSecret = "whsec_test_secret_123"
		let receivedReq = null
		const server = http.createServer(function(req, res) {
			let body = ""
			req.on("data", function(chunk) { body += chunk })
			req.on("end", function() {
				receivedReq = {
					headers: req.headers,
					body: JSON.parse(body)
				}
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ ok: true }))
			})
		})
		await new Promise(function(resolve) { server.listen(0, "127.0.0.1", resolve) })
		const webhookUrl = `http://127.0.0.1:${server.address().port}/webhook`
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("wh@example.com")
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Webhook Watchlist",
			topics: ["AAPL"],
			destinations: {
				webhooks: [{ url: webhookUrl, secret: webhookSecret }]
			},
			triggers: { min_delta: 0.05 },
			delivery: { cadence: "realtime", debounce_ms: 5 }
		})
		const notifier = createNotifier({ db: testDb, debounceMs: 5 })
		notifier.handleEvent("analyzed", {
			topic_id: "AAPL",
			owner_id: "",
			old_score: 0.10,
			new_score: 0.25,
			score_delta: 0.15,
			significance: "MODERATE",
			reason: "Strong iPhone demand"
		})
		await new Promise(function(resolve) { setTimeout(resolve, 60) })
		assert.ok(receivedReq, "Webhook request should be received")
		assert.equal(receivedReq.body.event, "analyzed")
		assert.equal(receivedReq.body.topic, "AAPL")
		assert.equal(receivedReq.body.score_delta, 0.15)
		const signatureHeader = receivedReq.headers["x-signature"]
		assert.ok(signatureHeader, "X-Signature header should be present")
		const expectedHmac = crypto.createHmac("sha256", webhookSecret).update(JSON.stringify(receivedReq.body)).digest("hex")
		assert.equal(signatureHeader, `sha256=${expectedHmac}`)
		server.closeAllConnections()
		await new Promise(function(resolve) { server.close(resolve) })
		testDb.close()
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
	await t.test("Notifier coalesces analyzed and synthesized events within debounce window into single unified email", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("coalesce@example.com")
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Core Tech",
			topics: ["ABNB"],
			destinations: {
				emails: ["coalesce@example.com"]
			},
			triggers: {
				min_delta: 0.05
			},
			delivery: {
				cadence: "realtime",
				debounce_ms: 20
			}
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 20,
			sendMail: async function(opts) {
				dispatched.push(opts)
			}
		})
		// 1. Article evaluated
		notifier.handleEvent("analyzed", {
			topic_id: "ABNB",
			owner_id: "",
			score_delta: -0.05,
			confidence: 0.88,
			reason: "Summer cancellation policy adjustments reduce host fee yields",
			entities: { fee_impact_bps: -40, empty_field: null },
			article: {
				id: "art_abnb_1",
				title: "Airbnb updates co-hosting features and cancellation policies for summer travel",
				url: "https://example.com/news/abnb-policy"
			}
		})
		// 2. Synthesis runs immediately after
		notifier.handleEvent("synthesized", {
			topic_id: "ABNB",
			owner_id: "",
			state: {
				score: -0.10,
				confidence: 0.85,
				thesis: "Airbnb faces mild margin compression headwinds following policy adjustments, though core demand remains stable."
			}
		})
		// Wait for debounce window
		await new Promise(function(resolve) { setTimeout(resolve, 60) })
		// Assert: exactly 1 email sent, containing both catalysts and updated thesis
		assert.equal(dispatched.length, 1)
		assert.ok(dispatched[0].subject.includes("[Core Tech] ABNB - Analysis & Narrative Update (-0.05)"))
		assert.ok(dispatched[0].text.includes("Event:        analyzed & synthesized"))
		assert.ok(dispatched[0].text.includes("Score Shift:  -0.05"))
		assert.ok(dispatched[0].text.includes("Summary:"))
		assert.ok(dispatched[0].text.includes("Summer cancellation policy adjustments reduce host fee yields"))
		assert.ok(dispatched[0].text.includes("Extracted Data:\n  • fee_impact_bps: -40"))
		assert.ok(!dispatched[0].text.includes("empty_field"))
		assert.ok(dispatched[0].text.includes("https://example.com/news/abnb-policy"))
		assert.ok(dispatched[0].text.includes("Thesis:"))
		assert.ok(dispatched[0].text.includes("Airbnb faces mild margin compression headwinds"))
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
	await t.test("Watchlist strips legacy events from triggers on create, update, read, and migration 036", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("legacy@example.com", { capabilities: ["paid"] })
		const created = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Clean Triggers",
			topics: [{ topic: "NVDA", triggers: { events: ["analyzed"], min_delta: 0.1 } }, { topic: "AAPL", triggers: { events: ["synthesized"] } }],
			triggers: {
				events: ["analyzed"],
				min_delta: 0.05
			}
		})
		assert.deepEqual(created.triggers, { min_delta: 0.05, min_confidence: 0 })
		assert.deepEqual(created.topics, [{ topic: "NVDA", triggers: { min_delta: 0.1 } }, "AAPL"])
		testDb.sqlite.prepare(`
			INSERT INTO watchlists (id, user_id, name, is_active, topics, triggers, destinations, delivery, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			"legacy-wl-1",
			testUser.id,
			"Legacy Watchlist",
			1,
			JSON.stringify([{ topic: "NVDA", triggers: { events: ["processed", "analyzed"], min_delta: 0.08 } }, { topic: "SPX", triggers: { events: ["analyzed"] } }]),
			JSON.stringify({ events: ["analyzed"], min_delta: 0.05 }),
			JSON.stringify({}),
			JSON.stringify({}),
			Date.now(),
			Date.now()
		)
		const fetched = testDb.watchlists.get("legacy-wl-1")
		assert.deepEqual(fetched.triggers, { min_delta: 0.05, min_confidence: 0 })
		const normalized = testDb.watchlists.normalizeTopicItem(fetched.topics[0], fetched.triggers)
		assert.deepEqual(normalized.triggers, { min_delta: 0.08, min_confidence: 0 })
		const m036 = await import("../db/migrations/036_strip_watchlist_trigger_events.js")
		m036.up({ sqlite: testDb.sqlite })
		const rawRow = testDb.sqlite.prepare("SELECT topics, triggers FROM watchlists WHERE id = ?").get("legacy-wl-1")
		assert.deepEqual(JSON.parse(rawRow.triggers), { min_delta: 0.05 })
		assert.deepEqual(JSON.parse(rawRow.topics), [{ topic: "NVDA", triggers: { min_delta: 0.08 } }, "SPX"])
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
		await new Promise(function (resolve) { setTimeout(resolve, 40) })
		assert.equal(dispatched.length, 1, "Only Alice should receive notification for Alice's private topic")
		assert.equal(dispatched[0].to, "alice@example.com")
		testDb.close()
	})
	await t.test("Notifier suppresses zero-delta events on scored topics even when watchlist min_delta is 0", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("zerodelta@example.com", { capabilities: ["paid"] })
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Equity & Signal Watch",
			topics: ["ABNB", "alex/nyc_commercial_leads"],
			destinations: { emails: ["zerodelta@example.com"] },
			triggers: { min_delta: 0, min_confidence: 0.70 },
			delivery: { cadence: "realtime", debounce_ms: 5 }
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 5,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})
		notifier.handleEvent("analyzed", {
			topic_id: "ABNB",
			owner_id: "",
			old_score: 0.25,
			new_score: 0.25,
			score_delta: 0.0,
			confidence: 0.90,
			reason: "Immaterial mention"
		})
		notifier.handleEvent("analyzed", {
			topic: "alex/nyc_commercial_leads",
			result: { match: true, confidence: 0.92, entities: [{ property: "123 Broadway" }] }
		})
		await new Promise(function (resolve) { setTimeout(resolve, 40) })
		assert.equal(dispatched.length, 1, "Zero-delta on scored topic ABNB must not trigger Signal Detected email")
		assert.ok(dispatched[0].subject.includes("nyc_commercial_leads - Signal Detected"))
		testDb.close()
	})
	await t.test("Notifier uses synthesized_at timestamp for synthesized email and webhook payloads", async function () {
		const synthTs = 1715000000000
		const decayTs = 1710000000000
		let receivedWebhook = null
		const server = http.createServer(function (req, res) {
			let body = ""
			req.on("data", function (c) { body += c })
			req.on("end", function () {
				receivedWebhook = JSON.parse(body)
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ ok: true }))
			})
		})
		await new Promise(function (resolve) { server.listen(0, "127.0.0.1", resolve) })
		const webhookUrl = `http://127.0.0.1:${server.address().port}/wh`
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("synthts@example.com", { capabilities: ["paid"] })
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Synth Timestamp Watch",
			topics: ["NVDA"],
			destinations: {
				emails: ["synthts@example.com"],
				webhooks: [{ url: webhookUrl }]
			},
			delivery: { cadence: "realtime", debounce_ms: 5 }
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 5,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})
		notifier.handleEvent("synthesized", {
			topic_id: "NVDA",
			owner_id: "",
			state: {
				score: 0.45,
				confidence: 0.9,
				thesis: "Freshly synthesized thesis",
				top_drivers: ["Driver 1"],
				synthesized_at: synthTs,
				updated_at: decayTs
			}
		})
		await new Promise(function (resolve) { setTimeout(resolve, 50) })
		assert.equal(dispatched.length, 1)
		assert.ok(dispatched[0].text.includes(new Date(synthTs).toISOString()), "Synthesized email must use synthesized_at rather than old decay updated_at")
		assert.ok(receivedWebhook)
		assert.equal(receivedWebhook.timestamp, synthTs, "Synthesized webhook must use synthesized_at rather than old decay updated_at")
		server.closeAllConnections()
		await new Promise(function (resolve) { server.close(resolve) })
		testDb.close()
	})
	await t.test("Notifier suppresses coalesced analyzed batches when net delta cancels out below min_delta or to zero", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("cancel@example.com", { capabilities: ["paid"] })
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Net Delta Watch",
			topics: [
				{ topic: "NVDA", triggers: { min_delta: 0.05 } },
				{ topic: "AAPL", triggers: { min_delta: 0 } }
			],
			destinations: {
				emails: ["cancel@example.com"]
			},
			triggers: { min_delta: 0.05 },
			delivery: { cadence: "realtime", debounce_ms: 15 }
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 15,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})
		// Case 1: Two NVDA analyzed events (+0.08 then -0.06) coalesce to +0.02 (< min_delta 0.05) -> suppressed
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.10,
			new_score: 0.18,
			score_delta: 0.08,
			confidence: 0.90,
			reason: "Initial positive rumor"
		})
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.18,
			new_score: 0.12,
			score_delta: -0.06,
			confidence: 0.90,
			reason: "Company denies rumor"
		})
		// Case 2: Two AAPL analyzed events (+0.05 then -0.05) coalesce to 0.00 on min_delta: 0 -> suppressed
		notifier.handleEvent("analyzed", {
			topic_id: "AAPL",
			owner_id: "",
			old_score: 0.20,
			new_score: 0.25,
			score_delta: 0.05,
			confidence: 0.90,
			reason: "Gain"
		})
		notifier.handleEvent("analyzed", {
			topic_id: "AAPL",
			owner_id: "",
			old_score: 0.25,
			new_score: 0.20,
			score_delta: -0.05,
			confidence: 0.90,
			reason: "Reversal"
		})
		await new Promise(function (resolve) { setTimeout(resolve, 45) })
		assert.equal(dispatched.length, 0, "Coalesced batches with net delta below min_delta or equal to 0 must be suppressed")
		// Case 3: Flush also enforces net-delta gate, while cumulative net delta >= min_delta across sub-threshold batches dispatches
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.12,
			new_score: 0.20,
			score_delta: 0.08,
			confidence: 0.90,
			reason: "Move 1"
		})
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.20,
			new_score: 0.13,
			score_delta: -0.07,
			confidence: 0.90,
			reason: "Move 2 (batch +0.01, cumulative from 0.10 is +0.03 < 0.05)"
		})
		await notifier.flush()
		assert.equal(dispatched.length, 0, "flush() must also suppress coalesced buffer when net delta from prior baseline < min_delta")
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.13,
			new_score: 0.23,
			score_delta: 0.10,
			confidence: 0.90,
			reason: "Move 3"
		})
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.23,
			new_score: 0.14,
			score_delta: -0.09,
			confidence: 0.90,
			reason: "Move 4 (batch +0.01, cumulative from 0.10 is +0.04 < 0.05)"
		})
		await notifier.flush()
		assert.equal(dispatched.length, 0, "flush() must also suppress coalesced buffer when cumulative delta +0.04 < min_delta 0.05")
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.14,
			new_score: 0.26,
			score_delta: 0.12,
			confidence: 0.90,
			reason: "Move 5"
		})
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.26,
			new_score: 0.21,
			score_delta: -0.05,
			confidence: 0.90,
			reason: "Move 6 (batch +0.07, cumulative +0.11 >= 0.05)"
		})
		await notifier.flush()
		assert.equal(dispatched.length, 1, "Coalesced batch with net delta >= 0.05 must dispatch")
		assert.ok(dispatched[0].subject.includes("(+0.07)"))
		assert.ok(dispatched[0].text.includes("Since Alert:  +0.11 (+0.10 → +0.21)"))
		testDb.close()
	})
	await t.test("Notifier buffers sub-threshold analyzed events and coalesces them when cumulative batch delta meets min_delta", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("batch_coalesce@example.com", { capabilities: ["paid"] })
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Batch Coalesce Watch",
			topics: [
				{ topic: "ABNB", triggers: { min_delta: 0.05 } },
				{ topic: "MSFT", triggers: { min_delta: 0.05 } }
			],
			destinations: {
				emails: ["batch_coalesce@example.com"]
			},
			triggers: { min_delta: 0.05 },
			delivery: { cadence: "realtime", debounce_ms: 20 }
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 20,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})
		// Scenario 1: ABNB batch where Article 1 is +0.0717 (>= 0.05) and Articles 2 (+0.0323) and 3 (+0.0212) are individually < 0.05
		notifier.handleEvent("analyzed", {
			topic_id: "ABNB",
			owner_id: "",
			old_score: 0.8626,
			new_score: 0.9343,
			score_delta: 0.0717,
			confidence: 0.90,
			reason: "Article 1 catalyst",
			article: { id: "art_abnb_b1", title: "ABNB Article 1", url: "https://example.com/abnb1" }
		})
		notifier.handleEvent("analyzed", {
			topic_id: "ABNB",
			owner_id: "",
			old_score: 0.9240,
			new_score: 0.9563,
			score_delta: 0.0323,
			confidence: 0.90,
			reason: "Article 2 catalyst",
			article: { id: "art_abnb_b2", title: "ABNB Article 2", url: "https://example.com/abnb2" }
		})
		notifier.handleEvent("analyzed", {
			topic_id: "ABNB",
			owner_id: "",
			old_score: 0.9528,
			new_score: 0.9740,
			score_delta: 0.0212,
			confidence: 0.90,
			reason: "Article 3 catalyst",
			article: { id: "art_abnb_b3", title: "ABNB Article 3", url: "https://example.com/abnb3" }
		})
		// Scenario 2: MSFT batch where 3 articles each have +0.025 (< 0.05 individually, but +0.075 >= 0.05 cumulatively)
		notifier.handleEvent("analyzed", {
			topic_id: "MSFT",
			owner_id: "",
			old_score: 0.10,
			new_score: 0.125,
			score_delta: 0.025,
			confidence: 0.90,
			reason: "MSFT incremental catalyst 1",
			article: { id: "art_msft_b1", title: "MSFT Article 1", url: "https://example.com/msft1" }
		})
		notifier.handleEvent("analyzed", {
			topic_id: "MSFT",
			owner_id: "",
			old_score: 0.125,
			new_score: 0.15,
			score_delta: 0.025,
			confidence: 0.90,
			reason: "MSFT incremental catalyst 2",
			article: { id: "art_msft_b2", title: "MSFT Article 2", url: "https://example.com/msft2" }
		})
		notifier.handleEvent("analyzed", {
			topic_id: "MSFT",
			owner_id: "",
			old_score: 0.15,
			new_score: 0.175,
			score_delta: 0.025,
			confidence: 0.90,
			reason: "MSFT incremental catalyst 3",
			article: { id: "art_msft_b3", title: "MSFT Article 3", url: "https://example.com/msft3" }
		})
		await notifier.flush()
		assert.equal(dispatched.length, 2, "Both ABNB and MSFT coalesced batches must dispatch")
		const abnbMail = dispatched.find(function (d) { return d.subject.includes("ABNB") })
		assert.ok(abnbMail)
		assert.ok(abnbMail.subject.includes("[3 updates]"), "ABNB email must coalesce all 3 articles")
		assert.ok(abnbMail.text.includes("(+0.86 → +0.97)"), "ABNB score shift must span from Article 1 old_score to Article 3 new_score")
		assert.ok(abnbMail.text.includes("Article 1 catalyst"))
		assert.ok(abnbMail.text.includes("Article 2 catalyst"))
		assert.ok(abnbMail.text.includes("Article 3 catalyst"))
		assert.ok(abnbMail.text.includes("https://example.com/abnb1"))
		assert.ok(abnbMail.text.includes("https://example.com/abnb2"))
		assert.ok(abnbMail.text.includes("https://example.com/abnb3"))
		const msftMail = dispatched.find(function (d) { return d.subject.includes("MSFT") })
		assert.ok(msftMail)
		assert.ok(msftMail.subject.includes("(+0.08) [3 updates]"), "MSFT email must coalesce 3 sub-threshold articles into +0.075 (+0.08)")
		assert.ok(msftMail.text.includes("(+0.10 → +0.17)") || msftMail.text.includes("(+0.10 → +0.18)"))
		// Scenario 3: Sub-threshold analyzed (+0.006 from notified baseline 0.9740 < 0.05) paired with synthesized event -> both suppressed by min_delta
		dispatched.length = 0
		notifier.handleEvent("analyzed", {
			topic_id: "ABNB",
			owner_id: "",
			old_score: 0.9740,
			new_score: 0.9800,
			score_delta: 0.0060,
			confidence: 0.90,
			reason: "Tiny sub-threshold move"
		})
		notifier.handleEvent("synthesized", {
			topic_id: "ABNB",
			owner_id: "",
			state: {
				score: 0.9800,
				confidence: 0.90,
				thesis: "Synthesized narrative on tiny move"
			}
		})
		await notifier.flush()
		assert.equal(dispatched.length, 0, "synthesized must not bypass min_delta when net move from baseline is below threshold")
		testDb.close()
	})
	await t.test("Watchlist topic_state seeding on create/update, cumulative cross-rollup threshold gating, and 7-day staggered decay check-in", async function () {
		const testDb = createDb(":memory:")
		testDb.topics.seedStandardTopics()
		const testUser = testDb.users.findOrCreateByEmail("stateful@example.com", { capabilities: ["paid"] })
		const now = Date.now()
		testDb.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA", extends: "equity", meta: { tickers: ["NVDA"] } })
		testDb.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple", extends: "equity", meta: { tickers: ["AAPL"] } })
		testDb.topics.upsert({ id: "UNSCORED_NEW", owner_id: "", name: "Unscored New", extends: "equity", meta: { tickers: ["UNSCORED_NEW"] } })
		testDb.topics.upsert({ id: "EXTRACT_ONLY", owner_id: "", name: "Extract Only", match: "NYC project", extract: { address: "Address" } })
		testDb.topicState.updateLastRoutedSeq("EXTRACT_ONLY", "", 42)
		testDb.topics.upsert({
			id: "SPX",
			owner_id: "",
			name: "S&P 500",
			dependencies: { "NVDA": 0.5, "AAPL": 0.5 }
		})
		testDb.topicState.upsert({ topic_id: "NVDA", owner_id: "", score: 0.60, confidence: 0.9, updated_at: now })
		testDb.topicState.upsert({ topic_id: "AAPL", owner_id: "", score: 0.40, confidence: 0.9, updated_at: now })
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			debounceMs: 10,
			sendMail: async function (opts) {
				dispatched.push(opts)
			}
		})
		// 1. db.watchlists.create synchronously seeds topic_state for scored topics (including rolling up composite SPX beforehand) and leaves UNSCORED_NEW and unscored EXTRACT_ONLY unseeded
		const list = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Stateful Watch",
			topics: ["SPX", "UNSCORED_NEW", "EXTRACT_ONLY"],
			destinations: { emails: ["stateful@example.com"] },
			triggers: { min_delta: 0.05 },
			delivery: { cadence: "realtime", debounce_ms: 10 }
		})
		assert.equal(list.topic_state["SPX"].score, 0.50, "SPX synchronously seeded at +0.50 on db.watchlists.create")
		assert.equal(list.topic_state["UNSCORED_NEW"], undefined, "Unevaluated topic left unseeded in watchlist.topic_state")
		assert.equal(list.topic_state["EXTRACT_ONLY"], undefined, "Unscored extraction topic is never seeded into watchlist.topic_state even when topic_state has a watermark row")
		assert.equal(testDb.topicState.get("SPX", "", { raw: true }).score_at_last_shift, 0.50, "hydrateCompositeMath preserves score_at_last_shift on initial rollup")
		await notifier.handleWatchlistCreate(list)
		assert.equal(dispatched.length, 1, "Welcome digest email sent")
		assert.ok(dispatched[0].text.includes("Score:        +0.50"), "Composite SPX rolled up to +0.50 in welcome digest")
		dispatched.length = 0
		// First shift on UNSCORED_NEW (+0.06 >= 0.05) dispatches immediately and seeds topic_state
		notifier.handleEvent("analyzed", {
			topic_id: "UNSCORED_NEW",
			owner_id: "",
			old_score: 0.0,
			new_score: 0.06,
			score_delta: 0.06,
			confidence: 0.9,
			reason: "Initial evaluation"
		})
		await notifier.flush()
		assert.equal(dispatched.length, 1)
		assert.equal(testDb.watchlists.get(list.id).topic_state["UNSCORED_NEW"].score, 0.06)
		dispatched.length = 0
		// 2. Three separate -0.02 SPX rollups (+ immediate synthesis) accumulate against watchlist.topic_state["SPX"].score (0.50):
		// Rollup 1: 0.50 -> 0.48 (net -0.02 < 0.05) -> both analyzed and synthesized suppressed
		notifier.handleEvent("analyzed", {
			topic_id: "SPX",
			owner_id: "",
			old_score: 0.50,
			new_score: 0.48,
			score_delta: -0.02,
			confidence: 0.9
		})
		notifier.handleEvent("synthesized", {
			topic_id: "SPX",
			owner_id: "",
			state: { score: 0.48, confidence: 0.9, thesis: "Mild dip", top_drivers: ["AAPL softness"] }
		})
		await notifier.flush()
		assert.equal(dispatched.length, 0, "Rollup 1 + synthesis (-0.02 from 0.50) suppressed")
		assert.equal(testDb.watchlists.get(list.id).topic_state["SPX"].score, 0.50, "SPX baseline remains 0.50")
		// Rollup 2: 0.48 -> 0.46 (net -0.04 < 0.05) -> both analyzed and synthesized suppressed
		notifier.handleEvent("analyzed", {
			topic_id: "SPX",
			owner_id: "",
			old_score: 0.48,
			new_score: 0.46,
			score_delta: -0.02,
			confidence: 0.9
		})
		notifier.handleEvent("synthesized", {
			topic_id: "SPX",
			owner_id: "",
			state: { score: 0.46, confidence: 0.9, thesis: "Continued dip", top_drivers: ["AAPL softness"] }
		})
		await notifier.flush()
		assert.equal(dispatched.length, 0, "Rollup 2 + synthesis (-0.04 cumulative from 0.50) suppressed")
		assert.equal(testDb.watchlists.get(list.id).topic_state["SPX"].score, 0.50, "SPX baseline remains 0.50")
		// Rollup 3: 0.46 -> 0.44 (net -0.06 >= 0.05) -> dispatches ONE coalesced email with Score Shift, Since Alert, Thesis, Top Drivers, and Constituent Drivers!
		notifier.handleEvent("analyzed", {
			topic_id: "SPX",
			owner_id: "",
			old_score: 0.46,
			new_score: 0.44,
			score_delta: -0.02,
			confidence: 0.9,
			previous_factor_attribution: {
				NVDA: { norm_weight: 0.5, score: 0.60, confidence: 0.9, contribution: 0.30 },
				AAPL: { norm_weight: 0.5, score: 0.32, confidence: 0.9, contribution: 0.16 }
			},
			factor_attribution: {
				NVDA: { norm_weight: 0.5, score: 0.60, confidence: 0.9, contribution: 0.30 },
				AAPL: { norm_weight: 0.5, score: 0.28, confidence: 0.9, contribution: 0.14 }
			}
		})
		notifier.handleEvent("synthesized", {
			topic_id: "SPX",
			owner_id: "",
			state: {
				score: 0.44,
				confidence: 0.9,
				thesis: "Tech hardware pullback trims broad index.",
				top_drivers: ["Apple hardware demand slows"]
			}
		})
		await notifier.flush()
		assert.equal(dispatched.length, 1, "Rollup 3 + synthesis (-0.06 cumulative from 0.50) dispatches single coalesced email!")
		assert.ok(dispatched[0].subject.includes("Analysis & Narrative Update (-0.02)"))
		assert.ok(dispatched[0].text.includes("Score Shift:  -0.02 (+0.46 → +0.44)"), "Renders immediate catalyst Score Shift")
		assert.ok(dispatched[0].text.includes("Since Alert:  -0.06 (+0.50 → +0.44)"), "Renders cumulative Since Alert change")
		assert.ok(dispatched[0].text.includes("Thesis:\nTech hardware pullback trims broad index."), "Includes fresh synthesized Thesis")
		assert.ok(dispatched[0].text.includes("Top Drivers:\n  • Apple hardware demand slows"), "Includes fresh Top Drivers")
		assert.ok(dispatched[0].text.includes("Constituent Drivers:"), "Shows shift-specific Constituent Drivers instead of static full constituent dump")
		assert.equal(testDb.watchlists.get(list.id).topic_state["SPX"].score, 0.44, "Updates SPX baseline to 0.44 after alert")
		dispatched.length = 0
		// 3. Topic addition via handleWatchlistUpdate seeds new topic NVDA and prunes removed topic UNSCORED_NEW
		const beforeUpdate = testDb.watchlists.get(list.id)
		const afterUpdate = testDb.watchlists.update(list.id, {
			topics: ["SPX", "NVDA"]
		})
		await notifier.handleWatchlistUpdate(beforeUpdate, afterUpdate)
		const afterUpdateHydrated = testDb.watchlists.get(list.id)
		assert.equal(afterUpdateHydrated.topic_state["UNSCORED_NEW"], undefined, "Removed topic pruned from topic_state")
		assert.equal(afterUpdateHydrated.topic_state["SPX"].score, 0.44, "Retained topic SPX preserves baseline 0.44")
		assert.equal(afterUpdateHydrated.topic_state["NVDA"].score, 0.60, "Newly added topic NVDA seeded at 0.60")
		dispatched.length = 0
		// 4. 7-day staggered per-topic decay check-in (checkStaleTopics)
		const eightDaysLater = now + 8 * 86400000
		testDb.topicState.upsert({ topic_id: "UNSCORED_NEW", owner_id: "", score: 0.0, confidence: 0.9, updated_at: now })
		testDb.watchlists.update(list.id, {
			topics: ["SPX", "NVDA", "UNSCORED_NEW"],
			topic_state: {
				"SPX": { score: 0.50, at: now },
				"NVDA": { score: 0.90, at: now },
				"UNSCORED_NEW": { score: 0.0, at: now }
			}
		})
		testDb.topicState.upsert({ topic_id: "NVDA", owner_id: "", score: 0.90, confidence: 0.9, updated_at: now })
		const checkIns = await notifier.checkStaleTopics({ now: eightDaysLater })
		assert.equal(checkIns.length, 2, "NVDA and composite SPX both decayed over 8d and trigger check-in; UNSCORED_NEW at 0.00 does not")
		assert.equal(dispatched.length, 2, "Exactly 2 decay check-in emails sent")
		const nvdaDecayMail = dispatched.find(function (d) { return d.subject.includes("NVDA") })
		const spxDecayMail = dispatched.find(function (d) { return d.subject.includes("SPX") })
		assert.ok(nvdaDecayMail, "NVDA decay check-in email dispatched")
		assert.ok(nvdaDecayMail.text.includes("Passive time decay check-in after 7d of inactivity"))
		assert.ok(spxDecayMail, "Composite SPX decay check-in email dispatched after rolling up decayed constituents")
		assert.ok(spxDecayMail.text.includes("Constituent Drivers:"), "Composite decay check-in email includes Constituent Drivers from previous_factor_attribution")
		assert.ok(spxDecayMail.text.includes("NVDA ("), "Composite decay check-in email shows decayed constituent driver")
		const refreshedList = testDb.watchlists.get(list.id)
		assert.equal(refreshedList.topic_state["NVDA"].at, eightDaysLater)
		assert.equal(refreshedList.topic_state["SPX"].at, eightDaysLater)
		assert.equal(refreshedList.topic_state["UNSCORED_NEW"].at, eightDaysLater, "Zero-score topic silently refreshed its timestamp to avoid re-checking every poll")
		// 5. Migration 027 backfills topic_state for existing watchlists from topic_state table (including user-owned unqualified topics)
		const m027 = await import("../db/migrations/027_add_watchlist_topic_state.js")
		testDb.topics.upsert({ id: "PRIVATE_ALPHA", owner_id: testUser.id, name: "Private Alpha", is_public: 0 })
		testDb.topicState.upsert({ topic_id: "PRIVATE_ALPHA", owner_id: testUser.id, score: 0.75, confidence: 0.9, updated_at: now })
		testDb.sqlite.prepare("UPDATE watchlists SET topics = ?, topic_state = '{}' WHERE id = ?").run(JSON.stringify(["SPX", "NVDA", "PRIVATE_ALPHA"]), list.id)
		await m027.up({ sqlite: testDb.sqlite })
		const migratedList = testDb.watchlists.get(list.id)
		assert.equal(typeof migratedList.topic_state["NVDA"].score, "number")
		assert.equal(typeof migratedList.topic_state["SPX"].score, "number")
		assert.equal(migratedList.topic_state[`${testUser.id}/PRIVATE_ALPHA`].score, 0.75, "Migration 027 resolves user-owned topic state when unqualified")
		// 6. Single debouncer per (watchlist, topic) fans out across multiple emails and webhooks with consistent priorNotifiedScore
		const whPayloads = []
		const whServer = http.createServer(function (req, res) {
			let body = ""
			req.on("data", function (c) { body += c })
			req.on("end", function () {
				whPayloads.push(JSON.parse(body))
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ ok: true }))
			})
		})
		await new Promise(function (resolve) { whServer.listen(0, "127.0.0.1", resolve) })
		const whUrl = `http://127.0.0.1:${whServer.address().port}/wh`
		const multiList = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Multi Dest Watch",
			topics: ["NVDA"],
			destinations: {
				emails: ["a@example.com", "b@example.com"],
				webhooks: [{ url: whUrl }]
			},
			triggers: { min_delta: 0.05 },
			delivery: { cadence: "realtime", debounce_ms: 10 },
			topic_state: { "NVDA": { score: 0.50, at: now } }
		})
		dispatched.length = 0
		testDb.watchlists.updateTopicState(multiList.id, "NVDA", { score: 0.50, at: now - 8 * 86400000 })
		notifier.handleEvent("analyzed", {
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.48,
			new_score: 0.44,
			score_delta: -0.04,
			confidence: 0.9,
			reason: "Third sub-threshold step crossing -0.06 cumulative"
		})
		// While NVDA is pending in debouncers, checkStaleTopics must skip it
		const skippedStale = await notifier.checkStaleTopics({ now })
		assert.equal(skippedStale.filter(function(c) { return c.watchlist_id === multiList.id }).length, 0, "Pending debouncer entry must be skipped by checkStaleTopics")
		await notifier.flush()
		assert.equal(dispatched.length, 3, "All email destinations (stateful@example.com, a@example.com, b@example.com) receive the alert")
		const multiMails = dispatched.filter(function (d) { return d.to === "a@example.com" || d.to === "b@example.com" })
		assert.equal(multiMails.length, 2, "Both email destinations on multiList receive the alert")
		assert.ok(multiMails[0].text.includes("Since Alert:  -0.06 (+0.50 → +0.44)"))
		assert.ok(multiMails[1].text.includes("Since Alert:  -0.06 (+0.50 → +0.44)"))
		assert.equal(whPayloads.length, 1, "Webhook destination also receives the alert from the same single debouncer evaluation")
		assert.equal(whPayloads[0].previous_notified_score, 0.50)
		assert.equal(whPayloads[0].net_score_delta, -0.06)
		whServer.closeAllConnections()
		await new Promise(function (resolve) { whServer.close(resolve) })
		testDb.close()
	})
	await t.test("Notifier coalesces multi-article extraction batches as per-article cards without bogus 0.00 score delta", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("extract_coalesce@example.com")
		testDb.topics.upsert({ id: "NYC_RE_PROJECTS", owner_id: testUser.id, name: "NYC RE", match: "NYC", extract: { address: "Address", project_name: "Name" } })
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Art",
			topics: [`${testUser.id}/NYC_RE_PROJECTS`],
			destinations: { emails: ["extract_coalesce@example.com"] },
			delivery: { cadence: "realtime", debounce_ms: 20 }
		})
		const dispatched = []
		const notifier = createNotifier({
			db: testDb,
			appName: "Topical",
			debounceMs: 20,
			sendMail: async function(opts) {
				dispatched.push(opts)
			}
		})
		notifier.handleEvent("analyzed", {
			topic_id: "NYC_RE_PROJECTS",
			owner_id: testUser.id,
			confidence: 0.95,
			reason: "Goose Property secured $135M construction financing in Gowanus.",
			entities: { address: "172 Third Avenue, Gowanus, Brooklyn", project_name: "172 Third Avenue" },
			article: {
				id: "art_re_1",
				title: "Affinius Provides $135M Construction Loan for Brooklyn Multifamily",
				url: "https://example.com/gowanus-172"
			}
		})
		notifier.handleEvent("analyzed", {
			topic_id: "NYC_RE_PROJECTS",
			owner_id: testUser.id,
			confidence: 0.90,
			reason: "Office-to-condo conversion at 101 Franklin secured $305M financing.",
			entities: { address: "101 Franklin St, Tribeca, Manhattan", project_name: "101 Franklin" },
			article: {
				id: "art_re_2",
				title: "Tribeca office-to-condo conversion 101 Franklin secures $305M",
				url: "https://example.com/franklin-101"
			}
		})
		await notifier.flush()
		assert.equal(dispatched.length, 1)
		const mail = dispatched[0]
		assert.equal(mail.subject, "[Art] NYC_RE_PROJECTS - Signal Detected [2 updates]")
		assert.ok(!mail.subject.includes("(0.00)"), "Unscored coalesced email must not display (0.00)")
		const card1Start = mail.text.indexOf("1. Affinius Provides $135M")
		const card2Start = mail.text.indexOf("2. Tribeca office-to-condo conversion 101 Franklin")
		assert.ok(card1Start > 0 && card2Start > card1Start, "Cards must appear in order")
		const card1Body = mail.text.slice(card1Start, card2Start)
		const card2Body = mail.text.slice(card2Start)
		assert.ok(card1Body.includes("https://example.com/gowanus-172"))
		assert.ok(card1Body.includes("Goose Property secured $135M"))
		assert.ok(card1Body.includes("172 Third Avenue, Gowanus, Brooklyn"))
		assert.ok(!card1Body.includes("101 Franklin"))
		assert.ok(card2Body.includes("https://example.com/franklin-101"))
		assert.ok(card2Body.includes("101 Franklin secured $305M"))
		assert.ok(card2Body.includes("101 Franklin St, Tribeca, Manhattan"))
		assert.ok(!card2Body.includes("172 Third Avenue"))
		testDb.close()
	})
})

