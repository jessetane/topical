import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { Store } from "../store.js"
import { DAGResolver } from "../dag.js"
import { calculateTier1Rollup, calculateNetImpact } from "../composite.js"
import { parseTopicId, toQualifiedTopicId, formatTopicDisplay, loadTopicsFromDir, DEFAULT_OWNER } from "../topic.js"
import { TopicType, Significance, loadTopicTypes } from "../types.js"
import { loadEngineConfig, loadPromptTemplate, loadSourceConfig } from "../config.js"
import { SentinelEngine } from "../index.js"
import { Router } from "../router.js"
import { Scorer } from "../scorer.js"
import { Synthesizer, createDefaultSynthesizer } from "../synthesizer.js"
import { BaseScorer } from "../scorers/base.js"
import { NativeScorer } from "../scorers/native.js"
import { GeminiScorer } from "../scorers/gemini.js"

test("Topic parsing: handles bare, qualified, and custom tenant topics", function() {
	const bare = parseTopicId("NVDA")
	assert.equal(bare.owner_id, "")
	assert.equal(bare.id, "NVDA")
	assert.equal(bare.full_id, "NVDA")

	const qualified = parseTopicId("global/SPY")
	assert.equal(qualified.owner_id, "global")
	assert.equal(qualified.id, "SPY")

	const tenant = parseTopicId("alice/TECH_BASKET")
	assert.equal(tenant.owner_id, "alice")
	assert.equal(tenant.id, "TECH_BASKET")

	assert.equal(toQualifiedTopicId("FED_RATES"), "FED_RATES")
	assert.equal(toQualifiedTopicId("bob/ALPHA"), "bob/ALPHA")
})

test("DAGResolver: computes topological ranks and extracts flat leaf dependencies", async function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["global/NVDA", { id: "NVDA", owner_id: "global", type: TopicType.EQUITY, dependencies_json: {} }],
		["global/MSFT", { id: "MSFT", owner_id: "global", type: TopicType.EQUITY, dependencies_json: {} }],
		["global/FED_RATES", { id: "FED_RATES", owner_id: "global", type: TopicType.MACRO, dependencies_json: {} }],
		["global/TECH_SUB", {
			id: "TECH_SUB",
			owner_id: "global",
			type: TopicType.COMPOSITE,
			dependencies_json: { "global/NVDA": 0.6, "global/MSFT": 0.4 }
		}],
		["global/MEGA_COMPOSITE", {
			id: "MEGA_COMPOSITE",
			owner_id: "global",
			type: TopicType.COMPOSITE,
			dependencies_json: { "global/TECH_SUB": 0.7, "global/FED_RATES": -0.3 }
		}]
	])

	const getTopicFn = function(id, owner = "global") {
		return topics.get(`${owner}/${id}`) || null
	}

	const nvdaRank = await dag.getTopologicalRank("global/NVDA", getTopicFn)
	assert.equal(nvdaRank, 0)

	const subRank = await dag.getTopologicalRank("global/TECH_SUB", getTopicFn)
	assert.equal(subRank, 1)

	const megaRank = await dag.getTopologicalRank("global/MEGA_COMPOSITE", getTopicFn)
	assert.equal(megaRank, 2)

	const megaLeaves = await dag.getFlatLeafDependencies("global/MEGA_COMPOSITE", getTopicFn)
	assert.deepEqual(megaLeaves.sort(), ["global/FED_RATES", "global/MSFT", "global/NVDA"].sort())

	const activeLeaves = await dag.getActiveLeaves(["global/MEGA_COMPOSITE", "global/NVDA"], getTopicFn)
	assert.deepEqual(activeLeaves.sort(), ["global/FED_RATES", "global/MSFT", "global/NVDA"].sort())
})

test("DAGResolver: cycle detection rejects recursive loops", async function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["global/A", { id: "A", owner_id: "global", type: TopicType.COMPOSITE, dependencies_json: { "global/B": 0.5 } }],
		["global/B", { id: "B", owner_id: "global", type: TopicType.COMPOSITE, dependencies_json: { "global/C": 0.5 } }],
		["global/C", { id: "C", owner_id: "global", type: TopicType.COMPOSITE, dependencies_json: { "global/A": 0.5 } }]
	])

	const getTopicFn = function(id, owner = "global") {
		return topics.get(`${owner}/${id}`) || null
	}

	await assert.rejects(async function() {
		await dag.validateRegistration(topics.get("global/A"), getTopicFn, "global")
	}, /Cyclic dependency detected/)
})

test("DAGResolver: rejects unauthorized dependencies on private topics", async function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["bob/PRIVATE_ALPHA", { id: "PRIVATE_ALPHA", owner_id: "bob", type: TopicType.CUSTOM, is_public: 0 }],
		["global/PUBLIC_MACRO", { id: "PUBLIC_MACRO", owner_id: "global", type: TopicType.MACRO, is_public: 1 }]
	])

	const getTopicFn = function(id, owner) {
		return topics.get(`${owner}/${id}`) || null
	}

	const aliceTopic = {
		id: "ALICE_PORTFOLIO",
		owner_id: "alice",
		type: TopicType.COMPOSITE,
		dependencies_json: { "bob/PRIVATE_ALPHA": 0.5, "global/PUBLIC_MACRO": 0.5 }
	}

	await assert.rejects(async function() {
		await dag.validateRegistration(aliceTopic, getTopicFn, "alice")
	}, /Unauthorized dependency/)
})

test("Composite Math: deterministic rollup, normalization, and coverage discounting", function() {
	const compositeDef = {
		id: "TECH_BASKET",
		owner_id: "global",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/NVDA": 0.5,
			"global/AMD": 0.3,
			"global/INTC": 0.2
		}
	}

	const thesesMap = new Map([
		["global/NVDA", { score: 0.8, confidence: 0.9, thesis_summary: "AI surge" }],
		["global/AMD", { score: 0.4, confidence: 0.8, thesis_summary: "Data center growth" }]
		// INTC is unevaluated (missing)
	])

	const rollup = calculateTier1Rollup(compositeDef, thesesMap)

	// Weights: 0.5/1.0, 0.3/1.0, 0.2/1.0
	// NVDA: 0.5 * 0.8 = 0.40, AMD: 0.3 * 0.4 = 0.12, INTC: 0.2 * 0 = 0 -> Raw Score = 0.52
	assert.equal(rollup.score, 0.52)
	assert.equal(rollup.coverage_ratio, 0.80) // 0.8 evaluated out of 1.0
	// Raw Conf: 0.5*0.9 + 0.3*0.8 + 0.2*0 = 0.45 + 0.24 = 0.69 * 0.8 coverage = 0.552
	assert.equal(rollup.confidence, 0.552)

	assert.equal(rollup.factor_attribution["global/NVDA"].norm_weight, 0.5)
	assert.equal(rollup.factor_attribution["global/NVDA"].contribution, 0.4)
	assert.equal(rollup.factor_attribution["global/INTC"].evaluated, false)
})

