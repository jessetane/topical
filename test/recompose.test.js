import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { parseTopicId } from "../topic.js"
import { recomposeTopic, calculateTier1Rollup, needsSynthesis, synthesizeAndPersistLeaf } from "../composite.js"
import { Engine } from "../index.js"

test("Recompose Composite: reconstructs score history with accurate multi-topic damping and shift events", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	// Setup constituent leaf topics
	db.topics.upsert({ id: "OIL", owner_id: "", name: "Crude Oil", extends: "theme" })
	db.topics.upsert({ id: "GEO", owner_id: "", name: "Geopolitics", extends: "theme" })
	db.topics.upsert({ id: "XOM", owner_id: "", name: "Exxon Mobil", extends: "equity" })
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple", extends: "equity" })
	db.topics.upsert({ id: "TSLA", owner_id: "", name: "Tesla", extends: "equity" })
	// Setup Rank 1 composite topic
	db.topics.upsert({
		id: "ENERGY_PLUS",
		owner_id: "",
		name: "Energy Plus Composite",
		dependencies: {
			"OIL": 0.25,
			"GEO": 0.25,
			"XOM": 0.25,
			"AAPL": 0.25
		}
	})
	// Setup Rank 2 composite topic (nested)
	db.topics.upsert({
		id: "MEGA_COMP",
		owner_id: "",
		name: "Mega Composite",
		dependencies: {
			"ENERGY_PLUS": 0.8,
			"TSLA": 0.2
		}
	})
	// Add historical articles
	const t0 = 1700000000000
	const art1 = { id: "art_macro_1", title: "Middle East Conflict Halts Shipping", content: "Crisis in Strait", published_at: t0 + 1000, source: "RSS" }
	const art2 = { id: "art_aapl_1", title: "Apple Launches New Product", content: "Strong sales", published_at: t0 + 2000, source: "RSS" }
	const art3 = { id: "art_oil_supply", title: "OPEC Cuts Supply", content: "Oil production down", published_at: t0 + 3000, source: "RSS" }
	const art4 = { id: "art_tsla_deliveries", title: "Tesla Breaks Delivery Record", content: "Record Q3", published_at: t0 + 4000, source: "RSS" }
	db.articles.insert(art1)
	db.articles.insert(art2)
	db.articles.insert(art3)
	db.articles.insert(art4)
	// Article 1 touches OIL, GEO, and XOM (3 constituents -> damping = 1/3 = 0.3333)
	db.logs.insert({ event: "analyzed", article_id: "art_macro_1", topic_id: "OIL", owner_id: "", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_macro_1", topic_id: "GEO", owner_id: "", old_score: 0.0, new_score: 0.40, score_delta: 0.40, created_at: t0 + 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_macro_1", topic_id: "XOM", owner_id: "", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: t0 + 1000 })
	// Article 2 touches AAPL only (1 constituent -> damping = 1.0)
	db.logs.insert({ event: "analyzed", article_id: "art_aapl_1", topic_id: "AAPL", owner_id: "", old_score: 0.0, new_score: 0.80, score_delta: 0.80, created_at: t0 + 2000 })
	// Article 4 touches TSLA only
	db.logs.insert({ event: "analyzed", article_id: "art_tsla_deliveries", topic_id: "TSLA", owner_id: "", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: t0 + 4000 })
	// Initial state and shift on composite to test reset
	db.topicState.upsert({ topic_id: "ENERGY_PLUS", owner_id: "", score: 0.99, confidence: 0.99, thesis: "Old thesis" })
	db.logs.insert({ event: "analyzed", topic_id: "ENERGY_PLUS", owner_id: "", old_score: 0.0, new_score: 0.99, score_delta: 0.99, reason: "Old shift" })
	await t.test("recomposeTopic rejects non-composite topics", async function() {
		await assert.rejects(function() {
			return recomposeTopic(db, "AAPL")
		}, /not a composite topic/)
	})
	await t.test("recomposeTopic correctly resets and replays composite timeline", async function() {
		const result = await recomposeTopic(db, "ENERGY_PLUS", { shiftThreshold: 0.02, damping: true })
		assert.equal(result.topic, "ENERGY_PLUS")
		assert.equal(result.articles_processed, 2)
		assert.ok(result.shifts_emitted >= 1)
		assert.equal(result.factor_attribution["OIL"].damping_factor, 0.3333)
		assert.equal(result.factor_attribution["GEO"].damping_factor, 0.3333)
		assert.equal(result.factor_attribution["XOM"].damping_factor, 0.3333)
		assert.equal(result.factor_attribution["AAPL"].damping_factor, 1.0)
		assert.ok(Math.abs(result.final_score - 0.325) < 0.005)
		const dbState = db.topicState.get("ENERGY_PLUS", "")
		assert.ok(dbState)
		assert.equal(dbState.score, result.final_score)
		assert.ok(dbState.factor_attribution["OIL"])
		const shifts = db.logs.getRecentForTopic("ENERGY_PLUS", "", 10)
		assert.ok(shifts.length >= 1)
		const oldShift = shifts.find(function(s) { return s.new_score === 0.99 })
		assert.equal(oldShift, undefined)
	})
	await t.test("recomposeTopic properly updates damping when subsequent article modifies single constituent", async function() {
		db.logs.insert({ event: "analyzed", article_id: "art_oil_supply", topic_id: "OIL", owner_id: "", old_score: 0.60, new_score: 0.70, score_delta: 0.10, created_at: t0 + 3000 })
		const result = await recomposeTopic(db, "ENERGY_PLUS", { shiftThreshold: 0.02, damping: true })
		assert.equal(result.articles_processed, 3)
		assert.equal(result.factor_attribution["GEO"].damping_factor, 0.5)
		assert.equal(result.factor_attribution["XOM"].damping_factor, 0.5)
		assert.equal(result.factor_attribution["OIL"].damping_factor, 1.0)
		assert.equal(result.factor_attribution["AAPL"].damping_factor, 1.0)
	})
	await t.test("recomposeTopic correctly handles nested Rank 2 composites and invokes synthesizer", async function() {
		const synthesizedTopics = []
		let receivedBaselineMap = null
		const mockSynthesizer = {
			synthesizeComposite: async function(topic, thesis, baselineScoresMap) {
				synthesizedTopics.push(topic.id)
				receivedBaselineMap = baselineScoresMap
				return {
					thesis: `Synthesized narrative for ${topic.id}`,
					top_drivers: []
				}
			}
		}
		const result = await recomposeTopic(db, "MEGA_COMP", {
			shiftThreshold: 0.02,
			synthesizer: mockSynthesizer
		})
		assert.equal(result.topic, "MEGA_COMP")
		assert.ok(result.articles_processed >= 3)
		assert.ok(result.shifts_emitted >= 1)
		assert.deepEqual(synthesizedTopics, ["ENERGY_PLUS", "MEGA_COMP"])
		assert.ok(receivedBaselineMap instanceof Map)
		const energyState = db.topicState.get("ENERGY_PLUS", "")
		assert.ok(energyState)
		assert.equal(energyState.thesis, "Synthesized narrative for ENERGY_PLUS")
		const megaState = db.topicState.get("MEGA_COMP", "")
		assert.ok(megaState)
		assert.equal(megaState.thesis, "Synthesized narrative for MEGA_COMP")
		assert.ok(megaState.factor_attribution["ENERGY_PLUS"])
		assert.ok(megaState.factor_attribution["TSLA"])
	})
	await t.test("recomposeTopic accurately calculates coverage_ratio and evaluated flags with unevaluated constituents", async function() {
		db.topics.upsert({ id: "UNTOUCHED_LEAF", owner_id: "", name: "Untouched Leaf", extends: "equity" })
		db.topics.upsert({
			id: "PARTIAL_COMP",
			owner_id: "",
			name: "Partial Composite",
			dependencies: {
				"OIL": 0.5,
				"UNTOUCHED_LEAF": 0.5
			}
		})
		const result = await recomposeTopic(db, "PARTIAL_COMP", { shiftThreshold: 0.02 })
		assert.equal(result.topic, "PARTIAL_COMP")
		assert.equal(result.coverage_ratio, 0.5)
		assert.equal(result.factor_attribution["OIL"].evaluated, true)
		assert.equal(result.factor_attribution["UNTOUCHED_LEAF"].evaluated, false)
	})
	await t.test("recomposeTopic correctly memoizes diamond dependencies without duplicate resets", async function() {
		db.topics.upsert({ id: "DIAMOND_LEAF", owner_id: "", name: "Diamond Leaf", extends: "equity" })
		db.topics.upsert({
			id: "DIAMOND_BASE",
			owner_id: "",
			name: "Diamond Base",
			dependencies: { "DIAMOND_LEAF": 1.0 }
		})
		db.topics.upsert({
			id: "DIAMOND_BRANCH_A",
			owner_id: "",
			name: "Diamond Branch A",
			dependencies: { "DIAMOND_BASE": 1.0 }
		})
		db.topics.upsert({
			id: "DIAMOND_BRANCH_B",
			owner_id: "",
			name: "Diamond Branch B",
			dependencies: { "DIAMOND_BASE": 1.0 }
		})
		db.topics.upsert({
			id: "DIAMOND_ROOT",
			owner_id: "",
			name: "Diamond Root",
			dependencies: {
				"DIAMOND_BRANCH_A": 0.5,
				"DIAMOND_BRANCH_B": 0.5
			}
		})
		const artDiamond = { id: "art_diamond_1", title: "Diamond Shock", content: "Shock", published_at: t0 + 5000, source: "RSS" }
		db.articles.insert(artDiamond)
		db.logs.insert({ event: "analyzed", article_id: "art_diamond_1", topic_id: "DIAMOND_LEAF", owner_id: "", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: t0 + 5000 })
		const result = await recomposeTopic(db, "DIAMOND_ROOT", { shiftThreshold: 0.02, damping: true })
		assert.equal(result.topic, "DIAMOND_ROOT")
		assert.equal(result.final_score, 0.25)
		assert.equal(result.factor_attribution["DIAMOND_BRANCH_A"].damping_factor, 0.5)
		assert.equal(result.factor_attribution["DIAMOND_BRANCH_B"].damping_factor, 0.5)
		const baseShifts = db.logs.getRecentForTopic("DIAMOND_BASE", "", 10)
		assert.equal(baseShifts.length, 1)
	})
})

