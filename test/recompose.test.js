import test from "node:test"
import assert from "node:assert/strict"
import { Store } from "../store.js"
import { TopicType, Significance } from "../types.js"
import { parseTopicId } from "../topic.js"
import { recomposeTopic, calculateTier1Rollup } from "../composite.js"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("Recompose Composite: reconstructs score history with accurate multi-topic damping and shift events", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-recompose-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	// Setup constituent leaf topics
	store.upsertTopic({ id: "OIL", owner_id: "global", name: "Crude Oil", type: TopicType.MACRO })
	store.upsertTopic({ id: "GEO", owner_id: "global", name: "Geopolitics", type: TopicType.MACRO })
	store.upsertTopic({ id: "XOM", owner_id: "global", name: "Exxon Mobil", type: TopicType.EQUITY })
	store.upsertTopic({ id: "AAPL", owner_id: "global", name: "Apple", type: TopicType.EQUITY })
	store.upsertTopic({ id: "TSLA", owner_id: "global", name: "Tesla", type: TopicType.EQUITY })
	// Setup Rank 1 composite topic
	store.upsertTopic({
		id: "ENERGY_PLUS",
		owner_id: "global",
		name: "Energy Plus Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/OIL": 0.25,
			"global/GEO": 0.25,
			"global/XOM": 0.25,
			"global/AAPL": 0.25
		}
	})
	// Setup Rank 2 composite topic (nested)
	store.upsertTopic({
		id: "MEGA_COMP",
		owner_id: "global",
		name: "Mega Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/ENERGY_PLUS": 0.8,
			"global/TSLA": 0.2
		}
	})
	// Add historical articles
	const t0 = 1700000000000
	const art1 = { id: "art_macro_1", title: "Middle East Conflict Halts Shipping", content: "Crisis in Strait", published_at: t0 + 1000, source: "RSS" }
	const art2 = { id: "art_aapl_1", title: "Apple Launches New Product", content: "Strong sales", published_at: t0 + 2000, source: "RSS" }
	const art3 = { id: "art_oil_supply", title: "OPEC Cuts Supply", content: "Oil production down", published_at: t0 + 3000, source: "RSS" }
	const art4 = { id: "art_tsla_deliveries", title: "Tesla Breaks Delivery Record", content: "Record Q3", published_at: t0 + 4000, source: "RSS" }
	store.insertArticle(art1)
	store.insertArticle(art2)
	store.insertArticle(art3)
	store.insertArticle(art4)
	// Article 1 touches OIL, GEO, and XOM (3 constituents -> damping = 1/3 = 0.3333)
	store.insertEvaluationLog({ article_id: "art_macro_1", topic_id: "OIL", owner_id: "global", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 1000 })
	store.insertEvaluationLog({ article_id: "art_macro_1", topic_id: "GEO", owner_id: "global", old_score: 0.0, new_score: 0.40, score_delta: 0.40, created_at: t0 + 1000 })
	store.insertEvaluationLog({ article_id: "art_macro_1", topic_id: "XOM", owner_id: "global", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: t0 + 1000 })
	// Article 2 touches AAPL only (1 constituent -> damping = 1.0)
	store.insertEvaluationLog({ article_id: "art_aapl_1", topic_id: "AAPL", owner_id: "global", old_score: 0.0, new_score: 0.80, score_delta: 0.80, created_at: t0 + 2000 })
	// Article 4 touches TSLA only
	store.insertEvaluationLog({ article_id: "art_tsla_deliveries", topic_id: "TSLA", owner_id: "global", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: t0 + 4000 })
	// Initial thesis and shift on composite to test reset
	store.upsertThesis({ topic_id: "ENERGY_PLUS", owner_id: "global", score: 0.99, confidence: 0.99, thesis_summary: "Old thesis" })
	store.insertShiftEvent({ topic_id: "ENERGY_PLUS", owner_id: "global", old_score: 0.0, new_score: 0.99, score_delta: 0.99, significance: "MAJOR", summary: "Old shift" })
	await t.test("recomposeTopic rejects non-composite topics", async function() {
		await assert.rejects(function() {
			return recomposeTopic(store, "global/AAPL")
		}, /not a composite topic/)
	})
	await t.test("recomposeTopic correctly resets and replays composite timeline", async function() {
		const result = await recomposeTopic(store, "global/ENERGY_PLUS", { shiftThreshold: 0.02, damping: true })
		assert.equal(result.topic, "global/ENERGY_PLUS")
		assert.equal(result.articles_processed, 2)
		assert.ok(result.shifts_emitted >= 1)
		assert.equal(result.factor_attribution["global/OIL"].damping_factor, 0.3333)
		assert.equal(result.factor_attribution["global/GEO"].damping_factor, 0.3333)
		assert.equal(result.factor_attribution["global/XOM"].damping_factor, 0.3333)
		assert.equal(result.factor_attribution["global/AAPL"].damping_factor, 1.0)
		assert.ok(Math.abs(result.final_score - 0.325) < 0.005)
		const dbThesis = store.getThesis("ENERGY_PLUS", "global")
		assert.ok(dbThesis)
		assert.equal(dbThesis.score, result.final_score)
		assert.ok(dbThesis.factor_attribution["global/OIL"])
		const shifts = store.getRecentShiftEvents("ENERGY_PLUS", "global", 10)
		assert.ok(shifts.length >= 1)
		const oldShift = shifts.find(function(s) { return s.new_score === 0.99 })
		assert.equal(oldShift, undefined)
	})
	await t.test("recomposeTopic properly updates damping when subsequent article modifies single constituent", async function() {
		store.insertEvaluationLog({ article_id: "art_oil_supply", topic_id: "OIL", owner_id: "global", old_score: 0.60, new_score: 0.70, score_delta: 0.10, created_at: t0 + 3000 })
		const result = await recomposeTopic(store, "global/ENERGY_PLUS", { shiftThreshold: 0.02, damping: true })
		assert.equal(result.articles_processed, 3)
		assert.equal(result.factor_attribution["global/GEO"].damping_factor, 0.5)
		assert.equal(result.factor_attribution["global/XOM"].damping_factor, 0.5)
		assert.equal(result.factor_attribution["global/OIL"].damping_factor, 1.0)
		assert.equal(result.factor_attribution["global/AAPL"].damping_factor, 1.0)
	})
	await t.test("recomposeTopic correctly handles nested Rank 2 composites and invokes synthesizer", async function() {
		const synthesizedTopics = []
		let receivedBaselineMap = null
		const mockSynthesizer = {
			synthesizeComposite: async function(topic, thesis, baselineScoresMap) {
				synthesizedTopics.push(topic.id)
				receivedBaselineMap = baselineScoresMap
				return {
					thesis_summary: `Synthesized narrative for ${topic.id}`,
					top_drivers: []
				}
			}
		}
		const result = await recomposeTopic(store, "global/MEGA_COMP", {
			shiftThreshold: 0.02,
			synthesizer: mockSynthesizer
		})
		assert.equal(result.topic, "global/MEGA_COMP")
		assert.ok(result.articles_processed >= 3)
		assert.ok(result.shifts_emitted >= 1)
		assert.deepEqual(synthesizedTopics, ["ENERGY_PLUS", "MEGA_COMP"])
		assert.ok(receivedBaselineMap instanceof Map)
		const energyThesis = store.getThesis("ENERGY_PLUS", "global")
		assert.ok(energyThesis)
		assert.equal(energyThesis.thesis_summary, "Synthesized narrative for ENERGY_PLUS")
		const megaThesis = store.getThesis("MEGA_COMP", "global")
		assert.ok(megaThesis)
		assert.equal(megaThesis.thesis_summary, "Synthesized narrative for MEGA_COMP")
		assert.ok(megaThesis.factor_attribution["global/ENERGY_PLUS"])
		assert.ok(megaThesis.factor_attribution["global/TSLA"])
	})
	await t.test("recomposeTopic accurately calculates coverage_ratio and evaluated flags with unevaluated constituents", async function() {
		store.upsertTopic({ id: "UNTOUCHED_LEAF", owner_id: "global", name: "Untouched Leaf", type: TopicType.EQUITY })
		store.upsertTopic({
			id: "PARTIAL_COMP",
			owner_id: "global",
			name: "Partial Composite",
			type: TopicType.COMPOSITE,
			dependencies_json: {
				"global/OIL": 0.5,
				"global/UNTOUCHED_LEAF": 0.5
			}
		})
		const result = await recomposeTopic(store, "global/PARTIAL_COMP", { shiftThreshold: 0.02 })
		assert.equal(result.topic, "global/PARTIAL_COMP")
		assert.equal(result.coverage_ratio, 0.5)
		assert.equal(result.factor_attribution["global/OIL"].evaluated, true)
		assert.equal(result.factor_attribution["global/UNTOUCHED_LEAF"].evaluated, false)
	})
	await t.test("recomposeTopic correctly memoizes diamond dependencies without duplicate resets", async function() {
		store.upsertTopic({ id: "DIAMOND_LEAF", owner_id: "global", name: "Diamond Leaf", type: TopicType.EQUITY })
		store.upsertTopic({
			id: "DIAMOND_BASE",
			owner_id: "global",
			name: "Diamond Base",
			type: TopicType.COMPOSITE,
			dependencies_json: { "global/DIAMOND_LEAF": 1.0 }
		})
		store.upsertTopic({
			id: "DIAMOND_BRANCH_A",
			owner_id: "global",
			name: "Diamond Branch A",
			type: TopicType.COMPOSITE,
			dependencies_json: { "global/DIAMOND_BASE": 1.0 }
		})
		store.upsertTopic({
			id: "DIAMOND_BRANCH_B",
			owner_id: "global",
			name: "Diamond Branch B",
			type: TopicType.COMPOSITE,
			dependencies_json: { "global/DIAMOND_BASE": 1.0 }
		})
		store.upsertTopic({
			id: "DIAMOND_ROOT",
			owner_id: "global",
			name: "Diamond Root",
			type: TopicType.COMPOSITE,
			dependencies_json: {
				"global/DIAMOND_BRANCH_A": 0.5,
				"global/DIAMOND_BRANCH_B": 0.5
			}
		})
		const artDiamond = { id: "art_diamond_1", title: "Diamond Shock", content: "Shock", published_at: t0 + 5000, source: "RSS" }
		store.insertArticle(artDiamond)
		store.insertEvaluationLog({ article_id: "art_diamond_1", topic_id: "DIAMOND_LEAF", owner_id: "global", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: t0 + 5000 })
		const result = await recomposeTopic(store, "global/DIAMOND_ROOT", { shiftThreshold: 0.02, damping: true })
		assert.equal(result.topic, "global/DIAMOND_ROOT")
		assert.equal(result.final_score, 0.25)
		assert.equal(result.factor_attribution["global/DIAMOND_BRANCH_A"].damping_factor, 0.5)
		assert.equal(result.factor_attribution["global/DIAMOND_BRANCH_B"].damping_factor, 0.5)
		const baseShifts = store.getRecentShiftEvents("DIAMOND_BASE", "global", 10)
		assert.equal(baseShifts.length, 1)
	})
})