test("Composite Math: net impact mover tracking calculates true window baseline delta", function() {
	const factorAttribution = {
		"global/NVDA": { norm_weight: 0.40, score: 0.80 },
		"global/FED_RATES": { norm_weight: -0.30, score: 0.60 },
		"global/SPY_DIRECT": { norm_weight: 0.30, score: 0.20 }
	}

	const baselineScores = new Map([
		["global/NVDA", 0.65],      // Delta: +0.15 -> Impact: 0.40 * +0.15 = +0.060 (MOST BULLISH)
		["global/FED_RATES", 0.40], // Delta: +0.20 -> Impact: -0.30 * +0.20 = -0.060 (MOST BEARISH)
		["global/SPY_DIRECT", 0.20] // Delta: 0.00 -> Impact: 0.000
	])

	const movers = calculateNetImpact(factorAttribution, baselineScores)
	assert.equal(movers.length, 3)
	assert.equal(movers[0].constituent, "global/NVDA")
	assert.equal(movers[0].net_impact, 0.06)
	assert.equal(movers[0].tag, "MOST BULLISH")
	assert.equal(movers[1].constituent, "global/SPY_DIRECT")
	assert.equal(movers[1].tag, null)
	assert.equal(movers[2].constituent, "global/FED_RATES")
	assert.equal(movers[2].net_impact, -0.06)
	assert.equal(movers[2].tag, "MOST BEARISH")
})

test("Composite Math: multi-topic article dampening scales composite multipliers inversely while preserving leaf scores", function() {
	const compositeDef = {
		id: "SPX",
		owner_id: "global",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/OIL_ENERGY": 0.25,
			"global/GEOPOLITICS": 0.25,
			"global/XOM": 0.25,
			"global/AAPL": 0.25
		}
	}

	// 3 constituents touch the same broad macro article ("art_hormuz_strike")
	// 1 constituent touches an idiosyncratic company-specific article ("art_aapl_vision")
	const thesesMap = new Map([
		["global/OIL_ENERGY", { score: 0.60, confidence: 0.9, last_article_id: "art_hormuz_strike", thesis_summary: "Oil surge" }],
		["global/GEOPOLITICS", { score: 0.40, confidence: 0.8, last_article_id: "art_hormuz_strike", thesis_summary: "Middle East escalation" }],
		["global/XOM", { score: 0.50, confidence: 0.85, last_article_id: "art_hormuz_strike", thesis_summary: "Energy earnings rally" }],
		["global/AAPL", { score: 0.80, confidence: 0.95, last_article_id: "art_aapl_vision", thesis_summary: "Record product sales" }]
	])

	const rollup = calculateTier1Rollup(compositeDef, thesesMap, { damping: true })

	// Leaf node scores must be fully preserved in factor attribution
	assert.equal(rollup.factor_attribution["global/OIL_ENERGY"].score, 0.60)
	assert.equal(rollup.factor_attribution["global/GEOPOLITICS"].score, 0.40)
	assert.equal(rollup.factor_attribution["global/XOM"].score, 0.50)
	assert.equal(rollup.factor_attribution["global/AAPL"].score, 0.80)

	// Multi-topic article "art_hormuz_strike" touches 3 constituents -> damping factor = 1/3 = 0.3333
	assert.equal(rollup.factor_attribution["global/OIL_ENERGY"].multi_constituent_count, 3)
	assert.equal(rollup.factor_attribution["global/OIL_ENERGY"].damping_factor, 0.3333)
	assert.equal(rollup.factor_attribution["global/GEOPOLITICS"].damping_factor, 0.3333)
	assert.equal(rollup.factor_attribution["global/XOM"].damping_factor, 0.3333)

	// Single-topic company news "art_aapl_vision" touches only 1 constituent -> damping factor = 1.0 (full impact)
	assert.equal(rollup.factor_attribution["global/AAPL"].multi_constituent_count, 1)
	assert.equal(rollup.factor_attribution["global/AAPL"].damping_factor, 1.0)
	assert.equal(rollup.factor_attribution["global/AAPL"].contribution, 0.20) // 0.25 * 0.80 * 1.0 = 0.20

	// Undamped sum would have been: 0.25*0.6 + 0.25*0.4 + 0.25*0.5 + 0.25*0.8 = 0.15 + 0.10 + 0.125 + 0.20 = 0.575
	// Damped sum: 0.25*0.6*0.3333 + 0.25*0.4*0.3333 + 0.25*0.5*0.3333 + 0.25*0.8*1.0
	//           = 0.05 + 0.0333 + 0.0417 + 0.20 = 0.325
	assert.ok(Math.abs(rollup.score - 0.325) < 0.005)

	// Net impact with damping
	const baselineScores = new Map([
		["global/OIL_ENERGY", 0.0],
		["global/GEOPOLITICS", 0.0],
		["global/XOM", 0.0],
		["global/AAPL", 0.0]
	])
	const movers = calculateNetImpact(rollup.factor_attribution, baselineScores)
	const aaplMover = movers.find(function(m) { return m.constituent === "global/AAPL" })
	const oilMover = movers.find(function(m) { return m.constituent === "global/OIL_ENERGY" })
	assert.equal(aaplMover.damping_factor, 1.0)
	assert.equal(aaplMover.net_impact, 0.20)
	assert.equal(oilMover.damping_factor, 0.3333)
	assert.equal(oilMover.net_impact, 0.05)
})

