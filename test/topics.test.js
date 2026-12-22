import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DAGResolver } from "../dag.js"
import { calculateTier1Rollup, calculateNetImpact, computeCompositeBaselineScores } from "../composite.js"
import { parseTopicId, toQualifiedTopicId, formatTopicDisplay, formatTopic, loadTopicsFromDir, validateTopicDefinition, resolveEffectiveTopic, evaluateFormula, DEFAULT_OWNER, MAX_SCORE_MAG, scoreToLatent, decayScore, applyScoreDelta, applyConfidenceUpdate, applyLeafShift, computeDynamicHalfLifeMs, SILENCE_HALF_LIFE_MS, MAX_HALF_LIFE_MS } from "../topic.js"
import { validateAndQualifyDependencies, validateAndQualifyThemes, SubscriptionIndex } from "../resolver.js"
import { getTopicTemplateContext, interpolateTopicTemplate } from "../sources/index.js"
import { loadEngineConfig, loadPromptTemplate, loadSourceConfig } from "../config.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"
import { Synthesizer, createDefaultSynthesizer } from "../synthesizer.js"
import { BaseScorer } from "../scorers/base.js"
import { JevScorer } from "../scorers/jev.js"
import { GeminiScorer } from "../scorers/gemini.js"
import { createDb } from "../db/index.js"
import { list, get } from "../api/topics.js"

test("Topic parsing: handles bare, qualified, and custom tenant topics", function() {
	const bare = parseTopicId("NVDA")
	assert.equal(bare.owner_id, "")
	assert.equal(bare.id, "NVDA")
	assert.equal(bare.full_id, "NVDA")

	const qualified = parseTopicId("SPY")
	assert.equal(qualified.owner_id, "")
	assert.equal(qualified.id, "SPY")

	const tenant = parseTopicId("alice/TECH_BASKET")
	assert.equal(tenant.owner_id, "alice")
	assert.equal(tenant.id, "TECH_BASKET")

	assert.equal(toQualifiedTopicId("FED_RATES"), "FED_RATES")
	assert.equal(toQualifiedTopicId("bob/ALPHA"), "bob/ALPHA")
})

test("Topic validation: validateTopicDefinition enforces ID, extends, composite mutual exclusion, and flat imperative fields", function() {
	assert.throws(function() {
		validateTopicDefinition({
			id: "INVALID/SLASH/TOPIC"
		})
	}, /Invalid topic ID/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "TOPIC WITH SPACES"
		})
	}, /Invalid topic ID/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "TOPIC?BAD=CHARS#1"
		})
	}, /Invalid topic ID/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "VALID_ID",
			extends: "   "
		})
	}, /extends' must be a non-empty string/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "BAD_MATCH",
			sources: ["sec"],
			match: 12345
		})
	}, /match' must be a string/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "BAD_SCORE",
			sources: ["sec"],
			score: 12345
		})
	}, /score' must be a string/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "BAD_SYNTH_UNSCORED",
			sources: ["sec"],
			extract: { name: "string" },
			synthesize: "Synthesize findings"
		})
	}, /Cannot configure synthesize on an unscored topic/)

	assert.ok(validateTopicDefinition({
		id: "VALID_SYNTH_SCORED",
		sources: ["sec"],
		score: "Score price pressure",
		synthesize: "Synthesize findings"
	}))

	assert.throws(function() {
		validateTopicDefinition({
			id: "INVALID_EQUITY_NO_TICKERS",
			extends: "equity",
			match: "some match criteria"
		})
	}, /extends template 'equity' which expects meta parameters/)

	assert.ok(validateTopicDefinition({
		id: "VALID_TOPIC-1.0",
		extends: "equity",
		meta: { tickers: ["TEST"] },
		match: "some match criteria"
	}))

	assert.throws(function() {
		validateTopicDefinition({
			id: "SELF_THEME_TOPIC",
			themes: ["SELF_THEME_TOPIC"],
			match: "some match criteria"
		})
	}, /cannot reference itself in themes/)

	assert.ok(validateTopicDefinition({
		id: "VALID_THEME_SUBSCRIBER",
		themes: ["oil_energy", "geopolitics"],
		match: "some match criteria"
	}))
	assert.ok(validateTopicDefinition({
		id: "VALID_AVG_FORMULA",
		sources: ["sec"],
		match: "some match criteria",
		extract: { a: "number", b: "number" },
		score_formula: "avg(a, b) * 0.5"
	}))
})

test("resolveEffectiveTopic: template inheritance, flat field merging, and recursion depth protection", function() {
	const mockDb = {
		topics: {
			get: function(id, ownerId) {
				if (id === "EQUITY_BASE") {
					return {
						id: "EQUITY_BASE",
						owner_id: "",
						is_template: 1,
						sources: ["sec", "finnhub"],
						themes: ["spx_direct"],
						match: "Match company news",
						score: "Score price pressure",
						synthesize: "Synthesize company equity thesis"
					}
				}
				if (id === "CYCLIC_A") {
					return { id: "CYCLIC_A", extends: "CYCLIC_B" }
				}
				if (id === "CYCLIC_B") {
					return { id: "CYCLIC_B", extends: "CYCLIC_A" }
				}
				return null
			}
		}
	}

	const childTopic = {
		id: "NVDA",
		owner_id: "",
		extends: "EQUITY_BASE",
		themes: ["geopolitics"],
		meta: { tickers: ["NVDA"] },
		match: "Match NVIDIA GPU and AI news"
	}

	const effective = resolveEffectiveTopic(childTopic, mockDb)
	assert.equal(effective.id, "NVDA")
	assert.deepEqual(effective.sources, ["sec", "finnhub"])
	assert.deepEqual(effective.themes, ["spx_direct", "geopolitics"])
	assert.deepEqual(effective.meta.tickers, ["NVDA"])
	assert.equal(effective.match, "Match NVIDIA GPU and AI news")
	assert.equal(effective.score, "Score price pressure")
	assert.equal(effective.synthesize, "Synthesize company equity thesis")
	assert.equal(effective.is_template, false)

	assert.throws(function() {
		resolveEffectiveTopic({ id: "CYCLIC_A", extends: "CYCLIC_B" }, mockDb)
	}, /Cyclic or excessive template inheritance/)
})

test("DAGResolver: computes topological ranks and extracts flat leaf dependencies including themes", function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["NVDA", { id: "NVDA", owner_id: "", dependencies: {}, themes: ["geopolitics"] }],
		["MSFT", { id: "MSFT", owner_id: "", dependencies: {} }],
		["fed_rates", { id: "fed_rates", owner_id: "", dependencies: {} }],
		["geopolitics", { id: "geopolitics", owner_id: "", dependencies: {} }],
		["TECH_SUB", {
			id: "TECH_SUB",
			owner_id: "",
			dependencies: { "NVDA": 0.6, "MSFT": 0.4 }
		}],
		["MEGA_COMPOSITE", {
			id: "MEGA_COMPOSITE",
			owner_id: "",
			dependencies: { "TECH_SUB": 0.7, "fed_rates": -0.3 }
		}]
	])

	const mockDb = {
		topics: {
			get: function(id, owner = "") {
				const key = owner ? `${owner}/${id}` : id
				return topics.get(key) || null
			}
		}
	}

	const nvdaRank = dag.getTopologicalRank("NVDA", mockDb)
	assert.equal(nvdaRank, 0)

	const subRank = dag.getTopologicalRank("TECH_SUB", mockDb)
	assert.equal(subRank, 1)

	const megaRank = dag.getTopologicalRank("MEGA_COMPOSITE", mockDb)
	assert.equal(megaRank, 2)

	const megaLeaves = dag.getFlatLeafDependencies("MEGA_COMPOSITE", mockDb)
	assert.deepEqual(megaLeaves.sort(), ["MSFT", "NVDA", "fed_rates"].sort())

	const activeLeaves = dag.getActiveLeaves(["MEGA_COMPOSITE", "NVDA"], mockDb)
	assert.deepEqual(activeLeaves.sort(), ["MSFT", "NVDA", "fed_rates", "geopolitics"].sort())
})

test("DAGResolver: cycle detection rejects recursive loops", function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["A", { id: "A", owner_id: "", dependencies: { "B": 0.5 } }],
		["B", { id: "B", owner_id: "", dependencies: { "C": 0.5 } }],
		["C", { id: "C", owner_id: "", dependencies: { "A": 0.5 } }]
	])

	const mockDb = {
		topics: {
			get: function(id, owner = "") {
				const key = owner ? `${owner}/${id}` : id
				return topics.get(key) || null
			}
		}
	}

	assert.throws(function() {
		dag.validateRegistration(topics.get("A"), mockDb, "")
	}, /Cyclic dependency detected/)
})

test("DAGResolver: rejects unauthorized dependencies on private topics", function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["bob/PRIVATE_ALPHA", { id: "PRIVATE_ALPHA", owner_id: "bob", is_public: 0 }],
		["PUBLIC_MACRO", { id: "PUBLIC_MACRO", owner_id: "", is_public: 1 }]
	])

	const mockDb = {
		topics: {
			get: function(id, owner) {
				return topics.get(`${owner}/${id}`) || null
			}
		}
	}

	const aliceTopic = {
		id: "ALICE_PORTFOLIO",
		owner_id: "alice",
		dependencies: { "bob/PRIVATE_ALPHA": 0.5, "PUBLIC_MACRO": 0.5 }
	}

	assert.throws(function() {
		dag.validateRegistration(aliceTopic, mockDb, "alice")
	}, /Unauthorized dependency/)
})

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

test("Database: idempotent migrations, deduplication, and referential integrity", async function() {
	const db = createDb(":memory:")

	// Seed duplicate evaluation logs to verify unique constraint and dedup logic
	db.logs.insert({
		event: "analyzed",
		article_id: "art_dup",
		topic_id: "NVDA",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.5,
		score_delta: 0.5,
		reason: "test1",
		created_at: 1000
	})

	// Re-run init to verify idempotent migration
	await db.runMigrations()

	const dupCount = db.sqlite.prepare("SELECT COUNT(*) as count FROM logs WHERE article_id = 'art_dup'").get().count
	assert.equal(dupCount, 1)

	// Register topic and verify referential integrity on delete
	db.topics.upsert({
		id: "LEAF_X",
		owner_id: "",
		meta: { tickers: ["LEAF_X"] }
	})

	db.topics.upsert({
		id: "PARENT_COMP",
		owner_id: "",
		dependencies: { "LEAF_X": 1.0 }
	})

	// Deleting LEAF_X must fail because PARENT_COMP depends on it
	assert.throws(function() {
		db.topics.delete("LEAF_X", "")
	}, /referenced as dependency/)

	// Register theme topic and verify referential integrity on delete when referenced in themes
	db.topics.upsert({
		id: "energy",
		owner_id: "",
		extends: "theme",
		meta: { keywords: ["oil"] },
		sources: ["finnhub"]
	})
	db.topics.upsert({
		id: "XOM_SUB",
		owner_id: "",
		themes: ["energy"]
	})
	assert.throws(function() {
		db.topics.delete("energy", "")
	}, /referenced as theme/)

	// Register topic and verify watchlist safety guard
	db.topics.upsert({
		id: "WATCHED_LEAF",
		owner_id: "",
		meta: { tickers: ["WATCHED_LEAF"] }
	})
	const testUser = db.users.findOrCreateByEmail("watcher@example.com")
	const wl = db.watchlists.create({
		user_id: testUser.id,
		name: "Guarded Watchlist",
		topics: ["WATCHED_LEAF"]
	})

	// Cannot delete without force
	assert.throws(function() {
		db.topics.delete("WATCHED_LEAF", "")
	}, /referenced in active watchlist/)

	// Deleting with force succeeds
	assert.equal(db.topics.delete("WATCHED_LEAF", "", { force: true }), true)

	db.close()
})

