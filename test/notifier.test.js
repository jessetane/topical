import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import crypto from "node:crypto"
import { createDb } from "../db/index.js"
import { createNotifier } from "../notify.js"
import { Engine } from "../index.js"

async function startWebhookServer (t) {
	const requests = []
	const server = http.createServer(function (req, res) {
		let body = ""
		req.on("data", function (chunk) { body += chunk })
		req.on("end", function () {
			requests.push({ headers: req.headers, body: JSON.parse(body) })
			res.writeHead(200, { "content-type": "application/json" })
			res.end(JSON.stringify({ ok: true }))
		})
	})
	await new Promise(function (resolve) { server.listen(0, "127.0.0.1", resolve) })
	t.after(async function () {
		server.closeAllConnections()
		await new Promise(function (resolve) { server.close(resolve) })
	})
	return { url: `http://127.0.0.1:${server.address().port}/wh`, requests }
}

test("Notifier Fan-out, Coalescing & Webhook Suite", async function (t) {
	const db = createDb(":memory:")
	t.after(function () {
		db.close()
	})
	const user = db.users.findOrCreateByEmail("analyst@example.com")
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
			reason: "Minor chip upgrade"
		})
		// Eval 2: ACI delta = +0.08 (should TRIGGER for Alex because ACI inherits 0.05) with triggering article
		notifier.handleEvent("analyzed", {
			topic_id: "ACI",
			owner_id: "",
			old_score: 0.00,
			new_score: 0.08,
			score_delta: 0.08,
			reason: "Grocery sales rise",
			trigger_article_ids: ["art_aci_123"]
		})
		await notifier.flush()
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
			reason: "Major data center blowout earnings"
		})
		await notifier.flush()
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
		await notifier.flush()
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
		await notifier.flush()
		assert.equal(dispatched.length, 1)
		const emailText = dispatched[0].text
		assert.ok(emailText.includes("Constituent Drivers:"), "Must include Constituent Drivers section")
		assert.ok(emailText.includes("AAPL (-0.30 | +0.20 → -0.10) [Weight: 30.0%, Impact: -0.090] [TOP NEGATIVE DRIVER]"), "Must show AAPL as the shift driver that caused the -0.09 drop")
		assert.ok(!emailText.includes("NVDA (+0.70"), "Must NOT show stale 24h NVDA move when NVDA did not move in this shift")
		testDb.close()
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
			match: true,
			confidence: 0.95,
			reason: "Topping out reached for Gowanus development.",
			entities: {
				project_name: "The Mill Building",
				address: "450 Union St",
				developer: null,
				interior_designer: undefined,
				common_areas: ""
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
			match: false,
			confidence: 0.99,
			reason: "Article does not match criteria."
		})
		await notifier.flush()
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
	await t.test("Webhook delivery dispatches HMAC-SHA256 signature in X-Signature", async function (subT) {
		const webhookSecret = "whsec_test_secret_123"
		const wh = await startWebhookServer(subT)
		const testDb = createDb(":memory:")
		subT.after(function () { testDb.close() })
		const testUser = testDb.users.findOrCreateByEmail("wh@example.com")
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Webhook Watchlist",
			topics: ["AAPL"],
			destinations: {
				webhooks: [{ url: wh.url, secret: webhookSecret }]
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
		await notifier.flush()
		const receivedReq = wh.requests[0]
		assert.ok(receivedReq, "Webhook request should be received")
		assert.equal(receivedReq.body.event, "analyzed")
		assert.equal(receivedReq.body.topic, "AAPL")
		assert.equal(receivedReq.body.score_delta, 0.15)
		const signatureHeader = receivedReq.headers["x-signature"]
		assert.ok(signatureHeader, "X-Signature header should be present")
		const expectedHmac = crypto.createHmac("sha256", webhookSecret).update(JSON.stringify(receivedReq.body)).digest("hex")
		assert.equal(signatureHeader, `sha256=${expectedHmac}`)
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
		await notifier.flush()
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
			match: true,
			confidence: 0.92,
			entities: [{ property: "123 Broadway" }]
		})
		await notifier.flush()
		assert.equal(dispatched.length, 1, "Zero-delta on scored topic ABNB must not trigger Signal Detected email")
		assert.ok(dispatched[0].subject.includes("nyc_commercial_leads - Signal Detected"))
		testDb.close()
	})
	await t.test("Notifier uses synthesized_at timestamp for synthesized email and webhook payloads", async function (subT) {
		const synthTs = 1715000000000
		const decayTs = 1710000000000
		const wh = await startWebhookServer(subT)
		const testDb = createDb(":memory:")
		subT.after(function () { testDb.close() })
		const testUser = testDb.users.findOrCreateByEmail("synthts@example.com", { capabilities: ["paid"] })
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "Synth Timestamp Watch",
			topics: ["NVDA"],
			destinations: {
				emails: ["synthts@example.com"],
				webhooks: [{ url: wh.url }]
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
		await notifier.flush()
		assert.equal(dispatched.length, 1)
		assert.ok(dispatched[0].text.includes(new Date(synthTs).toISOString()), "Synthesized email must use synthesized_at rather than old decay updated_at")
		const receivedWebhook = wh.requests[0]?.body
		assert.ok(receivedWebhook)
		assert.equal(receivedWebhook.timestamp, synthTs, "Synthesized webhook must use synthesized_at rather than old decay updated_at")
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
		await notifier.flush()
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
	await t.test("Watchlist topic_state seeding on create/update, cumulative cross-rollup threshold gating, and 7-day staggered decay check-in", async function (subT) {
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
		testDb.topicState.upsert({ topic_id: "NVDA", owner_id: "", score: 0.90, confidence: 0.9, updated_at: now })
		testDb.watchlists.update(list.id, {
			topics: ["SPX", "NVDA", "UNSCORED_NEW"]
		})
		testDb.watchlists.updateTopicState(list.id, "SPX", { score: 0.50, at: now })
		testDb.watchlists.updateTopicState(list.id, "NVDA", { score: 0.90, at: now })
		testDb.watchlists.updateTopicState(list.id, "UNSCORED_NEW", { score: 0.0, at: now })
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
		// 5. Single debouncer per (watchlist, topic) fans out across multiple emails and webhooks with consistent priorNotifiedScore
		const wh = await startWebhookServer(subT)
		const multiList = testDb.watchlists.create({
			user_id: testUser.id,
			name: "Multi Dest Watch",
			topics: ["NVDA"],
			destinations: {
				emails: ["a@example.com", "b@example.com"],
				webhooks: [{ url: wh.url }]
			},
			triggers: { min_delta: 0.05 },
			delivery: { cadence: "realtime", debounce_ms: 10 }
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
		const whPayloads = wh.requests.map(function (r) { return r.body })
		assert.equal(whPayloads.length, 1, "Webhook destination also receives the alert from the same single debouncer evaluation")
		assert.equal(whPayloads[0].previous_notified_score, 0.50)
		assert.equal(whPayloads[0].net_score_delta, -0.06)
		testDb.close()
	})
	await t.test("Notifier coalesces multi-article extraction batches as per-article cards without bogus 0.00 score delta", async function () {
		const testDb = createDb(":memory:")
		const testUser = testDb.users.findOrCreateByEmail("extract_coalesce@example.com")
		testDb.topics.upsert({ id: "NYC_RE_PROJECTS", owner_id: testUser.id, name: "NYC RE", match: "NYC", extract: { address: "Address", project_name: "Name" } })
		testDb.watchlists.create({
			user_id: testUser.id,
			name: "NYC RE",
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
		assert.equal(mail.subject, "[NYC RE] NYC_RE_PROJECTS - Signal Detected [2 updates]")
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

test("notifier.flush() immediately dispatches pending debounced watchlist notifications without waiting for debounce_ms", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	const user = db.users.findOrCreateByEmail("flush-admin@example.com")
	db.users.grantCapability(user.id, "admin")
	db.users.grantCapability(user.id, "paid")
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})
	db.watchlists.create({
		user_id: user.id,
		name: "Long Debounce Alerts",
		topics: ["ACI"],
		triggers: { min_delta: 0.01, min_confidence: 0.0 },
		destinations: { emails: ["flush@example.com"], webhooks: [] },
		delivery: { cadence: "realtime", debounce_ms: 60000 }
	})
	const sentEmails = []
	const engine = new Engine({ db, topics: ["ACI"] })
	const notifier = createNotifier({
		db,
		debounceMs: 60000,
		sendMail: async function(mail) {
			sentEmails.push(mail)
		}
	})
	notifier.attachToEngine(engine)
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			const out = []
			for (const t of candidateTopics) {
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: 0,
					new_score: 0.5,
					score_delta: 0.5,
					confidence: 0.9,
					reason: `Scored ${article.id}`,
					created_at: article.published_at || Date.now()
				})
				const stateObj = { topic_id: t.id, owner_id: t.owner_id || "", score: 0.5, confidence: 0.9, thesis: "Thesis" }
				d.topicState.upsert(stateObj)
				out.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: t.id,
					state: stateObj,
					analyzed: { old_score: 0, new_score: 0.5, score_delta: 0.5, confidence: 0.9, reason: `Scored ${article.id}` },
					isShift: true,
					score_delta: 0.5,
					match: true
				})
			}
			return out
		}
	}
	db.articles.insert({
		id: "art_flush_1",
		title: "Albertsons Immediate Flush Test",
		content: "Immediate flush test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: Date.now() - 1000
	})
	await engine.backfillUnevaluatedArticles(["ACI"], { lookbackMs: 3 * 86400000, notify: true })
	assert.equal(sentEmails.length, 0, "Email should still be buffered in debouncer before flush()")
	await notifier.flush()
	assert.equal(sentEmails.length, 1, "notifier.flush() must immediately dispatch buffered email notifications")
	assert.equal(sentEmails[0].to, "flush@example.com")
	engine.stop()
	db.close()
})