test("Database Store: idempotent migrations, deduplication, and referential integrity", async function() {
	const dbPath = "tmp/test_sentinel_topics_db.db"
	rmSync(dbPath, { force: true })

	const store = new Store(dbPath)

	// Seed duplicate evaluation logs to verify unique constraint and dedup logic
	store.db.exec(`
		INSERT INTO evaluation_logs (article_id, topic_id, owner_id, old_score, new_score, score_delta, significance, reason, created_at)
		VALUES ('art_dup', 'NVDA', 'global', 0.0, 0.5, 0.5, 'LOW', 'test1', 1000);
	`)

	// Re-run init to verify idempotent migration
	await store.runMigrations()

	const dupCount = store.db.prepare("SELECT COUNT(*) as count FROM evaluation_logs WHERE article_id = 'art_dup'").get().count
	assert.equal(dupCount, 1)

	// Register topic and verify referential integrity on delete
	store.upsertTopic({
		id: "LEAF_X",
		owner_id: "global",
		type: TopicType.EQUITY,
		queries_json: { tickers: ["LEAF_X"] }
	})

	store.upsertTopic({
		id: "PARENT_COMP",
		owner_id: "global",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/LEAF_X": 1.0 }
	})

	// Deleting LEAF_X must fail because PARENT_COMP depends on it
	assert.throws(function() {
		store.deleteTopic("LEAF_X", "global")
	}, /referenced as dependency/)

	// Register topic and verify watchlist safety guard
	store.upsertTopic({
		id: "WATCHED_LEAF",
		owner_id: "global",
		type: TopicType.EQUITY,
		queries_json: { tickers: ["WATCHED_LEAF"] }
	})
	const testUser = store.users.findOrCreateByEmail("watcher@example.com")
	const wl = store.watchlists.create({
		user_id: testUser.id,
		name: "Guarded Watchlist",
		topics: ["global/WATCHED_LEAF"]
	})

	// Cannot delete without force
	assert.throws(function() {
		store.deleteTopic("WATCHED_LEAF", "global")
	}, /referenced in active watchlist/)

	// Deleting with force succeeds
	assert.equal(store.deleteTopic("WATCHED_LEAF", "global", { force: true }), true)

	store.close()
})

test("Router: routes articles through provider across active leaf topics", async function() {
	let providerCalled = false
	const mockProvider = {
		name: "MockRouter",
		routeArticlesBatch: async function(articles, candidateTopics, store) {
			providerCalled = true
			const res = new Map()
			for (const a of articles) {
				res.set(a.id, candidateTopics)
			}
			return res
		}
	}

	const router = new Router(mockProvider)
	const activeLeafTopics = [
		{ id: "NVDA", owner_id: "global", type: TopicType.EQUITY, queries_json: { tickers: ["NVDA"], keywords: ["Nvidia"] } },
		{ id: "AMD", owner_id: "global", type: TopicType.EQUITY, queries_json: { tickers: ["AMD"], keywords: ["Advanced Micro Devices", "AMD"] } }
	]

	const art = {
		id: "art_cross",
		title: "Nvidia GPU Competition with AMD Heats Up",
		content: "Both Nvidia and AMD launch new AI accelerators",
		primary_topic_id: "global/NVDA"
	}

	const res = await router.routeArticles([art], activeLeafTopics)
	assert.equal(providerCalled, true)
	assert.ok(res.get("art_cross").includes("global/NVDA"))
	assert.ok(res.get("art_cross").includes("global/AMD"))
})

test("End-of-Cycle Wave Synthesis: topological ordering across 3-tier hierarchy", async function() {
	const dbPath = "tmp/test_sentinel_waves.db"
	rmSync(dbPath, { force: true })

	const engine = new SentinelEngine({ dbPath: dbPath })

	// Build 3-tier hierarchy:
	// Leaf: FED_RATES (rank 0)
	// Composite Rank 1: MACRO_REGIME (depends on FED_RATES)
	// Composite Rank 2: SPY (depends on MACRO_REGIME and SPY_DIRECT)
	engine.store.upsertTopic({
		id: "FED_RATES",
		owner_id: "global",
		type: TopicType.MACRO,
		queries_json: { keywords: ["Federal Reserve", "FOMC"] }
	})

	engine.store.upsertTopic({
		id: "SPY_DIRECT",
		owner_id: "global",
		type: TopicType.MACRO,
		queries_json: { keywords: ["S&P 500", "SPY"] }
	})

	engine.store.upsertTopic({
		id: "MACRO_REGIME",
		owner_id: "global",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/FED_RATES": 1.0 }
	})

	engine.store.upsertTopic({
		id: "SPY_COMPOSITE",
		owner_id: "global",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/MACRO_REGIME": 0.6, "global/SPY_DIRECT": 0.4 }
	})

	// Seed leaf theses
	engine.store.upsertThesis({
		topic_id: "FED_RATES",
		owner_id: "global",
		score: 0.6,
		confidence: 0.9,
		thesis_summary: "Hawkish Fed policy stance"
	})

	engine.store.upsertThesis({
		topic_id: "SPY_DIRECT",
		owner_id: "global",
		score: 0.4,
		confidence: 0.8,
		thesis_summary: "Strong market momentum"
	})

	const synthesisOrder = []
	engine.synthesizer = {
		synthesizeComposite: async function(compositeTopic, compositeThesis) {
			synthesisOrder.push(compositeTopic.id)
			return {
				thesis_summary: `Synthesized narrative for ${compositeTopic.id} with score ${compositeThesis.score}`,
				top_drivers: [`Driver for ${compositeTopic.id}`],
				failed: false
			}
		}
	}

	// Trigger cascade rollup and wave synthesis from leaf changes
	await engine.executeCascadeRollupAndSynthesis(["global/FED_RATES", "global/SPY_DIRECT"])

	// Rank 1 (MACRO_REGIME) must synthesize before Rank 2 (SPY_COMPOSITE)
	const macroIndex = synthesisOrder.indexOf("MACRO_REGIME")
	const spyIndex = synthesisOrder.indexOf("SPY_COMPOSITE")
	assert.ok(macroIndex !== -1, "MACRO_REGIME must be synthesized")
	assert.ok(spyIndex !== -1, "SPY_COMPOSITE must be synthesized")
	assert.ok(macroIndex < spyIndex, "Rank 1 MACRO_REGIME must synthesize before Rank 2 SPY_COMPOSITE")

	const macroThesis = engine.store.getThesis("MACRO_REGIME", "global")
	assert.equal(macroThesis.score, 0.6)
	assert.equal(macroThesis.thesis_summary, "Synthesized narrative for MACRO_REGIME with score 0.6")

	const spyThesis = engine.store.getThesis("SPY_COMPOSITE", "global")
	// 0.6*0.6 + 0.4*0.4 = 0.36 + 0.16 = 0.52
	assert.equal(spyThesis.score, 0.52)
	assert.equal(spyThesis.thesis_summary, "Synthesized narrative for SPY_COMPOSITE with score 0.52")

	engine.stop()
})