test("SentinelEngine: batch cascade rollup processes articles chronologically with per-article damping and rank propagation", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-batch-cascade-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "OIL", owner_id: "global", name: "Crude Oil", type: TopicType.MACRO })
	store.upsertTopic({ id: "XOM", owner_id: "global", name: "Exxon", type: TopicType.EQUITY })
	store.upsertTopic({ id: "GEO", owner_id: "global", name: "Geopolitics", type: TopicType.MACRO })
	// Rank 1 composite
	store.upsertTopic({
		id: "ENERGY_COMP",
		owner_id: "global",
		name: "Energy Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/OIL": 0.5,
			"global/XOM": 0.5
		}
	})
	// Rank 2 composite (depends on Rank 1 composite + GEO)
	store.upsertTopic({
		id: "ALL_ENERGY_COMP",
		owner_id: "global",
		name: "All Energy Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/ENERGY_COMP": 0.8,
			"global/GEO": 0.2
		}
	})
	const t0 = 1700000000000
	const art1 = { id: "art_oil_strike", title: "Oil Supply Disruption", content: "Disruption", published_at: t0 + 1000 }
	const art2 = { id: "art_xom_earnings", title: "Exxon Earnings Beat", content: "Record profit", published_at: t0 + 2000 }
	store.insertArticle(art1)
	store.insertArticle(art2)
	// art1 touches OIL only (old_score: 0.0 -> 0.60)
	// art2 touches XOM only (old_score: 0.0 -> 0.80)
	store.insertEvaluationLog({ article_id: "art_oil_strike", topic_id: "OIL", owner_id: "global", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 1000 })
	store.insertEvaluationLog({ article_id: "art_xom_earnings", topic_id: "XOM", owner_id: "global", old_score: 0.0, new_score: 0.80, score_delta: 0.80, created_at: t0 + 2000 })
	// Set theses to final state from scoring (simulating stage 1 completion)
	store.upsertThesis({ topic_id: "OIL", owner_id: "global", score: 0.60, confidence: 0.9, last_article_id: "art_oil_strike" })
	store.upsertThesis({ topic_id: "XOM", owner_id: "global", score: 0.80, confidence: 0.9, last_article_id: "art_xom_earnings" })
	store.upsertThesis({ topic_id: "GEO", owner_id: "global", score: 0.0, confidence: 0.8, last_article_id: null })
	const { SentinelEngine } = await import("../index.js")
	const engine = new SentinelEngine({
		dbPath: dbPath,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("global/OIL")
	engine.watchedTopics.add("global/XOM")
	engine.watchedTopics.add("global/GEO")
	engine.watchedTopics.add("global/ENERGY_COMP")
	engine.watchedTopics.add("global/ALL_ENERGY_COMP")
	// Pass the batch of scored articles to cascade rollup
	await engine.executeCascadeRollupAndSynthesis(["global/OIL", "global/XOM"], [art1, art2])
	const compThesis = store.getThesis("ENERGY_COMP", "global")
	assert.ok(compThesis)
	// Score: 0.5*0.6 + 0.5*0.8 = 0.70
	assert.equal(compThesis.score, 0.70)
	// Rank 1 shifts: art1 moved score from 0.0 to 0.30 (delta 0.30), art2 moved score from 0.30 to 0.70 (delta 0.40)
	const compShifts = store.getRecentShiftEvents("ENERGY_COMP", "global", 10)
	assert.equal(compShifts.length, 2)
	assert.deepEqual(compShifts[1].trigger_article_ids, ["art_oil_strike"])
	assert.equal(compShifts[1].new_score, 0.30)
	assert.deepEqual(compShifts[0].trigger_article_ids, ["art_xom_earnings"])
	assert.equal(compShifts[0].new_score, 0.70)
	// Rank 2 composite shifts:
	// art1 moved ENERGY_COMP to 0.30 -> ALL_ENERGY_COMP moved to 0.8*0.30 = 0.24 (delta 0.24 >= 0.02)
	// art2 moved ENERGY_COMP to 0.70 -> ALL_ENERGY_COMP moved to 0.8*0.70 = 0.56 (delta 0.32 >= 0.02)
	const allCompThesis = store.getThesis("ALL_ENERGY_COMP", "global")
	assert.ok(allCompThesis)
	assert.equal(allCompThesis.score, 0.56)
	const allCompShifts = store.getRecentShiftEvents("ALL_ENERGY_COMP", "global", 10)
	assert.ok(allCompShifts.length >= 2)
	assert.deepEqual(allCompShifts[1].trigger_article_ids, ["art_oil_strike"])
	assert.equal(allCompShifts[1].new_score, 0.24)
	assert.deepEqual(allCompShifts[0].trigger_article_ids, ["art_xom_earnings"])
	assert.equal(allCompShifts[0].new_score, 0.56)
})

