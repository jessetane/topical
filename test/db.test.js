import test from "node:test"
import assert from "node:assert/strict"
import { openDb, users, sessions, topics, theses, articles, evaluations, shifts, routing, cache, kv } from "../db/index.js"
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