test("Wave Synthesis Resilience: sub-composite synthesis failure retains previous thesis", async function() {
	const dbPath = "tmp/test_sentinel_resilience.db"
	rmSync(dbPath, { force: true })

	const engine = new SentinelEngine({ dbPath: dbPath })

	engine.store.upsertTopic({
		id: "LEAF_A",
		owner_id: "global",
		type: TopicType.MACRO,
		queries_json: { keywords: ["Rates"] }
	})

	engine.store.upsertTopic({
		id: "COMP_FAIL",
		owner_id: "global",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/LEAF_A": 1.0 }
	})

	engine.store.upsertThesis({
		topic_id: "LEAF_A",
		owner_id: "global",
		score: 0.7,
		confidence: 0.85,
		thesis_summary: "Leaf A state"
	})

	engine.store.upsertThesis({
		topic_id: "COMP_FAIL",
		owner_id: "global",
		score: 0.5,
		confidence: 0.8,
		thesis_summary: "Previous valid narrative"
	})

	engine.synthesizer = {
		synthesizeComposite: async function() {
			// Mock API failure
			return {
				thesis_summary: "Previous valid narrative",
				top_drivers: [],
				failed: true
			}
		},
		synthesizeLeafTopic: async function() {
			return {
				thesis_summary: "Leaf A state",
				top_drivers: [],
				failed: true
			}
		}
	}

	await engine.executeCascadeRollupAndSynthesis(["global/LEAF_A"])

	const thesisAfter = engine.store.getThesis("COMP_FAIL", "global")
	// Math score updated deterministically (0.7) while narrative remains intact
	assert.equal(thesisAfter.score, 0.7)
	assert.equal(thesisAfter.thesis_summary, "Previous valid narrative")

	engine.stop()
})

test("Leaf Narrative Synthesis: trigger-gated consolidation based on cumulative drift across scorer updates", async function() {
	const dbPath = "tmp/test_sentinel_leaf_synth.db"
	rmSync(dbPath, { force: true })

	const engine = new SentinelEngine({ dbPath: dbPath })
	engine.store.upsertTopic({
		id: "ABNB",
		owner_id: "global",
		name: "Airbnb",
		type: TopicType.EQUITY,
		queries_json: { tickers: ["ABNB"], keywords: ["Airbnb", "vacation rentals"] }
	})

	// Initial thesis with drift baseline anchor at 0.0
	engine.store.upsertThesis({
		topic_id: "ABNB",
		owner_id: "global",
		score: 0.0,
		confidence: 0.85,
		score_at_last_synthesis: 0.0,
		thesis_summary: "Old baseline thesis summary",
		top_drivers: ["Old driver"],
		updated_at: Date.now() - 3600000
	})

	let synthCount = 0
	let synthContext = null
	engine.synthesizer = {
		synthesizeLeafTopic: async function(topic, thesis, materialLogs) {
			synthCount++
			synthContext = { topic: topic, thesis: thesis, logs: materialLogs }
			return {
				thesis_summary: "Airbnb strengthens brand equity and scales operational efficiency.",
				top_drivers: ["Domain reclamation and brand security", "International booking growth"],
				failed: false
			}
		},
		synthesizeComposite: async function() { return { failed: true } }
	}

	// Mock scorer provider to test scorer.processArticle pipeline
	let mockDelta = 0.05
	engine.scorer.provider = {
		name: "MockScorer",
		evaluateThesis: async function() {
			return {
				score_delta: mockDelta,
				confidence: 0.9,
				significance: "MODERATE",
				reason: "Domain reclamation strengthens brand equity."
			}
		}
	}

	// 1. First article processed via scorer (+0.05 score change)
	await engine.scorer.processArticle(engine.store, "global/ABNB", {
		id: "art_domain_1",
		title: "Airbnb Reclaims Domain Name - Part 1",
		content: "Airbnb reclaims major domain.",
		source: "RSS",
		published_at: Date.now() - 1800000
	})

	// Drift is |0.05 - 0.0| = 0.05 < 0.10 threshold -> synthesis should NOT trigger yet
	await engine.executeCascadeRollupAndSynthesis(["global/ABNB"])
	assert.equal(synthCount, 0, "Synthesis should not trigger when cumulative drift < 0.10")

	// score_at_last_synthesis MUST be preserved at 0.0 despite intermediate scorer update
	let thesisMid = engine.store.getThesis("ABNB", "global")
	assert.equal(thesisMid.score, 0.05)
	assert.equal(thesisMid.score_at_last_synthesis, 0.0)

	// 2. Second article processed via scorer (+0.06 additional delta -> cumulative score = 0.11)
	mockDelta = 0.06
	await engine.scorer.processArticle(engine.store, "global/ABNB", {
		id: "art_domain_2",
		title: "Airbnb Reclaims Domain Name - Part 2",
		content: "Airbnb secures additional international domains.",
		source: "RSS",
		published_at: Date.now() - 900000
	})

	// Drift is now |0.11 - 0.0| = 0.11 >= 0.10 threshold -> triggers synthesis
	await engine.executeCascadeRollupAndSynthesis(["global/ABNB"])

	assert.equal(synthCount, 1, "Synthesis should trigger once cumulative drift crosses >= 0.10")
	assert.ok(synthContext.logs.length >= 1)

	const thesisAfter = engine.store.getThesis("ABNB", "global")
	assert.equal(thesisAfter.score, 0.11)
	assert.equal(thesisAfter.score_at_last_synthesis, 0.11)
	assert.equal(thesisAfter.thesis_summary, "Airbnb strengthens brand equity and scales operational efficiency.")
	assert.deepEqual(thesisAfter.top_drivers, ["Domain reclamation and brand security", "International booking growth"])

	engine.stop()
})