test("SentinelEngine: backfillNetworkArticles passes candidate articles through cascade rollup", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-backfill-cascade-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "OIL", owner_id: "global", name: "Crude Oil", type: TopicType.MACRO })
	store.upsertTopic({ id: "GEO", owner_id: "global", name: "Geopolitics", type: TopicType.MACRO })
	store.upsertTopic({
		id: "MACRO_ENERGY",
		owner_id: "global",
		name: "Macro Energy",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/OIL": 0.5,
			"global/GEO": 0.5
		}
	})
	const t0 = 1700000000000
	const art = { id: "art_bf_1", title: "Global Oil & Geopolitics Shock", content: "Crisis", published_at: Date.now() - 5000 }
	store.insertArticle(art)
	store.insertRoutingLogsBatch([
		{ article_id: "art_bf_1", topic_id: "OIL", owner_id: "global", matched: 1, meta_json: {} },
		{ article_id: "art_bf_1", topic_id: "GEO", owner_id: "global", matched: 1, meta_json: {} }
	])
	const { SentinelEngine } = await import("../index.js")
	const engine = new SentinelEngine({
		dbPath: dbPath,
		scorer: {
			concurrency: 1,
			provider: "native",
			evaluateThesis: async function(topicRef, currentThesis, article) {
				return {
					score_delta: 0.60,
					confidence: 0.9,
					significance: Significance.MAJOR,
					reason: `Shift on ${topicRef}`
				}
			},
			processArticle: async function(s, topicRef, article) {
				const parsed = parseTopicId(topicRef)
				s.insertEvaluationLog({
					article_id: article.id,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					old_score: 0.0,
					new_score: 0.60,
					score_delta: 0.60,
					significance: Significance.MAJOR,
					created_at: article.published_at
				})
				s.upsertThesis({
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					score: 0.60,
					confidence: 0.9,
					last_article_id: article.id,
					updated_at: Date.now()
				})
				return { thesis: s.getThesis(parsed.id, parsed.owner_id) }
			}
		},
		synthesizer: {
			concurrency: 1,
			synthesizeComposite: async function() { return { failed: true } }
		},
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("global/OIL")
	engine.watchedTopics.add("global/GEO")
	engine.watchedTopics.add("global/MACRO_ENERGY")
	const leafTopics = [store.getTopic("OIL", "global"), store.getTopic("GEO", "global")]
	await engine.backfillUnevaluatedArticles(leafTopics, { lookbackMs: 86400000, maxArticles: 5 })
	const compThesis = store.getThesis("MACRO_ENERGY", "global")
	assert.ok(compThesis)
	assert.equal(compThesis.score, 0.60)
	const shifts = store.getRecentShiftEvents("MACRO_ENERGY", "global", 10)
	assert.equal(shifts.length, 1)
	assert.deepEqual(shifts[0].trigger_article_ids, ["art_bf_1"])
})