test("Engine: batch cascade rollup processes articles chronologically with per-article damping and rank propagation", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "OIL", owner_id: "", name: "Crude Oil", extends: "theme" })
	db.topics.upsert({ id: "XOM", owner_id: "", name: "Exxon", extends: "equity" })
	db.topics.upsert({ id: "GEO", owner_id: "", name: "Geopolitics", extends: "theme" })
	// Rank 1 composite
	db.topics.upsert({
		id: "ENERGY_COMP",
		owner_id: "",
		name: "Energy Composite",
		dependencies: {
			"OIL": 0.5,
			"XOM": 0.5
		}
	})
	// Rank 2 composite (depends on Rank 1 composite + GEO)
	db.topics.upsert({
		id: "ALL_ENERGY_COMP",
		owner_id: "",
		name: "All Energy Composite",
		dependencies: {
			"ENERGY_COMP": 0.8,
			"GEO": 0.2
		}
	})
	const t0 = 1700000000000
	const art1 = { id: "art_oil_strike", title: "Oil Supply Disruption", content: "Disruption", published_at: t0 + 1000 }
	const art2 = { id: "art_xom_earnings", title: "Exxon Earnings Beat", content: "Record profit", published_at: t0 + 2000 }
	db.articles.insert(art1)
	db.articles.insert(art2)
	// art1 touches OIL only (old_score: 0.0 -> 0.60)
	// art2 touches XOM only (old_score: 0.0 -> 0.80)
	db.logs.insert({ event: "analyzed", article_id: "art_oil_strike", topic_id: "OIL", owner_id: "", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_xom_earnings", topic_id: "XOM", owner_id: "", old_score: 0.0, new_score: 0.80, score_delta: 0.80, created_at: t0 + 2000 })
	// Set topic_state to final state from scoring (simulating stage 1 completion)
	db.topicState.upsert({ topic_id: "OIL", owner_id: "", score: 0.60, confidence: 0.9, last_article_id: "art_oil_strike" })
	db.topicState.upsert({ topic_id: "XOM", owner_id: "", score: 0.80, confidence: 0.9, last_article_id: "art_xom_earnings" })
	db.topicState.upsert({ topic_id: "GEO", owner_id: "", score: 0.0, confidence: 0.8, last_article_id: null })
	const engine = new Engine({
		db,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("OIL")
	engine.watchedTopics.add("XOM")
	engine.watchedTopics.add("GEO")
	engine.watchedTopics.add("ENERGY_COMP")
	engine.watchedTopics.add("ALL_ENERGY_COMP")
	// Pass the batch of scored articles to cascade rollup
	await engine.executeCascadeRollupAndSynthesis(["OIL", "XOM"], [art1, art2])
	const compState = db.topicState.get("ENERGY_COMP", "")
	assert.ok(compState)
	// Score: 0.5*0.6 + 0.5*0.8 = 0.70
	assert.equal(compState.score, 0.70)
	// Rank 1 shifts: art1 moved score from 0.0 to 0.30 (delta 0.30), art2 moved score from 0.30 to 0.70 (delta 0.40)
	const compShifts = db.logs.getRecentForTopic("ENERGY_COMP", "", 10)
	assert.equal(compShifts.length, 2)
	assert.equal(compShifts[1].new_score, 0.30)
	assert.equal(compShifts[0].new_score, 0.70)
	// Rank 2 composite shifts:
	// art1 moved ENERGY_COMP to 0.30 -> ALL_ENERGY_COMP moved to 0.8*0.30 = 0.24 (delta 0.24 >= 0.02)
	// art2 moved ENERGY_COMP to 0.70 -> ALL_ENERGY_COMP moved to 0.8*0.70 = 0.56 (delta 0.32 >= 0.02)
	const allCompState = db.topicState.get("ALL_ENERGY_COMP", "")
	assert.ok(allCompState)
	assert.equal(allCompState.score, 0.56)
	const allCompShifts = db.logs.getRecentForTopic("ALL_ENERGY_COMP", "", 10)
	assert.ok(allCompShifts.length >= 2)
	assert.equal(allCompShifts[1].new_score, 0.24)
	assert.equal(allCompShifts[0].new_score, 0.56)
})

test("Engine: backfillUnevaluatedArticles passes candidate articles through cascade rollup", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "OIL", owner_id: "", name: "Crude Oil", extends: "theme" })
	db.topics.upsert({ id: "GEO", owner_id: "", name: "Geopolitics", extends: "theme" })
	db.topics.upsert({
		id: "MACRO_ENERGY",
		owner_id: "",
		name: "Macro Energy",
		dependencies: {
			"OIL": 0.5,
			"GEO": 0.5
		}
	})
	const art = { id: "art_bf_1", title: "Global Oil & Geopolitics Shock", content: "Crisis", source: "Finnhub News", source_template: "finnhub_general", source_instance: "finnhub_general", published_at: Date.now() - 5000 }
	db.articles.insert(art)
	const engine = new Engine({
		db,
		scorer: {
			concurrency: 1,
			provider: "native",
			evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
				const results = []
				for (const topic of candidateTopics) {
					const qId = topic.owner_id ? `${topic.owner_id}/${topic.id}` : topic.id
					d.logs.insert({
						event: "analyzed",
						article_id: article.id,
						topic_id: topic.id,
						owner_id: topic.owner_id || "",
						old_score: 0.0,
						new_score: 0.60,
						score_delta: 0.60,
						confidence: 0.9,
						reason: `Shift on ${qId}`,
						created_at: article.published_at
					})
					d.topicState.upsert({
						topic_id: topic.id,
						owner_id: topic.owner_id || "",
						score: 0.60,
						confidence: 0.9,
						last_article_id: article.id,
						updated_at: Date.now()
					})
					results.push({
						topicId: topic.id,
						ownerId: topic.owner_id || "",
						qualifiedId: qId,
						state: d.topicState.get(topic.id, topic.owner_id || ""),
						score_delta: 0.60,
						isShift: true,
						match: true
					})
				}
				return results
			}
		},
		synthesizer: {
			concurrency: 1,
			synthesizeComposite: async function() { return { failed: true } }
		},
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("OIL")
	engine.watchedTopics.add("GEO")
	engine.watchedTopics.add("MACRO_ENERGY")
	const leafTopics = [db.topics.get("OIL", ""), db.topics.get("GEO", "")]
	await engine.backfillUnevaluatedArticles(leafTopics, { lookbackMs: 86400000, maxArticles: 5 })
	const compState = db.topicState.get("MACRO_ENERGY", "")
	assert.ok(compState)
	assert.equal(compState.score, 0.60)
	const shifts = db.logs.getRecentForTopic("MACRO_ENERGY", "", 10)
	assert.equal(shifts.length, 1)
	assert.equal(shifts[0].new_score, 0.60)
})

