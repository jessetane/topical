import test from "node:test"
import assert from "node:assert/strict"
import { openDb, users, sessions, topics, theses, articles, evaluations, sources, routing, cache, kv, runMigrations } from "../db/index.js"
import { init as initCache } from "../db/cache.js"

test("db/users and db/sessions - user creation, username derivation, and magic link session flow", function () {
	const testDb = openDb(":memory:")
	const user = testDb.users.findOrCreateByEmail("trader@example.com")
	assert.ok(user.id)
	assert.equal(user.email, "trader@example.com")
	assert.equal(user.username, "trader")
	assert.deepEqual(user.capabilities, [])

	const byName = testDb.users.getByUsername("trader")
	assert.ok(byName)
	assert.equal(byName.id, user.id)

	const renamed = testDb.users.updateUsername(user.id, "pro_trader")
	assert.equal(renamed.username, "pro_trader")

	const updatedUser = testDb.users.grantCapability(user.id, "admin")
	assert.deepEqual(updatedUser.capabilities, ["admin"])

	const session = testDb.sessions.create({
		identifier: user.email,
		channel: "email",
		ip: "127.0.0.1",
		ua: "test-agent"
	})
	assert.ok(session.id)
	assert.ok(session.token)
	assert.equal(session.verified, null)

	const fetchedBefore = testDb.sessions.getByToken(session.token)
	assert.equal(fetchedBefore.identifier, "trader@example.com")
	assert.equal(fetchedBefore.userId, null)
	assert.deepEqual(fetchedBefore.capabilities, [])

	const verified = testDb.sessions.verify({ id: session.id, userId: user.id })
	assert.ok(verified.verified)

	const fetchedAfter = testDb.sessions.getByToken(session.token)
	assert.equal(fetchedAfter.userId, user.id)
	assert.equal(fetchedAfter.email, "trader@example.com")
	assert.deepEqual(fetchedAfter.capabilities, ["admin"])

	const activeSessions = testDb.sessions.listVerifiedByUserId(user.id)
	assert.equal(activeSessions.length, 1)

	const revokedUser = testDb.users.revokeCapability(user.id, "admin")
	assert.deepEqual(revokedUser.capabilities, [])

	testDb.sessions.deleteByToken(session.token)
	assert.equal(testDb.sessions.getByToken(session.token), undefined)
	testDb.close()
})

test("db/topics and db/theses - topic lifecycle & thesis tracking", function () {
	const topic = topics.upsert({
		id: "BRAND_ACME",
		owner_id: "",
		name: "Acme Corp Brand Sentiment",
		extends: "EQUITY",
		keywords: ["Acme Corp", "Acme"]
	})
	assert.equal(topic.id, "BRAND_ACME")
	assert.equal(topic.name, "Acme Corp Brand Sentiment")
	assert.deepEqual(topic.keywords, ["Acme Corp", "Acme"])

	theses.upsert({
		topic_id: "BRAND_ACME",
		owner_id: "",
		score: 0.75,
		confidence: 0.90,
		thesis_summary: "Strong brand momentum following product launch.",
		top_drivers: ["Viral social launch", "Strong review reception"]
	})

	const thesis = theses.get("BRAND_ACME", "")
	assert.equal(thesis.score, 0.75)
	assert.equal(thesis.confidence, 0.90)
	assert.equal(thesis.top_drivers.length, 2)
})

test("db/sources - source registration and CRUD operations", function () {
	const src = sources.create({
		id: "sec_filings_custom",
		name: "Custom SEC Filings",
		description: "Pulls 8-K filings directly",
		mode: "pull",
		url: "https://example.com/sec/{tickers}",
		parameters: { forms: ["8-K"] },
		is_public: 1
	})
	assert.equal(src.id, "sec_filings_custom")
	assert.equal(src.mode, "pull")
	assert.equal(src.is_public, true)
	assert.deepEqual(src.parameters, { forms: ["8-K"] })

	const fetched = sources.get("sec_filings_custom", "")
	assert.ok(fetched)
	assert.equal(fetched.name, "Custom SEC Filings")

	const updated = sources.update("sec_filings_custom", "", {
		name: "Updated SEC Filings",
		mode: "push"
	})
	assert.equal(updated.name, "Updated SEC Filings")
	assert.equal(updated.mode, "push")

	const list = sources.list({ isPublic: true })
	assert.ok(list.length >= 1)

	const deleted = sources.delete("sec_filings_custom", "")
	assert.equal(deleted, true)
	assert.equal(sources.get("sec_filings_custom", ""), null)
})