test("recomposeTopic: timeline serializes cleanly to JSON and preserves constituent confidence", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-recompose-json-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "LEAF_A", owner_id: "global", name: "Leaf A", type: TopicType.EQUITY })
	store.upsertTopic({
		id: "COMP_A",
		owner_id: "global",
		name: "Comp A",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/LEAF_A": 1.0 }
	})
	store.upsertThesis({ topic_id: "LEAF_A", owner_id: "global", score: 0.5, confidence: 0.95, last_article_id: "art_1" })
	store.insertArticle({ id: "art_1", title: "Article 1", published_at: 1700000001000 })
	store.insertEvaluationLog({ article_id: "art_1", topic_id: "LEAF_A", owner_id: "global", old_score: 0.0, new_score: 0.5, score_delta: 0.5, created_at: 1700000001000 })
	const result = await recomposeTopic(store, "global/COMP_A")
	assert.ok(result.timeline)
	assert.equal(typeof result.timeline, "object")
	assert.ok(!(result.timeline instanceof Map))
	assert.ok(result.timeline["art_1"])
	assert.equal(result.timeline["art_1"].score, 0.5)
	const jsonStr = JSON.stringify(result)
	const parsed = JSON.parse(jsonStr)
	assert.ok(parsed.timeline["art_1"])
	assert.equal(parsed.timeline["art_1"].score, 0.5)
	assert.equal(result.factor_attribution["global/LEAF_A"].confidence, 0.95)
})