test("recomposeTopic: timeline serializes cleanly to JSON and preserves constituent confidence", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_A", owner_id: "", name: "Leaf A", extends: "equity" })
	db.topics.upsert({
		id: "COMP_A",
		owner_id: "",
		name: "Comp A",
		dependencies: { "LEAF_A": 1.0 }
	})
	db.topicState.upsert({ topic_id: "LEAF_A", owner_id: "", score: 0.5, confidence: 0.95, last_article_id: "art_1" })
	db.articles.insert({ id: "art_1", title: "Article 1", published_at: 1700000001000 })
	db.logs.insert({ event: "analyzed", article_id: "art_1", topic_id: "LEAF_A", owner_id: "", old_score: 0.0, new_score: 0.5, score_delta: 0.5, created_at: 1700000001000 })
	const result = await recomposeTopic(db, "COMP_A")
	assert.ok(result.timeline)
	assert.equal(typeof result.timeline, "object")
	assert.ok(!(result.timeline instanceof Map))
	assert.ok(result.timeline["art_1"])
	assert.equal(result.timeline["art_1"].score, 0.5)
	const jsonStr = JSON.stringify(result)
	const parsed = JSON.parse(jsonStr)
	assert.ok(parsed.timeline["art_1"])
	assert.equal(parsed.timeline["art_1"].score, 0.5)
	assert.equal(result.factor_attribution["LEAF_A"].confidence, 0.95)
})

