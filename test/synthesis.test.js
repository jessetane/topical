import test from "node:test"
import assert from "node:assert/strict"
import { DAGResolver } from "../dag.js"
import { calculateTier1Rollup, calculateNetImpact, computeCompositeBaselineScores } from "../composite.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"
import { MockScorer } from "../scorers/mock.js"
import { Synthesizer, createDefaultSynthesizer } from "../synthesizer.js"
import { JevScorer } from "../scorers/jev.js"
import { GeminiScorer } from "../scorers/gemini.js"
import { createDb } from "../db/index.js"
import { list, get } from "../api/topics.js"

test("Composite Math: deterministic rollup, normalization, and coverage discounting", function() {
	const compositeDef = {
		id: "TECH_BASKET",
		owner_id: "",
		dependencies: {
			"NVDA": 0.5,
			"AMD": 0.3,
			"INTC": 0.2
		}
	}

	const thesesMap = new Map([
		["NVDA", { score: 0.8, confidence: 0.9, thesis: "AI surge" }],
		["AMD", { score: 0.4, confidence: 0.8, thesis: "Data center growth" }]
		// INTC is unevaluated (missing)
	])

	const rollup = calculateTier1Rollup(compositeDef, thesesMap)

	// Weights: 0.5/1.0, 0.3/1.0, 0.2/1.0
	// NVDA: 0.5 * 0.8 = 0.40, AMD: 0.3 * 0.4 = 0.12, INTC: 0.2 * 0 = 0 -> Raw Score = 0.52
	assert.equal(rollup.score, 0.52)
	assert.equal(rollup.coverage_ratio, 0.80) // 0.8 evaluated out of 1.0
	// Raw Conf: 0.5*0.9 + 0.3*0.8 + 0.2*0 = 0.45 + 0.24 = 0.69 * 0.8 coverage = 0.552
	assert.equal(rollup.confidence, 0.552)

	assert.equal(rollup.factor_attribution["NVDA"].norm_weight, 0.5)
	assert.equal(rollup.factor_attribution["NVDA"].contribution, 0.4)
	assert.equal(rollup.factor_attribution["INTC"].evaluated, false)
})

test("Composite Math: net impact mover tracking calculates true window baseline delta", function() {
	const factorAttribution = {
		"NVDA": { norm_weight: 0.40, score: 0.80 },
		"FED_RATES": { norm_weight: -0.30, score: 0.60 },
		"SPY_DIRECT": { norm_weight: 0.30, score: 0.20 }
	}
	const baselineScores = new Map([
		["NVDA", 0.65],
		["FED_RATES", 0.40],
		["SPY_DIRECT", 0.20]
	])
	const movers = calculateNetImpact(factorAttribution, baselineScores)
	assert.equal(movers.length, 3)
	assert.equal(movers[0].constituent, "NVDA")
	assert.equal(movers[0].net_impact, 0.06)
	assert.equal(movers[0].tag, "TOP POSITIVE DRIVER")
	assert.equal(movers[1].constituent, "SPY_DIRECT")
	assert.equal(movers[1].tag, null)
	assert.equal(movers[2].constituent, "FED_RATES")
	assert.equal(movers[2].net_impact, -0.06)
	assert.equal(movers[2].tag, "TOP NEGATIVE DRIVER")
})

