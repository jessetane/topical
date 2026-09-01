import test from "node:test"
import assert from "node:assert/strict"
import { openDb, users, sessions, topics, theses, articles, evaluations, shifts, routing, cache, kv, runMigrations } from "../db/index.js"
import { init as initCache } from "../db/cache.js"

test("db/users and db/sessions - user creation and magic link session flow", function () {
	const user = users.findOrCreateByEmail("trader@example.com")
	assert.ok(user.id)
	assert.equal(user.email, "trader@example.com")
	assert.deepEqual(user.capabilities, [])

	const updatedUser = users.grantCapability(user.id, "admin")
	assert.deepEqual(updatedUser.capabilities, ["admin"])

	const session = sessions.create({
		identifier: user.email,
		channel: "email",
		ip: "127.0.0.1",
		ua: "test-agent"
	})
	assert.ok(session.id)
	assert.ok(session.token)
	assert.equal(session.verified, null)

	const fetchedBefore = sessions.getByToken(session.token)
	assert.equal(fetchedBefore.identifier, "trader@example.com")
	assert.equal(fetchedBefore.userId, null)
	assert.deepEqual(fetchedBefore.capabilities, [])

	const verified = sessions.verify({ id: session.id, userId: user.id })
	assert.ok(verified.verified)

	const fetchedAfter = sessions.getByToken(session.token)
	assert.equal(fetchedAfter.userId, user.id)
	assert.equal(fetchedAfter.email, "trader@example.com")
	assert.deepEqual(fetchedAfter.capabilities, ["admin"])

	const activeSessions = sessions.listVerifiedByUserId(user.id)
	assert.equal(activeSessions.length, 1)

	const revokedUser = users.revokeCapability(user.id, "admin")
	assert.deepEqual(revokedUser.capabilities, [])

	sessions.deleteByToken(session.token)
	assert.equal(sessions.getByToken(session.token), undefined)
})

test("db/topics and db/theses - topic lifecycle & thesis tracking", function () {
	const topic = topics.upsert({
		id: "BRAND_ACME",
		owner_id: "global",
		name: "Acme Corp Brand Sentiment",
		type: "BRAND",
		queries_json: { keywords: ["Acme Corp", "Acme"] }
	})
	assert.equal(topic.id, "BRAND_ACME")
	assert.equal(topic.name, "Acme Corp Brand Sentiment")

	theses.upsert({
		topic_id: "BRAND_ACME",
		owner_id: "global",
		score: 0.75,
		confidence: 0.90,
		thesis_summary: "Strong brand momentum following product launch.",
		top_drivers: ["Viral social launch", "Strong review reception"]
	})

	const thesis = theses.get("BRAND_ACME", "global")
	assert.equal(thesis.score, 0.75)
	assert.equal(thesis.confidence, 0.90)
	assert.equal(thesis.top_drivers.length, 2)
})

test("db/cache - sec_cik_map handles multi-ticker CIKs, duplicate tickers, and legacy migration", function () {
	// 1. Multiple tickers mapping to same CIK (e.g. GOOG and GOOGL)
	cache.upsertCikMapping("0001652044", "GOOG", "Alphabet Inc.")
	cache.upsertCikMapping("0001652044", "GOOGL", "Alphabet Inc.")
	assert.equal(cache.getCikForTicker("GOOG"), "0001652044")
	assert.equal(cache.getCikForTicker("GOOGL"), "0001652044")

	// 2. Batch upsert with duplicate tickers across different CIKs (resolves without constraint errors)
	cache.upsertCikMappingsBatch([
		{ cik: "0001111111", ticker: "TEST_DUP", title: "Old Entity" },
		{ cik: "0002222222", ticker: "TEST_DUP", title: "New Entity" },
		{ cik: "0003333333", ticker: "TEST_OTHER", title: "Other Entity" }
	])
	const dupRow = cache.getCikRowByTicker("TEST_DUP")
	assert.equal(dupRow.cik, "0002222222")
	assert.equal(dupRow.title, "New Entity")
	assert.equal(cache.getCikForTicker("TEST_OTHER"), "0003333333")

	// 3. Legacy schema migration test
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
	// Run init to trigger schema migration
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

	testDb.shifts.insert({
		id: "shift-123",
		topic_id: "HTGC",
		owner_id: "3",
		old_score: 0.00,
		new_score: 0.45,
		score_delta: 0.45,
		significance: "CRITICAL",
		summary: "Shift event"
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

	testDb.shifts.insert({
		id: "shift-slash",
		topic_id: "/AAPL",
		owner_id: "",
		old_score: 0.00,
		new_score: 0.70,
		score_delta: 0.70,
		significance: "CRITICAL",
		summary: "Slash shift event"
	})

	// Run migration system
	await runMigrations({ sqlite: testDb.sqlite, db: testDb })

	// Verify migrations table has all 4 migrations recorded
	const applied = testDb.sqlite.prepare("SELECT id FROM migrations ORDER BY id ASC").all()
	const appliedIds = applied.map(function(r) { return r.id })
	assert.ok(appliedIds.includes("001_legacy_column_backfills.js"))
	assert.ok(appliedIds.includes("002_migrate_global_namespace.js"))
	assert.ok(appliedIds.includes("003_reconcile_numeric_owners.js"))
	assert.ok(appliedIds.includes("004_strip_leading_slash_topics.js"))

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

	// Check shift events reconciled
	const shiftRows = testDb.shifts.getRecent("HTGC", "", 10)
	assert.equal(shiftRows.length, 1)
	assert.equal(shiftRows[0].owner_id, "")

	const aaplShiftRows = testDb.shifts.getRecent("AAPL", "", 10)
	assert.equal(aaplShiftRows.length, 1)
	assert.equal(aaplShiftRows[0].topic_id, "AAPL")

	// Check evaluation and routing logs reconciled
	const evalRows = testDb.evaluations.getRecentForTopic("HTGC", "", 10)
	assert.equal(evalRows.length, 1)
	assert.equal(evalRows[0].owner_id, "")

	// Check watchlist topics cleaned
	const updatedList = testDb.watchlists.get(list.id)
	assert.deepEqual(updatedList.topics, ["HTGC", { topic: "NVDA", owner_id: "" }, "AAPL"])

	// Now insert a legitimate numeric owner (e.g. user 999) AFTER migrations ran
	testDb.theses.upsert({
		topic_id: "FUTURE_NUMERIC",
		owner_id: "999",
		score: 0.99,
		confidence: 0.99,
		thesis_summary: "Future legitimate numeric tenant"
	})

	// Run migrations again to verify idempotency (no-op)
	await runMigrations({ sqlite: testDb.sqlite, db: testDb })

	// Verify owner 999 is preserved and not touched
	assert.equal(testDb.theses.get("FUTURE_NUMERIC", "999").score, 0.99)
	assert.equal(testDb.theses.get("FUTURE_NUMERIC", ""), null)

	testDb.close()
})
