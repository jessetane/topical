import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { isAdmin, hasCapability, isPaid } from "../db/users.js"
import { Scorer } from "../scorer.js"
import { MockScorer } from "../scorers/mock.js"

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
		event: "analyzed",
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
	// Seed domain objects for Bob (topics, topic_state, logs, watchlists, sessions)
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

test("db/topic_state synthesized_at upsert semantics and logs.getLatestSynthesized", function () {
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
	testDb.close()
})

test("timestamp causality: clamping future published_at and getShifts since/until/offset/minDelta", function () {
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
	const tIngest = beforeInsert - 120000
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
	assert.equal(minDeltaShifts.length, 1)
	testDb.close()
})

test("db/articles FTS5 search, filters, triggers (insert/upgradeStubContent/delete), and boundary queries", function () {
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
	// DELETE trigger removes row from FTS index cleanly
	testDb.sqlite.prepare("DELETE FROM articles WHERE id = ?").run("art_stub_upgrade")
	assert.equal(testDb.articles.list({ q: "cryptography" }).length, 0)
	testDb.sqlite.exec("INSERT INTO articles_fts(articles_fts) VALUES ('integrity-check');")
	testDb.close()
})

test("db/logs getIncompleteArticlesForTopic uses idx_logs_article_topic_event covering index, candidate-scoped themes, and two-phase hydration", function () {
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
	testDb.close()
})

test("db.logs.reconstructStateBefore and db.logs.getScoreAt ignore zero-delta analyzed logs and preserve parity with live topic_state", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	const tShift = Date.now() - 7200000
	const tZeroAfter = Date.now() - 3600000
	const tZeroBefore = Date.now() - 10800000
	const mockProvider = new MockScorer({
		evaluator: async function(topicRef, currentState, article) {
			if (article.id === "art_shift") return { match: true, score_delta: 0.5, confidence: 0.9, reason: "Earnings beat" }
			return { match: true, score_delta: 0.0, confidence: 0.55, reason: "Immaterial commentary" }
		}
	})
	const scorer = new Scorer(mockProvider, { dedup: false })
	db.articles.insert({ id: "art_shift", title: "Apple Beat", content: "Beat", source: "sec", published_at: tShift })
	db.articles.insert({ id: "art_zero_after", title: "Apple Noise 1", content: "Noise", source: "sec", published_at: tZeroAfter })
	db.articles.insert({ id: "art_zero_before", title: "Apple Noise 2", content: "Noise OOO", source: "sec", published_at: tZeroBefore })
	await scorer.evaluateArticle(db, "AAPL", { id: "art_shift", title: "Apple Beat", content: "Beat", published_at: tShift })
	await scorer.evaluateArticle(db, "AAPL", { id: "art_zero_after", title: "Apple Noise 1", content: "Noise", published_at: tZeroAfter })
	await scorer.evaluateArticle(db, "AAPL", { id: "art_zero_before", title: "Apple Noise 2", content: "Noise OOO", published_at: tZeroBefore })
	const liveState = db.topicState.get("AAPL", "", { raw: true })
	const reconstructed = db.logs.reconstructStateBefore("AAPL", "", Date.now() + 1)
	assert.equal(reconstructed.score, liveState.score)
	assert.equal(reconstructed.confidence, 0.9, "reconstructStateBefore must not overwrite confidence with zero-delta log confidence (0.55)")
	assert.equal(reconstructed.last_article_id, "art_shift", "reconstructStateBefore must preserve last shift article_id over zero-delta logs")
	assert.equal(reconstructed.updated_at, tShift, "reconstructStateBefore must preserve last shift timestamp over zero-delta logs")
	assert.equal(db.logs.getScoreAt("AAPL", "", tShift - 1000), null, "Out-of-order zero-delta log before tShift must not leak post-tShift score into earlier cutoffs")
	assert.equal(db.logs.getScoreAt("AAPL", "", Date.now() + 1), 0.4621)
	db.close()
})

test("db.articles.insert gracefully handles duplicate IDs without throwing errors", function() {
	const db = createDb(":memory:")

	const res1 = db.articles.insert({
		id: "rss_12345",
		url: "https://example.com/item1",
		title: "Apple earnings preview",
		content: "Looking forward to Apple earnings",
		source: "RSS",
		published_at: Date.now()
	})
	assert.equal(res1.inserted, true)
	assert.equal(res1.id, "rss_12345")

	// Attempt to insert duplicate ID with different title/fingerprint
	const res2 = db.articles.insert({
		id: "rss_12345",
		url: "https://example.com/item2",
		title: "Microsoft announcement",
		content: "Different content",
		source: "RSS",
		published_at: Date.now()
	})
	assert.equal(res2.inserted, false)
	assert.equal(res2.reason, "duplicate_id")

	db.close()
})