test("End-of-Cycle Wave Synthesis: topological ordering across 3-tier hierarchy", async function() {
	const engine = new Engine({ dbPath: ":memory:" })

	// Build 3-tier hierarchy:
	// Leaf: FED_RATES (rank 0)
	// Composite Rank 1: MACRO_REGIME (depends on FED_RATES)
	// Composite Rank 2: SPY (depends on MACRO_REGIME and SPY_DIRECT)
	engine.db.topics.upsert({
		id: "FED_RATES",
		owner_id: ""
	})

	engine.db.topics.upsert({
		id: "SPY_DIRECT",
		owner_id: ""
	})

	engine.db.topics.upsert({
		id: "MACRO_REGIME",
		owner_id: "",
		dependencies: { "FED_RATES": 1.0 }
	})

	engine.db.topics.upsert({
		id: "SPY_COMPOSITE",
		owner_id: "",
		dependencies: { "MACRO_REGIME": 0.6, "SPY_DIRECT": 0.4 }
	})

	// Seed leaf states
	engine.db.topicState.upsert({
		topic_id: "FED_RATES",
		owner_id: "",
		score: 0.6,
		confidence: 0.9,
		thesis: "Hawkish Fed policy stance"
	})

	engine.db.topicState.upsert({
		topic_id: "SPY_DIRECT",
		owner_id: "",
		score: 0.4,
		confidence: 0.8,
		thesis: "Strong market momentum"
	})

	const synthesisOrder = []
	engine.synthesizer = {
		synthesizeComposite: async function(compositeTopic, compositeThesis) {
			synthesisOrder.push(compositeTopic.id)
			return {
				thesis: `Synthesized narrative for ${compositeTopic.id} with score ${compositeThesis.score}`,
				top_drivers: [`Driver for ${compositeTopic.id}`],
				failed: false
			}
		}
	}

	// Trigger cascade rollup and wave synthesis from leaf changes
	await engine.executeCascadeRollupAndSynthesis(["FED_RATES", "SPY_DIRECT"])

	// Rank 1 (MACRO_REGIME) must synthesize before Rank 2 (SPY_COMPOSITE)
	const macroIndex = synthesisOrder.indexOf("MACRO_REGIME")
	const spyIndex = synthesisOrder.indexOf("SPY_COMPOSITE")
	assert.ok(macroIndex !== -1, "MACRO_REGIME must be synthesized")
	assert.ok(spyIndex !== -1, "SPY_COMPOSITE must be synthesized")
	assert.ok(macroIndex < spyIndex, "Rank 1 MACRO_REGIME must synthesize before Rank 2 SPY_COMPOSITE")

	const macroState = engine.db.topicState.get("MACRO_REGIME", "")
	assert.equal(macroState.score, 0.6)
	assert.equal(macroState.thesis, "Synthesized narrative for MACRO_REGIME with score 0.6")

	const spyState = engine.db.topicState.get("SPY_COMPOSITE", "")
	// 0.6*0.6 + 0.4*0.4 = 0.36 + 0.16 = 0.52
	assert.equal(spyState.score, 0.52)
	assert.equal(spyState.thesis, "Synthesized narrative for SPY_COMPOSITE with score 0.52")

	engine.stop()
})

test("Wave Synthesis Resilience: sub-composite synthesis failure retains previous thesis", async function() {
	const engine = new Engine({ dbPath: ":memory:" })

	engine.db.topics.upsert({
		id: "LEAF_A",
		owner_id: ""
	})

	engine.db.topics.upsert({
		id: "COMP_FAIL",
		owner_id: "",
		dependencies: { "LEAF_A": 1.0 }
	})

	engine.db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.7,
		confidence: 0.85,
		thesis: "Leaf A state"
	})

	engine.db.topicState.upsert({
		topic_id: "COMP_FAIL",
		owner_id: "",
		score: 0.5,
		confidence: 0.8,
		thesis: "Previous valid narrative"
	})

	engine.synthesizer = {
		synthesizeComposite: async function() {
			// Mock API failure
			return {
				thesis: "Previous valid narrative",
				top_drivers: [],
				failed: true
			}
		},
		synthesizeLeafTopic: async function() {
			return {
				thesis: "Leaf A state",
				top_drivers: [],
				failed: true
			}
		}
	}

	await engine.executeCascadeRollupAndSynthesis(["LEAF_A"])

	const stateAfter = engine.db.topicState.get("COMP_FAIL", "")
	// Math score updated deterministically (0.7) while narrative remains intact
	assert.equal(stateAfter.score, 0.7)
	assert.equal(stateAfter.thesis, "Previous valid narrative")

	engine.stop()
})