test("recomposeTopic: zero-delta noise evaluation on secondary constituent does not damp primary constituent move", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_ACTIVE", owner_id: "", name: "Active Leaf", extends: "equity" })
	db.topics.upsert({ id: "LEAF_NOISE", owner_id: "", name: "Noise Leaf", extends: "equity" })
	db.topics.upsert({
		id: "COMP_NOISE_TEST",
		owner_id: "",
		name: "Noise Test Composite",
		dependencies: {
			"LEAF_ACTIVE": 0.5,
			"LEAF_NOISE": 0.5
		}
	})
	db.topicState.upsert({ topic_id: "LEAF_ACTIVE", owner_id: "", score: 0.0, confidence: 0.9, last_article_id: null })
	db.topicState.upsert({ topic_id: "LEAF_NOISE", owner_id: "", score: 0.0, confidence: 0.9, last_article_id: null })
	const art = { id: "art_semi_relevant", title: "Semi-Relevant Report", published_at: 1700000001000 }
	db.articles.insert(art)
	db.logs.insert({ event: "analyzed", article_id: "art_semi_relevant", topic_id: "LEAF_ACTIVE", owner_id: "", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: 1700000001000 })
	db.logs.insert({ event: "analyzed", article_id: "art_semi_relevant", topic_id: "LEAF_NOISE", owner_id: "", old_score: 0.0, new_score: 0.0, score_delta: 0.0, created_at: 1700000001000 })
	const result = await recomposeTopic(db, "COMP_NOISE_TEST")
	assert.equal(result.factor_attribution["LEAF_ACTIVE"].damping_factor, 1.0)
	assert.equal(result.final_score, 0.30)
})