test("Store: retrieves unified theses, factor attribution, and shift events", async function() {
	const dbPath = "tmp/test_sentinel_bridge.db"
	rmSync(dbPath, { force: true })

	const store = new Store(dbPath)
	store.upsertTopic({
		id: "SPY",
		owner_id: "global",
		name: "S&P 500 Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/NVDA": 0.6, "global/FED_RATES": -0.4 }
	})

	store.upsertThesis({
		topic_id: "SPY",
		owner_id: "global",
		score: 0.35,
		confidence: 0.88,
		thesis_summary: "Bullish macro trend",
		top_drivers: ["NVDA earnings beat (+0.25 contribution)"],
		factor_attribution: {
			"global/NVDA": { norm_weight: 0.6, score: 0.8, contribution: 0.48 },
			"global/FED_RATES": { norm_weight: -0.4, score: 0.3, contribution: -0.12 }
		}
	})

	store.insertShiftEvent({
		topic_id: "SPY",
		owner_id: "global",
		old_score: 0.20,
		new_score: 0.35,
		score_delta: 0.15,
		significance: Significance.MAJOR,
		summary: "Bullish macro trend",
		trigger_article_ids: null,
		created_at: Date.now()
	})

	const spyThesis = store.getThesis("SPY", "global")
	assert.ok(spyThesis)
	assert.equal(spyThesis.score, 0.35)
	assert.equal(spyThesis.confidence, 0.88)
	assert.equal(spyThesis.top_drivers[0], "NVDA earnings beat (+0.25 contribution)")
	assert.equal(spyThesis.factor_attribution["global/NVDA"].norm_weight, 0.6)

	const shifts = store.getRecentShiftEvents("SPY", "global")
	assert.equal(shifts.length, 1)
	assert.equal(shifts[0].score_delta, 0.15)
	assert.equal(shifts[0].significance, "MAJOR")

	const art1 = store.insertArticle({ id: "art_changed", title: "Market Rallies", source: "RSS", published_at: Date.now() })
	const art2 = store.insertArticle({ id: "art_unchanged", title: "Duplicate Story", source: "RSS", published_at: Date.now() })
	store.insertEvaluationLog({
		article_id: "art_changed",
		topic_id: "SPY",
		owner_id: "global",
		old_score: 0.20,
		new_score: 0.35,
		score_delta: 0.15,
		significance: Significance.MAJOR,
		reason: "Market rally",
		created_at: Date.now()
	})
	store.insertEvaluationLog({
		article_id: "art_unchanged",
		topic_id: "SPY",
		owner_id: "global",
		old_score: 0.35,
		new_score: 0.35,
		score_delta: 0,
		significance: Significance.LOW,
		reason: "Duplicate coverage",
		created_at: Date.now()
	})

	const allArticles = store.getArticlesForTopic("SPY", "global", 10)
	assert.equal(allArticles.length, 2)

	store.close()
})

test("Drop-in configurations: loads type archetypes and topic definitions from disk", function() {
	const engine = loadEngineConfig()
	assert.equal(engine.router.batch_size, 15)
	assert.equal(engine.scorer.provider, "gemini")
	assert.equal(engine.synthesizer.provider, "gemini")

	const routerPrompt = loadPromptTemplate("router")
	assert.ok(routerPrompt.includes("high-precision financial intelligence news router"))

	const scorerPrompt = loadPromptTemplate("scorer")
	assert.ok(scorerPrompt.includes("expert quantitative intelligence engine"))

	const synthPrompt = loadPromptTemplate("synthesizer")
	assert.ok(synthPrompt.includes("top-tier quantitative intelligence strategist"))

	const rssCfg = loadSourceConfig("rss")
	assert.ok(rssCfg.ticker_feed_template.includes("finance.yahoo.com"))

	const secCfg = loadSourceConfig("sec")
	assert.ok(secCfg.watched_forms.includes("8-K"))

	const socialCfg = loadSourceConfig("social")
	assert.ok(socialCfg.reddit.subreddits.includes("wallstreetbets"))

	const types = loadTopicTypes()
	assert.ok(types.prompts.EQUITY)
	assert.ok(types.prompts.MACRO)
	assert.ok(types.prompts.COMPOSITE)
	assert.ok(types.prompts.EQUITY.routing_rules.includes("SEC filings"))
	assert.ok(types.config.normalize_weights === true)

	const topics = loadTopicsFromDir()
	assert.ok(topics.length >= 17)
	const spx = topics.find(function(t) { return t.id === "SPX" })
	assert.ok(spx)
	assert.equal(spx.type, TopicType.COMPOSITE)
	assert.ok((spx.dependencies_json["SPX_DIRECT"] || spx.dependencies_json["global/SPX_DIRECT"]) > 0)
	assert.ok((spx.dependencies_json["NVDA"] || spx.dependencies_json["global/NVDA"]) > 0)
	assert.ok((spx.dependencies_json["AAPL"] || spx.dependencies_json["global/AAPL"]) > 0)
	assert.ok((spx.dependencies_json["MSFT"] || spx.dependencies_json["global/MSFT"]) > 0)
	assert.ok((spx.dependencies_json["AMZN"] || spx.dependencies_json["global/AMZN"]) > 0)
	assert.ok((spx.dependencies_json["GOOGL"] || spx.dependencies_json["global/GOOGL"]) > 0)
	assert.ok((spx.dependencies_json["META"] || spx.dependencies_json["global/META"]) > 0)
	assert.ok((spx.dependencies_json["TSLA"] || spx.dependencies_json["global/TSLA"]) > 0)
	assert.ok((spx.dependencies_json["BRK_B"] || spx.dependencies_json["global/BRK_B"]) > 0)
	assert.ok((spx.dependencies_json["AVGO"] || spx.dependencies_json["global/AVGO"]) > 0)
	assert.ok((spx.dependencies_json["JPM"] || spx.dependencies_json["global/JPM"]) > 0)

	const nvda = topics.find(function(t) { return t.id === "NVDA" })
	assert.ok(nvda)
	assert.equal(nvda.type, TopicType.EQUITY)
	assert.ok(nvda.queries_json.tickers.includes("NVDA"))
	assert.ok(nvda.queries_json.keywords.includes("Jensen Huang"))

	const fed = topics.find(function(t) { return t.id === "FED_RATES" })
	assert.ok(fed)
	assert.equal(fed.type, TopicType.MACRO)
	assert.ok(fed.queries_json.keywords.includes("FOMC"))
})

test("BaseScorer validates output against Significance enum levels and legacy aliases", function() {
	const scorer = new BaseScorer("TestScorer")
	const baseValid = {
		score: 0.2,
		confidence: 0.7,
		thesis_summary: "Valid thesis",
		top_drivers: ["Driver 1"],
		score_delta: 0.1,
		reason: "Valid reason"
	}
	for (const sig of ["LOW", "MODERATE", "MAJOR", "CRITICAL", "ROLLUP"]) {
		const out = { ...baseValid, significance: sig }
		assert.equal(scorer.validateOutput(out), true)
	}
	const legacyMed = { ...baseValid, significance: "MEDIUM" }
	assert.equal(scorer.validateOutput(legacyMed), true)
	assert.equal(legacyMed.significance, "MODERATE")
	const legacyHigh = { ...baseValid, significance: "HIGH" }
	assert.equal(scorer.validateOutput(legacyHigh), true)
	assert.equal(legacyHigh.significance, "MAJOR")
	assert.throws(function() {
		scorer.validateOutput({ ...baseValid, significance: "INVALID" })
	}, /significance must be one of/)
})