test("Leaf Narrative Synthesis: trigger-gated consolidation based on cumulative drift across scorer updates", async function() {
	const engine = new Engine({ dbPath: ":memory:" })
	engine.db.topics.upsert({
		id: "ABNB",
		owner_id: "",
		name: "Airbnb",
		extends: "equity",
		meta: { tickers: ["ABNB"] }
	})

	// Initial state with drift baseline anchor at 0.0
	engine.db.topicState.upsert({
		topic_id: "ABNB",
		owner_id: "",
		score: 0.0,
		confidence: 0.85,
		score_at_last_synthesis: 0.0,
		thesis: "Old baseline thesis summary",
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
				thesis: "Airbnb strengthens brand equity and scales operational efficiency.",
				top_drivers: ["Domain reclamation and brand security", "International booking growth"],
				failed: false
			}
		},
		synthesizeComposite: async function() { return { failed: true } }
	}

	// Mock scorer provider to test scorer.evaluateArticle pipeline
	let mockDelta = 0.05
	engine.scorer.provider = new MockScorer({
		evaluator: async function() {
			return {
				match: true,
				score_delta: mockDelta,
				confidence: 0.9,
				reason: "Domain reclamation strengthens brand equity."
			}
		}
	})

	// 1. First article processed via scorer (+0.05 score change)
	const now = Date.now()
	await engine.scorer.evaluateArticle(engine.db, "ABNB", {
		id: "art_domain_1",
		title: "Airbnb Reclaims Domain Name - Part 1",
		content: "Airbnb reclaims major domain.",
		source: "RSS",
		published_at: now - 2000
	})

	// Drift is |0.05 - 0.0| = 0.05 < 0.10 threshold -> synthesis should NOT trigger yet
	await engine.executeCascadeRollupAndSynthesis(["ABNB"])
	assert.equal(synthCount, 0, "Synthesis should not trigger when cumulative drift < 0.10")

	// score_at_last_synthesis MUST be preserved at 0.0 despite intermediate scorer update
	let stateMid = engine.db.topicState.get("ABNB", "")
	assert.equal(stateMid.score, 0.05)
	assert.equal(stateMid.score_at_last_synthesis, 0.0)

	// 2. Second article processed via scorer (+0.08 additional delta -> burst-damped +0.0667 -> score = 0.1162)
	mockDelta = 0.08
	await engine.scorer.evaluateArticle(engine.db, "ABNB", {
		id: "art_domain_2",
		title: "Airbnb Reclaims Domain Name - Part 2",
		content: "Airbnb secures additional international domains.",
		source: "RSS",
		published_at: now - 1000
	})

	// Drift is now |0.1162 - 0.0| = 0.1162 >= 0.10 threshold -> triggers synthesis
	await engine.executeCascadeRollupAndSynthesis(["ABNB"])

	assert.equal(synthCount, 1, "Synthesis should trigger once cumulative drift crosses >= 0.10")
	assert.ok(synthContext.logs.length >= 1)

	const stateAfter = engine.db.topicState.get("ABNB", "")
	assert.equal(stateAfter.score, 0.1162)
	assert.equal(stateAfter.score_at_last_synthesis, 0.1162)
	assert.equal(stateAfter.thesis, "Airbnb strengthens brand equity and scales operational efficiency.")
	assert.deepEqual(stateAfter.top_drivers, ["Domain reclamation and brand security", "International booking growth"])

	engine.stop()
})