test("db/evaluations - unified evaluations, shifts, entities, and baseline score", function () {
	const testDb = openDb(":memory:")
	testDb.evaluations.insert({
		article_id: "art-test-1",
		topic_id: "NVDA",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.5,
		score_delta: 0.5,
		significance: "MAJOR",
		reason: "Record earnings",
		entities: [{ ticker: "NVDA", revenue: 30000 }]
	})

	// Composite rollup has null article_id
	testDb.evaluations.insert({
		article_id: null,
		topic_id: "SPX",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.1,
		score_delta: 0.1,
		significance: "ROLLUP",
		reason: "Composite DAG rollup"
	})

	const shifts = testDb.evaluations.getShifts("NVDA", "", 10)
	assert.equal(shifts.length, 1)
	assert.equal(shifts[0].score_delta, 0.5)

	const spxShifts = testDb.evaluations.getShifts("SPX", "", 10)
	assert.equal(spxShifts.length, 1)
	assert.equal(spxShifts[0].article_id, null)

	const entities = testDb.evaluations.getEntitiesForTopic("NVDA", "", { limit: 10 })
	assert.equal(entities.length, 1)
	assert.equal(entities[0].entities[0].ticker, "NVDA")

	const baseline = testDb.evaluations.getBaselineScore("NVDA", "", 0)
	assert.equal(baseline, 0.0)
	testDb.close()
})

test("db/cache - sec_cik_map handles multi-ticker CIKs, duplicate tickers, and legacy migration", function () {
	cache.upsertCikMapping("0001652044", "GOOG", "Alphabet Inc.")
	cache.upsertCikMapping("0001652044", "GOOGL", "Alphabet Inc.")
	assert.equal(cache.getCikForTicker("GOOG"), "0001652044")
	assert.equal(cache.getCikForTicker("GOOGL"), "0001652044")

	cache.upsertCikMappingsBatch([
		{ cik: "0001111111", ticker: "TEST_DUP", title: "Old Entity" },
		{ cik: "0002222222", ticker: "TEST_DUP", title: "New Entity" },
		{ cik: "0003333333", ticker: "TEST_OTHER", title: "Other Entity" }
	])
	const dupRow = cache.getCikRowByTicker("TEST_DUP")
	assert.equal(dupRow.cik, "0002222222")
	assert.equal(dupRow.title, "New Entity")
	assert.equal(cache.getCikForTicker("TEST_OTHER"), "0003333333")

	const testDb = openDb(":memory:")
	testDb.sqlite.exec("DROP TABLE sec_cik_map;")
	testDb.sqlite.exec(`
		CREATE TABLE sec_cik_map (
			cik TEXT PRIMARY KEY,
			ticker TEXT UNIQUE,
			title TEXT,
			updated_at INTEGER
		);
		INSERT INTO sec_cik_map (cik, ticker, title, updated_at) VALUES ('0000320193', 'AAPL', 'Apple Inc.', 1000);
	`)
	initCache(testDb.sqlite)
	const tableInfo = testDb.sqlite.prepare("PRAGMA table_info(sec_cik_map)").all()
	const tickerCol = tableInfo.find(function(c) { return c.name === "ticker" })
	const cikCol = tableInfo.find(function(c) { return c.name === "cik" })
	assert.equal(tickerCol.pk, 1)
	assert.equal(cikCol.pk, 0)
	assert.equal(testDb.cache.getCikForTicker("AAPL"), "0000320193")
	testDb.cache.upsertCikMapping("0001652044", "GOOG", "Alphabet Inc.")
	testDb.cache.upsertCikMapping("0001652044", "GOOGL", "Alphabet Inc.")
	assert.equal(testDb.cache.getCikForTicker("GOOG"), "0001652044")
	assert.equal(testDb.cache.getCikForTicker("GOOGL"), "0001652044")
	testDb.close()
})

