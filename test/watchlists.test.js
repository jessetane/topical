import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { createNotifier } from "../notify.js"
import { createHttpHandler } from "../http.js"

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
			owner_id: "global",
			old_score: 0.10,
			new_score: 0.25,
			score_delta: 0.15,
			significance: "MODERATE",
			summary: "Minor chip upgrade"
		})

		// Shift 2: ACI delta = +0.08 (should TRIGGER for Alex because ACI inherits 0.05) with triggering article
		notifier.handleShift({
			topic_id: "ACI",
			owner_id: "global",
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
			owner_id: "global",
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

		// 1. POST /api/watchlists
		const createRes = await makeReq("POST", "/api/watchlists", {
			name: "Tech Giants",
			topics: ["NVDA", "MSFT", { topic: "AAPL", min_delta: 0.12 }],
			min_delta: 0.08
		})
		assert.equal(createRes.status, 201)
		const createdData = createRes.json()
		assert.equal(createdData.name, "Tech Giants")
		const listId = createdData.id

		// 2. GET /api/watchlists (enriched)
		const listRes = await makeReq("GET", "/api/watchlists")
		assert.equal(listRes.status, 200)
		const listData = listRes.json()
		const found = listData.find(function(l) { return l.id === listId })
		assert.ok(found)
		assert.equal(found.topics.length, 3)

		// 3. PUT /api/watchlists/:id
		const updateRes = await makeReq("PUT", `/api/watchlists/${listId}`, {
			name: "Tech Giants & Chips"
		})
		assert.equal(updateRes.status, 200)
		assert.equal(updateRes.json().name, "Tech Giants & Chips")

		// 4. DELETE /api/watchlists/:id
		const deleteRes = await makeReq("DELETE", `/api/watchlists/${listId}`)
		assert.equal(deleteRes.status, 200)
		assert.equal(deleteRes.json().ok, true)
	})

	await t.test("Engine dynamically updates and recomputes watched topics when watchlists change", async function () {
		const { SentinelEngine } = await import("../index.js")
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("analyst@example.com")
		const engine = new SentinelEngine({
			topics: ["global/SPX"],
			dbPath: ":memory:"
		})
		engine.store.bundle = testDb
		engine.store.watchlists = testDb.watchlists

		// Initial: SPX (explicit)
		engine.loadActiveWatchlistTopics()
		assert.ok(engine.watchedTopics.has("global/SPX"))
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
		assert.ok(engine.watchedTopics.has("global/SPX"))
		assert.ok(engine.watchedTopics.has("global/NVDA"))
		assert.ok(engine.watchedTopics.has("global/AAPL"))
		assert.equal(engine.watchedTopics.size, 3)

		// Update watchlist: remove NVDA, keep AAPL
		testDb.watchlists.update(list.id, {
			topics: ["AAPL"]
		})

		await engine.reloadWatchlists()
		assert.ok(engine.watchedTopics.has("global/SPX"))
		assert.ok(engine.watchedTopics.has("global/AAPL"))
		assert.ok(!engine.watchedTopics.has("global/NVDA"), "NVDA should be removed from watched topics after watchlist update")
		assert.equal(engine.watchedTopics.size, 2)

		// Calling getActiveLeafTopics also syncs/recomputes before poll
		testDb.watchlists.delete(list.id)
		await engine.getActiveLeafTopics()
		assert.ok(engine.watchedTopics.has("global/SPX"))
		assert.ok(!engine.watchedTopics.has("global/AAPL"), "AAPL should be removed after watchlist deletion")
		assert.equal(engine.watchedTopics.size, 1)

		testDb.close()
	})
})