test("DAGResolver getAncestorComposites scopes strictly to watched topic composite hierarchy", async function() {
	const resolver = new DAGResolver()
	const topicMap = new Map([
		["global/NVDA", { id: "NVDA", owner_id: "global", type: TopicType.EQUITY }],
		["global/MSFT", { id: "MSFT", owner_id: "global", type: TopicType.EQUITY }],
		["global/SPX_DIRECT", { id: "SPX_DIRECT", owner_id: "global", type: TopicType.MACRO }],
		["global/SPX", {
			id: "SPX",
			owner_id: "global",
			type: TopicType.COMPOSITE,
			dependencies_json: { "global/SPX_DIRECT": 0.5, "global/NVDA": 0.5 }
		}],
		["global/QQQ", {
			id: "QQQ",
			owner_id: "global",
			type: TopicType.COMPOSITE,
			dependencies_json: { "global/MSFT": 0.5, "global/NVDA": 0.5 }
		}],
		["alice/TECH_BASKET", {
			id: "TECH_BASKET",
			owner_id: "alice",
			type: TopicType.COMPOSITE,
			dependencies_json: { "global/NVDA": 1.0 }
		}],
		["alice/MEGA_PORTFOLIO", {
			id: "MEGA_PORTFOLIO",
			owner_id: "alice",
			type: TopicType.COMPOSITE,
			dependencies_json: { "alice/TECH_BASKET": 1.0 }
		}]
	])
	async function getTopic(id, owner) {
		return topicMap.get(`${owner || "global"}/${id}`) || null
	}
	// Case 1: Only SPX watched. NVDA changes. QQQ must NOT be returned.
	const spxResults = await resolver.getAncestorComposites(["global/NVDA"], ["global/SPX"], getTopic)
	assert.equal(spxResults.length, 1)
	assert.equal(spxResults[0].id, "global/SPX")
	// Case 2: Multi-tier portfolio watched. NVDA changes. Both sub-composite and root composite returned in rank order.
	const portfolioResults = await resolver.getAncestorComposites(["global/NVDA"], ["alice/MEGA_PORTFOLIO"], getTopic)
	assert.equal(portfolioResults.length, 2)
	assert.equal(portfolioResults[0].id, "alice/TECH_BASKET")
	assert.equal(portfolioResults[0].rank, 1)
	assert.equal(portfolioResults[1].id, "alice/MEGA_PORTFOLIO")
	assert.equal(portfolioResults[1].rank, 2)
	// Case 3: Only leaf watched. No composites returned.
	const leafResults = await resolver.getAncestorComposites(["global/NVDA"], ["global/NVDA"], getTopic)
	assert.equal(leafResults.length, 0)
})

test("createDefaultSynthesizer instantiates Synthesizer with configurable provider and model", function() {
	const geminiSynth = createDefaultSynthesizer({
		synthesizer: { provider: "gemini", model: "gemini-2.5-pro" }
	})
	assert.equal(geminiSynth.provider, "gemini")
	assert.equal(geminiSynth.model, "gemini-2.5-pro")

	const nativeSynth = createDefaultSynthesizer({
		synthesizer: { provider: "native", model: "qwen2.5-7b-instruct", endpoint: "http://127.0.0.1:5347/v1/chat/completions" }
	})
	assert.equal(nativeSynth.provider, "native")
	assert.equal(nativeSynth.model, "qwen2.5-7b-instruct")
	assert.equal(nativeSynth.endpoint, "http://127.0.0.1:5347/v1/chat/completions")
})

test("Provider concurrency defaults: Native uses 1, Gemini uses 3, with override support", function() {
	const nativeScorer = new NativeScorer(null, null, { engineConfig: { scorer: {} } })
	assert.equal(nativeScorer.concurrency, 1)

	const geminiScorer = new GeminiScorer("dummy-key", null, { engineConfig: { scorer: {} } })
	assert.equal(geminiScorer.concurrency, 3)

	const customNative = new NativeScorer(null, null, { concurrency: 2, engineConfig: { scorer: {} } })
	assert.equal(customNative.concurrency, 2)

	const nativeSynth = new Synthesizer({ provider: "native" })
	assert.equal(nativeSynth.concurrency, 1)

	const geminiSynth = new Synthesizer({ provider: "gemini" })
	assert.equal(geminiSynth.concurrency, 3)

	const customSynth = new Synthesizer({ provider: "native", concurrency: 4 })
	assert.equal(customSynth.concurrency, 4)
})

test("SentinelEngine configures scoring and synthesis queues from provider defaults", function() {
	const testDb = "tmp/test_engine_concurrency.db"
	try { rmSync(testDb, { force: true }) } catch (e) {}

	const engineNative = new SentinelEngine({
		dbPath: testDb,
		scorer: new Scorer(new NativeScorer(null, null, { engineConfig: { scorer: {} } })),
		synthesizer: new Synthesizer({ provider: "native" })
	})
	assert.equal(engineNative.scoringQueue.concurrency, 1)

	const engineGemini = new SentinelEngine({
		dbPath: testDb,
		scorer: new Scorer(new GeminiScorer("dummy-key", null, { engineConfig: { scorer: {} } })),
		synthesizer: new Synthesizer({ provider: "gemini" })
	})
	assert.equal(engineGemini.scoringQueue.concurrency, 3)

	try { rmSync(testDb, { force: true }) } catch (e) {}
})