test("db/migrations - migration system runs migrations in sequence and tracks applied state", async function () {
	const testDb = openDb(":memory:")

	// Insert corrupted/legacy state before running migrations
	testDb.theses.upsert({
		topic_id: "HTGC",
		owner_id: "3",
		score: 0.45,
		confidence: 0.85,
		thesis_summary: "Recent update from bug period",
		top_drivers: ["Driver 1"]
	})

	testDb.theses.upsert({
		topic_id: "HTGC",
		owner_id: "",
		score: 0.00,
		confidence: 0.50,
		thesis_summary: "Older baseline",
		top_drivers: []
	})

	testDb.routing.insert({
		article_id: "art-1",
		topic_id: "HTGC",
		owner_id: "3",
		matched: 1
	})

	testDb.evaluations.insert({
		article_id: "art-1",
		topic_id: "HTGC",
		owner_id: "3",
		old_score: 0.00,
		new_score: 0.45,
		score_delta: 0.45,
		significance: "CRITICAL",
		reason: "Critical rally"
	})

	const user = testDb.users.create({ email: "user1@example.com" })
	const list = testDb.watchlists.create({
		user_id: user.id,
		name: "Tech List",
		topics: ["3/HTGC", { topic: "3/NVDA", owner_id: "3" }, "/AAPL"]
	})

	testDb.theses.upsert({
		topic_id: "/AAPL",
		owner_id: "",
		score: 0.70,
		confidence: 0.90,
		thesis_summary: "Leading slash thesis"
	})

	// Run migration system
	await runMigrations({ sqlite: testDb.sqlite, db: testDb })

	// Verify migrations table has migration 013
	const applied = testDb.sqlite.prepare("SELECT id FROM migrations ORDER BY id ASC").all()
	const appliedIds = applied.map(function(r) { return r.id })
	assert.ok(appliedIds.includes("001_legacy_column_backfills.js"))
	assert.ok(appliedIds.includes("002_migrate_global_namespace.js"))
	assert.ok(appliedIds.includes("003_reconcile_numeric_owners.js"))
	assert.ok(appliedIds.includes("004_strip_leading_slash_topics.js"))
	assert.ok(appliedIds.includes("013_clean_architecture_refactor.js"))

	// Check that theses for HTGC is merged into owner_id = ''
	const canonicalThesis = testDb.theses.get("HTGC", "")
	assert.equal(canonicalThesis.score, 0.45)
	assert.equal(canonicalThesis.thesis_summary, "Recent update from bug period")
	assert.equal(testDb.theses.get("HTGC", "3"), null)

	// Check that leading slash /AAPL was reconciled
	const aaplThesis = testDb.theses.get("AAPL", "")
	assert.equal(aaplThesis.score, 0.70)
	assert.equal(aaplThesis.thesis_summary, "Leading slash thesis")
	assert.equal(testDb.sqlite.prepare("SELECT * FROM theses WHERE topic_id = '/AAPL'").get(), undefined)

	// Check shifts retrieved from evaluation_logs
	const shiftRows = testDb.evaluations.getShifts("HTGC", "", 10)
	assert.equal(shiftRows.length, 1)
	assert.equal(shiftRows[0].owner_id, "")

	// Check evaluation and routing logs reconciled
	const evalRows = testDb.evaluations.getRecentForTopic("HTGC", "", 10)
	assert.equal(evalRows.length, 1)
	assert.equal(evalRows[0].owner_id, "")

	// Check watchlist topics cleaned
	const updatedList = testDb.watchlists.get(list.id)
	assert.deepEqual(updatedList.topics, ["HTGC", { topic: "NVDA", owner_id: "" }, "AAPL"])

	// Check sources table seeded
	const seededSources = testDb.sources.list({ isPublic: true })
	assert.ok(seededSources.find(function(s) { return s.id === "sec" }))
	assert.ok(seededSources.find(function(s) { return s.id === "finnhub" }))

	// Check shift_events table is dropped
	const shiftTable = testDb.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='shift_events'").get()
	assert.equal(shiftTable, undefined)

	// Check users table has username column
	const user1 = testDb.users.getByEmail("user1@example.com")
	assert.ok(user1.username)

	// Run migrations again to verify idempotency (no-op)
	await runMigrations({ sqlite: testDb.sqlite, db: testDb })

	testDb.close()
})