test("db: retrieves unified topic_state, factor attribution, and shift events", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "SPY",
		owner_id: "",
		name: "S&P 500 Composite",
		dependencies: { "NVDA": 0.6, "FED_RATES": -0.4 }
	})

	db.topicState.upsert({
		topic_id: "SPY",
		owner_id: "",
		score: 0.35,
		confidence: 0.88,
		thesis: "Bullish macro trend",
		top_drivers: ["NVDA earnings beat (+0.25 contribution)"],
		factor_attribution: {
			"NVDA": { norm_weight: 0.6, score: 0.8, contribution: 0.48 },
			"FED_RATES": { norm_weight: -0.4, score: 0.3, contribution: -0.12 }
		}
	})

	db.logs.insert({
		event: "analyzed",
		article_id: null,
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.20,
		new_score: 0.35,
		score_delta: 0.15,
		reason: "Bullish macro trend",
		created_at: Date.now()
	})

	const spyState = db.topicState.get("SPY", "")
	assert.ok(spyState)
	assert.equal(spyState.score, 0.35)
	assert.equal(spyState.confidence, 0.88)
	assert.equal(spyState.top_drivers[0], "NVDA earnings beat (+0.25 contribution)")
	assert.equal(spyState.factor_attribution["NVDA"].norm_weight, 0.6)

	const shifts = db.logs.getShifts("SPY", "")
	assert.equal(shifts.length, 1)
	assert.equal(shifts[0].score_delta, 0.15)

	const art1 = db.articles.insert({ id: "art_changed", title: "Market Rallies", source: "RSS", published_at: Date.now() })
	const art2 = db.articles.insert({ id: "art_unchanged", title: "Duplicate Story", source: "RSS", published_at: Date.now() })
	db.logs.insert({
		event: "analyzed",
		article_id: "art_changed",
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.20,
		new_score: 0.35,
		score_delta: 0.15,
		reason: "Market rally",
		created_at: Date.now()
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_unchanged",
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.35,
		new_score: 0.35,
		score_delta: 0,
		reason: "Duplicate coverage",
		created_at: Date.now()
	})

	const allArticles = db.articles.list({ topic: "SPY", ownerId: "", limit: 10 })
	assert.equal(allArticles.length, 2)

	db.close()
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

test("Engine configures synthesizer from provider defaults", function() {
	const engineJev = new Engine({
		dbPath: ":memory:",
		scorer: new Scorer(new JevScorer(null, null, { engineConfig: { scorer: {} } })),
		synthesizer: new Synthesizer({ provider: "gemini" })
	})
	assert.equal(engineJev.synthesizer.concurrency, 3)

	const engineNative = new Engine({
		dbPath: ":memory:",
		scorer: new Scorer(new GeminiScorer("dummy-key", null, { engineConfig: { scorer: {} } })),
		synthesizer: new Synthesizer({ provider: "native" })
	})
	assert.equal(engineNative.synthesizer.concurrency, 1)
	engineJev.stop()
	engineNative.stop()
})