test("recomposeTopic: zero-delta noise evaluation on secondary constituent does not damp primary constituent move", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-recompose-zero-delta-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "LEAF_ACTIVE", owner_id: "global", name: "Active Leaf", type: TopicType.EQUITY })
	store.upsertTopic({ id: "LEAF_NOISE", owner_id: "global", name: "Noise Leaf", type: TopicType.EQUITY })
	store.upsertTopic({
		id: "COMP_NOISE_TEST",
		owner_id: "global",
		name: "Noise Test Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/LEAF_ACTIVE": 0.5,
			"global/LEAF_NOISE": 0.5
		}
	})
	store.upsertThesis({ topic_id: "LEAF_ACTIVE", owner_id: "global", score: 0.0, confidence: 0.9, last_article_id: null })
	store.upsertThesis({ topic_id: "LEAF_NOISE", owner_id: "global", score: 0.0, confidence: 0.9, last_article_id: null })
	const art = { id: "art_semi_relevant", title: "Semi-Relevant Report", published_at: 1700000001000 }
	store.insertArticle(art)
	store.insertEvaluationLog({ article_id: "art_semi_relevant", topic_id: "LEAF_ACTIVE", owner_id: "global", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: 1700000001000 })
	store.insertEvaluationLog({ article_id: "art_semi_relevant", topic_id: "LEAF_NOISE", owner_id: "global", old_score: 0.0, new_score: 0.0, score_delta: 0.0, created_at: 1700000001000 })
	const result = await recomposeTopic(store, "global/COMP_NOISE_TEST")
	assert.equal(result.factor_attribution["global/LEAF_ACTIVE"].damping_factor, 1.0)
	assert.equal(result.final_score, 0.30)
})

test("SentinelEngine: cascade rollup does not let historical evaluations on untouched leaves clobber current scores", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-stale-eval-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "LEAF_FRESH", owner_id: "global", name: "Fresh Leaf", type: TopicType.EQUITY })
	store.upsertTopic({ id: "LEAF_UNTOUCHED", owner_id: "global", name: "Untouched Leaf", type: TopicType.EQUITY })
	store.upsertTopic({
		id: "TEST_PAIR_COMP",
		owner_id: "global",
		name: "Test Pair Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/LEAF_FRESH": 0.5,
			"global/LEAF_UNTOUCHED": 0.5
		}
	})
	store.upsertThesis({ topic_id: "LEAF_UNTOUCHED", owner_id: "global", score: 0.80, confidence: 0.9, last_article_id: "art_recent" })
	store.upsertThesis({ topic_id: "LEAF_FRESH", owner_id: "global", score: 0.40, confidence: 0.9, last_article_id: "art_fresh_1" })
	const artShared = { id: "art_shared_hist", title: "Shared Old Article", published_at: 1700000001000 }
	store.insertArticle(artShared)
	store.insertEvaluationLog({ article_id: "art_shared_hist", topic_id: "LEAF_UNTOUCHED", owner_id: "global", old_score: 0.05, new_score: 0.10, score_delta: 0.05, created_at: 1700000001000 })
	store.insertEvaluationLog({ article_id: "art_shared_hist", topic_id: "LEAF_FRESH", owner_id: "global", old_score: 0.20, new_score: 0.40, score_delta: 0.20, created_at: 1700000001000 })
	const { SentinelEngine } = await import("../index.js")
	const engine = new SentinelEngine({
		dbPath: dbPath,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("global/LEAF_FRESH")
	engine.watchedTopics.add("global/LEAF_UNTOUCHED")
	engine.watchedTopics.add("global/TEST_PAIR_COMP")
	await engine.executeCascadeRollupAndSynthesis(["global/LEAF_FRESH"], [artShared])
	const compThesis = store.getThesis("TEST_PAIR_COMP", "global")
	assert.ok(compThesis)
	assert.equal(compThesis.factor_attribution["global/LEAF_UNTOUCHED"].score, 0.80)
	assert.equal(compThesis.score, 0.60)
})