test("SentinelEngine: cumulative composite shift tracking guarantees continuity with zero open/close gaps", async function() {
	const testDb = "tmp/test_engine_cumulative_shifts.db"
	try { rmSync(testDb, { force: true }) } catch (e) {}

	const mockScorerBackend = {
		concurrency: 1,
		provider: "native",
		evaluateThesis: async function(topicRef, currentThesis, article) {
			const delta = article && article.mockDelta !== undefined ? article.mockDelta : 0.01
			return {
				score_delta: delta,
				confidence: 0.9,
				significance: Significance.MINOR,
				reason: `Moved by ${delta}`
			}
		}
	}

	const engine = new SentinelEngine({
		dbPath: testDb,
		scorer: new Scorer(mockScorerBackend),
		synthesizer: new Synthesizer({
			synthesizeComposite: async function() {
				return { thesis_summary: "Composite synth", top_drivers: [] }
			}
		}),
		engineConfig: {
			synthesizer: { drift_threshold: 0.50, ttl_ms: 86400000 }
		}
	})

	engine.store.upsertTopic({
		id: "NVDA",
		owner_id: "global",
		name: "NVIDIA",
		type: TopicType.EQUITY,
		dependencies_json: {}
	})

	engine.store.upsertTopic({
		id: "TECH_INDEX",
		owner_id: "global",
		name: "Tech Index",
		type: TopicType.COMPOSITE,
		dependencies_json: { "global/NVDA": 1.0 }
	})

	engine.watchedTopics.add("global/NVDA")
	engine.watchedTopics.add("global/TECH_INDEX")

	// Step 1: Constituent moves +0.01 (cumulative: +0.01 < 0.02 threshold) -> No composite shift event
	await engine.scorer.processArticle(engine.store, "global/NVDA", {
		id: "art_1",
		title: "NVDA Small Gain 1",
		published_at: Date.now(),
		mockDelta: 0.01
	})
	await engine.executeCascadeRollupAndSynthesis(["global/NVDA"])

	const shifts1 = engine.store.getRecentShiftEvents("TECH_INDEX", "global")
	assert.equal(shifts1.length, 0, "Sub-threshold move should not emit composite shift event")
	const thesis1 = engine.store.getThesis("TECH_INDEX", "global")
	assert.equal(thesis1.score, 0.01)
	assert.equal(thesis1.score_at_last_shift, 0.0)

	// Step 2: Constituent moves another +0.01 (cumulative: +0.02 >= 0.02 threshold) -> Emits shift event
	await engine.scorer.processArticle(engine.store, "global/NVDA", {
		id: "art_2",
		title: "NVDA Small Gain 2",
		published_at: Date.now(),
		mockDelta: 0.01
	})
	await engine.executeCascadeRollupAndSynthesis(["global/NVDA"])

	const shifts2 = engine.store.getRecentShiftEvents("TECH_INDEX", "global")
	assert.equal(shifts2.length, 1, "Crossing cumulative 0.02 threshold must emit shift event")
	assert.equal(shifts2[0].old_score, 0.0)
	assert.equal(shifts2[0].new_score, 0.02)
	assert.equal(shifts2[0].score_delta, 0.02)

	const thesis2 = engine.store.getThesis("TECH_INDEX", "global")
	assert.equal(thesis2.score, 0.02)
	assert.equal(thesis2.score_at_last_shift, 0.02)

	// Step 3: Constituent moves +0.01 (cumulative from 0.02 baseline: +0.01 < 0.02 threshold) -> No shift
	await engine.scorer.processArticle(engine.store, "global/NVDA", {
		id: "art_3",
		title: "NVDA Small Gain 3",
		published_at: Date.now(),
		mockDelta: 0.01
	})
	await engine.executeCascadeRollupAndSynthesis(["global/NVDA"])

	const shifts3 = engine.store.getRecentShiftEvents("TECH_INDEX", "global")
	assert.equal(shifts3.length, 1)
	const thesis3 = engine.store.getThesis("TECH_INDEX", "global")
	assert.equal(thesis3.score, 0.03)
	assert.equal(thesis3.score_at_last_shift, 0.02)

	// Step 4: Constituent moves +0.015 (cumulative from 0.02 baseline: +0.025 >= 0.02 threshold) -> Emits shift
	await engine.scorer.processArticle(engine.store, "global/NVDA", {
		id: "art_4",
		title: "NVDA Small Gain 4",
		published_at: Date.now(),
		mockDelta: 0.015
	})
	await engine.executeCascadeRollupAndSynthesis(["global/NVDA"])

	const shifts4 = engine.store.getRecentShiftEvents("TECH_INDEX", "global")
	assert.equal(shifts4.length, 2)
	// shifts4 is DESC: shifts4[0] is newest, shifts4[1] is oldest
	assert.equal(shifts4[0].old_score, 0.02)
	assert.equal(shifts4[0].new_score, 0.045)
	assert.equal(shifts4[0].score_delta, 0.025)

	// Perfect continuity check: previous close === next open
	assert.equal(shifts4[1].new_score, shifts4[0].old_score)

	engine.stop()
	try { rmSync(testDb, { force: true }) } catch (e) {}
})

test("Decoupled default namespace and auto-expansion of unprefixed dependencies", async function() {
	assert.equal(typeof DEFAULT_OWNER, "string")
	assert.equal(DEFAULT_OWNER, "")

	// Unprefixed topic expands to DEFAULT_OWNER ("")
	const parsed = parseTopicId("NVDA")
	assert.equal(parsed.owner_id, "")
	assert.equal(parsed.id, "NVDA")
	assert.equal(parsed.full_id, "NVDA")
	assert.equal(toQualifiedTopicId("NVDA"), "NVDA")

	// formatTopicDisplay returns clean topic id for DEFAULT_OWNER
	assert.equal(formatTopicDisplay("NVDA"), "NVDA")
	assert.equal(formatTopicDisplay("alice/MY_PORTFOLIO"), "alice/MY_PORTFOLIO")

	// Point-free array mapping is safe and immune to callback index injection
	const sampleList = ["AAPL", "MSFT", "GOOGL", "HTGC"]
	assert.deepEqual(sampleList.map(toQualifiedTopicId), ["AAPL", "MSFT", "GOOGL", "HTGC"])
	assert.deepEqual(sampleList.map(formatTopicDisplay), ["AAPL", "MSFT", "GOOGL", "HTGC"])
	const parsedList = sampleList.map(parseTopicId)
	assert.deepEqual(parsedList.map(function(p) { return p.owner_id }), ["", "", "", ""])
	assert.deepEqual(parsedList.map(function(p) { return p.full_id }), ["AAPL", "MSFT", "GOOGL", "HTGC"])

	// Direct string construction for explicit owner qualification
	const owner = "shared"
	const symbol = "TSLA"
	const qualifiedRef = owner ? `${owner}/${symbol}` : symbol
	const customParsed = parseTopicId(qualifiedRef)
	assert.equal(customParsed.owner_id, "shared")
	assert.equal(customParsed.full_id, "shared/TSLA")
	assert.equal(toQualifiedTopicId(qualifiedRef), "shared/TSLA")
	assert.equal(formatTopicDisplay(qualifiedRef), "shared/TSLA")

	// DAG Resolver works seamlessly with unprefixed constituent dependency keys
	const dag = new DAGResolver()
	const memoryTopics = new Map([
		["NVDA", { id: "NVDA", owner_id: "", type: TopicType.EQUITY, dependencies_json: {} }],
		["AAPL", { id: "AAPL", owner_id: "", type: TopicType.EQUITY, dependencies_json: {} }],
		["TECH_COMPOSITE", {
			id: "TECH_COMPOSITE",
			owner_id: "",
			type: TopicType.COMPOSITE,
			dependencies_json: { "NVDA": 0.6, "AAPL": 0.4 }
		}]
	])
	const getTopicFn = function(id, owner = "") {
		return memoryTopics.get(owner ? `${owner}/${id}` : id) || null
	}

	const leaves = await dag.getFlatLeafDependencies("TECH_COMPOSITE", getTopicFn)
	assert.deepEqual(leaves.sort(), ["AAPL", "NVDA"].sort())

	const rank = await dag.getTopologicalRank("TECH_COMPOSITE", getTopicFn)
	assert.equal(rank, 1)

	// Composite rollup with unprefixed constituent keys
	const constituentTheses = new Map([
		["NVDA", { topic_id: "NVDA", owner_id: "", score: 0.8, confidence: 0.9 }],
		["AAPL", { topic_id: "AAPL", owner_id: "", score: 0.4, confidence: 0.8 }]
	])
	const rollup = calculateTier1Rollup(memoryTopics.get("TECH_COMPOSITE"), constituentTheses)
	assert.ok(Math.abs(rollup.score - 0.64) < 0.001)
	assert.ok(rollup.confidence > 0.8)
	assert.ok(rollup.factor_attribution["NVDA"])
	assert.ok(rollup.factor_attribution["AAPL"])
})