test("Engine: cumulative composite shift tracking guarantees continuity with zero open/close gaps", async function() {
	const mockScorerBackend = new MockScorer({
		evaluator: async function(topicRef, currentThesis, article) {
			const delta = article && article.mockDelta !== undefined ? article.mockDelta : 0.01
			return {
				match: true,
				score_delta: delta,
				confidence: 0.9,
				reason: `Moved by ${delta}`
			}
		}
	})

	const engine = new Engine({
		dbPath: ":memory:",
		scorer: new Scorer(mockScorerBackend),
		synthesizer: new Synthesizer({
			synthesizeComposite: async function() {
				return { thesis: "Composite synth", top_drivers: [] }
			}
		}),
		engineConfig: {
			composite_shift_threshold: 0.02,
			synthesizer: { drift_threshold: 0.50, ttl_ms: 86400000 }
		}
	})

	engine.db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		score: "Score sentiment impact",
		dependencies: {}
	})

	engine.db.topics.upsert({
		id: "TECH_INDEX",
		owner_id: "",
		name: "Tech Index",
		dependencies: { "NVDA": 1.0 }
	})

	engine.watchedTopics.add("NVDA")
	engine.watchedTopics.add("TECH_INDEX")

	// Step 1: Constituent moves +0.01 (cumulative: +0.01 < 0.02 threshold) -> No composite shift event
	await engine.scorer.evaluateArticle(engine.db, "NVDA", {
		id: "art_1",
		title: "NVDA Small Gain 1",
		published_at: Date.now(),
		mockDelta: 0.01
	})
	await engine.executeCascadeRollupAndSynthesis(["NVDA"])

	const shifts1 = engine.db.logs.getShifts("TECH_INDEX", "")
	assert.equal(shifts1.length, 0, "Sub-threshold move should not emit composite shift event")
	const state1 = engine.db.topicState.get("TECH_INDEX", "")
	assert.equal(state1.score, 0.01)
	assert.equal(state1.score_at_last_shift, 0.0)

	// Step 2: Constituent moves +0.015 (0.01 + 0.015 = 0.025 >= 0.02 threshold) -> Emits shift event
	await engine.scorer.evaluateArticle(engine.db, "NVDA", {
		id: "art_2",
		title: "NVDA Small Gain 2",
		published_at: Date.now(),
		mockDelta: 0.015
	})
	await engine.executeCascadeRollupAndSynthesis(["NVDA"])

	const shifts2 = engine.db.logs.getShifts("TECH_INDEX", "")
	assert.equal(shifts2.length, 1, "Crossing cumulative 0.02 threshold must emit shift event")
	assert.equal(shifts2[0].old_score, 0.0)
	assert.equal(shifts2[0].new_score, 0.0244)
	assert.equal(shifts2[0].score_delta, 0.0244)

	const state2 = engine.db.topicState.get("TECH_INDEX", "")
	assert.equal(state2.score, 0.0244)
	assert.equal(state2.score_at_last_shift, 0.0244)

	// Step 3: Constituent moves +0.01 burst-damped (+0.0091 -> 0.0335, delta from 0.0244 baseline < 0.02 threshold) -> No shift
	await engine.scorer.evaluateArticle(engine.db, "NVDA", {
		id: "art_3",
		title: "NVDA Small Gain 3",
		published_at: Date.now(),
		mockDelta: 0.01
	})
	await engine.executeCascadeRollupAndSynthesis(["NVDA"])

	const shifts3 = engine.db.logs.getShifts("TECH_INDEX", "")
	assert.equal(shifts3.length, 1)
	const state3 = engine.db.topicState.get("TECH_INDEX", "")
	assert.equal(state3.score, 0.0335)
	assert.equal(state3.score_at_last_shift, 0.0244)

	// Step 4: Constituent moves +0.015 burst-damped (+0.0132 -> 0.0467 -> delta from 0.0244 baseline = +0.0223 >= 0.02 threshold) -> Emits shift
	await engine.scorer.evaluateArticle(engine.db, "NVDA", {
		id: "art_4",
		title: "NVDA Small Gain 4",
		published_at: Date.now(),
		mockDelta: 0.015
	})
	await engine.executeCascadeRollupAndSynthesis(["NVDA"])

	const shifts4 = engine.db.logs.getShifts("TECH_INDEX", "")
	assert.equal(shifts4.length, 2)
	// shifts4 is DESC: shifts4[0] is newest, shifts4[1] is oldest
	assert.equal(shifts4[0].old_score, 0.0244)
	assert.equal(shifts4[0].new_score, 0.0467)
	assert.equal(shifts4[0].score_delta, 0.0223)

	// Perfect continuity check: previous close === next open
	assert.equal(shifts4[1].new_score, shifts4[0].old_score)

	engine.stop()
})