test("SentinelEngine: cascade rollup broadcasts thesis_updated event when composite thesis is updated", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-thesis-event-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "LEAF_X", owner_id: "global", name: "Leaf X", type: TopicType.EQUITY })
	store.upsertTopic({
		id: "COMP_EVENT_TEST",
		owner_id: "global",
		name: "Event Test Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/LEAF_X": 1.0 }
	})
	const art = { id: "art_event_1", title: "Event Article", published_at: 1700000001000 }
	store.insertArticle(art)
	store.insertEvaluationLog({ article_id: "art_event_1", topic_id: "LEAF_X", owner_id: "global", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: 1700000001000 })
	store.upsertThesis({ topic_id: "LEAF_X", owner_id: "global", score: 0.50, confidence: 0.9, last_article_id: "art_event_1" })
	const { SentinelEngine } = await import("../index.js")
	const engine = new SentinelEngine({
		dbPath: dbPath,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("global/LEAF_X")
	engine.watchedTopics.add("global/COMP_EVENT_TEST")
	let receivedEvent = null
	engine.addEventListener("thesis_updated", function(ev) {
		if (ev.detail && ev.detail.topic_id === "COMP_EVENT_TEST") {
			receivedEvent = ev.detail
		}
	})
	await engine.executeCascadeRollupAndSynthesis(["global/LEAF_X"], [art])
	assert.ok(receivedEvent)
	assert.equal(receivedEvent.topic_id, "COMP_EVENT_TEST")
	assert.equal(receivedEvent.thesis.score, 0.50)
})

test("recomposeTopic: zero-delta historical evaluation does not leak modern present-day last_article_id from pre-existing thesis", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-leak-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "LEAF_ZERO_A", owner_id: "global", name: "Leaf Zero A", type: TopicType.EQUITY })
	store.upsertTopic({ id: "LEAF_ZERO_B", owner_id: "global", name: "Leaf Zero B", type: TopicType.EQUITY })
	store.upsertTopic({
		id: "COMP_ZERO_ISOLATION",
		owner_id: "global",
		name: "Zero Isolation Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/LEAF_ZERO_A": 0.5,
			"global/LEAF_ZERO_B": 0.5
		}
	})
	// Simulate existing modern theses created today with modern article ID
	store.upsertThesis({ topic_id: "LEAF_ZERO_A", owner_id: "global", score: 0.0, confidence: 0.9, last_article_id: "art_modern_today" })
	store.upsertThesis({ topic_id: "LEAF_ZERO_B", owner_id: "global", score: 0.0, confidence: 0.9, last_article_id: "art_modern_today" })
	const t0 = 1700000000000
	const artHist1 = { id: "art_hist_1", title: "Old Article 1", published_at: t0 + 1000 }
	const artHist2 = { id: "art_hist_2", title: "Old Article 2", published_at: t0 + 2000 }
	store.insertArticle(artHist1)
	store.insertArticle(artHist2)
	// artHist1 evaluated LEAF_ZERO_A with delta 0 (neutral noise)
	store.insertEvaluationLog({ article_id: "art_hist_1", topic_id: "LEAF_ZERO_A", owner_id: "global", old_score: 0.0, new_score: 0.0, score_delta: 0.0, created_at: t0 + 1000 })
	// artHist2 evaluated LEAF_ZERO_B with move
	store.insertEvaluationLog({ article_id: "art_hist_2", topic_id: "LEAF_ZERO_B", owner_id: "global", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 2000 })
	const result = await recomposeTopic(store, "global/COMP_ZERO_ISOLATION", { shiftThreshold: 0.02 })
	assert.equal(result.factor_attribution["global/LEAF_ZERO_A"].last_article_id, null)
	assert.equal(result.factor_attribution["global/LEAF_ZERO_B"].last_article_id, "art_hist_2")
	assert.equal(result.factor_attribution["global/LEAF_ZERO_B"].damping_factor, 1.0)
	assert.equal(result.final_score, 0.30)
})