test("SentinelEngine: multi-topic routed article dampens composite rollup preventing cascading amplification", async function() {
	const testDb = "tmp/test_engine_multi_topic_dampening.db"
	try { rmSync(testDb, { force: true }) } catch (e) {}

	const engine = new SentinelEngine({
		dbPath: testDb,
		scorer: new Scorer({
			concurrency: 1,
			provider: "native",
			evaluateThesis: async function(topicRef, currentThesis, article) {
				const deltas = {
					"global/OIL_ENERGY": 0.60,
					"global/GEOPOLITICS": 0.40,
					"global/CVX": 0.50,
					"global/XOM": 0.50
				}
				const delta = deltas[topicRef] || 0.10
				return {
					score_delta: delta,
					confidence: 0.9,
					significance: Significance.MAJOR,
					reason: `Shift on ${topicRef} from ${article.title}`
				}
			}
		}),
		synthesizer: new Synthesizer({
			synthesizeComposite: async function() {
				return { thesis_summary: "Macro event composite synthesis", top_drivers: [] }
			}
		}),
		engineConfig: {
			synthesizer: { drift_threshold: 0.50, ttl_ms: 86400000 },
			damping: true
		}
	})

	engine.store.upsertTopic({ id: "OIL_ENERGY", owner_id: "global", name: "Oil & Energy", type: TopicType.MACRO, dependencies_json: {} })
	engine.store.upsertTopic({ id: "GEOPOLITICS", owner_id: "global", name: "Geopolitics", type: TopicType.MACRO, dependencies_json: {} })
	engine.store.upsertTopic({ id: "CVX", owner_id: "global", name: "Chevron", type: TopicType.EQUITY, dependencies_json: {} })
	engine.store.upsertTopic({ id: "XOM", owner_id: "global", name: "ExxonMobil", type: TopicType.EQUITY, dependencies_json: {} })

	engine.store.upsertTopic({
		id: "ENERGY_BASKET",
		owner_id: "global",
		name: "Energy Composite",
		type: TopicType.COMPOSITE,
		dependencies_json: {
			"global/OIL_ENERGY": 0.25,
			"global/GEOPOLITICS": 0.25,
			"global/CVX": 0.25,
			"global/XOM": 0.25
		}
	})

	engine.watchedTopics.add("global/OIL_ENERGY")
	engine.watchedTopics.add("global/GEOPOLITICS")
	engine.watchedTopics.add("global/CVX")
	engine.watchedTopics.add("global/XOM")
	engine.watchedTopics.add("global/ENERGY_BASKET")

	// Single broad macro article routed to all 4 leaf topics
	const macroArticle = {
		id: "art_hormuz_strike_1",
		title: "Airstrikes in the Strait of Hormuz escalate regional conflict",
		content: "Escalation in Middle East impacts oil shipping and energy equities.",
		published_at: Date.now()
	}

	await engine.scorer.processArticle(engine.store, "global/OIL_ENERGY", macroArticle)
	await engine.scorer.processArticle(engine.store, "global/GEOPOLITICS", macroArticle)
	await engine.scorer.processArticle(engine.store, "global/CVX", macroArticle)
	await engine.scorer.processArticle(engine.store, "global/XOM", macroArticle)

	// Verify all individual leaf node scores are preserved
	assert.equal(engine.store.getThesis("OIL_ENERGY", "global").score, 0.60)
	assert.equal(engine.store.getThesis("GEOPOLITICS", "global").score, 0.40)
	assert.equal(engine.store.getThesis("CVX", "global").score, 0.50)
	assert.equal(engine.store.getThesis("XOM", "global").score, 0.50)

	// Execute rollup to composite
	await engine.executeCascadeRollupAndSynthesis(["global/OIL_ENERGY", "global/GEOPOLITICS", "global/CVX", "global/XOM"])

	const compThesis = engine.store.getThesis("ENERGY_BASKET", "global")
	assert.ok(compThesis)

	// Factor attribution has damping factor 0.25 on all 4 constituents
	assert.equal(compThesis.factor_attribution["global/OIL_ENERGY"].damping_factor, 0.25)
	assert.equal(compThesis.factor_attribution["global/OIL_ENERGY"].multi_constituent_count, 4)
	assert.equal(compThesis.factor_attribution["global/OIL_ENERGY"].score, 0.60)

	// Undamped sum: 0.25*0.6 + 0.25*0.4 + 0.25*0.5 + 0.25*0.5 = 0.50
	// Damped score: 0.50 * 0.25 = 0.125
	assert.equal(compThesis.score, 0.125)

	engine.stop()
	try { rmSync(testDb, { force: true }) } catch (e) {}
})