test("api.topics.get(include=state) and list: dynamically calculates tier-1 rollup for unevaluated composite topics and separates .state", async function() {
	const db = createDb(":memory:")
	const user = db.users.findOrCreateByEmail("analyst@example.com", { capabilities: ["paid"] })
	db.topics.upsert({
		id: "LEAF_A",
		owner_id: user.id,
		name: "Leaf Topic A",
		is_public: 0
	})
	db.topics.upsert({
		id: "LEAF_B",
		owner_id: user.id,
		name: "Leaf Topic B",
		is_public: 0
	})
	db.topics.upsert({
		id: "MY_COMPOSITE",
		owner_id: user.id,
		name: "My Composite Topic",
		dependencies: {
			[`${user.id}/LEAF_A`]: 0.6,
			[`${user.id}/LEAF_B`]: 0.4
		},
		is_public: 0
	})
	db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: user.id,
		score: 1.0,
		confidence: 0.8,
		updated_at: Date.now()
	})
	db.topicState.upsert({
		topic_id: "LEAF_B",
		owner_id: user.id,
		score: 0.5,
		confidence: 0.9,
		updated_at: Date.now()
	})

	const topicWithState = await get({ db, actor: user, topic: "MY_COMPOSITE", include: "state" })
	const state = topicWithState.state
	assert.ok(state)
	assert.equal(state.topic_id, undefined, "Canonical topic.state omits internal topic_id column")
	assert.equal(state.last_routed_seq, undefined, "Canonical topic.state omits internal last_routed_seq")
	assert.equal(state.score, 0.8) // 0.6 * 1.0 + 0.4 * 0.5 = 0.8
	assert.ok(state.confidence > 0)
	assert.ok(state.factor_attribution)
	assert.equal(state.factor_attribution[`${user.id}/LEAF_A`].contribution, 0.6)
	assert.equal(state.factor_attribution[`${user.id}/LEAF_B`].contribution, 0.2)

	const topicsListNoState = list({ db, actor: user })
	assert.equal(topicsListNoState.find(function(t) { return t.id === "MY_COMPOSITE" }).state, undefined)
	const topicsList = list({ db, actor: user, include: "state" })
	const compInList = topicsList.find(function(t) { return t.id === "MY_COMPOSITE" })
	assert.ok(compInList)
	assert.ok(compInList.state)
	assert.equal(compInList.state.score, 0.8)
	db.close()
})

test("Multi-tenant owner-relative references: composite rollup in API and deleteTopic guard resolve ~/ and username dependencies", async function() {
	const db = createDb(":memory:")
	const user = db.users.findOrCreateByEmail("bob@example.com", { capabilities: ["paid"] })
	db.users.updateProfile(user.id, { username: "bob" })
	db.topics.upsert({
		id: "LEAF_A",
		owner_id: user.id,
		name: "Bob Leaf A",
		sources: ["sec"],
		score: "Score A"
	})
	db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: user.id,
		score: 0.6,
		confidence: 0.9,
		thesis: "Bullish Leaf A"
	})
	db.topics.upsert({
		id: "COMP_B",
		owner_id: user.id,
		name: "Bob Composite B",
		dependencies: { "~/LEAF_A": 1.0 }
	})
	const topicRes = await get({ db, actor: user, topic: "~/COMP_B", include: "state" })
	const stateRes = topicRes.state
	assert.equal(stateRes.score, 0.6, "topics.get(include=state) composite rollup must resolve ~/LEAF_A to owner's constituent state")
	assert.equal(stateRes.confidence, 0.9)
	db.logs.insert({
		event: "analyzed",
		topic_id: "LEAF_A",
		owner_id: user.id,
		article_id: "art_bob_1",
		old_score: 0.6,
		new_score: 0.6,
		score_delta: 0.2,
		created_at: Date.now()
	})
	const compTopic = db.topics.get("COMP_B", user.id)
	const baselines = computeCompositeBaselineScores(db, compTopic, Date.now() - 50000)
	assert.equal(baselines.get(`${user.id}/LEAF_A`), 0.6, "computeCompositeBaselineScores must populate qualified owner key for relative dependencies")
	const compUnprefixed = { id: "COMP_C", owner_id: user.id, dependencies: { "LEAF_A": 1.0 } }
	const baselinesUnprefixed = computeCompositeBaselineScores(db, compUnprefixed, Date.now() - 50000)
	assert.equal(baselinesUnprefixed.get(`${user.id}/LEAF_A`), 0.6, "computeCompositeBaselineScores must populate owner-qualified key for unprefixed dependencies")
	const listRes = list({ db, actor: user, include: "state" })
	const compItem = listRes.find(function(t) { return t.id === "COMP_B" })
	assert.ok(compItem, "Expected COMP_B in list")
	assert.equal(compItem.state.score, 0.6, "list(include=state) composite rollup must resolve ~/LEAF_A")
	assert.throws(function() {
		db.topics.delete("LEAF_A", user.id)
	}, /referenced as dependency by topic/, "deleteTopic must block deleting a topic referenced via ~/LEAF_A")
	const dag = new DAGResolver()
	const ancestors = dag.getAncestorComposites([`${user.id}/LEAF_A`], [`${user.id}/COMP_B`], db)
	assert.equal(ancestors.length, 1, "getAncestorComposites must resolve ~/LEAF_A on user-owned composites")
	assert.equal(ancestors[0].id, `${user.id}/COMP_B`)
	db.close()
})