test("SubscriptionIndex: matchStage1 and matchStage2 two-stage routing", async function() {
	const index = new SubscriptionIndex()
	const activeLeafTopics = [
		{ id: "energy", owner_id: "", extends: "theme", sources: ["https://feeds.marketwatch.com/marketwatch/topstories/"] },
		{ id: "healthcare", owner_id: "", extends: "theme", sources: ["https://www.fda.gov/rss.xml"] },
		{ id: "LLY", owner_id: "", extends: "equity", sources: ["https://finnhub.io/api/v1/company-news?symbol={tickers}"], themes: ["healthcare"], meta: { tickers: ["LLY"] } },
		{ id: "NVDA", owner_id: "", extends: "equity", sources: ["https://finnhub.io/api/v1/company-news?symbol={tickers}"], themes: ["energy"], meta: { tickers: ["NVDA"] } },
		{ id: "XOM", owner_id: "", extends: "equity", sources: ["https://finnhub.io/api/v1/company-news?symbol={tickers}"], themes: ["energy"], meta: { tickers: ["XOM"] } }
	]
	index.rebuild(activeLeafTopics, null)

	const art = {
		id: "art_nvda_oil",
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=NVDA",
		title: "Nvidia GPU Power Consumption Spikes Global Energy Demand",
		content: "Data center expansion drives oil and gas demand"
	}

	const stage1 = index.matchStage1(art).map(function(t) { return t.id }).sort()
	assert.deepEqual(stage1, ["NVDA", "energy"])

	const stage2 = index.matchStage2(["energy"], new Set(["NVDA", "energy"])).map(function(t) { return t.id })
	assert.deepEqual(stage2, ["XOM"])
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
	engine.scorer.provider = {
		name: "MockScorer",
		evaluateAnalysis: async function() {
			return {
				match: true,
				score_delta: mockDelta,
				confidence: 0.9,
				reason: "Domain reclamation strengthens brand equity."
			}
		}
	}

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

test("Drop-in configurations: loads engine config, prompts, sources, and topic definitions from disk", function() {
	const engine = loadEngineConfig()
	assert.equal(engine.scorer.provider, "jev")
	assert.equal(engine.synthesizer.provider, "gemini")

	const scorerPrompt = loadPromptTemplate("scorer")
	assert.ok(scorerPrompt.includes("expert quantitative intelligence analyst"))

	const synthPrompt = loadPromptTemplate("synthesizer")
	assert.ok(synthPrompt.includes("top-tier quantitative intelligence strategist"))

	const secCfg = loadSourceConfig("sec")
	assert.ok(secCfg.watched_forms.includes("8-K"))

	const topics = loadTopicsFromDir()
	assert.ok(topics.length >= 17)
	const spx = topics.find(function(t) { return t.id === "SPX" })
	assert.ok(spx)
	assert.ok(spx.dependencies)
	assert.equal(spx.dependencies["spx_direct"], undefined)
	assert.equal(spx.dependencies["VIX"], undefined)
	assert.equal(spx.dependencies["monetary_policy"], -0.09)
	assert.equal(spx.dependencies["inflation"], -0.06)
	assert.equal(spx.dependencies["economic_growth"], 0.07)
	assert.equal(spx.dependencies["finance"], 0.05)
	assert.equal(spx.dependencies["technology"], 0.08)
	assert.equal(spx.dependencies["healthcare"], 0.04)
	assert.ok((spx.dependencies["NVDA"]) > 0)
	assert.ok((spx.dependencies["AAPL"]) > 0)
	assert.ok((spx.dependencies["WMT"]) > 0)
	assert.ok((spx.dependencies["COST"]) > 0)

	const nvda = topics.find(function(t) { return t.id === "NVDA" })
	assert.ok(nvda)
	assert.equal(nvda.extends, "equity")
	assert.ok(nvda.meta.tickers.includes("NVDA"))

	const mp = topics.find(function(t) { return t.id === "monetary_policy" })
	assert.ok(mp)
	assert.equal(mp.extends, "theme")
	assert.ok(mp.meta.keywords.includes("Federal Reserve FOMC"))

	const expectedThemes = [
		"monetary_policy", "inflation", "economic_growth", "geopolitics", "energy", "technology",
		"cybersecurity", "finance", "regulation", "consumer", "supply_chain",
		"climate", "healthcare", "real_estate", "fine_art", "entertainment"
	]
	for (const themeId of expectedThemes) {
		const th = topics.find(function(t) { return t.id === themeId })
		assert.ok(th, `Theme ${themeId} must exist in config.d/topics/themes/`)
		assert.equal(th.extends, "theme")
		assert.ok(typeof th.score === "string" && th.score.includes("+1.0") && th.score.includes("-1.0"), `Theme ${themeId} must define an explicit directional score rubric with +1.0 and -1.0 polarity`)
	}

	const equityTemplate = topics.find(function(t) { return t.id === "equity" })
	assert.ok(equityTemplate)
	assert.equal(equityTemplate.is_template, true)
	assert.ok(equityTemplate.match)
	assert.ok(equityTemplate.score)
	assert.ok(equityTemplate.synthesize)

	const themeTemplate = topics.find(function(t) { return t.id === "theme" })
	assert.ok(themeTemplate)
	assert.equal(themeTemplate.is_template, true)
	assert.ok(!(themeTemplate.sources || []).some(function(s) { return (typeof s === "string" ? s : s.url).includes("news.google.com") }), "theme template must not default to headline-only Google News RSS")
	assert.throws(function() {
		validateTopicDefinition({ id: "BARE_CUSTOM_THEME", owner_id: "u1", extends: "theme", meta: { keywords: ["urbanism"] } })
	}, /must specify at least one source or theme/)
	assert.equal(validateTopicDefinition({ id: "SUBSCRIBED_THEME", owner_id: "u1", extends: "theme", meta: { keywords: ["urbanism"] }, themes: ["climate"] }), true)
	assert.equal(validateTopicDefinition({ id: "SOURCED_THEME", owner_id: "u1", extends: "theme", meta: { keywords: ["urbanism"] }, sources: ["https://hyperallergic.com/latest/rss/"] }), true)
})

test("BaseScorer validates analysis output against boolean match, float confidence, and bounded score_delta", function() {
	const scorer = new BaseScorer("TestScorer")
	const baseValid = {
		match: true,
		confidence: 0.7,
		summary: "Valid thesis",
		score_delta: 0.1,
		reason: "Valid reason"
	}
	assert.equal(scorer.validateAnalysisOutput(baseValid), true)
	assert.equal(baseValid.score_delta, 0.1)
	assert.equal(baseValid.match, true)

	const nonMatch = {
		match: false,
		reason: "Irrelevant news"
	}
	assert.equal(scorer.validateAnalysisOutput(nonMatch), true)
	assert.equal(nonMatch.match, false)
	assert.equal(nonMatch.score_delta, 0.0)

	assert.throws(function() {
		scorer.validateAnalysisOutput({ match: "invalid_bool", reason: "test" })
	}, /'match' field must be a boolean/)

	assert.throws(function() {
		scorer.validateAnalysisOutput({ match: true, confidence: 1.5, reason: "test" })
	}, /'confidence' must be a number between 0.0 and 1.0/)
})

test("DAGResolver getAncestorComposites scopes strictly to watched topic composite hierarchy", function() {
	const resolver = new DAGResolver()
	const topicMap = new Map([
		["NVDA", { id: "NVDA", owner_id: "" }],
		["MSFT", { id: "MSFT", owner_id: "" }],
		["SPX_DIRECT", { id: "SPX_DIRECT", owner_id: "" }],
		["SPX", {
			id: "SPX",
			owner_id: "",
			dependencies: { "SPX_DIRECT": 0.5, "NVDA": 0.5 }
		}],
		["QQQ", {
			id: "QQQ",
			owner_id: "",
			dependencies: { "MSFT": 0.5, "NVDA": 0.5 }
		}],
		["alice/TECH_BASKET", {
			id: "TECH_BASKET",
			owner_id: "alice",
			dependencies: { "NVDA": 1.0 }
		}],
		["alice/MEGA_PORTFOLIO", {
			id: "MEGA_PORTFOLIO",
			owner_id: "alice",
			dependencies: { "alice/TECH_BASKET": 1.0 }
		}]
	])
	const mockDb = {
		topics: {
			get: function(id, owner = "") {
				const key = owner ? `${owner}/${id}` : id
				return topicMap.get(key) || null
			}
		}
	}
	// Case 1: Only SPX watched. NVDA changes. QQQ must NOT be returned.
	const spxResults = resolver.getAncestorComposites(["NVDA"], ["SPX"], mockDb)
	assert.equal(spxResults.length, 1)
	assert.equal(spxResults[0].id, "SPX")
	// Case 2: Multi-tier portfolio watched. NVDA changes. Both sub-composite and root composite returned in rank order.
	const portfolioResults = resolver.getAncestorComposites(["NVDA"], ["alice/MEGA_PORTFOLIO"], mockDb)
	assert.equal(portfolioResults.length, 2)
	assert.equal(portfolioResults[0].id, "alice/TECH_BASKET")
	assert.equal(portfolioResults[0].rank, 1)
	assert.equal(portfolioResults[1].id, "alice/MEGA_PORTFOLIO")
	assert.equal(portfolioResults[1].rank, 2)
	// Case 3: Only leaf watched. No composites returned.
	const leafResults = resolver.getAncestorComposites(["NVDA"], ["NVDA"], mockDb)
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

test("Provider concurrency defaults: Jev uses 10, Gemini uses 3, with override support", function() {
	const jevScorer = new JevScorer(null, null, { engineConfig: { scorer: {} } })
	assert.equal(jevScorer.concurrency, 10)

	const geminiScorer = new GeminiScorer("dummy-key", null, { engineConfig: { scorer: {} } })
	assert.equal(geminiScorer.concurrency, 3)

	const customJev = new JevScorer(null, null, { concurrency: 2, engineConfig: { scorer: {} } })
	assert.equal(customJev.concurrency, 2)

	const nativeSynth = new Synthesizer({ provider: "native" })
	assert.equal(nativeSynth.concurrency, 1)

	const geminiSynth = new Synthesizer({ provider: "gemini" })
	assert.equal(geminiSynth.concurrency, 3)

	const customSynth = new Synthesizer({ provider: "native", concurrency: 4 })
	assert.equal(customSynth.concurrency, 4)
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
	const mockScorerBackend = {
		concurrency: 1,
		provider: "native",
		evaluateAnalysis: async function(topicRef, currentThesis, article) {
			const delta = article && article.mockDelta !== undefined ? article.mockDelta : 0.01
			return {
				match: true,
				score_delta: delta,
				confidence: 0.9,
				reason: `Moved by ${delta}`
			}
		}
	}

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
		["NVDA", { id: "NVDA", owner_id: "", dependencies: {} }],
		["AAPL", { id: "AAPL", owner_id: "", dependencies: {} }],
		["TECH_COMPOSITE", {
			id: "TECH_COMPOSITE",
			owner_id: "",
			dependencies: { "NVDA": 0.6, "AAPL": 0.4 }
		}]
	])
	const mockDb = {
		topics: {
			get: function(id, owner = "") {
				return memoryTopics.get(owner ? `${owner}/${id}` : id) || null
			}
		}
	}

	const leaves = dag.getFlatLeafDependencies("TECH_COMPOSITE", mockDb)
	assert.deepEqual(leaves.sort(), ["AAPL", "NVDA"].sort())

	const rank = dag.getTopologicalRank("TECH_COMPOSITE", mockDb)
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

test("Topic meta: getTopicTemplateContext and interpolateTopicTemplate support generic meta keys", function() {
	const topicWithMeta = {
		id: "AAPL",
		name: "Apple Inc.",
		meta: {
			tickers: ["AAPL"],
			cik: "0000320193",
			sector: "Technology"
		}
	}
	const ctx = getTopicTemplateContext(topicWithMeta)
	assert.equal(ctx.cik, "0000320193")
	assert.equal(ctx.sector, "Technology")
	assert.deepEqual(ctx.tickers, ["AAPL"])
	assert.equal(ctx.ticker, "AAPL")
	const urls = interpolateTopicTemplate("https://news.google.com/rss/search?q={tickers}+{sector}", topicWithMeta)
	assert.deepEqual(urls, ["https://news.google.com/rss/search?q=AAPL+Technology"])
})

test("DB topics: saves and hydrates meta.tickers properly", function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		name: "NVIDIA Corp.",
		meta: {
			tickers: ["NVDA"],
			sector: "Semiconductors"
		}
	})
	const retrieved = db.topics.get("NVDA", "")
	assert.ok(retrieved)
	assert.deepEqual(retrieved.meta, { tickers: ["NVDA"], sector: "Semiconductors" })
	db.close()
})

test("validateAndQualifyDependencies: resolves local and global topics, rejects self-references and missing dependencies", function() {
	const mockDb = {
		topics: {
			get: function(id, ownerId) {
				if (id === "GLOBAL_TOPIC" && ownerId === "") {
					return { id: "GLOBAL_TOPIC", owner_id: "", is_public: 1 }
				}
				if (id === "geopolitics" && ownerId === "") {
					return { id: "geopolitics", owner_id: "", extends: "theme", is_public: 1 }
				}
				if (id === "USER_LOCAL_TOPIC" && ownerId === "user_123") {
					return { id: "USER_LOCAL_TOPIC", owner_id: "user_123", extends: "theme", is_public: 0 }
				}
				if (id === "OTHER_PRIVATE" && ownerId === "user_456") {
					return { id: "OTHER_PRIVATE", owner_id: "user_456", is_public: 0 }
				}
				if (id === "MY_COMP" && ownerId === "user_123") {
					return { id: "MY_COMP", owner_id: "user_123", is_public: 0 }
				}
				return null
			}
		}
	}
	const user = { id: "user_123", capabilities: [] }
	const qualified = validateAndQualifyDependencies({
		"GLOBAL_TOPIC": 0.5,
		"~/USER_LOCAL_TOPIC": 0.5
	}, user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	assert.deepEqual(qualified, {
		"GLOBAL_TOPIC": 0.5,
		"user_123/USER_LOCAL_TOPIC": 0.5
	})
	assert.throws(function() {
		validateAndQualifyDependencies({ "MY_COMP": 1.0 }, user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /cannot depend on itself/)
	assert.throws(function() {
		validateAndQualifyDependencies({ "DOES_NOT_EXIST": 1.0 }, user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /Dependent topic "DOES_NOT_EXIST" does not exist/)
	assert.throws(function() {
		validateAndQualifyDependencies({ "user_456/OTHER_PRIVATE": 1.0 }, user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /Access to private topic denied/)

	const qualifiedThemes = validateAndQualifyThemes([
		"geopolitics"
	], user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	assert.deepEqual(qualifiedThemes, [
		"geopolitics"
	])
	assert.throws(function() {
		validateAndQualifyThemes(["GLOBAL_TOPIC"], user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /is not a platform theme/)
	assert.throws(function() {
		validateAndQualifyThemes(["~/USER_LOCAL_TOPIC"], user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /is not a platform theme/)
	assert.throws(function() {
		validateAndQualifyThemes(["MY_COMP"], user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /cannot subscribe to itself/)
	assert.throws(function() {
		validateAndQualifyThemes(["DOES_NOT_EXIST"], user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /Theme topic "DOES_NOT_EXIST" does not exist/)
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

test("Partial/string topic source resolution, SubscriptionIndex candidate matching, inherited template themes in DAG, and CLI output", async function() {
	const db = createDb(":memory:")
	const { isArticleSourceAllowedForTopic } = await import("../resolver.js")
	const { execFileSync } = await import("node:child_process")

	// 1. Partial/string topic resolution in isArticleSourceAllowedForTopic
	db.topics.upsert({
		id: "MY_AAPL",
		owner_id: "u1",
		name: "Custom Apple Tracker",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	const yahooArt = {
		id: "yh_aapl_1",
		title: "Apple iPhone shipments climb",
		source: "Yahoo Finance RSS",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AAPL&region=US&lang=en-US",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		published_at: Date.now()
	}
	assert.equal(isArticleSourceAllowedForTopic("u1/MY_AAPL", yahooArt, db), true, "String ref must resolve stored meta.tickers and extends")
	assert.equal(isArticleSourceAllowedForTopic({ id: "MY_AAPL", owner_id: "u1" }, yahooArt, db), true, "Partial object without extends must resolve stored topic")
	assert.equal(isArticleSourceAllowedForTopic({ id: "MY_AAPL", owner_id: "u1", extends: "equity" }, yahooArt, db), true, "Partial object with extends must still merge stored meta.tickers")
	assert.equal(resolveEffectiveTopic("u1/MY_AAPL", db).meta.tickers[0], "AAPL")

	// 2. Source filtering via SubscriptionIndex / isArticleSourceAllowedForTopic
	const xom = db.topics.get("XOM", "")
	const now = Date.now()
	db.articles.insert({
		id: "yh_xom_1",
		title: "ExxonMobil Guyana production record",
		content: "XOM upstream output reaches new peak",
		source: "Yahoo Finance RSS",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=XOM&region=US&lang=en-US",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		published_at: now - 60000
	})
	for (let i = 1; i <= 50; i++) {
		db.articles.insert({
			id: `yh_nvda_${i}`,
			title: `NVIDIA GPU update ${i}`,
			content: `NVDA datacenter news ${i}`,
			source: "Yahoo Finance RSS",
			source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US",
			source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
			published_at: now - (50 - i) * 500
		})
	}
	const xomIncomplete = db.logs.getIncompleteArticlesForTopic(xom, { maxArticles: 10 }).filter(function(a) {
		return isArticleSourceAllowedForTopic(xom, a, db)
	})
	assert.equal(xomIncomplete.length, 1, "Source filtering isolates XOM articles from NVDA templated RSS posts")
	assert.equal(xomIncomplete[0].id, "yh_xom_1")

	// 3. Inherited template themes in DAGResolver.getActiveLeaves
	db.topics.upsert({
		id: "energy_equity_tpl",
		owner_id: "",
		name: "Energy Equity Blueprint",
		is_template: 1,
		extends: "equity",
		themes: ["energy", "geopolitics"]
	})
	db.topics.upsert({
		id: "OXY",
		owner_id: "",
		name: "Occidental Petroleum",
		extends: "energy_equity_tpl",
		meta: { tickers: ["OXY"] }
	})
	const dag = new DAGResolver()
	const activeLeaves = dag.getActiveLeaves(["OXY"], db)
	assert.ok(activeLeaves.includes("OXY"))
	assert.ok(activeLeaves.includes("energy"), "getActiveLeaves must expand themes inherited from parent template")
	assert.ok(activeLeaves.includes("geopolitics"), "getActiveLeaves must expand all inherited themes")
	db.close()

	// 4. Verify bin/cli --topics and bin/cli --topic XOM --config
	const { fileURLToPath: cliFileURLToPath } = await import("node:url")
	const { dirname: cliDirname } = await import("node:path")
	const repoRootDir = join(cliDirname(cliFileURLToPath(import.meta.url)), "..")
	const topicsOut = execFileSync(process.execPath, ["bin/cli", "--topics"], {
		cwd: repoRootDir,
		env: { ...process.env, DB_PATH: ":memory:" },
		encoding: "utf8"
	})
	assert.ok(topicsOut.includes("REGISTERED TOPICS"), "bin/cli --topics must render table header")
	assert.ok(topicsOut.includes("XOM") && topicsOut.includes("equity"), "bin/cli --topics must display topic and template type")

	const configOut = execFileSync(process.execPath, ["bin/cli", "--topic", "XOM", "--config"], {
		cwd: repoRootDir,
		env: { ...process.env, DB_PATH: ":memory:" },
		encoding: "utf8"
	})
	assert.ok(configOut.includes("TOPIC CONFIGURATION: XOM"), "bin/cli --topic XOM --config must render header")
	assert.ok(configOut.includes("Themes:") && configOut.includes("energy"), "bin/cli --topic XOM --config must display Themes")
})

test("Template inheritance resolution in isScoredTopic, formatTopic, validateTopicDefinition, and GET /api/topics/:topic?include=state", async function() {
	const db = createDb(":memory:")
	const { isScoredTopic, formatTopic, validateTopicDefinition, resolveEffectiveTopic } = await import("../topic.js")
	const { get: apiGetTopic } = await import("../api/topics.js")
	const user = db.users.findOrCreateByEmail("theme_ext@example.com", { capabilities: ["paid"] })
	const customThemeTopic = db.topics.upsert({
		id: "custom_rates_theme",
		owner_id: user.id,
		name: "Custom Rates Theme",
		extends: "theme",
		match: "Match custom central bank liquidity announcements"
	})
	assert.equal(customThemeTopic.score, null, "Raw hydrated DB row has score=null when not overridden on child")
	const effective = resolveEffectiveTopic(customThemeTopic, db)
	assert.ok(typeof effective.score === "string" && effective.score.length > 0, "resolveEffectiveTopic must inherit parent theme score rubric")
	assert.equal(isScoredTopic(customThemeTopic, db), true, "isScoredTopic must resolve template inheritance and return true")
	assert.doesNotThrow(function() {
		validateTopicDefinition({
			id: "custom_rates_with_synth",
			owner_id: user.id,
			extends: "theme",
			meta: { keywords: ["liquidity"] },
			themes: ["monetary_policy"],
			match: "Custom match",
			synthesize: "Custom synthesis prompt"
		}, db)
	}, "validateTopicDefinition must allow synthesize on topic extending scored template")
	const formattedWithState = formatTopic({ ...customThemeTopic, state: { score: 0.25, confidence: 0.8 } }, db)
	assert.ok(formattedWithState.state, "formatTopic must preserve .state for topic extending scored template")
	assert.equal(formattedWithState.state.score, 0.25)
	const apiResult = apiGetTopic({ db, actor: user, topic: `${user.id}/custom_rates_theme`, include: "state" })
	assert.equal(apiResult.topic, undefined, "GET /api/topics/:topic?include=state must not include self-referential .topic property")
	assert.ok(apiResult.state, "GET /api/topics/:topic?include=state must attach default zeroed state for scored topic without topic_state row")
	assert.equal(apiResult.state.score, 0.0)
	assert.equal(apiResult.state.confidence, 0.0)
	assert.equal(apiResult.state.thesis, "")
	assert.equal(apiResult.state.synthesized_at, null)

	// 2-hop template inheritance: LEAF_2HOP -> alice/MID_TPL -> BASE_TPL
	db.users.updateProfile(user.id, { username: "alice" })
	db.topics.upsert({
		id: "BASE_TPL",
		owner_id: "",
		name: "Base Template",
		is_template: true,
		sources: ["https://example.com/base-rss"],
		score: "Score base macro impact"
	})
	db.topics.upsert({
		id: "MID_TPL",
		owner_id: user.id,
		name: "Mid Template",
		is_template: true,
		extends: "BASE_TPL",
		themes: ["macro"]
	})
	const leaf2Hop = {
		id: "LEAF_2HOP",
		owner_id: user.id,
		name: "2-Hop Leaf Topic",
		extends: "alice/MID_TPL",
		synthesize: "Synthesize 2-hop leaf"
	}
	assert.doesNotThrow(function() {
		validateTopicDefinition(leaf2Hop, db)
	}, "validateTopicDefinition must resolve 2-hop template chain for sources, themes, and scoring")
	assert.equal(isScoredTopic(leaf2Hop, db), true, "isScoredTopic must resolve 2-hop template chain")
	const effective2Hop = resolveEffectiveTopic(leaf2Hop, db)
	assert.deepEqual(effective2Hop.sources, ["https://example.com/base-rss"])
	assert.deepEqual(effective2Hop.themes, ["macro"])
	assert.equal(effective2Hop.score, "Score base macro impact")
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

test("Scorer applies temporal elasticity / decay and symmetric additive score deltas based on article published_at", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "TEST_DECAY_LEAF",
		owner_id: "",
		match: "Test match",
		score: "Score delta"
	})
	const t0 = 1700000000000
	db.topicState.upsert({
		topic_id: "TEST_DECAY_LEAF",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		thesis: "Initial bullish thesis",
		updated_at: t0
	})
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, { match: true, score_delta: 0.10, summary: "New event" })
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider, null)
	const t1 = t0 + (14 * 86400000)
	const art1 = {
		id: "art_1",
		title: "14 Days Later Article",
		content: "Positive progress",
		published_at: t1
	}
	const res1 = await scorer.evaluateArticle(db, "TEST_DECAY_LEAF", art1)
	assert.equal(res1.state.score, 0.4805)
	assert.equal(res1.score_delta, 0.0805)
	assert.equal(res1.analyzed.old_score, 0.40)
	assert.equal(res1.analyzed.new_score, 0.4805)
	const logs1 = db.logs.getRecentForTopic("TEST_DECAY_LEAF", "", 10)
	assert.equal(logs1.length, 1)
	assert.equal(logs1[0].old_score, 0.40)
	assert.equal(logs1[0].new_score, 0.4805)
	assert.equal(logs1[0].score_delta, 0.0805)
	const t2 = t1 + (28 * 86400000)
	const art2 = {
		id: "art_2",
		title: "28 Days Later Article",
		content: "Another catalyst",
		published_at: t2
	}
	const res2 = await scorer.evaluateArticle(db, "TEST_DECAY_LEAF", art2)
	assert.equal(res2.state.score, 0.2172)
	const t3 = t2 + 86400000
	const art3 = {
		id: "art_3_rail",
		title: "Asymptotic Rail Compression Article",
		content: "Compress smoothly toward +1.0 without hard rail pinning",
		published_at: t3
	}
	db.topicState.upsert({
		topic_id: "TEST_DECAY_LEAF",
		owner_id: "",
		score: 0.95,
		confidence: 0.9,
		thesis: "Near saturation",
		updated_at: t3
	})
	const res3 = await scorer.evaluateArticle(db, "TEST_DECAY_LEAF", art3)
	assert.equal(res3.state.score, 0.9589)
	assert.equal(res3.score_delta, 0.0089)
	const logs3 = db.logs.getRecentForTopic("TEST_DECAY_LEAF", "", 10)
	const railLog = logs3.find(function(l) { return l.article_id === "art_3_rail" })
	assert.ok(railLog)
	assert.equal(railLog.old_score, 0.95)
	assert.equal(railLog.new_score, 0.9589)
	assert.equal(railLog.score_delta, 0.0089, "logs.score_delta must record compressed appliedDelta so old_score + score_delta === new_score")
	db.close()
})

test("Dynamic frequency decay, on-demand read decay, and symmetric asymptotic tanh/atanh score deltas", async function() {
	assert.equal(MAX_SCORE_MAG, 0.9999)
	assert.equal(scoreToLatent(0), 0.0)
	assert.ok(Number.isFinite(scoreToLatent(1.0)), "scoreToLatent must clamp legacy ±1.0 states to finite latent bounds")
	assert.ok(Number.isFinite(scoreToLatent(-1.0)), "scoreToLatent must clamp legacy ±1.0 states to finite latent bounds")
	assert.equal(applyScoreDelta(0, 0.40), 0.3799)
	assert.equal(applyScoreDelta(0.50, 0.20), 0.6347)
	assert.equal(applyScoreDelta(0.90, 0.50), 0.962)
	assert.equal(applyScoreDelta(-0.90, -0.50), -0.962)
	assert.equal(applyScoreDelta(-0.95, -0.50), -0.9813, "Incremental bearish shock at -0.95 retains smooth headroom instead of crushing to -1.0")
	assert.equal(applyScoreDelta(0.95, 0.50), 0.9813)
	assert.equal(applyScoreDelta(applyScoreDelta(0.95, 0.50), -0.50), 0.95, "Latent tanh/atanh accumulation preserves exact +d / -d reversibility near the rail")
	assert.equal(applyScoreDelta(applyScoreDelta(-0.85, -0.40), 0.40), -0.85)
	assert.equal(applyScoreDelta(0.80, -0.30), 0.6633)
	assert.equal(applyScoreDelta(0.30, -0.50), -0.1882)
	assert.equal(decayScore(0.80, 7 * 86400000, 7 * 86400000), 0.40)
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "TEST_DYNAMIC_DECAY",
		owner_id: "",
		match: "Test match",
		score: "Score delta"
	})
	const t0 = 1700000000000
	db.topicState.upsert({
		topic_id: "TEST_DYNAMIC_DECAY",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const onDemand14d = db.topicState.get("TEST_DYNAMIC_DECAY", "", { now: t0 + 14 * 86400000 })
	assert.equal(onDemand14d.score, 0.40)
	const rawState = db.topicState.get("TEST_DYNAMIC_DECAY", "", { raw: true })
	assert.equal(rawState.score, 0.80)
	const tRef = t0 + 7 * 86400000
	for (let i = 0; i < 10; i++) {
		db.logs.insert({
			event: "analyzed",
			article_id: `art_freq_${i}`,
			topic_id: "TEST_DYNAMIC_DECAY",
			owner_id: "",
			score_delta: 0.1,
			created_at: tRef - (i * 3600000)
		})
	}
	for (let i = 0; i < 20; i++) {
		db.logs.insert({
			event: "analyzed",
			article_id: `art_neutral_${i}`,
			topic_id: "TEST_DYNAMIC_DECAY",
			owner_id: "",
			score_delta: 0,
			created_at: tRef - (i * 1800000)
		})
	}
	assert.equal(db.logs.countMatchedArticlesInWindow("TEST_DYNAMIC_DECAY", "", tRef - 7 * 86400000, tRef), 10, "Neutral score_delta=0 matches must not count toward shift frequency")
	const onDemand7d = db.topicState.get("TEST_DYNAMIC_DECAY", "", { now: tRef })
	assert.equal(onDemand7d.score, 0.40)
	const listStates = db.topicState.list({ now: tRef })
	const listed = listStates.find(function(s) { return s.topic_id === "TEST_DYNAMIC_DECAY" })
	assert.equal(listed.score, 0.40)
	assert.equal(SILENCE_HALF_LIFE_MS, 24 * 3600000)
	assert.equal(computeDynamicHalfLifeMs(20, 0), 3.5 * 86400000)
	assert.equal(computeDynamicHalfLifeMs(20, 24 * 3600000), 7 * 86400000)
	assert.equal(computeDynamicHalfLifeMs(20, 48 * 3600000), 14 * 86400000)
	assert.equal(db.topicState.resolveHalfLifeMs({ id: "TEST_DYNAMIC_DECAY", owner_id: "" }, tRef), 7 * 86400000)
	assert.equal(db.topicState.resolveHalfLifeMs({ id: "TEST_DYNAMIC_DECAY", owner_id: "" }, tRef + 24 * 3600000), 14 * 86400000)
	db.topics.upsert({
		id: "TEST_HIST_PUB",
		owner_id: "",
		match: "Test match",
		score: "Score delta"
	})
	const tHistRef = 1650000000000
	for (let i = 0; i < 10; i++) {
		db.articles.insert({
			id: `art_hist_${i}`,
			title: `Hist Article ${i}`,
			content: "Historical content",
			source: "sec",
			published_at: tHistRef - (i * 3600000)
		})
		db.logs.insert({
			event: "analyzed",
			article_id: `art_hist_${i}`,
			topic_id: "TEST_HIST_PUB",
			owner_id: "",
			score_delta: 0.1,
			created_at: Date.now()
		})
	}
	assert.equal(db.topicState.resolveHalfLifeMs({ id: "TEST_HIST_PUB", owner_id: "" }, tHistRef), 7 * 86400000)
	assert.equal(db.topicState.resolveHalfLifeMs({ id: "TEST_HIST_PUB", owner_id: "" }, tHistRef + 24 * 3600000), 14 * 86400000)
	db.topics.upsert({
		id: "COMP_DECAY_PARENT",
		owner_id: "",
		dependencies: { TEST_DYNAMIC_DECAY: 1.0 }
	})
	db.topicState.upsert({
		topic_id: "COMP_DECAY_PARENT",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const compDecayed = db.topicState.get("COMP_DECAY_PARENT", "", { now: tRef })
	assert.equal(compDecayed.score, 0.40)
	assert.equal(compDecayed.factor_attribution.TEST_DYNAMIC_DECAY.score, 0.40)
	const listedWithComp = db.topicState.list({ now: tRef })
	const listedComp = listedWithComp.find(function(s) { return s.topic_id === "COMP_DECAY_PARENT" })
	assert.equal(listedComp.score, 0.40)
	assert.equal(listedComp.factor_attribution.TEST_DYNAMIC_DECAY.score, 0.40)
	const shiftPlan = db.sqlite.prepare(`
		EXPLAIN QUERY PLAN
		SELECT l.owner_id, l.topic_id, COUNT(DISTINCT COALESCE(l.article_id, 'log_' || l.id)) AS cnt
		FROM logs l INDEXED BY idx_logs_shifts_created
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.event = 'analyzed'
		  AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND l.created_at >= ?
		GROUP BY l.owner_id, l.topic_id
	`).all(tRef - 7 * 86400000)
	const shiftPlanStr = shiftPlan.map(function(r) { return r.detail }).join(" | ")
	assert.ok(shiftPlanStr.includes("SEARCH l USING COVERING INDEX idx_logs_shifts_created") || shiftPlanStr.includes("SEARCH l USING INDEX idx_logs_shifts_created"), `Expected range SEARCH on idx_logs_shifts_created in batch plan: ${shiftPlanStr}`)
	db.close()
})

test("Negative scores decay toward 0 (neutral) and apply symmetric additive delta", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "TEST_BEARISH_DECAY",
		owner_id: "",
		match: "Test match",
		score: "Score delta"
	})
	const t0 = 1700000000000
	db.topicState.upsert({
		topic_id: "TEST_BEARISH_DECAY",
		owner_id: "",
		score: -0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, { match: true, score_delta: -0.10, summary: "Negative event" })
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider, null)
	const t1 = t0 + (14 * 86400000)
	const art1 = {
		id: "art_bearish_1",
		title: "14 Days Later Bearish Event",
		content: "Bad news",
		published_at: t1
	}
	const res1 = await scorer.evaluateArticle(db, "TEST_BEARISH_DECAY", art1)
	assert.equal(res1.state.score, -0.4805)
	db.close()
})

test("BaseScorer: evaluateAnalysisBatch, buildAnalysisPrompt, and evaluateFormula math functions", async function() {
	let calls = 0
	class CustomScorer extends BaseScorer {
		constructor() {
			super("CustomScorer")
		}
		async evaluateAnalysis(topicRef, currentThesis, article) {
			calls++
			return {
				match: true,
				confidence: 0.9,
				reason: `Evaluated ${article.id}`,
				score_delta: 0.1,
				entities: ["Entity1"]
			}
		}
	}
	const scorer = new CustomScorer()
	const articles = [
		{ id: "art1", title: "Article 1" },
		{ id: "art2", title: "Article 2" },
		{ id: "art3", title: "Article 3" }
	]
	const results = await scorer.evaluateAnalysisBatch("TECH", null, articles, { match: "match tech" })
	assert.equal(results.length, 3)
	assert.equal(calls, 3)
	assert.equal(results[0].match, true)
	assert.equal(results[0].reason, "Evaluated art1")
	const { prompt, qualifiedTopic } = scorer.buildAnalysisPrompt("NVDA", null, [
		{ id: "art1", title: "First Article", source: "Reuters", content: "AI breakthroughs announced." },
		{ id: "art2", title: "Second Article", source: "Bloomberg", content: "Oil prices steady." }
	], {
		topic: { id: "NVDA", match: "Match GPU and AI hardware", score: "Score GPU revenue", extract: { product: "Product name" } }
	})
	assert.equal(qualifiedTopic, "NVDA")
	assert.ok(prompt.includes("[ARTICLE 0]"))
	assert.ok(prompt.includes("First Article"))
	assert.ok(prompt.includes("[ARTICLE 1]"))
	assert.ok(prompt.includes("Match GPU and AI hardware"))
	assert.equal(evaluateFormula("min(a, max(b, -0.5))", { a: 0.8, b: 0.3 }), 0.3)
	assert.equal(evaluateFormula("avg(a, b) + abs(c)", { a: 0.2, b: 0.4, c: -0.1 }), 0.4)
})

test("Scorer.evaluateArticleAcrossTopics and Engine.routeArticles batch evaluation", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA Corp",
		match: "Match AI datacenter news",
		score: "Score revenue growth"
	})
	let multiTopicCalls = 0
	const mockProvider = {
		name: "MockBatchScorer",
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			multiTopicCalls++
			const map = new Map()
			for (const entry of topicEntries) {
				if (article.id === "irrelevant_art") {
					map.set(entry.qualifiedTopic, {
						match: false,
						confidence: 0.95,
						reason: "Irrelevant article",
						score_delta: 0.0
					})
				} else {
					map.set(entry.qualifiedTopic, {
						match: true,
						confidence: 0.95,
						reason: "AI datacenter expansion",
						score_delta: 0.1,
						entities: ["NVIDIA", "Blackwell"]
					})
				}
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider, null)
	const now = Date.now()
	const articles = [
		{ id: "art_1", title: "NVIDIA expands datacenter clusters", content: "New cluster announced", published_at: now - 3000 },
		{ id: "irrelevant_art", title: "Local park opens in Austin", content: "Green space updated", published_at: now - 2000 },
		{ id: "art_2", title: "Hyperscalers order more chips", content: "Capex increased", published_at: now - 1000 }
	]
	for (const art of articles) {
		db.articles.insert(art)
	}
	const topic = db.topics.get("NVDA", "")
	const results = []
	for (const art of articles) {
		const list = await scorer.evaluateArticleAcrossTopics(db, art, [topic])
		results.push(list[0])
	}
	assert.equal(multiTopicCalls, 3)
	assert.equal(results[0].match, true)
	assert.equal(results[0].state.score, 0.0997)
	assert.equal(results[1].match, false)
	assert.equal(results[1].state.score, 0.0997)
	assert.equal(results[2].match, true)
	assert.equal(results[2].state.score, 0.1699)
	const logs = db.logs.getRecentForTopic("NVDA", "", 10)
	assert.equal(logs.length, 2)
	db.close()
})

test("Multi-hop DAG cycle detection in validateAndQualifyDependencies and topicState.upsert rewind reset", function() {
	const db = createDb(":memory:")
	const admin = { id: "admin_1", capabilities: ["admin"] }
	db.topics.upsert({ id: "COMP_A", owner_id: "", name: "Comp A", dependencies: {} })
	db.topics.upsert({ id: "COMP_B", owner_id: "", name: "Comp B", dependencies: { COMP_A: 1.0 } })
	assert.throws(function() {
		validateAndQualifyDependencies({ COMP_B: 1.0 }, admin, db, { id: "COMP_A", owner_id: "" })
	}, /Cyclic dependency detected/)
	db.topicState.upsert({
		topic_id: "COMP_A",
		owner_id: "",
		score: 0.5,
		confidence: 0.8,
		score_at_last_synthesis: 0.45,
		score_at_last_shift: 0.40
	})
	assert.equal(db.topicState.get("COMP_A", "", { raw: true }).score_at_last_synthesis, 0.45)
	db.topicState.upsert({
		topic_id: "COMP_A",
		owner_id: "",
		score: 0.0,
		confidence: 0.0,
		score_at_last_synthesis: null,
		score_at_last_shift: null
	})
	const rewound = db.topicState.get("COMP_A", "", { raw: true })
	assert.equal(rewound.score_at_last_synthesis, null)
	assert.equal(rewound.score_at_last_shift, null)
	db.close()
})

test("Platform Theme Taxonomy (16 themes), VIX standalone separation, platform-only theme invariant, and Migration 026", async function() {
	const topics = loadTopicsFromDir()
	const expectedThemes = [
		"monetary_policy", "inflation", "economic_growth", "geopolitics", "energy", "technology",
		"cybersecurity", "finance", "regulation", "consumer", "supply_chain",
		"climate", "healthcare", "real_estate", "fine_art", "entertainment"
	]
	const loadedThemes = topics.filter(function(t) { return t.extends === "theme" && !t.is_template })
	assert.equal(loadedThemes.length, 16, "Must have exactly 16 built-in platform themes")
	assert.deepEqual(
		loadedThemes.map(function(t) { return t.id }).sort(),
		[...expectedThemes].sort()
	)
	for (const th of loadedThemes) {
		assert.equal(th.owner_id, "")
		assert.equal(th.is_public, 1)
		assert.equal(th.extends, "theme")
		assert.ok(typeof th.score === "string" && th.score.includes("+1.0") && th.score.includes("-1.0"))
		assert.ok(Array.isArray(th.sources) && th.sources.length >= 2, `Theme ${th.id} must declare explicit curated sources`)
		assert.ok(!th.sources.some(function(s) { return (typeof s === "string" ? s : s.url).includes("news.google.com") }), `Built-in theme ${th.id} must not poll headline-only Google News RSS`)
		assert.ok(Array.isArray(th.meta?.keywords) && th.meta.keywords.length >= 5 && th.meta.keywords.length <= 6)
	}
	const vixCheck = topics.find(function(t) { return t.id === "VIX" })
	assert.ok(!vixCheck.sources.some(function(s) { return (typeof s === "string" ? s : s.url).includes("news.google.com") }), "Built-in VIX topic must not poll headline-only Google News RSS")
	assert.equal(topics.find(function(t) { return t.id === "spx_direct" }), undefined, "spx_direct must be removed")
	assert.equal(topics.find(function(t) { return t.id === "vix" }), undefined, "lowercase vix theme must be removed")
	assert.equal(topics.find(function(t) { return t.id === "fed_rates" }), undefined, "fed_rates must be removed")
	assert.equal(topics.find(function(t) { return t.id === "oil_energy" }), undefined, "oil_energy must be removed")
	const vix = topics.find(function(t) { return t.id === "VIX" })
	assert.ok(vix, "VIX must exist as a standalone topic")
	assert.equal(vix.extends, null, "VIX must not extend theme or equity")
	assert.deepEqual(vix.meta.tickers, ["VIX"])
	const spx = topics.find(function(t) { return t.id === "SPX" })
	const totalAbsWeight = Object.values(spx.dependencies).reduce(function(acc, w) { return acc + Math.abs(w) }, 0)
	assert.equal(Math.round(totalAbsWeight * 100) / 100, 1.0, "SPX constituent weights must sum to 1.00")
	const db = createDb(":memory:")
	const user = db.users.findOrCreateByEmail("user@example.com", { capabilities: ["paid"] })
	db.topics.upsert({
		id: "USER_THEME",
		owner_id: user.id,
		name: "User Custom Theme",
		extends: "theme",
		meta: { keywords: ["custom"] },
		is_public: 1
	})
	assert.throws(function() {
		validateAndQualifyThemes(["VIX"], user, db, { id: "MY_TOPIC", owner_id: user.id })
	}, /Topic "VIX" is not a platform theme/)
	assert.throws(function() {
		validateAndQualifyThemes(["NVDA"], user, db, { id: "MY_TOPIC", owner_id: user.id })
	}, /Topic "NVDA" is not a platform theme/)
	assert.throws(function() {
		validateAndQualifyThemes(["theme"], user, db, { id: "MY_TOPIC", owner_id: user.id })
	}, /Topic "theme" is not a platform theme/)
	assert.throws(function() {
		validateAndQualifyThemes([`${user.id}/USER_THEME`], user, db, { id: "MY_TOPIC", owner_id: user.id })
	}, /is not a platform theme/)
	assert.throws(function() {
		validateAndQualifyThemes(["VIX"], user, null, { id: "MY_TOPIC", owner_id: user.id })
	}, /Topic "VIX" is not a platform theme/)
	assert.deepEqual(
		validateAndQualifyThemes(["monetary_policy", "energy"], user, db, { id: "MY_TOPIC", owner_id: user.id }),
		["monetary_policy", "energy"]
	)
	const idx = new SubscriptionIndex()
	const subTopic = {
		id: "BAD_SUB",
		owner_id: user.id,
		sources: ["sec"],
		themes: ["VIX", `${user.id}/USER_THEME`, "monetary_policy"]
	}
	idx.rebuild([
		db.topics.get("VIX", ""),
		db.topics.get("USER_THEME", user.id),
		db.topics.get("monetary_policy", ""),
		subTopic
	], db)
	assert.equal(idx.activeThemes.has("VIX"), false, "Non-theme topic VIX must never enter activeThemes")
	assert.equal(idx.activeThemes.has(`${user.id}/USER_THEME`), false, "User-owned theme topic must never enter activeThemes")
	assert.equal(idx.activeThemes.has("monetary_policy"), true, "Platform theme monetary_policy must enter activeThemes")
	// Verify Migration 026 when seedStandardTopics has already seeded monetary_policy, energy, VIX
	db.topics.upsert({ id: "fed_rates", owner_id: "", name: "Old Fed Rates", extends: "theme", meta: { keywords: ["fed"] } })
	db.topics.upsert({ id: "oil_energy", owner_id: "", name: "Old Oil Energy", extends: "theme", meta: { keywords: ["oil"] } })
	db.topics.upsert({ id: "vix", owner_id: "", name: "Old VIX", extends: "theme", meta: { keywords: ["vix"] } })
	db.topics.upsert({ id: "spx_direct", owner_id: "", name: "Old SPX Direct", extends: "theme", meta: { keywords: ["spx"] } })
	db.topicState.upsert({ topic_id: "fed_rates", owner_id: "", score: -0.45, confidence: 0.9, thesis: "Hawkish Fed thesis" })
	db.topicState.upsert({ topic_id: "oil_energy", owner_id: "", score: 0.35, confidence: 0.85, thesis: "Tight oil thesis" })
	db.topicState.upsert({ topic_id: "vix", owner_id: "", score: 0.60, confidence: 0.92, thesis: "Elevated volatility thesis" })
	db.topicState.upsert({ topic_id: "spx_direct", owner_id: "", score: 0.20, confidence: 0.8, thesis: "Old SPX direct thesis" })
	db.topicState.upsert({
		topic_id: "SPX",
		owner_id: "",
		score: -0.5,
		confidence: 0.8,
		thesis: "SPX composite thesis",
		factor_attribution: {
			spx_direct: { score: -0.8, contribution: -0.2 },
			fed_rates: { score: 0.9, contribution: -0.09 },
			oil_energy: { score: 0.5, contribution: -0.02 },
			vix: { score: 0.95, contribution: -0.05 },
			NVDA: { score: -0.5, contribution: -0.02 }
		}
	})
	db.logs.insert({
		event: "synthesized",
		topic_id: "SPX",
		owner_id: "",
		old_score: -0.5,
		new_score: -0.5,
		score_delta: 0,
		metadata_json: {
			thesis: "SPX composite thesis",
			factor_attribution: {
				spx_direct: { score: -0.8, contribution: -0.2 },
				fed_rates: { score: 0.9, contribution: -0.09 },
				oil_energy: { score: 0.5, contribution: -0.02 },
				vix: { score: 0.95, contribution: -0.05 },
				NVDA: { score: -0.5, contribution: -0.02 }
			}
		}
	})
	db.logs.insert({ event: "analyzed", article_id: "art_m26_1", topic_id: "fed_rates", owner_id: "", score_delta: -0.2 })
	db.logs.insert({ event: "analyzed", article_id: "art_m26_2", topic_id: "vix", owner_id: "", score_delta: 0.3 })
	db.logs.insert({ event: "analyzed", article_id: "art_m26_3", topic_id: "spx_direct", owner_id: "", score_delta: 0.1 })
	db.topics.upsert({
		id: "CUSTOM_COMP",
		owner_id: user.id,
		dependencies: { fed_rates: -0.5, oil_energy: 0.3, vix: -0.2, spx_direct: 0.5 },
		themes: ["fed_rates", "oil_energy", "vix", "spx_direct"]
	})
	db.topics.upsert({
		id: "NYC_RE_PROJECTS",
		owner_id: user.id,
		sources: ["https://newyorkyimby.com/feed"],
		match: "NYC construction filings"
	})
	const wl = db.watchlists.create({
		user_id: user.id,
		name: "Macro Watch",
		topics: ["fed_rates", { topic: "oil_energy" }, "vix", "VIX", "spx_direct"]
	})
	const { up: up026 } = await import("../db/migrations/026_platform_theme_taxonomy.js")
	await up026({ sqlite: db.sqlite })
	assert.equal(db.topics.get("fed_rates", ""), null)
	assert.equal(db.topics.get("oil_energy", ""), null)
	assert.equal(db.topics.get("vix", ""), null)
	assert.equal(db.topics.get("spx_direct", ""), null)
	assert.equal(db.topicState.get("monetary_policy", "", { raw: true }).score, -0.45)
	assert.equal(db.topicState.get("energy", "", { raw: true }).score, 0.35)
	assert.equal(db.topicState.get("VIX", "", { raw: true }).score, 0.60)
	assert.equal(db.topicState.get("spx_direct", "", { raw: true }), null)
	const spxStateRaw = db.topicState.get("SPX", "", { raw: true })
	assert.deepEqual(Object.keys(spxStateRaw.factor_attribution).sort(), ["NVDA", "VIX", "energy", "monetary_policy"].sort())
	const spxSynthLog = db.logs.getLatestSynthesized("SPX", "")
	assert.deepEqual(Object.keys(spxSynthLog.metadata_json.factor_attribution).sort(), ["NVDA", "VIX", "energy", "monetary_policy"].sort())
	assert.equal(db.logs.list({ topicId: "monetary_policy", ownerId: "", event: "analyzed" }).length, 1)
	assert.equal(db.logs.list({ topicId: "VIX", ownerId: "", event: "analyzed" }).length, 1)
	assert.equal(db.logs.list({ topicId: "spx_direct", ownerId: "", event: "analyzed" }).length, 0)
	const migratedComp = db.topics.get("CUSTOM_COMP", user.id)
	assert.deepEqual(migratedComp.dependencies, { monetary_policy: -0.5, energy: 0.3, VIX: -0.2 })
	assert.deepEqual(migratedComp.themes, ["monetary_policy", "energy"])
	const untouchedUserTopic = db.topics.get("NYC_RE_PROJECTS", user.id)
	assert.equal(untouchedUserTopic.themes, null, "User custom topics without legacy themes must remain untouched")
	const migratedWl = db.watchlists.get(wl.id)
	assert.deepEqual(migratedWl.topics, ["monetary_policy", { topic: "energy" }, "VIX"])
	db.close()
})

test("applyConfidenceUpdate reinforces same-sign authority, erodes on contradiction, and decays stale conviction", async function() {
	assert.equal(applyConfidenceUpdate(0.0, 0.0, -0.80, 0.95), 0.95)
	assert.equal(applyConfidenceUpdate(-0.92, 0.81, -0.02, 0.22), 0.81, "Same-sign low-conviction commentary must not dilute existing high conviction")
	assert.equal(applyConfidenceUpdate(-0.50, 0.45, -0.30, 0.85), 0.85, "Confirming higher-authority same-sign catalyst lifts conviction")
	assert.equal(applyConfidenceUpdate(-0.76, 0.95, 0.02, 0.35), 0.9433, "Minor opposing signal only slightly erodes conviction")
	assert.equal(applyConfidenceUpdate(-0.76, 0.95, 0.50, 0.85), 0.5447, "Substantial opposing shift erodes conviction proportionally in latent space")
	assert.equal(applyConfidenceUpdate(-0.76, 0.95, scoreToLatent(0.76), 0.85), 0.0, "Exact latent cancellation to 0.0 score resets directional conviction to 0.0")
	assert.equal(applyConfidenceUpdate(-0.95, 0.90, 1.00, 0.80), Math.round((0.90 * (1 - (1.00 / Math.abs(scoreToLatent(-0.95))) * 0.80)) * 10000) / 10000, "Opposing +1.00 delta at -0.95 (z=-1.83 -> -0.83) erodes conviction without falsely triggering zero-crossing")
	assert.equal(applyConfidenceUpdate(-0.20, 0.90, 0.60, 0.80), 0.5297, "Zero-crossing reversal scales new conviction by post-crossing latent residual")
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "CONF_TEST",
		owner_id: "",
		match: "Match news",
		score: "Score news"
	})
	const responses = [
		{ match: true, confidence: 0.81, score_delta: -0.80, summary: "Major SEC 8-K shock" },
		{ match: true, confidence: 0.22, score_delta: -0.02, summary: "Pundit recap commentary" },
		{ match: true, confidence: 0.35, score_delta: 0.02, summary: "Minor borderline commentary" }
	]
	let idx = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function(_art, entries) {
			const map = new Map()
			const r = responses[idx++]
			for (const e of entries) map.set(e.qualifiedTopic, r)
			return map
		}
	}
	const scorer = new Scorer(mockProvider)
	const now = Date.now()
	const art1 = { id: "c_art_1", title: "Major 8-K", content: "CEO resigns", published_at: now - 2000 }
	const art2 = { id: "c_art_2", title: "Pundit recap", content: "Recap commentary", published_at: now - 1000 }
	const art3 = { id: "c_art_3", title: "Minor note", content: "Analyst note", published_at: now }
	db.articles.insert(art1)
	db.articles.insert(art2)
	db.articles.insert(art3)
	await scorer.evaluateArticle(db, "CONF_TEST", art1)
	assert.equal(db.topicState.get("CONF_TEST", "", { raw: true }).confidence, 0.81)
	await scorer.evaluateArticle(db, "CONF_TEST", art2)
	assert.equal(db.topicState.get("CONF_TEST", "", { raw: true }).confidence, 0.81, "Same-sign pundit recap must not dilute 0.81 conviction")
	await scorer.evaluateArticle(db, "CONF_TEST", art3)
	const stateAfterMinor = db.topicState.get("CONF_TEST", "", { raw: true })
	assert.ok(stateAfterMinor.confidence > 0.79, "Minor +0.02 opposing delta with 0.35 confidence must not tank -0.82 topic conviction")
	const decayedAfter14d = db.topicState.get("CONF_TEST", "", { now: now + MAX_HALF_LIFE_MS })
	assert.equal(decayedAfter14d.confidence, Math.round(stateAfterMinor.confidence * 0.5 * 10000) / 10000, "Stale topic confidence must decay over MAX_HALF_LIFE_MS")
	const logs = db.logs.list({ topicId: "CONF_TEST", event: "analyzed", isAdmin: true })
	const minorLog = logs.find(function(l) { return l.article_id === "c_art_3" })
	assert.equal(minorLog.confidence, 0.35, "Per-article log must still preserve the individual article confidence")
	db.close()
})

test("applyLeafShift attenuates out-of-order late arrivals and preserves exact Scorer === Engine.recompute() parity", async function() {
	const { Engine } = await import("../index.js")
	const { mapJevScoreToDelta } = await import("../scorers/jev.js")
	const hl = 24 * 3600000
	const tAnchor = 1795000000000
	const step1hl = applyLeafShift({
		oldScore: 0.60,
		oldConfidence: 0.85,
		lastUpdatedMs: tAnchor,
		hasPriorState: true,
		rawDelta: 0.20,
		articleConfidence: 0.80,
		eventTimeMs: tAnchor - hl,
		resolveHalfLifeMs: function() { return hl }
	})
	assert.equal(step1hl.anchorMs, tAnchor)
	assert.equal(step1hl.ageFactor, 0.5)
	assert.equal(step1hl.effectiveDelta, 0.10, "1 half-life late arrival must halve effectiveDelta")
	assert.equal(step1hl.newScore, applyScoreDelta(0.60, 0.10))
	const step3hl = applyLeafShift({
		oldScore: 0.60,
		oldConfidence: 0.85,
		lastUpdatedMs: tAnchor,
		hasPriorState: true,
		rawDelta: 0.20,
		articleConfidence: 0.80,
		eventTimeMs: tAnchor - 3 * hl,
		resolveHalfLifeMs: function() { return hl }
	})
	assert.equal(step3hl.ageFactor, 0.125)
	assert.equal(step3hl.effectiveDelta, 0.025, "3 half-lives late arrival must attenuate effectiveDelta to 1/8th")
	const rawScores = {
		live_fresh: 3.40,
		late_18h: 3.25,
		live_followup: 2.85
	}
	const mockProvider = {
		evaluateArticleMultiTopic: async function(art, entries) {
			const rs = rawScores[art.id]
			const d = mapJevScoreToDelta(rs)
			const out = new Map()
			for (const e of entries) {
				out.set(e.qualifiedTopic, {
					match: true,
					score_delta: d,
					confidence: 0.82,
					metadata_json: {
						jev: {
							noul: 0.90,
							raw_score: rs,
							score: { score: rs, confidence: 0.82 }
						}
					}
				})
			}
			return out
		}
	}
	const engine = new Engine({
		dbPath: ":memory:",
		scorer: new Scorer(mockProvider, null),
		engineConfig: { lazy_synthesis: true }
	})
	engine.db.topics.seedStandardTopics()
	const now = Date.now()
	const seq = [
		{ id: "live_fresh", title: "Fresh Fed hawkish speech", content: "Rates higher", published_at: now - 30 * 60000 },
		{ id: "late_18h", title: "Stale 18h recap arriving late", content: "Prior day recap", published_at: now - 18 * 3600000 },
		{ id: "live_followup", title: "Fresh follow-up print", content: "Yields climb", published_at: now - 5 * 60000 }
	]
	for (const art of seq) {
		engine.db.articles.insert(art)
		await engine.scorer.evaluateArticle(engine.db, "monetary_policy", art)
	}
	const liveState = engine.db.topicState.get("monetary_policy", "", { raw: true })
	const liveLogs = engine.db.logs.list({ topicId: "monetary_policy", event: "analyzed", isAdmin: true })
	const lateLog = liveLogs.find(function(l) { return l.article_id === "late_18h" })
	assert.ok(lateLog.metadata_json.age_factor < 1.0, "Late out-of-order log must record age_factor < 1.0")
	assert.ok(lateLog.score_delta < mapJevScoreToDelta(rawScores.late_18h), "Late out-of-order applied score_delta must be attenuated")
	engine.db.sqlite.prepare("UPDATE logs SET score_delta = 0.99, new_score = 0.99 WHERE topic_id = 'monetary_policy'").run()
	engine.db.topicState.upsert({ topic_id: "monetary_policy", owner_id: "", score: 0.99, confidence: 0.5, updated_at: now })
	await engine.recompute({ topics: ["monetary_policy"], synthesize: false })
	const recomputedState = engine.db.topicState.get("monetary_policy", "", { raw: true })
	assert.equal(recomputedState.score, liveState.score, "Engine.recompute() must match live Scorer score to 4 decimal places on out-of-order arrivals")
	assert.equal(recomputedState.confidence, liveState.confidence, "Engine.recompute() must match live Scorer confidence to 4 decimal places")
	const recomputedLateLog = engine.db.logs.list({ topicId: "monetary_policy", event: "analyzed", isAdmin: true }).find(function(l) { return l.article_id === "late_18h" })
	assert.equal(recomputedLateLog.score_delta, lateLog.score_delta)
	assert.equal(recomputedLateLog.metadata_json.age_factor, lateLog.metadata_json.age_factor)
	engine.stop()
})

test("Live routeArticles attenuates late-arriving articles against commitNow even on quiet/cold topics without double-decay or breaking backfill order invariance", async function() {
	const { Engine } = await import("../index.js")
	const { mapJevScoreToDelta } = await import("../scorers/jev.js")
	const rawScore = 3.40
	const rawDelta = mapJevScoreToDelta(rawScore)
	const mockProvider = {
		evaluateArticleMultiTopic: async function(_art, entries) {
			const out = new Map()
			for (const e of entries) {
				out.set(e.qualifiedTopic, {
					match: true,
					score_delta: rawDelta,
					confidence: 0.85,
					metadata_json: {
						jev: { noul: 0.92, raw_score: rawScore, score: { score: rawScore, confidence: 0.85 } }
					}
				})
			}
			return out
		}
	}
	const engine = new Engine({
		dbPath: ":memory:",
		scorer: new Scorer(mockProvider, null),
		engineConfig: { lazy_synthesis: true }
	})
	engine.db.topics.seedStandardTopics()
	engine.addWatchedTopic("monetary_policy")
	engine.addWatchedTopic("inflation")
	const now = Date.now()
	const yesterday1425 = Math.round(now - 11.6 * 3600000)
	const yesterday1441 = Math.round(now - 11.3 * 3600000)
	const priorShiftArt = {
		id: "mp_prior_shift",
		title: "Yesterday 14:25 Fed statement",
		content: "FOMC statement",
		published_at: yesterday1425
	}
	engine.db.articles.insert(priorShiftArt)
	await engine.scorer.evaluateArticle(engine.db, "monetary_policy", priorShiftArt)
	const preHalfLife = engine.db.topicState.resolveHalfLifeMs(engine.db.topics.get("monetary_policy", ""), now)
	await engine.ingestArticles([
		{
			id: "live_late_quiet",
			title: "11.3h-old speech ingested after quiet topic window",
			content: "Hawkish remarks from yesterday afternoon",
			source: "RSS (WSJ)",
			source_instance: "https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness",
			source_template: "https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness",
			published_at: yesterday1441
		}
	])
	const mpLogs = engine.db.logs.list({ topicId: "monetary_policy", event: "analyzed", isAdmin: true })
	const quietLateLog = mpLogs.find(function(l) { return l.article_id === "live_late_quiet" })
	const mpRaw = engine.db.topicState.get("monetary_policy", "", { raw: true })
	const expectedAgeFactor = Math.round(Math.pow(0.5, (mpRaw.updated_at - yesterday1441) / preHalfLife) * 10000) / 10000
	assert.ok(quietLateLog.metadata_json.age_factor < 1.0, "11.3h-old live arrival on quiet topic must attenuate age_factor < 1.0 against commitNow")
	assert.equal(quietLateLog.metadata_json.age_factor, expectedAgeFactor, "age_factor must equal 0.5^((commitNow - published_at) / halfLifeMs)")
	const mpLive = engine.db.topicState.get("monetary_policy", "", { now: mpRaw.updated_at })
	const mpHistAtNow = engine.db.topicState.getStateAt("monetary_policy", "", mpRaw.updated_at)
	assert.equal(mpLive.score, mpRaw.score, "Live commit-anchored shift must not decay a second time on immediate read")
	assert.equal(mpHistAtNow.score, mpRaw.score, "getStateAt at commitNow must match live score without double-decaying")
	const infLogs = engine.db.logs.list({ topicId: "inflation", event: "analyzed", isAdmin: true })
	assert.ok(infLogs[0].metadata_json.age_factor < 1.0, "Cold topic receiving 11.3h-old live article must also attenuate age_factor < 1.0")
	const infBeforeRecompute = engine.db.topicState.get("inflation", "", { raw: true })
	engine.db.sqlite.prepare("UPDATE logs SET score_delta = 0.99, new_score = 0.99 WHERE article_id = 'live_late_quiet'").run()
	await engine.recompute({ topics: ["monetary_policy", "inflation"], synthesize: false })
	assert.equal(engine.db.topicState.get("monetary_policy", "", { raw: true }).score, mpRaw.score, "Engine.recompute() must preserve exact parity on commitNow-anchored quiet topic")
	assert.equal(engine.db.topicState.get("inflation", "", { raw: true }).score, infBeforeRecompute.score, "Engine.recompute() must preserve exact parity on commitNow-anchored cold topic")
	engine.db.topics.upsert({ id: "BF_ORDER_A", owner_id: "", name: "BF A", sources: ["https://example.com/bf.xml"], match: "m", score: "s" })
	engine.db.topics.upsert({ id: "BF_ORDER_B", owner_id: "", name: "BF B", sources: ["https://example.com/bf.xml"], match: "m", score: "s" })
	const bfOld = { id: "bf_old", title: "2d ago catalyst", content: "Old", source_instance: "https://example.com/bf.xml", source_template: "https://example.com/bf.xml", published_at: now - 2 * 86400000 }
	const bfMid = { id: "bf_mid", title: "1d ago catalyst", content: "Mid", source_instance: "https://example.com/bf.xml", source_template: "https://example.com/bf.xml", published_at: now - 86400000 }
	engine.db.articles.insert({ ...bfOld, id: "bf_a_1" })
	engine.db.articles.insert({ ...bfMid, id: "bf_a_2" })
	await engine.backfillTopic("BF_ORDER_A", { fetchFeeds: false, duration: "3d" })
	engine.db.articles.insert({ ...bfMid, id: "bf_b_2" })
	engine.db.articles.insert({ ...bfOld, id: "bf_b_1" })
	await engine.backfillTopic("BF_ORDER_B", { fetchFeeds: false, duration: "3d" })
	const stateA = engine.db.topicState.get("BF_ORDER_A", "", { raw: true })
	const stateB = engine.db.topicState.get("BF_ORDER_B", "", { raw: true })
	assert.equal(stateA.score, stateB.score, "Backfill chronological replay must remain order-invariant")
	assert.equal(stateA.updated_at, bfMid.published_at, "Backfill must continue anchoring updated_at to historical published_at")
	engine.db.topics.upsert({ id: "SUB60_LAG", owner_id: "", name: "Sub 60s Lag", sources: ["https://example.com/sub60.xml"], match: "m", score: "s" })
	engine.addWatchedTopic("SUB60_LAG")
	await engine.ingestArticles([{
		id: "sub60_art",
		title: "30s publisher lag catalyst",
		content: "Fast wire",
		source_instance: "https://example.com/sub60.xml",
		source_template: "https://example.com/sub60.xml",
		published_at: Date.now() - 30000
	}])
	const sub60RawBefore = engine.db.topicState.get("SUB60_LAG", "", { raw: true })
	await engine.recompute({ topics: ["SUB60_LAG"], synthesize: false })
	const sub60RawAfter = engine.db.topicState.get("SUB60_LAG", "", { raw: true })
	assert.equal(sub60RawAfter.updated_at, sub60RawBefore.updated_at, "Sub-60s live shift updated_at must preserve exact Scorer === Engine.recompute() parity")
	assert.equal(sub60RawAfter.score, sub60RawBefore.score)
	engine.db.topics.upsert({ id: "INTERLEAVE_TEST", owner_id: "", name: "Interleaved Anchor Test", sources: ["https://example.com/inter.xml"], match: "m", score: "s" })
	engine.addWatchedTopic("INTERLEAVE_TEST")
	const baseNow = Date.now()
	await engine.ingestArticles([{
		id: "inter_live_1",
		title: "2h-old live arrival",
		content: "Stale live catalyst",
		source_instance: "https://example.com/inter.xml",
		source_template: "https://example.com/inter.xml",
		published_at: baseNow - 2 * 3600000
	}])
	const afterLive1 = engine.db.topicState.get("INTERLEAVE_TEST", "", { raw: true })
	assert.ok(afterLive1.score > 0)
	engine.db.articles.insert({
		id: "inter_bf_2",
		title: "1h-old backfilled arrival",
		content: "Backfilled mid catalyst",
		source_instance: "https://example.com/inter.xml",
		source_template: "https://example.com/inter.xml",
		published_at: baseNow - 3600000
	})
	await engine.backfillTopic("INTERLEAVE_TEST", { fetchFeeds: false, duration: "90m" })
	const afterBf = engine.db.topicState.get("INTERLEAVE_TEST", "", { raw: true })
	assert.ok(afterBf.score > afterLive1.score, "backfillTopic after a live commit-anchored shift must preserve the earlier live shift rather than zeroing baseline")
	const checkTime = Date.now() + 1000
	const liveCheck = engine.db.topicState.get("INTERLEAVE_TEST", "", { now: checkTime })
	const stateAtCheck = engine.db.topicState.getStateAt("INTERLEAVE_TEST", "", checkTime)
	const statesAtCheck = engine.db.topicState.getStatesAt(checkTime).get("INTERLEAVE_TEST")
	assert.equal(stateAtCheck.score, liveCheck.score, "getStateAt must select cumulative post-live shift rather than reverting to earlier anchor_at shift")
	assert.equal(statesAtCheck.score, liveCheck.score, "getStatesAt must match topicState.get() on interleaved live + backfill shifts")
	await engine.recompute({ topics: ["INTERLEAVE_TEST"], synthesize: false })
	const afterRecompute = engine.db.topicState.get("INTERLEAVE_TEST", "", { raw: true })
	assert.equal(afterRecompute.score, afterBf.score, "Engine.recompute() must match backfillTopic on interleaved live + backfill shifts")
	assert.equal(afterRecompute.updated_at, afterBf.updated_at)
	engine.stop()
})

test("Equity mover-explainer rubric, systemic-scale sector theme weighting, and ANT public equity configuration", async function() {
	const { resolveTopicSources, interpolateTopicTemplate } = await import("../sources/index.js")
	const topics = loadTopicsFromDir()
	const equityTpl = topics.find(function(t) { return t.id === "equity" && t.is_template })
	assert.ok(equityTpl.match.includes("Stocks Rise/Fall X% as"), "Equity template match must filter stock-mover explainers")
	assert.ok(equityTpl.match.includes("premarket tape recaps"), "Equity template match must retain premarket tape recap filter")
	assert.ok(equityTpl.score.includes("Bucket 2 / 0.0"), "Equity template score rubric must anchor pre-existing S-1/IPO/earnings mover recaps to Bucket 2 / 0.0")
	assert.ok(equityTpl.score.includes("investigative short/forensic reports"), "Equity template score rubric must weight investigative short reports")
	assert.ok(equityTpl.score.includes("CEO appointments/reinstatements or sudden departures/resignations"), "Equity template score rubric must explicitly score executive/board leadership actions")
	const spxSectorThemes = ["technology", "finance", "consumer", "healthcare", "real_estate", "energy", "supply_chain", "geopolitics", "regulation"]
	for (const themeId of spxSectorThemes) {
		const theme = topics.find(function(t) { return t.id === themeId })
		assert.ok(theme, `Missing SPX theme ${themeId}`)
		assert.ok(theme.score.includes("0.0"), `SPX theme ${themeId} must include explicit 0.0 systemic-scale weighting`)
	}
	const themeTpl = topics.find(function(t) { return t.id === "theme" && t.is_template })
	assert.ok(themeTpl.match.includes("isolated single-entity recaps lacking broader thematic or domain-wide scope"), "Theme template match must filter isolated single-entity recaps in a domain-agnostic way")
	for (const financeJargon of ["stock", "FX", "earnings", "market-structure", "valuation"]) {
		assert.ok(!themeTpl.match.toLowerCase().includes(financeJargon.toLowerCase()), `Base theme.json match must stay domain-agnostic without "${financeJargon}"`)
	}
	const wmtThemes = ["consumer", "economic_growth", "inflation", "supply_chain"]
	for (const thId of wmtThemes) {
		const th = topics.find(function(t) { return t.id === thId })
		assert.ok(th.score.includes("Bucket 2 / 0.0"), `WMT co-evaluated theme ${thId} must anchor isolated single-company recaps to Bucket 2 / 0.0`)
	}
	const consumer = topics.find(function(t) { return t.id === "consumer" })
	assert.ok(consumer.match.includes("isolated single-retailer stock-mover or earnings recaps"), "consumer theme match must explicitly filter isolated single-retailer mover/earnings recaps")
	assert.ok(consumer.score.includes("single-company earnings") && consumer.score.includes("Bucket 2 / 0.0"), "consumer theme must damp single-retailer earnings syndication via Bucket 2 / 0.0 systemic scale")
	const ant = topics.find(function(t) { return t.id === "ANT" })
	assert.ok(ant, "ANT (Anthropic, PBC) must exist in standard equities")
	assert.equal(ant.extends, "equity")
	assert.deepEqual(ant.meta.tickers, ["ANT"])
	assert.ok(ant.themes.includes("technology"))
	const effectiveAnt = resolveEffectiveTopic(ant)
	assert.ok(effectiveAnt.match.includes("capital offerings/buybacks"), "equity template match must cover capital offerings/buybacks")
	const antSources = resolveTopicSources(effectiveAnt).flatMap(function(u) { return interpolateTopicTemplate(u, effectiveAnt) })
	assert.ok(antSources.some(function(u) { return u.includes("CIKANT.json") }), "ANT must expand SEC submissions URL")
	assert.ok(antSources.some(function(u) { return u.includes("s=ANT&region=US") }), "ANT must expand Yahoo Finance ticker RSS URL")
	const vix = topics.find(function(t) { return t.id === "VIX" })
	assert.ok(vix)
	assert.equal(vix.meta.keywords, undefined, "VIX must not carry inert unused meta.keywords")
	assert.ok(vix.match.includes("Week of...") && vix.match.includes("stale recaps rehashing prior-session"), "VIX match must reject periodic weekly digests and stale prior-session recaps")
	assert.ok(vix.score.includes("active VIX/volatility direction overrides background regime caveats"), "VIX score must prioritize active VIX direction over background regime caveats")
	const vixSources = resolveTopicSources(vix)
	assert.ok(vixSources.some(function(u) { return u.includes("cboe.com/insights/rss") }), "VIX must include Cboe Insights RSS feed")
	assert.ok(vixSources.some(function(u) { return u.includes("spotgamma.substack.com/feed") }), "VIX must include SpotGamma Substack RSS feed")
	assert.equal(vixSources.some(function(u) { return u.includes("spotgamma.com/feed") }), false, "VIX must not poll login-gated SpotGamma blog RSS feed")
	const mp = topics.find(function(t) { return t.id === "monetary_policy" })
	assert.ok(mp.match && mp.match.includes("market-implied policy rate expectations"), "monetary_policy match must cover market-implied rate expectations")
	assert.ok(mp.match.includes("primary subject is non-monetary") && mp.score.includes("primary subject is non-monetary"), "monetary_policy match and score must exclude/neutralize non-monetary central bank speeches")
	assert.equal(resolveTopicSources(mp).some(function(u) { return u.includes("%5EGSPC") }), false, "monetary_policy must not poll equity index ticker feeds")
	const inf = topics.find(function(t) { return t.id === "inflation" })
	assert.ok(inf.score.includes("modest/in-line readings") && inf.score.includes("Bucket 2 / 0.0"), "inflation score rubric must anchor modest/in-line prints to neutral Bucket 2 / 0.0")
	assert.ok(equityTpl.match.includes("primary direct subject"), "equity template match must require company or consolidated subsidiaries to be a primary direct subject")
	assert.ok(themeTpl.match.includes("human-interest or courtroom anecdotes"), "theme template match must reject anecdotes and minor commercial PRs")
	for (const thId of ["technology", "finance", "real_estate", "healthcare", "climate"]) {
		const th = topics.find(function(t) { return t.id === thId })
		assert.ok(typeof th.match === "string" && th.match.length > 40, `Theme ${thId} must define focused Stage-1 match criteria`)
	}
	assert.ok(topics.find(function(t) { return t.id === "JNJ" }).description.includes("Janssen"), "JNJ description must include Janssen subsidiary")
	assert.ok(topics.find(function(t) { return t.id === "AMZN" }).description.includes("Zoox"), "AMZN description must include Zoox subsidiary")
	assert.ok(topics.find(function(t) { return t.id === "BRK_B" }).description.includes("Pilot Travel Centers"), "BRK_B description must include Pilot Travel Centers")
})

test("Domain-agnosticism mandate: AGENTS.md, ARCHITECTURE.md, OpenAPI/MCP instructions, global prompts, JEV guidance, and base theme.json stay free of financial jargon", async function() {
	const { readFileSync, existsSync } = await import("node:fs")
	const { dirname, join } = await import("node:path")
	const { fileURLToPath } = await import("node:url")
	const { JEV_MATCH_GUIDANCE, JEV_CREDIBILITY_GUIDANCE, JEV_SCORE_CRITERIA, JevScorer } = await import("../scorers/jev.js")
	const { STANDARD_TOPICS } = await import("../topic.js")
	const { BaseScorer } = await import("../scorers/base.js")
	const { Synthesizer } = await import("../synthesizer.js")
	const { buildMcpInstructions, getToolDefinitions } = await import("../mcp.js")
	const { getApiSpec } = await import("../api/router.js")
	const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
	const agentsPath = join(repoRoot, "AGENTS.md")
	const archPath = join(repoRoot, "ARCHITECTURE.md")
	const readmePath = join(repoRoot, "README.md")
	const themeTplPath = join(repoRoot, "config.d", "topics", "templates", "theme.json")
	assert.equal(existsSync(agentsPath), true, "AGENTS.md must exist at workspace root")
	const agentsMd = readFileSync(agentsPath, "utf8")
	const archMd = readFileSync(archPath, "utf8")
	const readmeMd = readFileSync(readmePath, "utf8")
	const mcpInstructions = buildMcpInstructions("Topical")
	const mcpToolDefs = JSON.stringify(getToolDefinitions())
	const openApiJson = JSON.stringify(getApiSpec({ appName: "Topical" }))
	assert.ok(agentsMd.includes("general-purpose, domain-agnostic intelligence engine"), "AGENTS.md must state the domain-agnostic intelligence engine mandate")
	assert.ok(mcpInstructions.includes("general-purpose, domain-agnostic intelligence engine"), "MCP instructions must state the domain-agnostic intelligence engine mandate")
	assert.ok(!mcpInstructions.includes("primary,"), "MCP instructions must not document removed source 'primary' flag")
	assert.ok(!archMd.includes("\"primary\": true"), "ARCHITECTURE.md must not document removed source 'primary' flag")
	assert.ok(!archMd.includes("`primary: true`"), "ARCHITECTURE.md must not document removed source 'primary' flag")
	assert.ok(!openApiJson.includes("top bears"), "OpenAPI schema descriptions must remain domain-neutral without trading jargon like 'top bears'")
	assert.ok(!openApiJson.includes("sentiment shifts"), "OpenAPI schema descriptions must use domain-neutral 'score shifts' rather than 'sentiment shifts'")
	assert.ok(!openApiJson.includes("market-muxer") && !mcpInstructions.includes("market-muxer"), "OpenAPI and MCP session token examples must stay domain-neutral")
	assert.ok(mcpToolDefs.includes("fine_art"), "MCP http_api tool description should illustrate non-financial topic examples")
	for (const requiredRef of ["index.js", "topic.js", "scorer.js", "scorers/*", "composite.js", "synthesizer.js", "resolver.js", "dedup.js", "dag.js", "mcp.js", "api/*", "sources/*", "config.d/prompts/*", "config.d/topics/templates/theme.json", "equity.json", "sec.js", "vix.json", "finance.json"]) {
		assert.ok(agentsMd.includes(requiredRef), `AGENTS.md must explicitly reference "${requiredRef}"`)
		assert.ok(archMd.includes(requiredRef), `ARCHITECTURE.md must explicitly reference "${requiredRef}"`)
	}
	assert.ok(archMd.includes("Domain-Agnostic Core & Strict Domain Isolation"), "ARCHITECTURE.md must include Domain-Agnostic Core pillar")
	assert.ok(readmeMd.includes("general-purpose, domain-agnostic intelligence engine"), "README.md must state domain-agnostic scope")
	assert.ok(readmeMd.includes("AGENTS.md"), "README.md must link to AGENTS.md")
	const forbiddenFinanceTerms = [
		"stock",
		"equity",
		"equities",
		"ticker",
		"bullish",
		"bearish",
		"earnings",
		"valuation",
		"investor",
		"dividend",
		"share-price",
		"share price",
		"market-structure",
		"dealer gamma",
		"vix",
		"spx",
		"s&p",
		"sec filing",
		"10-k",
		"8-k",
		"ipo",
		"fx",
		"yield curve",
		"basis points",
		"short squeeze",
		"sentiment score",
		"sentiment shift",
		"sentiment trajectory"
	]
	let capturedJevQuestions = null
	const jevProbe = new JevScorer("test-key", "jev-latest", {
		fetch: async function (_url, opts) {
			capturedJevQuestions = JSON.parse(opts.body).questions
			return { ok: true, json: async function () { return { answers: { t_0_match: { noul: 0.9 }, t_0_score: { score: 2.5, confidence: 0.8 } } } } }
		}
	})
	const fineArtTopic = STANDARD_TOPICS.find(function (t) { return t.id === "fine_art" })
	assert.ok(fineArtTopic, "fine_art theme must exist in STANDARD_TOPICS")
	await jevProbe.evaluateArticleMultiTopic(
		{ id: "art_probe", title: "Museum Exhibition Opens", content: "Major retrospective opens at the museum.", source: "ARTnews", published_at: Date.now() },
		[{ topicRef: "fine_art", topic: fineArtTopic }]
	)
	const baseProbe = new BaseScorer("Probe")
	const builtStage2 = baseProbe.buildAnalysisPrompt("fine_art", null, {
		id: "art_probe",
		title: "Museum Exhibition Opens",
		content: "Major retrospective opens at the museum.",
		source: "ARTnews",
		published_at: Date.now()
	}, { topic: fineArtTopic })
	let capturedLeafSynthPrompt = ""
	let capturedCompSynthPrompt = ""
	const synthProbe = new Synthesizer({ provider: "mock" })
	synthProbe._executeInference = async function (prompt) {
		if (prompt.includes("COMPOSITE topic")) capturedCompSynthPrompt = prompt
		else capturedLeafSynthPrompt = prompt
		return { thesis: "Synthesized.", top_drivers: ["Driver A"] }
	}
	await synthProbe.synthesizeLeafTopic(fineArtTopic, { score: 0.25, confidence: 0.8 }, [])
	await synthProbe.synthesizeComposite(
		{ id: "CULTURAL_INDEX", owner_id: "", name: "Cultural Index", dependencies: { fine_art: 1.0 } },
		{ score: 0.25, confidence: 0.8, factor_attribution: { fine_art: { score: 0.25, confidence: 0.8, norm_weight: 1.0, contribution: 0.25, evaluated: true } } },
		new Map([["fine_art", 0.1]])
	)
	const domainNeutralSurfaces = {
		"scorers/jev.js JEV_MATCH_GUIDANCE": JEV_MATCH_GUIDANCE,
		"scorers/jev.js JEV_CREDIBILITY_GUIDANCE": JEV_CREDIBILITY_GUIDANCE,
		"scorers/jev.js JEV_SCORE_CRITERIA": JEV_SCORE_CRITERIA.join(" "),
		"config.d/prompts/scorer.md": loadPromptTemplate("scorer"),
		"config.d/prompts/leaf_synthesizer.md": loadPromptTemplate("leaf_synthesizer"),
		"config.d/prompts/synthesizer.md": loadPromptTemplate("synthesizer"),
		"config.d/topics/templates/theme.json": readFileSync(themeTplPath, "utf8"),
		"JevScorer assembled fine_art questions": JSON.stringify(capturedJevQuestions),
		"BaseScorer assembled fine_art Stage-2 prompt": builtStage2.prompt,
		"Synthesizer assembled fine_art leaf prompt": capturedLeafSynthPrompt,
		"Synthesizer assembled composite prompt": capturedCompSynthPrompt
	}
	for (const [surfaceName, content] of Object.entries(domainNeutralSurfaces)) {
		assert.ok(content && content.length > 0, `Missing content for ${surfaceName}`)
		for (const term of forbiddenFinanceTerms) {
			const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
			const pattern = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i")
			assert.equal(pattern.test(content), false, `${surfaceName} must remain strictly domain-agnostic without financial/sentiment term "${term}"`)
		}
	}
})
