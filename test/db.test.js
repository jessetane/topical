import test from "node:test"
import assert from "node:assert/strict"
import { createDb, runMigrations } from "../db/index.js"
import { isAdmin, hasCapability, isPaid } from "../db/users.js"

test("db/users and db/sessions - user creation, username derivation, and unified session lifecycle", function () {
	const testDb = createDb(":memory:")
	const user = testDb.users.findOrCreateByEmail("trader@example.com")
	assert.ok(user.id)
	assert.equal(user.email, "trader@example.com")
	assert.equal(user.username, "trader")
	assert.deepEqual(user.capabilities, [])
	const byName = testDb.users.getByUsername("trader")
	assert.ok(byName)
	assert.equal(byName.id, user.id)
	const renamed = testDb.users.updateProfile(user.id, { username: "pro_trader" })
	assert.equal(renamed.username, "pro_trader")
	const updatedUser = testDb.users.grantCapability("trader@example.com", "admin")
	assert.deepEqual(updatedUser.capabilities, ["admin"])
	const session = testDb.sessions.create(user.id, {
		type: "bearer",
		ip: "127.0.0.1",
		user_agent: "test-agent"
	})
	assert.ok(session.id)
	assert.ok(session.token)
	const fetched = testDb.sessions.get(session.token)
	assert.equal(fetched.userId, user.id)
	assert.equal(fetched.email, "trader@example.com")
	assert.deepEqual(fetched.capabilities, ["admin"])
	const activeSessions = testDb.sessions.list(user.id)
	assert.equal(activeSessions.length, 1)
	const revokedUser = testDb.users.revokeCapability("pro_trader", "admin")
	assert.deepEqual(revokedUser.capabilities, [])
	const setByEmail = testDb.users.setCapabilities("trader@example.com", ["paid"])
	assert.deepEqual(setByEmail.capabilities, ["paid"])
	testDb.sessions.delete(session.token)
	assert.equal(testDb.sessions.get(session.token), null)
	testDb.close()
})

test("db/topics and db/topic_state - topic lifecycle & state tracking", function () {
	const testDb = createDb(":memory:")
	const topic = testDb.topics.upsert({
		id: "BRAND_ACME",
		owner_id: "",
		name: "Acme Corp Brand Sentiment",
		extends: "equity"
	})
	assert.equal(topic.id, "BRAND_ACME")
	assert.equal(topic.name, "Acme Corp Brand Sentiment")
	testDb.topicState.upsert({
		topic_id: "BRAND_ACME",
		owner_id: "",
		score: 0.75,
		confidence: 0.90,
		thesis: "Strong brand momentum following product launch.",
		top_drivers: ["Viral social launch", "Strong review reception"]
	})
	const state = testDb.topicState.get("BRAND_ACME", "")
	assert.equal(state.score, 0.75)
	assert.equal(state.confidence, 0.90)
	assert.equal(state.top_drivers.length, 2)
	testDb.close()
})