test("db.logs tracks analyzed logs and last_routed_seq watermark avoids infinite re-evaluation", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity"
	})
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons",
		extends: "equity"
	})

	const artRes = db.articles.insert({
		id: "art_apple_1",
		title: "Apple launches new product line",
		content: "Apple Inc. announced updates",
		source: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: Date.now()
	})
	const artRow = db.articles.get("art_apple_1")

	// Before evaluation, art_apple_1 is incomplete for both AAPL and ACI
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }).length, 1)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }).length, 1)

	// Record analyzed log for AAPL and advance last_routed_seq for ACI (non-match does not insert into logs)
	db.logs.insert({
		event: "analyzed",
		article_id: "art_apple_1",
		topic_id: "AAPL",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.5,
		score_delta: 0.5,
		reason: "Product launch",
		created_at: Date.now()
	})
	db.topicState.updateLastRoutedSeq("ACI", "", artRow.seq)

	// After recording, no incomplete articles remain for either topic
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }).length, 0)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }).length, 0)

	db.close()
})

test("db.logs supports insertBatch in a transaction", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity" })
	db.topics.upsert({ id: "MSFT", owner_id: "", name: "Microsoft", extends: "equity" })

	db.articles.insert({
		id: "art_batch_1",
		title: "Tech giants report earnings",
		content: "Earnings season begins",
		source: "Bloomberg",
		published_at: Date.now()
	})

	const logs = [
		{ event: "analyzed", article_id: "art_batch_1", topic_id: "AAPL", owner_id: "", old_score: 0, new_score: 0.4, score_delta: 0.4, reason: "Beat" },
		{ event: "analyzed", article_id: "art_batch_1", topic_id: "MSFT", owner_id: "", old_score: 0, new_score: 0.3, score_delta: 0.3, reason: "Cloud growth" }
	]

	db.logs.insertBatch(logs)

	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }).length, 0)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "MSFT", owner_id: "" }).length, 0)

	db.close()
})

test("db.articles.get returns hydrated article with sources", function() {
	const db = createDb(":memory:")
	const inserted = db.articles.insert({
		id: "art_store_test_1",
		title: "AI Infrastructure Growth",
		content: "Detailed commentary on datacenters.",
		source: "RSS",
		sources: ["https://example.com/a.xml", "sec"]
	})
	assert.equal(inserted.inserted, true)
	const art = db.articles.get("art_store_test_1")
	assert.ok(art)
	assert.equal(art.id, "art_store_test_1")
	assert.ok(Array.isArray(art.sources))
	assert.equal(art.sources.length, 2)
	assert.ok(art.sources.includes("https://example.com/a.xml"))
	db.articles.updateSources("art_store_test_1", ["https://example.com/a.xml", "sec", "https://example.com/b.xml"])
	const updated = db.articles.get("art_store_test_1")
	assert.equal(updated.sources.length, 3)
	assert.ok(updated.sources.includes("https://example.com/b.xml"))
	db.close()
})

test("db/logs uses idx_logs_article_topic_event and migration 045 adds id DESC to idx_logs_topic_event", function () {
	const db = createDb(":memory:")
	const getPlan = db.sqlite.prepare("EXPLAIN QUERY PLAN SELECT * FROM logs INDEXED BY idx_logs_article_topic_event WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event = ? LIMIT 1").all("a", "", "t", "analyzed").map(function (r) { return r.detail }).join(" ")
	assert.ok(getPlan.includes("idx_logs_article_topic_event"))
	const hasPlan = db.sqlite.prepare("EXPLAIN QUERY PLAN SELECT id FROM logs INDEXED BY idx_logs_article_topic_event WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event = ? LIMIT 1").all("a", "", "t", "analyzed").map(function (r) { return r.detail }).join(" ")
	assert.ok(hasPlan.includes("COVERING INDEX idx_logs_article_topic_event"))
	db.articles.insert({ id: "art_idx_1", title: "Test", content: "Body", published_at: Date.now() })
	db.logs.insert({ event: "analyzed", article_id: "art_idx_1", topic_id: "T", owner_id: "", score_delta: 0.2 })
	assert.equal(db.logs.has("art_idx_1", "T", "", "analyzed"), true)
	assert.equal(db.logs.get("art_idx_1", "T", "", "analyzed")?.score_delta, 0.2)
	db.sqlite.exec("DROP INDEX idx_logs_topic_event; CREATE INDEX idx_logs_topic_event ON logs(owner_id, topic_id, event, created_at DESC);")
	db.runMigrations()
	const applied045 = db.sqlite.prepare("SELECT id FROM migrations WHERE id = '045_rebuild_logs_topic_event_index.js'").get()
	assert.equal(applied045?.id, "045_rebuild_logs_topic_event_index.js")
	const rebuilt = db.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_logs_topic_event'").get()
	assert.ok(rebuilt?.sql && /\bid\s+desc\b/i.test(rebuilt.sql), `Expected id DESC in rebuilt index, got: ${rebuilt?.sql}`)
	const latestSynthPlan = db.sqlite.prepare("EXPLAIN QUERY PLAN SELECT * FROM logs WHERE owner_id = ? AND topic_id = ? AND event = 'synthesized' ORDER BY created_at DESC, id DESC LIMIT 1").all("", "T").map(function (r) { return r.detail }).join(" ")
	assert.ok(!latestSynthPlan.includes("TEMP B-TREE"), `Unexpected temp B-tree in plan: ${latestSynthPlan}`)
	db.close()
})