test("Engine: cascade rollup does not let historical evaluations on untouched leaves clobber current scores", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_FRESH", owner_id: "", name: "Fresh Leaf", extends: "equity" })
	db.topics.upsert({ id: "LEAF_UNTOUCHED", owner_id: "", name: "Untouched Leaf", extends: "equity" })
	db.topics.upsert({
		id: "TEST_PAIR_COMP",
		owner_id: "",
		name: "Test Pair Composite",
		dependencies: {
			"LEAF_FRESH": 0.5,
			"LEAF_UNTOUCHED": 0.5
		}
	})
	db.topicState.upsert({ topic_id: "LEAF_UNTOUCHED", owner_id: "", score: 0.80, confidence: 0.9, last_article_id: "art_recent" })
	db.topicState.upsert({ topic_id: "LEAF_FRESH", owner_id: "", score: 0.40, confidence: 0.9, last_article_id: "art_fresh_1" })
	const artShared = { id: "art_shared_hist", title: "Shared Old Article", published_at: 1700000001000 }
	db.articles.insert(artShared)
	db.logs.insert({ event: "analyzed", article_id: "art_shared_hist", topic_id: "LEAF_UNTOUCHED", owner_id: "", old_score: 0.05, new_score: 0.10, score_delta: 0.05, created_at: 1700000001000 })
	db.logs.insert({ event: "analyzed", article_id: "art_shared_hist", topic_id: "LEAF_FRESH", owner_id: "", old_score: 0.20, new_score: 0.40, score_delta: 0.20, created_at: 1700000001000 })
	const engine = new Engine({
		db,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("LEAF_FRESH")
	engine.watchedTopics.add("LEAF_UNTOUCHED")
	engine.watchedTopics.add("TEST_PAIR_COMP")
	await engine.executeCascadeRollupAndSynthesis(["LEAF_FRESH"], [artShared])
	const compState = db.topicState.get("TEST_PAIR_COMP", "")
	assert.ok(compState)
	assert.equal(compState.factor_attribution["LEAF_UNTOUCHED"].score, 0.80)
	assert.equal(compState.score, 0.60)
})

test("Engine: cascade rollup broadcasts synthesized event when composite state is updated", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_X", owner_id: "", name: "Leaf X", extends: "equity" })
	db.topics.upsert({
		id: "COMP_EVENT_TEST",
		owner_id: "",
		name: "Event Test Composite",
		dependencies: { "LEAF_X": 1.0 }
	})
	const art = { id: "art_event_1", title: "Event Article", published_at: 1700000001000 }
	db.articles.insert(art)
	db.logs.insert({ event: "analyzed", article_id: "art_event_1", topic_id: "LEAF_X", owner_id: "", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: 1700000001000 })
	db.topicState.upsert({ topic_id: "LEAF_X", owner_id: "", score: 0.50, confidence: 0.9, last_article_id: "art_event_1" })
	const engine = new Engine({
		db,
		synthesizer: {
			concurrency: 1,
			synthesizeComposite: async function(topic, thesis) {
				return {
					thesis: `Synthesized summary for ${topic.id}`,
					top_drivers: ["Constituent"]
				}
			}
		},
		engineConfig: { synthesizer: { drift_threshold: 0.1, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("LEAF_X")
	engine.watchedTopics.add("COMP_EVENT_TEST")
	let receivedEvent = null
	engine.addEventListener("synthesized", function(event) {
		const payload = event.detail || event
		if (payload && payload.topic_id === "COMP_EVENT_TEST") {
			receivedEvent = payload
		}
	})
	await engine.executeCascadeRollupAndSynthesis(["LEAF_X"], [art])
	assert.ok(receivedEvent)
	assert.equal(receivedEvent.topic_id, "COMP_EVENT_TEST")
	assert.equal(receivedEvent.state.score, 0.50)
})

test("recomposeTopic: zero-delta historical evaluation does not leak modern present-day last_article_id from pre-existing state", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_ZERO_A", owner_id: "", name: "Leaf Zero A", extends: "equity" })
	db.topics.upsert({ id: "LEAF_ZERO_B", owner_id: "", name: "Leaf Zero B", extends: "equity" })
	db.topics.upsert({
		id: "COMP_ZERO_ISOLATION",
		owner_id: "",
		name: "Zero Isolation Composite",
		dependencies: {
			"LEAF_ZERO_A": 0.5,
			"LEAF_ZERO_B": 0.5
		}
	})
	db.topicState.upsert({ topic_id: "LEAF_ZERO_A", owner_id: "", score: 0.0, confidence: 0.9, last_article_id: "art_modern_today" })
	db.topicState.upsert({ topic_id: "LEAF_ZERO_B", owner_id: "", score: 0.0, confidence: 0.9, last_article_id: "art_modern_today" })
	const t0 = 1700000000000
	const artHist1 = { id: "art_hist_1", title: "Old Article 1", published_at: t0 + 1000 }
	const artHist2 = { id: "art_hist_2", title: "Old Article 2", published_at: t0 + 2000 }
	db.articles.insert(artHist1)
	db.articles.insert(artHist2)
	db.logs.insert({ event: "analyzed", article_id: "art_hist_1", topic_id: "LEAF_ZERO_A", owner_id: "", old_score: 0.0, new_score: 0.0, score_delta: 0.0, created_at: t0 + 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_hist_2", topic_id: "LEAF_ZERO_B", owner_id: "", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 2000 })
	const result = await recomposeTopic(db, "COMP_ZERO_ISOLATION", { shiftThreshold: 0.02 })
	assert.equal(result.factor_attribution["LEAF_ZERO_A"].last_article_id, null)
	assert.equal(result.factor_attribution["LEAF_ZERO_B"].last_article_id, "art_hist_2")
	assert.equal(result.factor_attribution["LEAF_ZERO_B"].damping_factor, 1.0)
	assert.equal(result.final_score, 0.30)
})

test("Engine: live cascade rollup prevents future batch evaluations from leaking backward into earlier zero-delta evaluations", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_EARLY_ZERO", owner_id: "", name: "Early Zero", extends: "equity" })
	db.topics.upsert({ id: "LEAF_MOVER", owner_id: "", name: "Mover", extends: "equity" })
	db.topics.upsert({
		id: "COMP_FUTURE_LEAK",
		owner_id: "",
		name: "Future Leak Composite",
		dependencies: {
			"LEAF_EARLY_ZERO": 0.5,
			"LEAF_MOVER": 0.5
		}
	})
	const t0 = 1700000000000
	const art1 = { id: "art_1_batch", title: "Batch 1 Article", published_at: t0 + 1000 }
	const art2 = { id: "art_2_batch", title: "Batch 2 Article", published_at: t0 + 2000 }
	db.articles.insert(art1)
	db.articles.insert(art2)
	db.logs.insert({ event: "analyzed", article_id: "art_1_batch", topic_id: "LEAF_EARLY_ZERO", owner_id: "", old_score: 0.0, new_score: 0.0, score_delta: 0.0, created_at: t0 + 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_1_batch", topic_id: "LEAF_MOVER", owner_id: "", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: t0 + 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_2_batch", topic_id: "LEAF_EARLY_ZERO", owner_id: "", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 2000 })
	db.topicState.upsert({ topic_id: "LEAF_EARLY_ZERO", owner_id: "", score: 0.60, confidence: 0.9, last_article_id: "art_2_batch" })
	db.topicState.upsert({ topic_id: "LEAF_MOVER", owner_id: "", score: 0.50, confidence: 0.9, last_article_id: "art_1_batch" })
	const engine = new Engine({
		db,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("LEAF_EARLY_ZERO")
	engine.watchedTopics.add("LEAF_MOVER")
	engine.watchedTopics.add("COMP_FUTURE_LEAK")
	await engine.executeCascadeRollupAndSynthesis(["LEAF_EARLY_ZERO", "LEAF_MOVER"], [art1, art2])
	const compState = db.topicState.get("COMP_FUTURE_LEAK", "")
	assert.ok(compState)
	assert.equal(compState.score, 0.55)
	const shifts = db.logs.getRecentForTopic("COMP_FUTURE_LEAK", "", 10)
	assert.equal(shifts.length, 2)
	assert.equal(shifts[1].new_score, 0.25)
	assert.equal(shifts[0].new_score, 0.55)
})

test("recomposeTopic: nested child composite zero-delta move does not cause parent to damp sibling constituent", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_C1", owner_id: "", name: "Child Leaf", extends: "equity" })
	db.topics.upsert({ id: "LEAF_P1", owner_id: "", name: "Parent Leaf", extends: "equity" })
	db.topics.upsert({
		id: "CHILD_COMP",
		owner_id: "",
		name: "Child Composite",
		dependencies: { "LEAF_C1": 1.0 }
	})
	db.topics.upsert({
		id: "PARENT_COMP",
		owner_id: "",
		name: "Parent Composite",
		dependencies: {
			"CHILD_COMP": 0.5,
			"LEAF_P1": 0.5
		}
	})
	const t0 = 1700000000000
	const artNeutral = { id: "art_neutral_1", title: "Neutral for Child, Active for Parent", published_at: t0 + 1000 }
	db.articles.insert(artNeutral)
	db.logs.insert({ event: "analyzed", article_id: "art_neutral_1", topic_id: "LEAF_C1", owner_id: "", old_score: 0.0, new_score: 0.0, score_delta: 0.0, created_at: t0 + 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_neutral_1", topic_id: "LEAF_P1", owner_id: "", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 1000 })
	const result = await recomposeTopic(db, "PARENT_COMP", { shiftThreshold: 0.02 })
	assert.equal(result.factor_attribution["LEAF_P1"].damping_factor, 1.0)
	assert.equal(result.final_score, 0.30)
})

test("Engine: live cascade rollup preserves existing damping when an article evaluates a constituent with zero delta", async function(t) {
	const db = createDb(":memory:")
	const engine = new Engine({
		db,
		engineConfig: { damping: true }
	})
	t.after(function() {
		engine.db.close()
	})
	engine.db.topics.upsert({ id: "LEAF_D1", owner_id: "", name: "Damped Leaf 1", extends: "equity" })
	engine.db.topics.upsert({ id: "LEAF_D2", owner_id: "", name: "Damped Leaf 2", extends: "equity" })
	engine.db.topics.upsert({
		id: "DAMPED_COMP",
		owner_id: "",
		name: "Damped Composite",
		dependencies: {
			"LEAF_D1": 0.5,
			"LEAF_D2": 0.5
		}
	})
	const t0 = Date.now() - 2000
	engine.db.topicState.upsert({ topic_id: "LEAF_D1", owner_id: "", score: 0.60, confidence: 0.9, last_article_id: "prior_art_1", updated_at: t0 })
	engine.db.topicState.upsert({ topic_id: "LEAF_D2", owner_id: "", score: 0.60, confidence: 0.9, last_article_id: "prior_art_1", updated_at: t0 })
	engine.db.topicState.upsert({ topic_id: "DAMPED_COMP", owner_id: "", score: 0.30, confidence: 0.9, score_at_last_shift: 0.30, updated_at: t0 })

	const artNeutral = { id: "art_neutral_zero", title: "Neutral Noise", published_at: t0 + 1000 }
	engine.db.articles.insert(artNeutral)
	engine.db.logs.insert({
		event: "analyzed",
		article_id: "art_neutral_zero",
		topic_id: "LEAF_D1",
		owner_id: "",
		old_score: 0.60,
		new_score: 0.60,
		score_delta: 0.0,
		created_at: t0 + 1000
	})

	await engine.executeCascadeRollupAndSynthesis(["LEAF_D1"], [artNeutral])

	const compState = engine.db.topicState.get("DAMPED_COMP", "")
	assert.ok(compState)
	assert.equal(compState.score, 0.30)
	assert.equal(compState.factor_attribution["LEAF_D1"].damping_factor, 0.5)
	assert.equal(compState.factor_attribution["LEAF_D2"].damping_factor, 0.5)
	const compShifts = engine.db.logs.getRecentForTopic("DAMPED_COMP", "", 10)
	assert.equal(compShifts.length, 0)
})

test("calculateTier1Rollup: preserves established base_score conviction and damps only marginal delta", function() {
	const compTopic = {
		id: "TECH_INDEX",
		owner_id: "",
		dependencies: {
			"NVDA": 0.5,
			"AAPL": 0.5
		}
	}
	const sharedArticleId = "art_semis_supply_chain"
	const constituentState = new Map([
		["NVDA", {
			topic_id: "NVDA",
			owner_id: "",
			score: 0.90,
			base_score: 0.80,
			confidence: 0.9,
			last_article_id: sharedArticleId
		}],
		["AAPL", {
			topic_id: "AAPL",
			owner_id: "",
			score: 0.40,
			base_score: 0.00,
			confidence: 0.8,
			last_article_id: sharedArticleId
		}]
	])
	const rollup = calculateTier1Rollup(compTopic, constituentState, { damping: true })
	assert.equal(rollup.factor_attribution["NVDA"].damping_factor, 0.5)
	assert.equal(rollup.factor_attribution["NVDA"].base_score, 0.80)
	assert.equal(rollup.factor_attribution["NVDA"].score, 0.90)
	assert.equal(rollup.factor_attribution["NVDA"].effective_score, 0.85)
	assert.equal(rollup.factor_attribution["AAPL"].damping_factor, 0.5)
	assert.equal(rollup.factor_attribution["AAPL"].base_score, 0.00)
	assert.equal(rollup.factor_attribution["AAPL"].score, 0.40)
	assert.equal(rollup.factor_attribution["AAPL"].effective_score, 0.20)
	assert.equal(rollup.score, 0.525)

	const undampedRollup = calculateTier1Rollup(compTopic, constituentState, { damping: false })
	assert.equal(undampedRollup.factor_attribution["NVDA"].damping_factor, 1.0)
	assert.equal(undampedRollup.factor_attribution["NVDA"].effective_score, 0.90)
	assert.equal(undampedRollup.score, 0.65)
})

test("recomposeTopic: respects damping: false option and skips multi-constituent delta damping", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_U1", owner_id: "", name: "Undamped Leaf 1", extends: "equity" })
	db.topics.upsert({ id: "LEAF_U2", owner_id: "", name: "Undamped Leaf 2", extends: "equity" })
	db.topics.upsert({
		id: "UNDAMPED_COMP",
		owner_id: "",
		name: "Undamped Composite",
		dependencies: {
			"LEAF_U1": 0.5,
			"LEAF_U2": 0.5
		}
	})
	const sharedArt = { id: "art_shared_undamped", title: "Shared Growth Article", published_at: 1000 }
	db.articles.insert(sharedArt)
	db.logs.insert({ event: "analyzed", article_id: "art_shared_undamped", topic_id: "LEAF_U1", owner_id: "", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_shared_undamped", topic_id: "LEAF_U2", owner_id: "", old_score: 0.0, new_score: 0.40, score_delta: 0.40, created_at: 1000 })

	const result = await recomposeTopic(db, "UNDAMPED_COMP", { damping: false })
	assert.equal(result.factor_attribution["LEAF_U1"].damping_factor, 1.0)
	assert.equal(result.factor_attribution["LEAF_U2"].damping_factor, 1.0)
	assert.equal(result.final_score, 0.50)
})

test("Synthesis freshness (synthesized_at) is decoupled from score decay clock (updated_at) and triggers composite synthesis on constituent attribution shift or zero-crossing", async function(t) {
	const db = createDb(":memory:")
	let leafSynthCalls = 0
	let compSynthCalls = 0
	const engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: false, synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } },
		synthesizer: {
			synthesizeLeafTopic: async function() {
				leafSynthCalls++
				return { thesis: "Updated leaf thesis", top_drivers: ["Driver A"] }
			},
			synthesizeComposite: async function() {
				compSynthCalls++
				return { thesis: `Composite thesis #${compSynthCalls}`, top_drivers: ["Constituent shift"] }
			}
		}
	})
	t.after(function() {
		engine.db.close()
	})
	engine.db.topics.upsert({ id: "LEAF_A", owner_id: "", name: "Leaf A", extends: "equity" })
	engine.db.topics.upsert({ id: "LEAF_B", owner_id: "", name: "Leaf B", extends: "equity" })
	engine.db.topics.upsert({
		id: "DIV_COMP",
		owner_id: "",
		name: "Diversified Composite",
		dependencies: { "LEAF_A": 0.5, "LEAF_B": 0.5 }
	})
	const now = Date.now()
	const twoDaysAgo = now - 2 * 86400000
	const oneHourAgo = now - 3600000
	engine.db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.20,
		confidence: 0.9,
		score_at_last_synthesis: 0.18,
		synthesized_at: oneHourAgo,
		thesis: "Recent leaf thesis",
		top_drivers: ["Recent driver"],
		updated_at: twoDaysAgo
	})
	const leafRawBefore = engine.db.topicState.get("LEAF_A", "", { raw: true })
	assert.equal(needsSynthesis(leafRawBefore, { synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } }), false, "Old article updated_at must not trigger stale synthesis when synthesized_at is fresh")
	const bigShiftState = { ...leafRawBefore, score: 0.45 }
	await synthesizeAndPersistLeaf(engine.db, engine.synthesizer, { id: "LEAF_A", owner_id: "" }, bigShiftState)
	const leafRawAfter = engine.db.topicState.get("LEAF_A", "", { raw: true })
	assert.equal(leafRawAfter.updated_at, twoDaysAgo, "synthesizeAndPersistLeaf must not overwrite leaf score-decay updated_at clock")
	assert.ok(leafRawAfter.synthesized_at >= now, "synthesizeAndPersistLeaf must update synthesized_at")
	engine.db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.30,
		confidence: 0.9,
		last_article_id: "art_offset_1",
		updated_at: now
	})
	engine.db.topicState.upsert({
		topic_id: "LEAF_B",
		owner_id: "",
		score: -0.20,
		confidence: 0.9,
		last_article_id: "art_offset_2",
		updated_at: now
	})
	engine.db.topicState.upsert({
		topic_id: "DIV_COMP",
		owner_id: "",
		score: 0.02,
		confidence: 0.9,
		score_at_last_synthesis: 0.02,
		synthesized_at: oneHourAgo,
		score_at_last_shift: 0.02,
		thesis: "Prior neutral composite thesis",
		top_drivers: ["Flat"],
		factor_attribution: {
			"LEAF_A": { norm_weight: 0.5, score: 0.02, effective_score: 0.02, contribution: 0.01 },
			"LEAF_B": { norm_weight: 0.5, score: 0.02, effective_score: 0.02, contribution: 0.01 }
		},
		updated_at: oneHourAgo
	})
	const art1 = { id: "art_offset_1", title: "Leaf A step 1", published_at: now - 500 }
	const art2 = { id: "art_offset_2", title: "Leaf B step 1", published_at: now - 400 }
	engine.db.articles.insert(art1)
	engine.db.articles.insert(art2)
	engine.db.logs.insert({
		event: "synthesized",
		topic_id: "DIV_COMP",
		owner_id: "",
		old_score: 0.02,
		new_score: 0.02,
		score_delta: 0,
		confidence: 0.9,
		reason: "Baseline synthesis",
		metadata_json: {
			thesis: "Prior neutral composite thesis",
			top_drivers: ["Flat"],
			factor_attribution: {
				"LEAF_A": { norm_weight: 0.5, score: 0.02, effective_score: 0.02, contribution: 0.01 },
				"LEAF_B": { norm_weight: 0.5, score: 0.02, effective_score: 0.02, contribution: 0.01 }
			}
		},
		created_at: oneHourAgo
	})
	engine.db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.10,
		confidence: 0.9,
		last_article_id: "art_offset_1",
		updated_at: now - 500
	})
	engine.db.topicState.upsert({
		topic_id: "LEAF_B",
		owner_id: "",
		score: -0.04,
		confidence: 0.9,
		last_article_id: "art_offset_2",
		updated_at: now - 400
	})
	engine.db.logs.insert({ event: "analyzed", article_id: "art_offset_1", topic_id: "LEAF_A", owner_id: "", old_score: 0.02, new_score: 0.10, score_delta: 0.08, created_at: now - 500 })
	engine.db.logs.insert({ event: "analyzed", article_id: "art_offset_2", topic_id: "LEAF_B", owner_id: "", old_score: 0.02, new_score: -0.04, score_delta: -0.06, created_at: now - 400 })
	await engine.executeCascadeRollupAndSynthesis(["LEAF_A", "LEAF_B"], [art1, art2])
	assert.equal(compSynthCalls, 0, "Wave 1 attribution shift (0.04 + 0.03 = 0.07 < 0.10) should not trigger synthesis yet")
	const art3 = { id: "art_offset_3", title: "Leaf A step 2", published_at: now - 300 }
	const art4 = { id: "art_offset_4", title: "Leaf B step 2", published_at: now - 200 }
	engine.db.articles.insert(art3)
	engine.db.articles.insert(art4)
	engine.db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.22,
		confidence: 0.9,
		last_article_id: "art_offset_3",
		updated_at: now - 300
	})
	engine.db.topicState.upsert({
		topic_id: "LEAF_B",
		owner_id: "",
		score: -0.14,
		confidence: 0.9,
		last_article_id: "art_offset_4",
		updated_at: now - 200
	})
	engine.db.logs.insert({ event: "analyzed", article_id: "art_offset_3", topic_id: "LEAF_A", owner_id: "", old_score: 0.10, new_score: 0.22, score_delta: 0.12, created_at: now - 300 })
	engine.db.logs.insert({ event: "analyzed", article_id: "art_offset_4", topic_id: "LEAF_B", owner_id: "", old_score: -0.04, new_score: -0.14, score_delta: -0.10, created_at: now - 200 })
	await engine.executeCascadeRollupAndSynthesis(["LEAF_A", "LEAF_B"], [art3, art4])
	assert.equal(compSynthCalls, 1, "Wave 2 cumulative attribution shift from last synthesized log (0.10 + 0.08 = 0.18 >= 0.10) must trigger synthesis despite net score drift (0.04 - 0.02 = 0.02 < 0.10)")
})