test("SentinelEngine: live cascade rollup prevents future batch evaluations from leaking backward into earlier zero-delta evaluations", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-live-future-leak-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "LEAF_EARLY_ZERO", owner_id: "global", name: "Early Zero", type: TopicType.EQUITY })
	store.upsertTopic({ id: "LEAF_MOVER", owner_id: "global", name: "Mover", type: TopicType.EQUITY })
	store.upsertTopic({
		id: "COMP_FUTURE_LEAK",
		owner_id: "global",
		name: "Future Leak Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/LEAF_EARLY_ZERO": 0.5,
			"global/LEAF_MOVER": 0.5
		}
	})
	const t0 = 1700000000000
	const art1 = { id: "art_1_batch", title: "Batch 1 Article", published_at: t0 + 1000 }
	const art2 = { id: "art_2_batch", title: "Batch 2 Article", published_at: t0 + 2000 }
	store.insertArticle(art1)
	store.insertArticle(art2)
	// art1 evaluated LEAF_EARLY_ZERO with 0 delta, but moved LEAF_MOVER
	store.insertEvaluationLog({ article_id: "art_1_batch", topic_id: "LEAF_EARLY_ZERO", owner_id: "global", old_score: 0.0, new_score: 0.0, score_delta: 0.0, created_at: t0 + 1000 })
	store.insertEvaluationLog({ article_id: "art_1_batch", topic_id: "LEAF_MOVER", owner_id: "global", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: t0 + 1000 })
	// art2 evaluated LEAF_EARLY_ZERO with a move (simulating Stage 1 finishing ahead)
	store.insertEvaluationLog({ article_id: "art_2_batch", topic_id: "LEAF_EARLY_ZERO", owner_id: "global", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 2000 })
	// Store theses represent end-of-batch snapshot after Stage 1 scoring completes
	store.upsertThesis({ topic_id: "LEAF_EARLY_ZERO", owner_id: "global", score: 0.60, confidence: 0.9, last_article_id: "art_2_batch" })
	store.upsertThesis({ topic_id: "LEAF_MOVER", owner_id: "global", score: 0.50, confidence: 0.9, last_article_id: "art_1_batch" })
	const { SentinelEngine } = await import("../index.js")
	const engine = new SentinelEngine({
		dbPath: dbPath,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("global/LEAF_EARLY_ZERO")
	engine.watchedTopics.add("global/LEAF_MOVER")
	engine.watchedTopics.add("global/COMP_FUTURE_LEAK")
	await engine.executeCascadeRollupAndSynthesis(["global/LEAF_EARLY_ZERO", "global/LEAF_MOVER"], [art1, art2])
	const compThesis = store.getThesis("COMP_FUTURE_LEAK", "global")
	assert.ok(compThesis)
	// art1 moved LEAF_MOVER (0.50 * 0.5 = 0.25). art2 moved LEAF_EARLY_ZERO (0.60 * 0.5 = 0.30). Total = 0.55
	assert.equal(compThesis.score, 0.55)
	const shifts = store.getRecentShiftEvents("COMP_FUTURE_LEAK", "global", 10)
	assert.equal(shifts.length, 2)
	assert.deepEqual(shifts[1].trigger_article_ids, ["art_1_batch"])
	assert.equal(shifts[1].new_score, 0.25)
	assert.deepEqual(shifts[0].trigger_article_ids, ["art_2_batch"])
	assert.equal(shifts[0].new_score, 0.55)
})

test("recomposeTopic: nested child composite zero-delta move does not cause parent to damp sibling constituent", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-nested-zero-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "LEAF_C1", owner_id: "global", name: "Child Leaf", type: TopicType.EQUITY })
	store.upsertTopic({ id: "LEAF_P1", owner_id: "global", name: "Parent Leaf", type: TopicType.EQUITY })
	store.upsertTopic({
		id: "CHILD_COMP",
		owner_id: "global",
		name: "Child Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/LEAF_C1": 1.0 }
	})
	store.upsertTopic({
		id: "PARENT_COMP",
		owner_id: "global",
		name: "Parent Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/CHILD_COMP": 0.5,
			"global/LEAF_P1": 0.5
		}
	})
	const t0 = 1700000000000
	const artNeutral = { id: "art_neutral_1", title: "Neutral for Child, Active for Parent", published_at: t0 + 1000 }
	store.insertArticle(artNeutral)
	// LEAF_C1 has delta 0.0 -> child composite score does not move
	store.insertEvaluationLog({ article_id: "art_neutral_1", topic_id: "LEAF_C1", owner_id: "global", old_score: 0.0, new_score: 0.0, score_delta: 0.0, created_at: t0 + 1000 })
	// LEAF_P1 has move
	store.insertEvaluationLog({ article_id: "art_neutral_1", topic_id: "LEAF_P1", owner_id: "global", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 1000 })
	const result = await recomposeTopic(store, "global/PARENT_COMP", { shiftThreshold: 0.02 })
	assert.equal(result.factor_attribution["global/LEAF_P1"].damping_factor, 1.0)
	assert.equal(result.final_score, 0.30)
})

test("SentinelEngine: live cascade rollup preserves existing damping when an article evaluates a constituent with zero delta", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-damping-preservation-"))
	const dbPath = join(tempDir, "test.db")
	const { SentinelEngine } = await import("../index.js")
	const engine = new SentinelEngine({
		dbPath: dbPath,
		engineConfig: { damping: true }
	})
	t.after(function() {
		engine.store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	engine.store.upsertTopic({ id: "LEAF_D1", owner_id: "global", name: "Damped Leaf 1", type: TopicType.EQUITY })
	engine.store.upsertTopic({ id: "LEAF_D2", owner_id: "global", name: "Damped Leaf 2", type: TopicType.EQUITY })
	engine.store.upsertTopic({
		id: "DAMPED_COMP",
		owner_id: "global",
		name: "Damped Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/LEAF_D1": 0.5,
			"global/LEAF_D2": 0.5
		}
	})
	// Prior batch state: both leaves share prior_art_1 -> damping factor 0.5 on each
	engine.store.upsertThesis({ topic_id: "LEAF_D1", owner_id: "global", score: 0.60, confidence: 0.9, last_article_id: "prior_art_1", updated_at: 1000 })
	engine.store.upsertThesis({ topic_id: "LEAF_D2", owner_id: "global", score: 0.60, confidence: 0.9, last_article_id: "prior_art_1", updated_at: 1000 })
	engine.store.upsertThesis({ topic_id: "DAMPED_COMP", owner_id: "global", score: 0.30, confidence: 0.9, score_at_last_shift: 0.30, updated_at: 1000 })

	// New article arrives with zero delta on LEAF_D1
	const artNeutral = { id: "art_neutral_zero", title: "Neutral Noise", published_at: 2000 }
	engine.store.insertArticle(artNeutral)
	engine.store.insertEvaluationLog({
		article_id: "art_neutral_zero",
		topic_id: "LEAF_D1",
		owner_id: "global",
		old_score: 0.60,
		new_score: 0.60,
		score_delta: 0.0,
		created_at: 2000
	})

	const shiftsEmitted = []
	engine.on("shift_event", function(e) {
		shiftsEmitted.push(e.detail)
	})

	await engine.executeCascadeRollupAndSynthesis(["global/LEAF_D1"], [artNeutral])

	const compThesis = engine.store.getThesis("DAMPED_COMP", "global")
	assert.ok(compThesis)
	assert.equal(compThesis.score, 0.30)
	assert.equal(compThesis.factor_attribution["global/LEAF_D1"].damping_factor, 0.5)
	assert.equal(compThesis.factor_attribution["global/LEAF_D2"].damping_factor, 0.5)
	assert.equal(shiftsEmitted.length, 0)
})