test("Synthesizer.synthesizeComposite retains largest negative movers beyond 8 constituents", async function() {
	const synth = new Synthesizer({ provider: "mock" })
	let capturedPrompt = ""
	synth._executeInference = async function(prompt) {
		capturedPrompt = prompt
		return { thesis: "ok", top_drivers: [] }
	}
	const attribution = {
		FACTOR_POS: { norm_weight: 0.1, score: 0.5, contribution: 0.05 },
		FACTOR_NEG: { norm_weight: -0.1, score: 0.7, contribution: -0.07 }
	}
	const baselines = new Map([
		["FACTOR_POS", 0.2],
		["FACTOR_NEG", 0.2]
	])
	for (let i = 1; i <= 8; i++) {
		const id = `FLAT_${i}`
		attribution[id] = { norm_weight: 0.1, score: 0.1, contribution: 0.01 }
		baselines.set(id, 0.1)
	}
	await synth.synthesizeComposite(
		{ id: "WIDE_COMPOSITE", owner_id: "", name: "Wide Composite" },
		{ score: 0, confidence: 0.5, factor_attribution: attribution },
		baselines
	)
	assert.match(capturedPrompt, /FACTOR_NEG:.*net impact -0\.050 \[TOP NEGATIVE DRIVER\]/)
	assert.match(capturedPrompt, /FACTOR_POS:.*net impact \+0\.030 \[TOP POSITIVE DRIVER\]/)
})

test("Synthesizer.synthesizeLeafTopic renders latent event deltas for saturated shifts", async function() {
	const synth = new Synthesizer({ provider: "mock" })
	let capturedPrompt = ""
	synth._executeInference = async function(prompt) {
		capturedPrompt = prompt
		return { thesis: "ok", top_drivers: [] }
	}
	await synth.synthesizeLeafTopic(
		{ id: "SAT_TOPIC", owner_id: "", name: "Saturated Topic", description: "General events" },
		{ score: -0.984, confidence: 0.9 },
		[
			{ created_at: 1798400000000, old_score: -0.98, new_score: -0.984, score_delta: -0.004, article_title: "Deep negative shock", article_source: "Wire" },
			{ created_at: 1798400100000, old_score: null, new_score: null, score_delta: 0.12, article_title: "Fallback delta event", article_source: "Wire" }
		]
	)
	assert.match(capturedPrompt, /\(-0\.11\) "Deep negative shock"/)
	assert.match(capturedPrompt, /\(\+0\.12\) "Fallback delta event"/)
})