test("runCompositeWavePipeline: enforces monotonic Rollup log timestamps when live articles have backdated or duplicate published_at", async function(t) {
	const db = createDb(":memory:")
	const engine = new Engine({ db })
	t.after(function() {
		engine.db.close()
	})
	engine.db.topics.upsert({ id: "MONO_L1", owner_id: "", name: "Mono Leaf 1", extends: "equity" })
	engine.db.topics.upsert({
		id: "MONO_COMP",
		owner_id: "",
		name: "Monotonic Composite",
		dependencies: { "MONO_L1": 1.0 }
	})
	const baseTime = 1700000050000
	engine.db.topicState.upsert({
		topic_id: "MONO_COMP",
		owner_id: "",
		score: 0.10,
		confidence: 0.9,
		score_at_last_shift: 0.10,
		updated_at: baseTime
	})
	engine.db.logs.insert({
		event: "analyzed",
		article_id: null,
		topic_id: "MONO_COMP",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.10,
		score_delta: 0.10,
		reason: "Prior Rollup",
		created_at: baseTime
	})
	const backdatedTime = baseTime - 60000
	const artBack1 = { id: "art_back_1", title: "Backdated 1", published_at: backdatedTime }
	const artBack2 = { id: "art_back_2", title: "Backdated 2", published_at: backdatedTime }
	engine.db.articles.insert(artBack1)
	engine.db.articles.insert(artBack2)
	engine.db.logs.insert({ event: "analyzed", article_id: "art_back_1", topic_id: "MONO_L1", owner_id: "", old_score: 0.10, new_score: 0.30, score_delta: 0.20, created_at: backdatedTime })
	engine.db.logs.insert({ event: "analyzed", article_id: "art_back_2", topic_id: "MONO_L1", owner_id: "", old_score: 0.30, new_score: 0.55, score_delta: 0.25, created_at: backdatedTime })
	engine.db.topicState.upsert({ topic_id: "MONO_L1", owner_id: "", score: 0.55, confidence: 0.9, last_article_id: "art_back_2", updated_at: backdatedTime })
	await engine.executeCascadeRollupAndSynthesis(["MONO_L1"], [artBack1, artBack2])
	const compLogs = engine.db.logs.getRecentForTopic("MONO_COMP", "", 10)
	assert.equal(compLogs.length, 3)
	assert.ok(compLogs[0].created_at > compLogs[1].created_at, "Latest rollup log must have strictly greater created_at than previous rollup log")
	assert.ok(compLogs[1].created_at > compLogs[2].created_at, "First batch rollup log must have strictly greater created_at than pre-existing composite state timestamp")
	assert.equal(compLogs[0].new_score, 0.55)
	assert.equal(compLogs[1].new_score, 0.30)
	assert.equal(compLogs[2].new_score, 0.10)
})