test("db/sources - source registration and CRUD operations", function () {
	const testDb = createDb(":memory:")
	const src = testDb.sources.create({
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
	const fetched = testDb.sources.get("sec_filings_custom", "")
	assert.ok(fetched)
	assert.equal(fetched.name, "Custom SEC Filings")
	const updated = testDb.sources.update("sec_filings_custom", "", {
		name: "Updated SEC Filings",
		mode: "push"
	})
	assert.equal(updated.name, "Updated SEC Filings")
	assert.equal(updated.mode, "push")
	const list = testDb.sources.list({ isPublic: true })
	assert.ok(list.length >= 1)
	const deleted = testDb.sources.delete("sec_filings_custom", "")
	assert.equal(deleted, true)
	assert.equal(testDb.sources.get("sec_filings_custom", ""), null)
	testDb.close()
})

test("db/logs - unified logs, shifts, entities, and baseline score", function () {
	const testDb = createDb(":memory:")
	testDb.logs.insert({
		event: "analyzed",
		article_id: "art-test-1",
		topic_id: "NVDA",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.5,
		score_delta: 0.5,
		reason: "Record earnings",
		entities: [{ ticker: "NVDA", revenue: 30000 }]
	})
	// Composite rollup has null article_id
	testDb.logs.insert({
		event: "synthesized",
		article_id: null,
		topic_id: "SPX",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.1,
		score_delta: 0.1,
		reason: "Composite DAG rollup"
	})
	const shifts = testDb.logs.getShifts("NVDA", "", 10)
	assert.equal(shifts.length, 1)
	assert.equal(shifts[0].score_delta, 0.5)
	const spxShifts = testDb.logs.getShifts("SPX", "", 10)
	assert.equal(spxShifts.length, 1)
	assert.equal(spxShifts[0].article_id, null)
	const entities = testDb.logs.list({ topicId: "NVDA", ownerId: "", hasEntities: true, limit: 10 })
	assert.equal(entities.length, 1)
	assert.equal(entities[0].entities[0].ticker, "NVDA")
	const baseline = testDb.logs.getBaselineScore("NVDA", "", 0)
	assert.equal(baseline, 0.0)
	const planRows = testDb.sqlite.prepare("EXPLAIN QUERY PLAN SELECT l.*, a.title FROM logs l LEFT JOIN topics t ON l.owner_id = t.owner_id AND l.topic_id = t.id LEFT JOIN articles a ON l.article_id = a.id WHERE l.owner_id = ? AND l.topic_id = ? ORDER BY l.created_at DESC, l.id DESC LIMIT 20 OFFSET 0").all("", "NVDA")
	const planSummary = planRows.map(function(r) { return r.detail }).join(" | ")
	assert.ok(planSummary.includes("idx_logs_topic_created"), `Expected idx_logs_topic_created in plan: ${planSummary}`)
	assert.ok(!planSummary.includes("USE TEMP B-TREE"), `Expected no TEMP B-TREE sort in plan: ${planSummary}`)
	const errPlanRows = testDb.sqlite.prepare("EXPLAIN QUERY PLAN SELECT l.*, a.title FROM logs l LEFT JOIN topics t ON l.owner_id = t.owner_id AND l.topic_id = t.id LEFT JOIN articles a ON l.article_id = a.id WHERE (l.owner_id = '' OR l.owner_id = ? OR t.is_public = 1) AND l.event = ? ORDER BY l.created_at DESC, l.id DESC LIMIT 50 OFFSET 0").all("u1", "error")
	const errPlanSummary = errPlanRows.map(function(r) { return r.detail }).join(" | ")
	assert.ok(errPlanSummary.includes("idx_logs_event_created"), `Expected idx_logs_event_created in plan: ${errPlanSummary}`)
	assert.ok(!errPlanSummary.includes("USE TEMP B-TREE"), `Expected no TEMP B-TREE sort in error plan: ${errPlanSummary}`)
	const artPlanRows = testDb.sqlite.prepare("EXPLAIN QUERY PLAN SELECT a.rowid AS seq, a.* FROM articles a ORDER BY a.published_at DESC, a.id DESC LIMIT 20 OFFSET 0").all()
	const artPlanSummary = artPlanRows.map(function(r) { return r.detail }).join(" | ")
	assert.ok(artPlanSummary.includes("idx_articles_published_id"), `Expected idx_articles_published_id in plan: ${artPlanSummary}`)
	assert.ok(!artPlanSummary.includes("USE TEMP B-TREE"), `Expected no TEMP B-TREE sort in articles plan: ${artPlanSummary}`)
	const topicArtPlanRows = testDb.sqlite.prepare("EXPLAIN QUERY PLAN SELECT a.rowid AS seq, a.* FROM logs l JOIN articles a ON a.id = l.article_id WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed' ORDER BY l.created_at DESC, l.id DESC LIMIT 20 OFFSET 0").all("", "NVDA")
	const topicArtPlanSummary = topicArtPlanRows.map(function(r) { return r.detail }).join(" | ")
	assert.ok(topicArtPlanSummary.includes("idx_logs_topic_event"), `Expected idx_logs_topic_event in topic articles plan: ${topicArtPlanSummary}`)
	assert.ok(!topicArtPlanSummary.includes("USE TEMP B-TREE"), `Expected no TEMP B-TREE sort in topic articles plan: ${topicArtPlanSummary}`)
	testDb.close()
})

test("db/migrations - migration system runs migrations in sequence and tracks applied state", async function () {
	const testDb = createDb(":memory:")
	// Insert state before running migrations
	testDb.topicState.upsert({
		topic_id: "HTGC",
		owner_id: "3",
		score: 0.45,
		confidence: 0.85,
		thesis: "Recent update from bug period",
		top_drivers: ["Driver 1"]
	})
	testDb.topicState.upsert({
		topic_id: "HTGC",
		owner_id: "",
		score: 0.00,
		confidence: 0.50,
		thesis: "Older baseline",
		top_drivers: []
	})
	testDb.logs.insert({
		event: "analyzed",
		article_id: "art-1",
		topic_id: "HTGC",
		owner_id: "3",
		old_score: 0.00,
		new_score: 0.45,
		score_delta: 0.45,
		reason: "Critical rally"
	})
	const user = testDb.users.create({ email: "user1@example.com" })
	const list = testDb.watchlists.create({
		user_id: user.id,
		name: "Tech List",
		topics: ["3/HTGC", { topic: "3/NVDA", owner_id: "3" }, "/AAPL"]
	})
	testDb.topicState.upsert({
		topic_id: "/AAPL",
		owner_id: "",
		score: 0.70,
		confidence: 0.90,
		thesis: "Leading slash thesis"
	})
	// Run migration system
	await runMigrations({ sqlite: testDb.sqlite, db: testDb })
	// Verify migrations table has migration 014 and 023
	const applied = testDb.sqlite.prepare("SELECT id FROM migrations ORDER BY id ASC").all()
	const appliedIds = applied.map(function(r) { return r.id })
	assert.ok(appliedIds.includes("001_legacy_column_backfills.js"))
	assert.ok(appliedIds.includes("002_migrate_global_namespace.js"))
	assert.ok(appliedIds.includes("003_reconcile_numeric_owners.js"))
	assert.ok(appliedIds.includes("004_strip_leading_slash_topics.js"))
	assert.ok(appliedIds.includes("013_clean_architecture_refactor.js"))
	assert.ok(appliedIds.includes("014_unify_logs_and_topic_state.js"))
	assert.ok(appliedIds.includes("015_migrate_topics_to_3_stage.js"))
	assert.ok(appliedIds.includes("016_clean_legacy_signal_scoring_rules.js"))
	assert.ok(appliedIds.includes("023_flatten_topics_and_unify_logs.js"))
	assert.ok(appliedIds.includes("025_add_synthesized_at.js"))
	// Check that topicState for HTGC is accessible
	const canonicalState = testDb.topicState.get("HTGC", "")
	assert.ok(canonicalState)
	// Check shifts retrieved from logs
	const shiftRows = testDb.logs.getShifts("HTGC", "", 10)
	assert.ok(shiftRows.length >= 1)
	// Check logs reconciled
	const recentRows = testDb.logs.getRecentForTopic("HTGC", "", 10)
	assert.ok(recentRows.length >= 1)
	// Check watchlist topics cleaned
	const updatedList = testDb.watchlists.get(list.id)
	assert.deepEqual(updatedList.topics, ["HTGC", { topic: "NVDA", owner_id: "" }, "AAPL"])
	// Check sources table seeded
	const seededSources = testDb.sources.list({ isPublic: true })
	assert.ok(seededSources.find(function(s) { return s.id === "sec" }))
	assert.equal(seededSources.find(function(s) { return s.id === "finnhub_general" }), undefined)
	assert.equal(seededSources.find(function(s) { return s.id === "finnhub_company" }), undefined)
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

test("db/users multi-identity, MFA required_factors, and mergeUsers domain migration", function () {
	const testDb = createDb(":memory:")
	const alice = testDb.users.ensureUserAndIdentity("email", "alice@example.com")
	const bob = testDb.users.ensureUserAndIdentity("email", "bob@example.com")
	testDb.users.grantCapability(bob.id, "paid")
	// Link a second email and a phone to Alice and test profile/contact invariants
	testDb.users.ensureUserAndIdentity("email", "alice.work@example.com", alice.id)
	testDb.users.ensureUserAndIdentity("phone", "+15550001111", alice.id)
	const aliceIdentities = testDb.users.listIdentities(alice.id)
	assert.equal(aliceIdentities.length, 3)
	assert.equal(aliceIdentities.filter(function (i) { return i.is_profile }).length, 1)
	assert.equal(aliceIdentities.filter(function (i) { return i.is_contact }).length, 1)
	assert.throws(function () {
		testDb.users.updateIdentity(alice.id, aliceIdentities[0].id, { is_profile: false })
	}, /Profile cannot be unset directly/)
	assert.throws(function () {
		testDb.users.updateIdentity(alice.id, aliceIdentities[0].id, { is_contact: false })
	}, /Contact cannot be unset directly/)
	testDb.users.updateIdentity(alice.id, aliceIdentities[2].id, { is_profile: true, is_contact: true })
	const switched = testDb.users.listIdentities(alice.id)
	assert.equal(switched.filter(function (i) { return i.is_profile }).length, 1)
	assert.equal(switched.filter(function (i) { return i.is_contact }).length, 1)
	assert.equal(switched[2].is_profile, true)
	assert.equal(switched[2].is_contact, true)
	assert.equal(testDb.users.unlinkIdentity(alice.id, aliceIdentities[2].id), true)
	const afterPhoneUnlink = testDb.users.listIdentities(alice.id)
	assert.equal(afterPhoneUnlink.length, 2)
	assert.equal(afterPhoneUnlink.filter(function (i) { return i.is_profile }).length, 1)
	assert.equal(afterPhoneUnlink.filter(function (i) { return i.is_contact }).length, 1)
	const updatedAlice = testDb.users.updateSecuritySettings(alice.id, { required_factors: 2 })
	assert.equal(updatedAlice.required_factors, 2)
	// Cannot unlink when identities.length <= required_factors
	assert.throws(function () {
		testDb.users.unlinkIdentity(alice.id, afterPhoneUnlink[1].id)
	}, /requires at least 2/)
	// Lower required_factors back to 1, then unlink succeeds
	testDb.users.updateSecuritySettings(alice.id, { required_factors: 1 })
	assert.equal(testDb.users.unlinkIdentity(alice.id, afterPhoneUnlink[1].id), true)
	assert.equal(testDb.users.listIdentities(alice.id).length, 1)
	// Seed domain objects for Bob (topics, topic_state, logs, sources, watchlists, sessions)
	testDb.topics.upsert({ id: "BOB_PRIVATE", owner_id: bob.id, name: "Bob Topic", is_public: 0 })
	testDb.topics.upsert({
		id: "BOB_COMP",
		owner_id: bob.id,
		name: "Bob Composite",
		dependencies: { [`${bob.id}/BOB_PRIVATE`]: 1.0 },
		themes: [`${bob.id}/BOB_PRIVATE`],
		is_public: 0
	})
	testDb.topicState.upsert({ topic_id: "BOB_PRIVATE", owner_id: bob.id, score: 0.55, confidence: 0.9, thesis: "Bob thesis" })
	testDb.topicState.upsert({
		topic_id: "BOB_COMP",
		owner_id: bob.id,
		score: 0.55,
		confidence: 0.9,
		factor_attribution: { [`${bob.id}/BOB_PRIVATE`]: { norm_weight: 1.0, score: 0.55 } }
	})
	testDb.logs.insert({ event: "analyzed", article_id: "art_bob_1", topic_id: "BOB_PRIVATE", owner_id: bob.id, score_delta: 0.55 })
	// Cross-event collision: Alice has 'analyzed' and Bob has 'duplicate' for the same (article_id, topic_id)
	testDb.logs.insert({ event: "analyzed", article_id: "art_shared_dup", topic_id: "SHARED_T", owner_id: alice.id, score_delta: 0.2 })
	testDb.logs.insert({ event: "duplicate", article_id: "art_shared_dup", topic_id: "SHARED_T", owner_id: bob.id, score_delta: 0 })
	// Colliding topic ID: both Alice and Bob have topic 'COLLIDE_T' with different logs
	testDb.topics.upsert({ id: "COLLIDE_T", owner_id: alice.id, name: "Alice Collide" })
	testDb.topics.upsert({ id: "COLLIDE_T", owner_id: bob.id, name: "Bob Collide" })
	testDb.logs.insert({ event: "analyzed", article_id: "art_alice_collide", topic_id: "COLLIDE_T", owner_id: alice.id, score_delta: 0.3 })
	testDb.logs.insert({ event: "analyzed", article_id: "art_bob_collide", topic_id: "COLLIDE_T", owner_id: bob.id, score_delta: -0.4 })
	testDb.sources.create({ id: "bob_push", owner_id: bob.id, name: "Bob Push", mode: "push" })
	const bobWl = testDb.watchlists.create({
		user_id: bob.id,
		name: "Bob WL",
		topics: [`${bob.id}/BOB_PRIVATE`, { topic: `${bob.id}/BOB_COMP` }]
	})
	const bobSess = testDb.sessions.create(bob.id, { type: "bearer", name: "Bob CLI" })
	// Merge Bob (source) into Alice (target)
	const merged = testDb.users.mergeUsers(bob.id, alice.id)
	assert.equal(merged.id, alice.id)
	assert.ok(merged.capabilities.includes("paid"))
	assert.equal(testDb.users.get(bob.id), null)
	assert.equal(testDb.users.listIdentities(alice.id).length, 2)
	// Verify domain objects migrated to Alice and qualified topic refs rewritten
	assert.ok(testDb.topics.get("BOB_PRIVATE", alice.id))
	const migratedComp = testDb.topics.get("BOB_COMP", alice.id)
	assert.ok(migratedComp)
	assert.equal(migratedComp.dependencies[`${alice.id}/BOB_PRIVATE`], 1.0)
	assert.deepEqual(migratedComp.themes, [`${alice.id}/BOB_PRIVATE`])
	assert.ok(testDb.topicState.get("BOB_PRIVATE", alice.id))
	const migratedCompState = testDb.topicState.get("BOB_COMP", alice.id, { raw: true })
	assert.ok(migratedCompState.factor_attribution[`${alice.id}/BOB_PRIVATE`])
	assert.ok(testDb.sources.get("bob_push", alice.id))
	const migratedWl = testDb.watchlists.get(bobWl.id)
	assert.equal(migratedWl.user_id, alice.id)
	assert.equal(migratedWl.topics[0], `${alice.id}/BOB_PRIVATE`)
	assert.equal(migratedWl.topics[1].topic, `${alice.id}/BOB_COMP`)
	assert.equal(testDb.sessions.get(bobSess.token).user_id, alice.id)
	// Colliding topic logs from Bob were deleted rather than merged into Alice's COLLIDE_T
	assert.equal(testDb.logs.has("art_alice_collide", "COLLIDE_T", alice.id), true)
	assert.equal(testDb.logs.has("art_bob_collide", "COLLIDE_T", alice.id), false)
	// Deleting a topic also deletes its logs
	testDb.topics.delete("BOB_COMP", alice.id, { force: true })
	testDb.topics.delete("BOB_PRIVATE", alice.id, { force: true })
	assert.equal(testDb.logs.has("art_bob_1", "BOB_PRIVATE", alice.id), false)
	testDb.close()
})

test("db/users capability checks: isAdmin, hasCapability, and isPaid handle arrays, JSON strings, and isAdmin boolean", function () {
	assert.equal(isAdmin({ isAdmin: true }), true)
	assert.equal(hasCapability({ isAdmin: true }, "admin"), true)
	assert.equal(hasCapability({ isAdmin: true }, "paid"), true)
	assert.equal(isPaid({ isAdmin: true }), true)
	assert.equal(isAdmin({ capabilities: '["admin"]' }), true)
	assert.equal(hasCapability({ capabilities: '["admin"]' }, "paid"), true)
	assert.equal(isPaid({ capabilities: ["paid"] }), true)
	assert.equal(isAdmin({ capabilities: ["paid"] }), false)
})

test("db/users and 021 migration - upgrades pre-013 legacy users table (without username) and deletes unverified legacy sessions", async function () {
	const { DatabaseSync } = await import("node:sqlite")
	const { createUsers } = await import("../db/users.js")
	const { createSessions } = await import("../db/sessions.js")
	const rawSqlite = new DatabaseSync(":memory:")
	rawSqlite.exec(`
		CREATE TABLE users (
			id TEXT PRIMARY KEY,
			email TEXT UNIQUE NOT NULL,
			created TEXT NOT NULL,
			capabilities TEXT NOT NULL DEFAULT '[]'
		);
		INSERT INTO users (id, email, created, capabilities)
		VALUES ('legacy_u1', 'legacy@example.com', '2025-01-01T00:00:00.000Z', '["paid"]');
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY,
			user_id TEXT,
			token TEXT UNIQUE NOT NULL,
			channel TEXT NOT NULL,
			identifier TEXT NOT NULL,
			ua TEXT,
			ip TEXT,
			created TEXT NOT NULL,
			verified TEXT
		);
		INSERT INTO sessions (id, user_id, token, channel, identifier, created, verified)
		VALUES ('sess_verified', 'legacy_u1', 'tok_verified', 'email', 'legacy@example.com', '2025-01-01T00:00:00.000Z', '2025-01-01T00:01:00.000Z');
		INSERT INTO sessions (id, user_id, token, channel, identifier, created, verified)
		VALUES ('sess_unverified', NULL, 'tok_unverified', 'email', 'legacy@example.com', '2025-01-01T00:00:00.000Z', NULL);
	`)
	const { up: up021 } = await import("../db/migrations/021_upgrade_auth_and_sessions.js")
	await up021({ sqlite: rawSqlite })
	const usersMod = createUsers(rawSqlite)
	const sessionsMod = createSessions(rawSqlite)
	const migratedUser = usersMod.get("legacy_u1")
	assert.ok(migratedUser)
	assert.equal(migratedUser.username, "legacy")
	const verifiedSess = sessionsMod.get("tok_verified")
	assert.ok(verifiedSess)
	assert.equal(verifiedSess.user_id, "legacy_u1")
	assert.equal(verifiedSess.type, "bearer")
	const unverifiedSess = sessionsMod.get("tok_unverified")
	assert.equal(unverifiedSess, null)
	const rawUnverified = rawSqlite.prepare("SELECT * FROM sessions WHERE id = 'sess_unverified'").get()
	assert.equal(rawUnverified, undefined)
	rawSqlite.close()
})

test("db.resetTopic removes logs and topic state while retaining raw articles", function () {
	const db = createDb(":memory:")
	const art1 = { id: "art1", title: "HTGC Deal Closed", content: "Hercules closes deal", published_at: Date.now() - 100000, source: "RSS" }
	const art2 = { id: "art2", title: "NVDA Earnings", content: "Nvidia reports record quarter", published_at: Date.now() - 100000, source: "RSS" }
	db.articles.insert(art1)
	db.articles.insert(art2)
	db.logs.insert({ event: "analyzed", article_id: "art1", topic_id: "HTGC", owner_id: "", old_score: 0, new_score: 0.2, score_delta: 0.2, reason: "Good deal" })
	db.logs.insert({ event: "analyzed", article_id: "art2", topic_id: "NVDA", owner_id: "", old_score: 0, new_score: 0.5, score_delta: 0.5, reason: "Earnings" })
	db.logs.insert({ event: "synthesized", topic_id: "HTGC", owner_id: "", old_score: 0, new_score: 0.2, score_delta: 0.2, reason: "HTGC Thesis summary" })
	db.logs.insert({ event: "synthesized", topic_id: "NVDA", owner_id: "", old_score: 0, new_score: 0.5, score_delta: 0.5, reason: "NVDA Thesis summary" })
	db.topicState.upsert({ topic_id: "HTGC", owner_id: "", score: 0.2, confidence: 0.8, thesis: "HTGC Thesis summary" })
	assert.equal(db.logs.has("art1", "HTGC", "", "analyzed"), true)
	assert.ok(db.topicState.get("HTGC", ""))
	const result = db.resetTopic("HTGC", "")
	assert.equal(result.topic_id, "HTGC")
	assert.equal(result.owner_id, "")
	assert.equal(result.logs_deleted, 2)
	assert.equal(result.state_deleted, 1)
	assert.equal(db.logs.has("art1", "HTGC", "", "analyzed"), false)
	assert.equal(db.topicState.get("HTGC", ""), null)
	assert.equal(db.logs.getRecentForTopic("HTGC", "", 10).length, 0)
	assert.equal(db.logs.has("art2", "NVDA", "", "analyzed"), true)
	assert.ok(db.articles.get("art1"))
	assert.ok(db.articles.get("art2"))
	const resultNvda = db.resetTopic("NVDA", "")
	assert.equal(resultNvda.logs_deleted, 2)
	assert.equal(db.logs.has("art2", "NVDA", "", "analyzed"), false)
	assert.ok(db.articles.get("art2"))
	db.close()
})


test("023 migration - flattens topics, removes non-matched logs, unifies log events, and migrates watchlist events", async function () {
	const { DatabaseSync } = await import("node:sqlite")
	const rawSqlite = new DatabaseSync(":memory:")
	rawSqlite.exec(`
		CREATE TABLE topics (
			id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			name TEXT,
			description TEXT,
			is_template INTEGER NOT NULL DEFAULT 0,
			extends TEXT,
			is_public INTEGER NOT NULL DEFAULT 0,
			sources TEXT,
			themes TEXT,
			meta TEXT,
			tickers TEXT,
			dependencies TEXT,
			routing TEXT,
			analysis TEXT,
			synthesis TEXT,
			score_delta TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, id)
		);
		INSERT INTO topics (id, owner_id, name, is_template, extends, routing, analysis, synthesis, created_at, updated_at)
		VALUES (
			'NYC_REPRESENTATIONAL_ART',
			'u1',
			'NYC Art',
			0,
			NULL,
			'{"match": "Detailed multi-sentence routing criteria for NYC representational painting exhibitions"}',
			'{"match": "Short match", "extract": {"gallery": "Gallery name"}}',
			NULL,
			1000,
			2000
		);
		INSERT INTO topics (id, owner_id, name, is_template, extends, routing, analysis, synthesis, created_at, updated_at)
		VALUES (
			'NVDA',
			'',
			'Nvidia',
			0,
			'equity',
			NULL,
			'{"score_delta": "Score datacenter GPU revenue", "score_formula": "rev * 0.1"}',
			'{"prompt": "Synthesize Nvidia thesis"}',
			1000,
			2000
		);
		CREATE TABLE logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			event TEXT NOT NULL,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			article_id TEXT,
			matched INTEGER,
			old_score REAL,
			new_score REAL,
			score_delta REAL,
			confidence REAL,
			reason TEXT,
			entities TEXT,
			metadata_json TEXT,
			created_at INTEGER NOT NULL
		);
		INSERT INTO logs (event, topic_id, owner_id, article_id, matched, old_score, new_score, score_delta, reason, created_at)
		VALUES ('routing', 'NVDA', '', 'art_unmatched', 0, NULL, NULL, NULL, 'Skipped', 1000);
		INSERT INTO logs (event, topic_id, owner_id, article_id, matched, old_score, new_score, score_delta, reason, created_at)
		VALUES ('routing', 'NVDA', '', 'art_matched', 1, NULL, NULL, NULL, 'Routed', 1001);
		INSERT INTO logs (event, topic_id, owner_id, article_id, matched, old_score, new_score, score_delta, reason, created_at)
		VALUES ('analysis', 'NVDA', '', 'art_matched', 1, 0.0, 0.5, 0.5, 'Analyzed', 1002);
		INSERT INTO logs (event, topic_id, owner_id, article_id, matched, old_score, new_score, score_delta, reason, created_at)
		VALUES ('routing', 'NYC_REPRESENTATIONAL_ART', 'u1', 'art_only_routed', 1, NULL, NULL, NULL, 'Routed only', 1003);
		INSERT INTO logs (event, topic_id, owner_id, article_id, matched, old_score, new_score, score_delta, reason, created_at)
		VALUES ('synthesis', 'NVDA', '', NULL, NULL, 0.0, 0.5, 0.5, 'Thesis updated', 1004);
		CREATE TABLE watchlists (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			name TEXT NOT NULL,
			topics TEXT NOT NULL DEFAULT '[]',
			destinations TEXT NOT NULL DEFAULT '{}',
			triggers TEXT NOT NULL DEFAULT '{}',
			delivery TEXT NOT NULL DEFAULT '{}',
			is_active INTEGER NOT NULL DEFAULT 1,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		INSERT INTO watchlists (id, user_id, name, topics, triggers, created_at, updated_at)
		VALUES (
			'wl_1',
			'u1',
			'Alerts',
			'[{"topic": "NVDA", "triggers": {"events": ["routing", "analysis", "synthesis"]}}]',
			'{"events": ["routed", "analysis", "synthesis"]}',
			1000,
			2000
		);
	`)
	const { up: up023 } = await import("../db/migrations/023_flatten_topics_and_unify_logs.js")
	await up023({ sqlite: rawSqlite })
	const topicCols = rawSqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	assert.ok(topicCols.includes("match"))
	assert.ok(topicCols.includes("score"))
	assert.ok(topicCols.includes("score_formula"))
	assert.ok(topicCols.includes("extract"))
	assert.ok(topicCols.includes("synthesize"))
	assert.ok(!topicCols.includes("routing"))
	assert.ok(!topicCols.includes("analysis"))
	assert.ok(!topicCols.includes("synthesis"))
	assert.ok(!topicCols.includes("tickers"))
	const artTopic = rawSqlite.prepare("SELECT * FROM topics WHERE id = 'NYC_REPRESENTATIONAL_ART'").get()
	assert.equal(artTopic.match, "Detailed multi-sentence routing criteria for NYC representational painting exhibitions")
	assert.deepEqual(JSON.parse(artTopic.extract), { gallery: "Gallery name" })
	const nvdaTopic = rawSqlite.prepare("SELECT * FROM topics WHERE id = 'NVDA'").get()
	assert.equal(nvdaTopic.score, "Score datacenter GPU revenue")
	assert.equal(nvdaTopic.score_formula, "rev * 0.1")
	assert.equal(nvdaTopic.synthesize, "Synthesize Nvidia thesis")
	const logCols = rawSqlite.prepare("PRAGMA table_info(logs)").all().map(function(c) { return c.name })
	assert.ok(!logCols.includes("matched"))
	const allLogs = rawSqlite.prepare("SELECT * FROM logs ORDER BY id ASC").all()
	assert.equal(allLogs.length, 3)
	assert.equal(allLogs[0].event, "analyzed")
	assert.equal(allLogs[0].article_id, "art_matched")
	assert.equal(allLogs[0].score_delta, 0.5)
	assert.equal(allLogs[1].event, "analyzed")
	assert.equal(allLogs[1].article_id, "art_only_routed")
	assert.equal(allLogs[2].event, "synthesized")
	const wl = rawSqlite.prepare("SELECT * FROM watchlists WHERE id = 'wl_1'").get()
	assert.deepEqual(JSON.parse(wl.triggers).events, ["analyzed", "synthesized"])
	assert.deepEqual(JSON.parse(wl.topics)[0].triggers.events, ["analyzed", "synthesized"])
	rawSqlite.close()
})

test("db/topic_state synthesized_at upsert semantics, logs.getLatestSynthesized, and migration 025 backfill", async function () {
	const testDb = createDb(":memory:")
	testDb.topicState.upsert({
		topic_id: "NVDA",
		owner_id: "",
		score: 0.35,
		confidence: 0.9,
		score_at_last_synthesis: 0.35,
		updated_at: 1700000000000
	})
	const initial = testDb.topicState.get("NVDA", "", { raw: true })
	assert.equal(initial.synthesized_at, null, "Omitting synthesized_at must not guess updated_at")
	testDb.topicState.upsert({
		topic_id: "NVDA",
		owner_id: "",
		score: 0.35,
		confidence: 0.9,
		score_at_last_synthesis: 0.35,
		synthesized_at: 1700000500000,
		updated_at: 1700000000000
	})
	const withSynth = testDb.topicState.get("NVDA", "", { raw: true })
	assert.equal(withSynth.synthesized_at, 1700000500000)
	testDb.topicState.upsert({
		topic_id: "NVDA",
		owner_id: "",
		score: 0.40,
		confidence: 0.9,
		updated_at: 1700000900000
	})
	const preserved = testDb.topicState.get("NVDA", "", { raw: true })
	assert.equal(preserved.synthesized_at, 1700000500000, "Omitting synthesized_at on score update must preserve existing synthesized_at")
	testDb.topicState.upsert({
		topic_id: "NVDA",
		owner_id: "",
		score: 0.0,
		confidence: 0.0,
		score_at_last_synthesis: null,
		updated_at: 1700001000000
	})
	const cleared = testDb.topicState.get("NVDA", "", { raw: true })
	assert.equal(cleared.score_at_last_synthesis, null)
	assert.equal(cleared.synthesized_at, null, "Resetting score_at_last_synthesis: null must also clear synthesized_at")
	testDb.logs.insert({
		event: "synthesized",
		topic_id: "SPX",
		owner_id: "",
		old_score: 0.1,
		new_score: 0.1,
		score_delta: 0,
		metadata_json: { thesis: "Older SPX", factor_attribution: { NVDA: { contribution: 0.05 } } },
		created_at: 1700001000000
	})
	testDb.logs.insert({
		event: "synthesized",
		topic_id: "SPX",
		owner_id: "",
		old_score: 0.2,
		new_score: 0.2,
		score_delta: 0,
		metadata_json: { thesis: "Latest SPX", factor_attribution: { NVDA: { contribution: 0.12 } } },
		created_at: 1700002000000
	})
	const latestSynth = testDb.logs.getLatestSynthesized("SPX", "")
	assert.ok(latestSynth)
	assert.equal(latestSynth.created_at, 1700002000000)
	assert.equal(latestSynth.metadata_json.thesis, "Latest SPX")
	assert.equal(latestSynth.metadata_json.factor_attribution.NVDA.contribution, 0.12)
	testDb.topicState.upsert({
		topic_id: "SPX",
		owner_id: "",
		score: 0.2,
		confidence: 0.9,
		score_at_last_synthesis: 0.2,
		updated_at: 1700003000000
	})
	const { up: up025 } = await import("../db/migrations/025_add_synthesized_at.js")
	await up025({ sqlite: testDb.sqlite })
	const spxAfterMig = testDb.topicState.get("SPX", "", { raw: true })
	assert.equal(spxAfterMig.synthesized_at, 1700002000000, "Migration 025 must backfill synthesized_at from latest synthesized log")
	testDb.close()
})

test("timestamp causality: clamping future published_at, migration 029, and getShifts since/until/offset/minDelta", async function () {
	const testDb = createDb(":memory:")
	testDb.topics.upsert({ id: "CAUSAL_T", owner_id: "", is_public: true, match: "Match", score: "Score" })
	const beforeInsert = Date.now()
	const futurePub = beforeInsert + 86400000
	testDb.articles.insert({
		id: "art_future_rss",
		title: "Future NOAA Stamp",
		content: "Forecast",
		source: "noaa",
		published_at: futurePub
	})
	const afterInsert = Date.now()
	const clampedArt = testDb.articles.get("art_future_rss")
	assert.ok(clampedArt.published_at >= beforeInsert && clampedArt.published_at <= afterInsert, "Future published_at must be clamped to ingested_at on insert")
	assert.equal(clampedArt.published_at, clampedArt.ingested_at)
	const tPub = beforeInsert - 600000
	const tIngest = beforeInsert - 120000
	testDb.sqlite.prepare("INSERT INTO articles (id, title, content, source, published_at, ingested_at) VALUES (?, ?, ?, ?, ?, ?)").run(
		"art_delayed_rss",
		"Delayed RSS Scrape",
		"Body",
		"rss",
		tPub,
		tIngest
	)
	testDb.sqlite.prepare("INSERT INTO articles (id, title, content, source, published_at, ingested_at) VALUES (?, ?, ?, ?, ?, ?)").run(
		"art_legacy_future",
		"Legacy Future RSS",
		"Body",
		"rss",
		beforeInsert + 3600000,
		tIngest
	)
	testDb.logs.insert({
		event: "analyzed",
		article_id: "art_delayed_rss",
		topic_id: "CAUSAL_T",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.25,
		score_delta: 0.25,
		confidence: 0.8,
		reason: "Legacy pre-migration log stamped with published_at",
		created_at: tPub
	})
	const { up: up029 } = await import("../db/migrations/029_fix_log_causality_timestamps.js")
	up029({ sqlite: testDb.sqlite })
	const fixedLegacyArt = testDb.articles.get("art_legacy_future")
	assert.equal(fixedLegacyArt.published_at, tIngest, "Migration 029 must clamp historical future published_at to ingested_at")
	const fixedLogs = testDb.logs.list({ topicId: "CAUSAL_T", event: "analyzed", isAdmin: true, includeArticle: true })
	assert.equal(fixedLogs.length, 1)
	assert.equal(fixedLogs[0].created_at, tIngest, "Migration 029 must lift lookahead created_at up to article ingested_at")
	assert.equal(fixedLogs[0].article.published_at, tPub)
	assert.equal(fixedLogs[0].article.ingested_at, tIngest)
	assert.equal(testDb.logs.list({ topicId: "CAUSAL_T", until: tPub + 60000, isAdmin: true }).length, 0, "Point-in-time query before ingested_at must not leak delayed scrape")
	assert.equal(testDb.logs.list({ topicId: "CAUSAL_T", until: tIngest, isAdmin: true }).length, 1)
	testDb.logs.insert({
		event: "analyzed",
		article_id: "art_future_rss",
		topic_id: "CAUSAL_T",
		owner_id: "",
		old_score: 0.25,
		new_score: 0.30,
		score_delta: 0.05,
		confidence: 0.7,
		reason: "Small follow-up shift",
		created_at: tIngest + 30000
	})
	testDb.logs.insert({
		event: "analyzed",
		article_id: null,
		topic_id: "CAUSAL_T",
		owner_id: "",
		old_score: 0.30,
		new_score: 0.65,
		score_delta: 0.35,
		confidence: 0.9,
		reason: "Large shift",
		created_at: tIngest + 60000
	})
	const windowedShifts = testDb.logs.getShifts("CAUSAL_T", "", 10, { since: tIngest + 1000, until: tIngest + 60000, includeArticle: true })
	assert.equal(windowedShifts.length, 2)
	assert.equal(windowedShifts[0].score_delta, 0.35)
	assert.equal(windowedShifts[1].score_delta, 0.05)
	assert.equal(windowedShifts[1].article.ingested_at, clampedArt.ingested_at)
	const pagedShifts = testDb.logs.getShifts("CAUSAL_T", "", 1, { offset: 1 })
	assert.equal(pagedShifts.length, 1)
	assert.equal(pagedShifts[0].score_delta, 0.05)
	const minDeltaShifts = testDb.logs.getShifts("CAUSAL_T", "", 10, { minDelta: 0.20 })
	assert.equal(minDeltaShifts.length, 2)
	testDb.close()
})

test("db/articles FTS5 search, filters, triggers (insert/upgradeStubContent/delete), boundary queries, and migration 033 backfill", async function () {
	const testDb = createDb(":memory:")
	const t0 = 1700000000000
	testDb.topics.upsert({ id: "NVDA", owner_id: "", is_public: 1 })
	testDb.articles.insert({
		id: "art_fts_1",
		url: "https://example.com/1",
		title: "Nvidia Accelerates Rubin Datacenter Roadmap",
		content: "Hyperscalers expand AI GPU clusters across global regions.",
		source: "Reuters",
		author: "Jane Reporter",
		published_at: t0 + 1000
	})
	testDb.articles.insert({
		id: "art_fts_2",
		url: "https://example.com/2",
		title: "Quarterly Semiconductor Supply Chain Note",
		content: "Nvidia foundry packaging capacity improves in Q4; COVID-19 legacy bottlenecks fade. Details on node:sqlite telemetry.",
		source: "SEC EDGAR",
		author: "Bob Analyst",
		published_at: t0 + 2000
	})
	testDb.articles.insert({
		id: "art_fts_3",
		url: "https://example.com/3",
		title: "Federal Reserve Holds Benchmark Rates Steady",
		content: "Chair noted inflation cooling steadily across services.",
		source: "Reuters",
		author: "Alice Macro",
		published_at: t0 + 3000
	})
	testDb.logs.insert({
		event: "analyzed",
		article_id: "art_fts_1",
		topic_id: "NVDA",
		owner_id: "",
		score_delta: 0.3,
		created_at: t0 + 1500
	})
	// Porter stemming + title weighting over body content
	const nvdaResults = testDb.articles.list({ q: "accelerate nvidia" })
	assert.equal(nvdaResults.length, 1)
	assert.equal(nvdaResults[0].id, "art_fts_1")
	const rankedNvda = testDb.articles.list({ q: "nvidia" })
	assert.equal(rankedNvda.length, 2)
	assert.equal(rankedNvda[0].id, "art_fts_1", "Title match must rank ahead of body-only match via bm25 weights")
	// sort=recent overrides BM25 relevance to order chronologically by published_at DESC
	const recentNvda = testDb.articles.list({ q: "nvidia", sort: "recent" })
	assert.equal(recentNvda[0].id, "art_fts_2", "sort=recent must put newer body match ahead of older title match")
	// Lean projection always omits internal raw/url_hash/fingerprint columns
	assert.equal(rankedNvda[0].raw, undefined, "Article list projection must never return internal raw payload")
	assert.equal(rankedNvda[0].url_hash, undefined)
	assert.equal(rankedNvda[0].fingerprint, undefined)
	// ISO-8601 and relative duration support for since/until
	const isoSince = new Date(t0 + 1500).toISOString()
	const isoUntil = new Date(t0 + 2500).toISOString()
	assert.equal(testDb.articles.list({ q: "nvidia", since: isoSince, until: isoUntil })[0].id, "art_fts_2")
	assert.equal(testDb.articles.list({ q: "nvidia", since: "1h" }).length, 0, "Relative duration 1h excludes historical 2023 fixtures")
	assert.equal(testDb.articles.list({ q: "nvidia", until: "1d" }).length, 2)
	// Author and exact phrase matching
	assert.equal(testDb.articles.list({ q: "Alice Macro" })[0].id, "art_fts_3")
	assert.equal(testDb.articles.list({ q: "\"Rubin Datacenter\"" }).length, 1)
	assert.equal(testDb.articles.list({ q: "\"Datacenter Rubin\"" }).length, 0)
	// Combined filters: topic, source (case-insensitive), since/until, limit/offset
	assert.equal(testDb.articles.list({ q: "nvidia", topicId: "NVDA", ownerId: "" }).length, 1)
	assert.equal(testDb.articles.list({ q: "nvidia", source: "sec edgar" })[0].id, "art_fts_2")
	assert.equal(testDb.articles.list({ q: "nvidia", since: t0 + 1500, until: t0 + 2500 })[0].id, "art_fts_2")
	const page2 = testDb.articles.list({ q: "nvidia", limit: 1, offset: 1 })
	assert.equal(page2.length, 1)
	assert.equal(page2[0].id, "art_fts_2")
	// Boundary safety: hyphens, colons, unbalanced quotes, operators, empty/whitespace, punctuation-only
	assert.equal(testDb.articles.list({ q: "COVID-19" })[0].id, "art_fts_2")
	assert.equal(testDb.articles.list({ q: "node:sqlite" })[0].id, "art_fts_2")
	assert.equal(testDb.articles.list({ q: "title:nvidia" }).length, 0)
	assert.equal(testDb.articles.list({ q: "\"unclosed quote" }).length, 0)
	assert.equal(testDb.articles.list({ q: "NOT" }).length, 0)
	assert.equal(testDb.articles.list({ q: "AND" }).length, 0)
	assert.equal(testDb.articles.list({ q: "OR" }).length, 0)
	assert.equal(testDb.articles.list({ q: "NEAR/3" }).length, 0)
	assert.equal(testDb.articles.list({ q: "-nvidia" })[0].id, "art_fts_1")
	assert.equal(testDb.articles.list({ q: "---" }).length, 0)
	assert.equal(testDb.articles.list({ q: "???" }).length, 0)
	assert.equal(testDb.articles.list({ q: "\"\"" }).length, 0)
	assert.equal(testDb.articles.list({ q: "*" }).length, 0)
	assert.equal(testDb.articles.list({ q: "   " }).length, 3, "Whitespace q must fall back cleanly to normal listing")
	assert.equal(testDb.articles.list({ q: "nvidia\u0000" }).length, 2, "NUL bytes must be stripped before FTS5 MATCH")
	assert.equal(testDb.articles.list({ q: "\"nvidia\u0000\"" }).length, 2, "NUL bytes inside quoted phrase must not trigger unterminated string")
	assert.equal(testDb.articles.list({ q: "Rubin\"Datacenter" }).length, 1, "Unmatched quote mid-token acts as token separator")
	assert.equal(testDb.articles.list({ q: "nvi\"dia" }).length, 0, "Unmatched quote must not fuse into 'nvidia'")
	assert.equal(testDb.articles.list({ limit: 0 }).length, 1, "Explicit limit: 0 must clamp to 1 instead of defaulting to 50")
	assert.equal(testDb.articles.list({ limit: "   ", offset: "  ", since: "  ", until: "  " }).length, 3, "Whitespace numeric params must be treated as omitted, not 0")
	assert.throws(function () { testDb.articles.list({ limit: true }) }, /integer/)
	assert.throws(function () { testDb.articles.list({ since: false }) }, /timestamp|ISO|duration/)
	assert.throws(function () { testDb.articles.list({ since: "-5d" }) }, /timestamp|ISO|duration/)
	assert.throws(function () { testDb.articles.list({ since: "2026-13-01" }) }, /timestamp|ISO|duration/)
	assert.throws(function () { testDb.articles.list({ sort: "oldest" }) }, function (err) {
		return err.status === 400 && /relevance.*recent/.test(err.message)
	})
	assert.throws(function () { testDb.articles.list({ limit: "10px" }) }, /integer/)
	assert.throws(function () { testDb.articles.list({ offset: "1e20" }) }, function (err) {
		return err.status === 400 && /integer/.test(err.message)
	})
	assert.throws(function () { testDb.articles.list({ limit: 1e30 }) }, function (err) {
		return err.status === 400 && /integer/.test(err.message)
	})
	// upgradeStubContent triggers UPDATE FTS sync (removes stale stub words, indexes upgraded body + newly supplied author)
	testDb.articles.insert({
		id: "art_stub_upgrade",
		url: "https://example.com/stub",
		title: "Quantum Computing Milestone",
		content: "Placeholder stubword brief.",
		source: "Reuters",
		published_at: t0 + 4000
	})
	assert.equal(testDb.articles.list({ q: "stubword" }).length, 1)
	assert.equal(testDb.articles.list({ q: "cryptography" }).length, 0)
	testDb.articles.insert({
		url: "https://example.com/stub",
		title: "Quantum Computing Milestone",
		content: "Full wire dispatch detailing fault-tolerant logical qubits and post-quantum cryptography breakthroughs across enterprise cloud infrastructure.",
		source: "Reuters",
		raw: { author: "Dr. Evelyn Vance" },
		published_at: t0 + 4000
	})
	assert.equal(testDb.articles.list({ q: "stubword" }).length, 0, "Replaced stub content must be evicted from FTS index")
	assert.equal(testDb.articles.list({ q: "cryptography" })[0].id, "art_stub_upgrade", "Upgraded full content must be searchable via FTS")
	assert.equal(testDb.articles.list({ q: "Evelyn Vance" })[0].id, "art_stub_upgrade", "Upgraded raw.author must be backfilled and indexed into FTS")
	// Expression index backs LOWER(source) filtering without full table scan
	const sourcePlan = testDb.sqlite.prepare("EXPLAIN QUERY PLAN SELECT a.rowid AS seq, a.* FROM articles a WHERE LOWER(a.source) = LOWER(?) ORDER BY a.published_at DESC, a.id DESC LIMIT ? OFFSET ?").all("reuters", 20, 0)
	assert.ok(sourcePlan.some(function (step) { return String(step.detail || "").includes("idx_articles_source_lower_pub") }), "LOWER(source) query must use idx_articles_source_lower_pub")
	// DELETE trigger removes row from FTS index cleanly
	testDb.sqlite.prepare("DELETE FROM articles WHERE id = ?").run("art_stub_upgrade")
	assert.equal(testDb.articles.list({ q: "cryptography" }).length, 0)
	testDb.sqlite.exec("INSERT INTO articles_fts(articles_fts) VALUES ('integrity-check');")
	// Pre-028 / pre-033 DB upgrade parity: init(db) rebuilds articles_fts on creation before migrations (e.g. 028 DELETE) run
	const { DatabaseSync } = await import("node:sqlite")
	const { init: initArticles, list: listArticles } = await import("../db/articles.js")
	const { up: up028 } = await import("../db/migrations/028_remove_stocktwits.js")
	const { up: up033 } = await import("../db/migrations/033_add_articles_fts.js")
	const legacySqlite = new DatabaseSync(":memory:")
	legacySqlite.exec(`
		CREATE TABLE articles (
			id TEXT PRIMARY KEY,
			url TEXT,
			url_hash TEXT UNIQUE,
			fingerprint TEXT,
			title TEXT,
			content TEXT,
			source TEXT,
			author TEXT,
			sources TEXT,
			source_instance TEXT,
			source_template TEXT,
			published_at INTEGER,
			ingested_at INTEGER,
			raw TEXT
		);
	`)
	legacySqlite.prepare("INSERT INTO articles (id, title, content, source, author, published_at, ingested_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		"stocktwits_1",
		"Legacy Stocktwits Post",
		"Should be deleted cleanly by migration 028.",
		"stocktwits",
		"Trader",
		t0 + 4500,
		t0 + 4500
	)
	legacySqlite.prepare("INSERT INTO articles (id, title, content, source, author, published_at, ingested_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		"art_pre_fts",
		"Legacy Pre-Migration Headline",
		"Historical body mentioning lithium refinery expansion.",
		"LegacyWire",
		"Archivist",
		t0 + 5000,
		t0 + 5000
	)
	initArticles(legacySqlite)
	up028({ sqlite: legacySqlite })
	up033({ sqlite: legacySqlite })
	const backfilled = listArticles(legacySqlite, { q: "lithium refinery" })
	assert.equal(backfilled.length, 1)
	assert.equal(backfilled[0].id, "art_pre_fts")
	assert.equal(legacySqlite.prepare("SELECT * FROM articles_fts WHERE articles_fts MATCH ?").all("\"stocktwits\"").length, 0)
	legacySqlite.exec("INSERT INTO articles_fts(articles_fts) VALUES ('integrity-check');")
	legacySqlite.close()
	// Idempotency + triggers still active after migration 033 on existing DB
	up033({ sqlite: testDb.sqlite })
	testDb.articles.insert({
		id: "art_post_mig",
		title: "Post Migration Copper Outlook",
		content: "Smelter utilization climbs.",
		source: "LegacyWire",
		published_at: t0 + 6000
	})
	assert.equal(testDb.articles.list({ q: "copper smelter" })[0].id, "art_post_mig")
	testDb.sqlite.exec("INSERT INTO articles_fts(articles_fts) VALUES ('integrity-check');")
	testDb.close()
})

test("db/logs getIncompleteArticlesForTopic uses idx_logs_article_topic_event covering index, candidate-scoped themes, and two-phase hydration + migration 043", async function () {
	const testDb = createDb(":memory:")
	const now = Date.now()
	testDb.topics.upsert({ id: "CLIMATE_THEME", owner_id: "", name: "Climate Theme", extends: "theme", match: "Match climate", score: "Score climate" })
	testDb.topics.upsert({ id: "GRID_POLICY", owner_id: "", name: "Grid Policy", themes: ["CLIMATE_THEME"], sources: ["rss://example.com/grid"], match: "Match grid", score: "Score grid" })
	testDb.topics.upsert({ id: "OTHER_TOPIC", owner_id: "", name: "Other Topic", match: "Match other", score: "Score other" })
	for (let i = 1; i <= 5; i++) {
		const isThemeMatched = i === 2 || i === 4
		const isSourceMatched = i === 3 || i === 5
		testDb.articles.insert({
			id: `art_inc_${i}`,
			title: `Regional grid report ${i}`,
			content: `Detailed engineering assessment ${i}.`,
			url: isSourceMatched ? `https://example.com/grid/${i}` : `https://unrelated.example/item/${i}`,
			sources: isSourceMatched ? ["rss://example.com/grid"] : ["rss://unrelated.example/feed"],
			source_instance: isSourceMatched ? "rss://example.com/grid" : "rss://unrelated.example/feed",
			published_at: now - (6 - i) * 60000,
			raw: { index: i }
		})
		if (isThemeMatched) {
			testDb.logs.insert({ event: "analyzed", article_id: `art_inc_${i}`, topic_id: "CLIMATE_THEME", owner_id: "", score_delta: 0.2, created_at: now - (6 - i) * 60000 })
		}
		testDb.logs.insert({ event: "analyzed", article_id: `art_inc_${i}`, topic_id: "OTHER_TOPIC", owner_id: "", score_delta: 0.1, created_at: now - (6 - i) * 60000 })
	}
	testDb.sqlite.exec("ANALYZE")
	const capturedSql = []
	const origPrepare = testDb.sqlite.prepare.bind(testDb.sqlite)
	testDb.sqlite.prepare = function (sql) {
		capturedSql.push(sql)
		return origPrepare(sql)
	}
	const topicObj = testDb.topics.get("GRID_POLICY", "")
	const resultsAsc = testDb.logs.getIncompleteArticlesForTopic(topicObj, { maxArticles: 2, lookbackCutoff: now - 86400000 })
	const resultsRev = testDb.logs.getIncompleteArticlesForTopic(topicObj, { maxArticles: 2, lookbackCutoff: now - 86400000, ignoreWatermark: true })
	testDb.sqlite.prepare = origPrepare
	assert.deepEqual(resultsAsc.map(function (a) { return a.id }), ["art_inc_2", "art_inc_3"], "Watermark scan must return earliest maxArticles matching source or theme in ascending seq order")
	assert.equal(resultsAsc[0].raw.index, 2, "Returned winning articles must be fully hydrated")
	assert.deepEqual(resultsRev.map(function (a) { return a.id }), ["art_inc_4", "art_inc_5"], "ignoreWatermark must pick latest maxArticles matches and return chronological ascending order")
	const mainSql = capturedSql.find(function (s) { return s.includes("LEFT JOIN logs r") })
	const themeSql = capturedSql.find(function (s) { return s.includes("SELECT DISTINCT l.article_id") })
	assert.ok(mainSql && themeSql, "Expected main LEFT JOIN query and candidate-scoped theme query")
	const mainPlan = testDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${mainSql}`).all("", "GRID_POLICY", now - 86400000).map(function (r) { return r.detail }).join(" | ")
	const themePlan = testDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${themeSql}`).all("art_inc_1", "art_inc_2", "art_inc_3", "art_inc_4", "art_inc_5", "", "CLIMATE_THEME").map(function (r) { return r.detail }).join(" | ")
	assert.ok(mainPlan.includes("idx_articles_published"), `Expected idx_articles_published on cold-start plan, got: ${mainPlan}`)
	assert.ok(mainPlan.includes("idx_logs_article_topic_event"), `Expected idx_logs_article_topic_event in main plan, got: ${mainPlan}`)
	assert.ok(themePlan.includes("idx_logs_article_topic_event"), `Expected idx_logs_article_topic_event in theme plan, got: ${themePlan}`)
	testDb.sqlite.exec("DROP INDEX idx_logs_article_topic_event;")
	const { up: up043 } = await import("../db/migrations/043_add_logs_article_topic_event_index.js")
	up043({ sqlite: testDb.sqlite })
	up043({ sqlite: testDb.sqlite })
	const hasIndex = Boolean(testDb.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_logs_article_topic_event'").get())
	assert.equal(hasIndex, true, "Migration 043 must idempotently create idx_logs_article_topic_event")
	testDb.close()
})