test("calculateTier1Rollup: preserves established base_score conviction and damps only marginal delta", function() {
	const compTopic = {
		id: "TECH_INDEX",
		owner_id: "global",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/NVDA": 0.5,
			"global/AAPL": 0.5
		}
	}
	const sharedArticleId = "art_semis_supply_chain"
	const constituentTheses = new Map([
		["global/NVDA", {
			topic_id: "NVDA",
			owner_id: "global",
			score: 0.90,
			base_score: 0.80,
			confidence: 0.9,
			last_article_id: sharedArticleId
		}],
		["global/AAPL", {
			topic_id: "AAPL",
			owner_id: "global",
			score: 0.40,
			base_score: 0.00,
			confidence: 0.8,
			last_article_id: sharedArticleId
		}]
	])
	const rollup = calculateTier1Rollup(compTopic, constituentTheses, { damping: true })
	assert.equal(rollup.factor_attribution["global/NVDA"].damping_factor, 0.5)
	assert.equal(rollup.factor_attribution["global/NVDA"].base_score, 0.80)
	assert.equal(rollup.factor_attribution["global/NVDA"].score, 0.90)
	assert.equal(rollup.factor_attribution["global/NVDA"].effective_score, 0.85)
	assert.equal(rollup.factor_attribution["global/AAPL"].damping_factor, 0.5)
	assert.equal(rollup.factor_attribution["global/AAPL"].base_score, 0.00)
	assert.equal(rollup.factor_attribution["global/AAPL"].score, 0.40)
	assert.equal(rollup.factor_attribution["global/AAPL"].effective_score, 0.20)
	// Undamped sum: 0.5 * 0.90 + 0.5 * 0.40 = 0.65
	// Damped with delta: 0.5 * 0.85 + 0.5 * 0.20 = 0.525
	assert.equal(rollup.score, 0.525)

	// When damping is disabled, full scores are evaluated
	const undampedRollup = calculateTier1Rollup(compTopic, constituentTheses, { damping: false })
	assert.equal(undampedRollup.factor_attribution["global/NVDA"].damping_factor, 1.0)
	assert.equal(undampedRollup.factor_attribution["global/NVDA"].effective_score, 0.90)
	assert.equal(undampedRollup.score, 0.65)
})

test("recomposeTopic: respects damping: false option and skips multi-constituent delta damping", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-recompose-no-damping-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})
	store.upsertTopic({ id: "LEAF_U1", owner_id: "global", name: "Undamped Leaf 1", type: TopicType.EQUITY })
	store.upsertTopic({ id: "LEAF_U2", owner_id: "global", name: "Undamped Leaf 2", type: TopicType.EQUITY })
	store.upsertTopic({
		id: "UNDAMPED_COMP",
		owner_id: "global",
		name: "Undamped Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/LEAF_U1": 0.5,
			"global/LEAF_U2": 0.5
		}
	})
	const sharedArt = { id: "art_shared_undamped", title: "Shared Growth Article", published_at: 1000 }
	store.insertArticle(sharedArt)
	store.insertEvaluationLog({ article_id: "art_shared_undamped", topic_id: "LEAF_U1", owner_id: "global", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: 1000 })
	store.insertEvaluationLog({ article_id: "art_shared_undamped", topic_id: "LEAF_U2", owner_id: "global", old_score: 0.0, new_score: 0.40, score_delta: 0.40, created_at: 1000 })

	const result = await recomposeTopic(store, "global/UNDAMPED_COMP", { damping: false })
	assert.equal(result.factor_attribution["global/LEAF_U1"].damping_factor, 1.0)
	assert.equal(result.factor_attribution["global/LEAF_U2"].damping_factor, 1.0)
	// Undamped sum: 0.5 * 0.60 + 0.5 * 0.40 = 0.50 (with damping it would be 0.25)
	assert.equal(result.final_score, 0.50)
})
