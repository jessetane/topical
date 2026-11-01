import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { Store } from "../store.js"
import { DAGResolver } from "../dag.js"
import { calculateTier1Rollup, calculateNetImpact } from "../composite.js"
import { parseTopicId, toQualifiedTopicId, formatTopicDisplay, formatTopic, loadTopicsFromDir, validateTopicDefinition, DEFAULT_OWNER } from "../topic.js"
import { resolveEffectiveTopic, getTopicTemplateContext, interpolateTopicTemplate, extractTopicTickers, validateAndQualifyDependencies, validateAndQualifyThemes, SubscriptionIndex } from "../resolver.js"
import { loadEngineConfig, loadPromptTemplate, loadSourceConfig } from "../config.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"
import { Synthesizer, createDefaultSynthesizer } from "../synthesizer.js"
import { BaseScorer } from "../scorers/base.js"
import { JevScorer } from "../scorers/jev.js"
import { GeminiScorer } from "../scorers/gemini.js"
import { createDb } from "../db/index.js"
import { list, getState } from "../api/topics.js"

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

test("Topic validation: validateTopicDefinition enforces ID, extends, composite mutual exclusion, and stage structure", function() {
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
			id: "INVALID_COMPOSITE",
			dependencies: { "NVDA": 1.0 },
			meta: { tickers: ["NVDA"] }
		})
	}, /Composite topics cannot declare direct tickers/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "BAD_STAGE",
			sources: ["sec"],
			routing: "not an object"
		})
	}, /routing' stage must be an object/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "BAD_MATCH",
			sources: ["sec"],
			routing: { match: 12345 }
		})
	}, /routing.match' must be a string/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "BAD_DELTA",
			sources: ["sec"],
			analysis: { score_delta: 12345 }
		})
	}, /analysis.score_delta' must be a string/)

	assert.throws(function() {
		validateTopicDefinition({
			id: "BAD_SYNTH_UNSCORED",
			sources: ["sec"],
			analysis: { extract: { name: "string" } },
			synthesis: { prompt: "Synthesize findings" }
		})
	}, /Cannot configure synthesis on an unscored topic/)

	assert.ok(validateTopicDefinition({
		id: "VALID_SYNTH_SCORED",
		sources: ["sec"],
		analysis: { score_delta: "Score price pressure" },
		synthesis: { prompt: "Synthesize findings" }
	}))

	assert.throws(function() {
		validateTopicDefinition({
			id: "INVALID_EQUITY_NO_TICKERS",
			extends: "equity",
			routing: { match: "some match criteria", threshold: 0.3 }
		})
	}, /extends template 'equity' which expects meta parameters/)

	assert.ok(validateTopicDefinition({
		id: "VALID_TOPIC-1.0",
		extends: "equity",
		meta: { tickers: ["TEST"] },
		routing: { match: "some match criteria", threshold: 0.3 }
	}))

	assert.throws(function() {
		validateTopicDefinition({
			id: "SELF_THEME_TOPIC",
			themes: ["SELF_THEME_TOPIC"],
			routing: { match: "some match criteria" }
		})
	}, /cannot reference itself in themes/)

	assert.ok(validateTopicDefinition({
		id: "VALID_THEME_SUBSCRIBER",
		themes: ["oil_energy", "geopolitics"],
		routing: { match: "some match criteria" }
	}))
})

test("resolveEffectiveTopic: template inheritance, stage merging, and recursion depth protection", function() {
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
						routing: { threshold: 0.25, match: "Match company news" },
						analysis: { score_delta: "Score price pressure" },
						synthesis: { prompt: "Synthesize company equity thesis" }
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
		routing: { threshold: 0.40 }
	}

	const effective = resolveEffectiveTopic(childTopic, mockDb)
	assert.equal(effective.id, "NVDA")
	assert.deepEqual(effective.sources, ["sec", "finnhub"])
	assert.deepEqual(effective.themes, ["spx_direct", "geopolitics"])
	assert.deepEqual(effective.meta.tickers, ["NVDA"])
	assert.equal(effective.routing.threshold, 0.40)
	assert.equal(effective.routing.match, "Match company news")
	assert.equal(effective.analysis.score_delta, "Score price pressure")
	assert.equal(effective.synthesis.prompt, "Synthesize company equity thesis")
	assert.equal(effective.is_template, false)

	assert.throws(function() {
		resolveEffectiveTopic({ id: "CYCLIC_A", extends: "CYCLIC_B" }, mockDb)
	}, /Cyclic or excessive template inheritance/)
})

test("DAGResolver: computes topological ranks and extracts flat leaf dependencies including themes", async function() {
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

	const getTopicFn = function(id, owner = "") {
		const key = owner ? `${owner}/${id}` : id
		return topics.get(key) || null
	}

	const nvdaRank = await dag.getTopologicalRank("NVDA", getTopicFn)
	assert.equal(nvdaRank, 0)

	const subRank = await dag.getTopologicalRank("TECH_SUB", getTopicFn)
	assert.equal(subRank, 1)

	const megaRank = await dag.getTopologicalRank("MEGA_COMPOSITE", getTopicFn)
	assert.equal(megaRank, 2)

	const megaLeaves = await dag.getFlatLeafDependencies("MEGA_COMPOSITE", getTopicFn)
	assert.deepEqual(megaLeaves.sort(), ["MSFT", "NVDA", "fed_rates"].sort())

	const activeLeaves = await dag.getActiveLeaves(["MEGA_COMPOSITE", "NVDA"], getTopicFn)
	assert.deepEqual(activeLeaves.sort(), ["MSFT", "NVDA", "fed_rates", "geopolitics"].sort())
})

test("DAGResolver: cycle detection rejects recursive loops", async function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["A", { id: "A", owner_id: "", dependencies: { "B": 0.5 } }],
		["B", { id: "B", owner_id: "", dependencies: { "C": 0.5 } }],
		["C", { id: "C", owner_id: "", dependencies: { "A": 0.5 } }]
	])

	const getTopicFn = function(id, owner = "") {
		const key = owner ? `${owner}/${id}` : id
		return topics.get(key) || null
	}

	await assert.rejects(async function() {
		await dag.validateRegistration(topics.get("A"), getTopicFn, "")
	}, /Cyclic dependency detected/)
})

test("DAGResolver: rejects unauthorized dependencies on private topics", async function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["bob/PRIVATE_ALPHA", { id: "PRIVATE_ALPHA", owner_id: "bob", is_public: 0 }],
		["PUBLIC_MACRO", { id: "PUBLIC_MACRO", owner_id: "", is_public: 1 }]
	])

	const getTopicFn = function(id, owner) {
		return topics.get(`${owner}/${id}`) || null
	}

	const aliceTopic = {
		id: "ALICE_PORTFOLIO",
		owner_id: "alice",
		dependencies: { "bob/PRIVATE_ALPHA": 0.5, "PUBLIC_MACRO": 0.5 }
	}

	await assert.rejects(async function() {
		await dag.validateRegistration(aliceTopic, getTopicFn, "alice")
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
		["NVDA", 0.65],      // Delta: +0.15 -> Impact: 0.40 * +0.15 = +0.060 (MOST BULLISH)
		["FED_RATES", 0.40], // Delta: +0.20 -> Impact: -0.30 * +0.20 = -0.060 (MOST BEARISH)
		["SPY_DIRECT", 0.20] // Delta: 0.00 -> Impact: 0.000
	])

	const movers = calculateNetImpact(factorAttribution, baselineScores)
	assert.equal(movers.length, 3)
	assert.equal(movers[0].constituent, "NVDA")
	assert.equal(movers[0].net_impact, 0.06)
	assert.equal(movers[0].tag, "MOST BULLISH")
	assert.equal(movers[1].constituent, "SPY_DIRECT")
	assert.equal(movers[1].tag, null)
	assert.equal(movers[2].constituent, "FED_RATES")
	assert.equal(movers[2].net_impact, -0.06)
	assert.equal(movers[2].tag, "MOST BEARISH")
})

test("Composite Math: multi-topic article dampening scales composite multipliers inversely while preserving leaf scores", function() {
	const compositeDef = {
		id: "SPX",
		owner_id: "",
		dependencies: {
			"OIL_ENERGY": 0.25,
			"GEOPOLITICS": 0.25,
			"XOM": 0.25,
			"AAPL": 0.25
		}
	}

	// 3 constituents touch the same broad macro article ("art_hormuz_strike")
	// 1 constituent touches an idiosyncratic company-specific article ("art_aapl_vision")
	const thesesMap = new Map([
		["OIL_ENERGY", { score: 0.60, confidence: 0.9, last_article_id: "art_hormuz_strike", thesis: "Oil surge" }],
		["GEOPOLITICS", { score: 0.40, confidence: 0.8, last_article_id: "art_hormuz_strike", thesis: "Middle East escalation" }],
		["XOM", { score: 0.50, confidence: 0.85, last_article_id: "art_hormuz_strike", thesis: "Energy earnings rally" }],
		["AAPL", { score: 0.80, confidence: 0.95, last_article_id: "art_aapl_vision", thesis: "Record product sales" }]
	])

	const rollup = calculateTier1Rollup(compositeDef, thesesMap, { damping: true })

	// Leaf node scores must be fully preserved in factor attribution
	assert.equal(rollup.factor_attribution["OIL_ENERGY"].score, 0.60)
	assert.equal(rollup.factor_attribution["GEOPOLITICS"].score, 0.40)
	assert.equal(rollup.factor_attribution["XOM"].score, 0.50)
	assert.equal(rollup.factor_attribution["AAPL"].score, 0.80)

	// Multi-topic article "art_hormuz_strike" touches 3 constituents -> damping factor = 1/3 = 0.3333
	assert.equal(rollup.factor_attribution["OIL_ENERGY"].multi_constituent_count, 3)
	assert.equal(rollup.factor_attribution["OIL_ENERGY"].damping_factor, 0.3333)
	assert.equal(rollup.factor_attribution["GEOPOLITICS"].damping_factor, 0.3333)
	assert.equal(rollup.factor_attribution["XOM"].damping_factor, 0.3333)

	// Single-topic company news "art_aapl_vision" touches only 1 constituent -> damping factor = 1.0 (full impact)
	assert.equal(rollup.factor_attribution["AAPL"].multi_constituent_count, 1)
	assert.equal(rollup.factor_attribution["AAPL"].damping_factor, 1.0)
	assert.equal(rollup.factor_attribution["AAPL"].contribution, 0.20) // 0.25 * 0.80 * 1.0 = 0.20

	// Undamped sum would have been: 0.25*0.6 + 0.25*0.4 + 0.25*0.5 + 0.25*0.8 = 0.15 + 0.10 + 0.125 + 0.20 = 0.575
	// Damped sum: 0.25*0.6*0.3333 + 0.25*0.4*0.3333 + 0.25*0.5*0.3333 + 0.25*0.8*1.0
	//           = 0.05 + 0.0333 + 0.0417 + 0.20 = 0.325
	assert.ok(Math.abs(rollup.score - 0.325) < 0.005)

	// Net impact with damping
	const baselineScores = new Map([
		["OIL_ENERGY", 0.0],
		["GEOPOLITICS", 0.0],
		["XOM", 0.0],
		["AAPL", 0.0]
	])
	const movers = calculateNetImpact(rollup.factor_attribution, baselineScores)
	const aaplMover = movers.find(function(m) { return m.constituent === "AAPL" })
	const oilMover = movers.find(function(m) { return m.constituent === "OIL_ENERGY" })
	assert.equal(aaplMover.damping_factor, 1.0)
	assert.equal(aaplMover.net_impact, 0.20)
	assert.equal(oilMover.damping_factor, 0.3333)
	assert.equal(oilMover.net_impact, 0.05)
})

test("Database Store: idempotent migrations, deduplication, and referential integrity", async function() {
	const dbPath = "tmp/test_topics_db.db"
	rmSync(dbPath, { force: true })

	const store = new Store(dbPath)

	// Seed duplicate evaluation logs to verify unique constraint and dedup logic
	store.insertLog({
		event: "analysis",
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
	await store.runMigrations()

	const dupCount = store.db.prepare("SELECT COUNT(*) as count FROM logs WHERE article_id = 'art_dup'").get().count
	assert.equal(dupCount, 1)

	// Register topic and verify referential integrity on delete
	store.upsertTopic({
		id: "LEAF_X",
		owner_id: "",
		meta: { tickers: ["LEAF_X"] }
	})

	store.upsertTopic({
		id: "PARENT_COMP",
		owner_id: "",
		dependencies: { "LEAF_X": 1.0 }
	})

	// Deleting LEAF_X must fail because PARENT_COMP depends on it
	assert.throws(function() {
		store.deleteTopic("LEAF_X", "")
	}, /referenced as dependency/)

	// Register theme topic and verify referential integrity on delete when referenced in themes
	store.upsertTopic({
		id: "oil_energy",
		owner_id: "",
		sources: ["finnhub"]
	})
	store.upsertTopic({
		id: "XOM_SUB",
		owner_id: "",
		themes: ["oil_energy"]
	})
	assert.throws(function() {
		store.deleteTopic("oil_energy", "")
	}, /referenced as theme/)

	// Register topic and verify watchlist safety guard
	store.upsertTopic({
		id: "WATCHED_LEAF",
		owner_id: "",
		meta: { tickers: ["WATCHED_LEAF"] }
	})
	const testUser = store.users.findOrCreateByEmail("watcher@example.com")
	const wl = store.watchlists.create({
		user_id: testUser.id,
		name: "Guarded Watchlist",
		topics: ["WATCHED_LEAF"]
	})

	// Cannot delete without force
	assert.throws(function() {
		store.deleteTopic("WATCHED_LEAF", "")
	}, /referenced in active watchlist/)

	// Deleting with force succeeds
	assert.equal(store.deleteTopic("WATCHED_LEAF", "", { force: true }), true)

	store.close()
})

test("SubscriptionIndex: matchStage1 and matchStage2 two-stage routing", async function() {
	const index = new SubscriptionIndex()
	const activeLeafTopics = [
		{ id: "oil_energy", owner_id: "", extends: "theme", sources: ["https://feeds.marketwatch.com/marketwatch/topstories/"] },
		{ id: "NVDA", owner_id: "", extends: "equity", sources: ["https://finnhub.io/api/v1/company-news?symbol={tickers}"], meta: { tickers: ["NVDA"] } },
		{ id: "XOM", owner_id: "", extends: "equity", sources: ["https://finnhub.io/api/v1/company-news?symbol={tickers}"], themes: ["oil_energy"], meta: { tickers: ["XOM"] } }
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
	assert.deepEqual(stage1, ["NVDA", "oil_energy"])

	const stage2 = index.matchStage2(["oil_energy"], new Set(["NVDA", "oil_energy"])).map(function(t) { return t.id })
	assert.deepEqual(stage2, ["XOM"])
})

test("End-of-Cycle Wave Synthesis: topological ordering across 3-tier hierarchy", async function() {
	const dbPath = "tmp/test_waves.db"
	rmSync(dbPath, { force: true })

	const engine = new Engine({ dbPath: dbPath })

	// Build 3-tier hierarchy:
	// Leaf: FED_RATES (rank 0)
	// Composite Rank 1: MACRO_REGIME (depends on FED_RATES)
	// Composite Rank 2: SPY (depends on MACRO_REGIME and SPY_DIRECT)
	engine.store.upsertTopic({
		id: "FED_RATES",
		owner_id: ""
	})

	engine.store.upsertTopic({
		id: "SPY_DIRECT",
		owner_id: ""
	})

	engine.store.upsertTopic({
		id: "MACRO_REGIME",
		owner_id: "",
		dependencies: { "FED_RATES": 1.0 }
	})

	engine.store.upsertTopic({
		id: "SPY_COMPOSITE",
		owner_id: "",
		dependencies: { "MACRO_REGIME": 0.6, "SPY_DIRECT": 0.4 }
	})

	// Seed leaf states
	engine.store.upsertTopicState({
		topic_id: "FED_RATES",
		owner_id: "",
		score: 0.6,
		confidence: 0.9,
		thesis: "Hawkish Fed policy stance"
	})

	engine.store.upsertTopicState({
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

	const macroState = engine.store.getTopicState("MACRO_REGIME", "")
	assert.equal(macroState.score, 0.6)
	assert.equal(macroState.thesis, "Synthesized narrative for MACRO_REGIME with score 0.6")

	const spyState = engine.store.getTopicState("SPY_COMPOSITE", "")
	// 0.6*0.6 + 0.4*0.4 = 0.36 + 0.16 = 0.52
	assert.equal(spyState.score, 0.52)
	assert.equal(spyState.thesis, "Synthesized narrative for SPY_COMPOSITE with score 0.52")

	engine.stop()
})

test("Wave Synthesis Resilience: sub-composite synthesis failure retains previous thesis", async function() {
	const dbPath = "tmp/test_resilience.db"
	rmSync(dbPath, { force: true })

	const engine = new Engine({ dbPath: dbPath })

	engine.store.upsertTopic({
		id: "LEAF_A",
		owner_id: ""
	})

	engine.store.upsertTopic({
		id: "COMP_FAIL",
		owner_id: "",
		dependencies: { "LEAF_A": 1.0 }
	})

	engine.store.upsertTopicState({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.7,
		confidence: 0.85,
		thesis: "Leaf A state"
	})

	engine.store.upsertTopicState({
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

	const stateAfter = engine.store.getTopicState("COMP_FAIL", "")
	// Math score updated deterministically (0.7) while narrative remains intact
	assert.equal(stateAfter.score, 0.7)
	assert.equal(stateAfter.thesis, "Previous valid narrative")

	engine.stop()
})

test("Leaf Narrative Synthesis: trigger-gated consolidation based on cumulative drift across scorer updates", async function() {
	const dbPath = "tmp/test_leaf_synth.db"
	rmSync(dbPath, { force: true })

	const engine = new Engine({ dbPath: dbPath })
	engine.store.upsertTopic({
		id: "ABNB",
		owner_id: "",
		name: "Airbnb",
		extends: "equity",
		meta: { tickers: ["ABNB"] }
	})

	// Initial state with drift baseline anchor at 0.0
	engine.store.upsertTopicState({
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

	// Mock scorer provider to test scorer.processArticle pipeline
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
	await engine.scorer.processArticle(engine.store, "ABNB", {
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
	let stateMid = engine.store.getTopicState("ABNB", "")
	assert.equal(stateMid.score, 0.05)
	assert.equal(stateMid.score_at_last_synthesis, 0.0)

	// 2. Second article processed via scorer (+0.06 additional delta -> damped score = 0.05 + 0.06 * 0.95 = 0.107)
	mockDelta = 0.06
	await engine.scorer.processArticle(engine.store, "ABNB", {
		id: "art_domain_2",
		title: "Airbnb Reclaims Domain Name - Part 2",
		content: "Airbnb secures additional international domains.",
		source: "RSS",
		published_at: now - 1000
	})

	// Drift is now |0.107 - 0.0| = 0.107 >= 0.10 threshold -> triggers synthesis
	await engine.executeCascadeRollupAndSynthesis(["ABNB"])

	assert.equal(synthCount, 1, "Synthesis should trigger once cumulative drift crosses >= 0.10")
	assert.ok(synthContext.logs.length >= 1)

	const stateAfter = engine.store.getTopicState("ABNB", "")
	assert.equal(stateAfter.score, 0.107)
	assert.equal(stateAfter.score_at_last_synthesis, 0.107)
	assert.equal(stateAfter.thesis, "Airbnb strengthens brand equity and scales operational efficiency.")
	assert.deepEqual(stateAfter.top_drivers, ["Domain reclamation and brand security", "International booking growth"])

	engine.stop()
})

test("Store: retrieves unified topic_state, factor attribution, and shift events", async function() {
	const dbPath = "tmp/test_bridge.db"
	rmSync(dbPath, { force: true })

	const store = new Store(dbPath)
	store.upsertTopic({
		id: "SPY",
		owner_id: "",
		name: "S&P 500 Composite",
		dependencies: { "NVDA": 0.6, "FED_RATES": -0.4 }
	})

	store.upsertTopicState({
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

	store.insertLog({
		event: "analysis",
		article_id: null,
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.20,
		new_score: 0.35,
		score_delta: 0.15,
		reason: "Bullish macro trend",
		created_at: Date.now()
	})

	const spyState = store.getTopicState("SPY", "")
	assert.ok(spyState)
	assert.equal(spyState.score, 0.35)
	assert.equal(spyState.confidence, 0.88)
	assert.equal(spyState.top_drivers[0], "NVDA earnings beat (+0.25 contribution)")
	assert.equal(spyState.factor_attribution["NVDA"].norm_weight, 0.6)

	const shifts = store.getShifts("SPY", "")
	assert.equal(shifts.length, 1)
	assert.equal(shifts[0].score_delta, 0.15)

	const art1 = store.insertArticle({ id: "art_changed", title: "Market Rallies", source: "RSS", published_at: Date.now() })
	const art2 = store.insertArticle({ id: "art_unchanged", title: "Duplicate Story", source: "RSS", published_at: Date.now() })
	store.insertLog({
		event: "analysis",
		article_id: "art_changed",
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.20,
		new_score: 0.35,
		score_delta: 0.15,
		reason: "Market rally",
		created_at: Date.now()
	})
	store.insertLog({
		event: "analysis",
		article_id: "art_unchanged",
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.35,
		new_score: 0.35,
		score_delta: 0,
		reason: "Duplicate coverage",
		created_at: Date.now()
	})

	const allArticles = store.getArticlesForTopic("SPY", "", 10)
	assert.equal(allArticles.length, 2)

	store.close()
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

	const stocktwitsCfg = loadSourceConfig("stocktwits")
	assert.ok(stocktwitsCfg.symbols.includes("NVDA"))

	const topics = loadTopicsFromDir()
	assert.ok(topics.length >= 17)
	const spx = topics.find(function(t) { return t.id === "SPX" })
	assert.ok(spx)
	assert.ok(spx.dependencies)
	assert.ok((spx.dependencies["spx_direct"]) > 0)
	assert.ok((spx.dependencies["NVDA"]) > 0)
	assert.ok((spx.dependencies["AAPL"]) > 0)

	const nvda = topics.find(function(t) { return t.id === "NVDA" })
	assert.ok(nvda)
	assert.equal(nvda.extends, "equity")
	assert.ok(nvda.meta.tickers.includes("NVDA"))

	const fed = topics.find(function(t) { return t.id === "fed_rates" })
	assert.ok(fed)
	assert.equal(fed.extends, "theme")
	assert.ok(fed.meta.keywords.includes("FOMC"))

	const equityTemplate = topics.find(function(t) { return t.id === "equity" })
	assert.ok(equityTemplate)
	assert.equal(equityTemplate.is_template, true)
	assert.ok(equityTemplate.routing)
	assert.ok(equityTemplate.analysis)
	assert.ok(equityTemplate.synthesis)

	const themeTemplate = topics.find(function(t) { return t.id === "theme" })
	assert.ok(themeTemplate)
	assert.equal(themeTemplate.is_template, true)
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

test("DAGResolver getAncestorComposites scopes strictly to watched topic composite hierarchy", async function() {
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
	async function getTopic(id, owner = "") {
		const key = owner ? `${owner}/${id}` : id
		return topicMap.get(key) || null
	}
	// Case 1: Only SPX watched. NVDA changes. QQQ must NOT be returned.
	const spxResults = await resolver.getAncestorComposites(["NVDA"], ["SPX"], getTopic)
	assert.equal(spxResults.length, 1)
	assert.equal(spxResults[0].id, "SPX")
	// Case 2: Multi-tier portfolio watched. NVDA changes. Both sub-composite and root composite returned in rank order.
	const portfolioResults = await resolver.getAncestorComposites(["NVDA"], ["alice/MEGA_PORTFOLIO"], getTopic)
	assert.equal(portfolioResults.length, 2)
	assert.equal(portfolioResults[0].id, "alice/TECH_BASKET")
	assert.equal(portfolioResults[0].rank, 1)
	assert.equal(portfolioResults[1].id, "alice/MEGA_PORTFOLIO")
	assert.equal(portfolioResults[1].rank, 2)
	// Case 3: Only leaf watched. No composites returned.
	const leafResults = await resolver.getAncestorComposites(["NVDA"], ["NVDA"], getTopic)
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

test("Engine configures scoring and synthesis queues from provider defaults", function() {
	const testDb = "tmp/test_engine_concurrency.db"
	try { rmSync(testDb, { force: true }) } catch (e) {}

	const engineJev = new Engine({
		dbPath: testDb,
		scorer: new Scorer(new JevScorer(null, null, { engineConfig: { scorer: {} } })),
		synthesizer: new Synthesizer({ provider: "gemini" })
	})
	assert.equal(engineJev.scoringQueue.concurrency, 10)

	const engineGemini = new Engine({
		dbPath: testDb,
		scorer: new Scorer(new GeminiScorer("dummy-key", null, { engineConfig: { scorer: {} } })),
		synthesizer: new Synthesizer({ provider: "gemini" })
	})
	assert.equal(engineGemini.scoringQueue.concurrency, 3)

	try { rmSync(testDb, { force: true }) } catch (e) {}
})

test("Engine: cumulative composite shift tracking guarantees continuity with zero open/close gaps", async function() {
	const testDb = "tmp/test_engine_cumulative_shifts.db"
	try { rmSync(testDb, { force: true }) } catch (e) {}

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
		dbPath: testDb,
		scorer: new Scorer(mockScorerBackend),
		synthesizer: new Synthesizer({
			synthesizeComposite: async function() {
				return { thesis: "Composite synth", top_drivers: [] }
			}
		}),
		engineConfig: {
			synthesizer: { drift_threshold: 0.50, ttl_ms: 86400000 }
		}
	})

	engine.store.upsertTopic({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		dependencies: {}
	})

	engine.store.upsertTopic({
		id: "TECH_INDEX",
		owner_id: "",
		name: "Tech Index",
		dependencies: { "NVDA": 1.0 }
	})

	engine.watchedTopics.add("NVDA")
	engine.watchedTopics.add("TECH_INDEX")

	// Step 1: Constituent moves +0.01 (cumulative: +0.01 < 0.02 threshold) -> No composite shift event
	await engine.scorer.processArticle(engine.store, "NVDA", {
		id: "art_1",
		title: "NVDA Small Gain 1",
		published_at: Date.now(),
		mockDelta: 0.01
	})
	await engine.executeCascadeRollupAndSynthesis(["NVDA"])

	const shifts1 = engine.store.getShifts("TECH_INDEX", "")
	assert.equal(shifts1.length, 0, "Sub-threshold move should not emit composite shift event")
	const state1 = engine.store.getTopicState("TECH_INDEX", "")
	assert.equal(state1.score, 0.01)
	assert.equal(state1.score_at_last_shift, 0.0)

	// Step 2: Constituent moves +0.015 (damped: 0.01 + 0.015 * 0.99 = 0.0249 >= 0.02 threshold) -> Emits shift event
	await engine.scorer.processArticle(engine.store, "NVDA", {
		id: "art_2",
		title: "NVDA Small Gain 2",
		published_at: Date.now(),
		mockDelta: 0.015
	})
	await engine.executeCascadeRollupAndSynthesis(["NVDA"])

	const shifts2 = engine.store.getShifts("TECH_INDEX", "")
	assert.equal(shifts2.length, 1, "Crossing cumulative 0.02 threshold must emit shift event")
	assert.equal(shifts2[0].old_score, 0.0)
	assert.equal(shifts2[0].new_score, 0.0248)
	assert.equal(shifts2[0].score_delta, 0.0248)

	const state2 = engine.store.getTopicState("TECH_INDEX", "")
	assert.equal(state2.score, 0.0248)
	assert.equal(state2.score_at_last_shift, 0.0248)

	// Step 3: Constituent moves +0.01 (damped: 0.0248 + 0.01 * 0.9752 = 0.0346, delta from 0.0248 baseline < 0.02 threshold) -> No shift
	await engine.scorer.processArticle(engine.store, "NVDA", {
		id: "art_3",
		title: "NVDA Small Gain 3",
		published_at: Date.now(),
		mockDelta: 0.01
	})
	await engine.executeCascadeRollupAndSynthesis(["NVDA"])

	const shifts3 = engine.store.getShifts("TECH_INDEX", "")
	assert.equal(shifts3.length, 1)
	const state3 = engine.store.getTopicState("TECH_INDEX", "")
	assert.equal(state3.score, 0.0346)
	assert.equal(state3.score_at_last_shift, 0.0248)

	// Step 4: Constituent moves +0.015 (damped: 0.0346 + 0.015 * 0.9654 = 0.0491 -> delta from 0.0248 baseline = +0.0243 >= 0.02 threshold) -> Emits shift
	await engine.scorer.processArticle(engine.store, "NVDA", {
		id: "art_4",
		title: "NVDA Small Gain 4",
		published_at: Date.now(),
		mockDelta: 0.015
	})
	await engine.executeCascadeRollupAndSynthesis(["NVDA"])

	const shifts4 = engine.store.getShifts("TECH_INDEX", "")
	assert.equal(shifts4.length, 2)
	// shifts4 is DESC: shifts4[0] is newest, shifts4[1] is oldest
	assert.equal(shifts4[0].old_score, 0.0248)
	assert.equal(shifts4[0].new_score, 0.0491)
	assert.equal(shifts4[0].score_delta, 0.0243)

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
		["NVDA", { id: "NVDA", owner_id: "", dependencies: {} }],
		["AAPL", { id: "AAPL", owner_id: "", dependencies: {} }],
		["TECH_COMPOSITE", {
			id: "TECH_COMPOSITE",
			owner_id: "",
			dependencies: { "NVDA": 0.6, "AAPL": 0.4 }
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

test("Engine: multi-topic routed article dampens composite rollup preventing cascading amplification", async function() {
	const testDb = "tmp/test_engine_multi_topic_dampening.db"
	try { rmSync(testDb, { force: true }) } catch (e) {}

	const engine = new Engine({
		dbPath: testDb,
		scorer: new Scorer({
			concurrency: 1,
			provider: "native",
			evaluateAnalysis: async function(topicRef, currentThesis, article) {
				const deltas = {
					"OIL_ENERGY": 0.60,
					"GEOPOLITICS": 0.40,
					"CVX": 0.50,
					"XOM": 0.50
				}
				const delta = deltas[topicRef] || 0.10
				return {
					match: true,
					score_delta: delta,
					confidence: 0.9,
					reason: `Shift on ${topicRef} from ${article.title}`
				}
			}
		}),
		synthesizer: new Synthesizer({
			synthesizeComposite: async function() {
				return { thesis: "Macro event composite synthesis", top_drivers: [] }
			}
		}),
		engineConfig: {
			synthesizer: { drift_threshold: 0.50, ttl_ms: 86400000 },
			damping: true
		}
	})

	engine.store.upsertTopic({ id: "OIL_ENERGY", owner_id: "", name: "Oil & Energy", dependencies: {} })
	engine.store.upsertTopic({ id: "GEOPOLITICS", owner_id: "", name: "Geopolitics", dependencies: {} })
	engine.store.upsertTopic({ id: "CVX", owner_id: "", name: "Chevron", dependencies: {} })
	engine.store.upsertTopic({ id: "XOM", owner_id: "", name: "ExxonMobil", dependencies: {} })

	engine.store.upsertTopic({
		id: "ENERGY_BASKET",
		owner_id: "",
		name: "Energy Composite",
		dependencies: {
			"OIL_ENERGY": 0.25,
			"GEOPOLITICS": 0.25,
			"CVX": 0.25,
			"XOM": 0.25
		}
	})

	engine.watchedTopics.add("OIL_ENERGY")
	engine.watchedTopics.add("GEOPOLITICS")
	engine.watchedTopics.add("CVX")
	engine.watchedTopics.add("XOM")
	engine.watchedTopics.add("ENERGY_BASKET")

	// Single broad macro article routed to all 4 leaf topics
	const macroArticle = {
		id: "art_hormuz_strike_1",
		title: "Airstrikes in the Strait of Hormuz escalate regional conflict",
		content: "Escalation in Middle East impacts oil shipping and energy equities.",
		published_at: Date.now()
	}

	await engine.scorer.processArticle(engine.store, "OIL_ENERGY", macroArticle)
	await engine.scorer.processArticle(engine.store, "GEOPOLITICS", macroArticle)
	await engine.scorer.processArticle(engine.store, "CVX", macroArticle)
	await engine.scorer.processArticle(engine.store, "XOM", macroArticle)

	// Verify all individual leaf node scores are preserved
	assert.equal(engine.store.getTopicState("OIL_ENERGY", "").score, 0.60)
	assert.equal(engine.store.getTopicState("GEOPOLITICS", "").score, 0.40)
	assert.equal(engine.store.getTopicState("CVX", "").score, 0.50)
	assert.equal(engine.store.getTopicState("XOM", "").score, 0.50)

	// Execute rollup to composite
	await engine.executeCascadeRollupAndSynthesis(["OIL_ENERGY", "GEOPOLITICS", "CVX", "XOM"])

	const compState = engine.store.getTopicState("ENERGY_BASKET", "")
	assert.ok(compState)

	// Factor attribution has damping factor 0.25 on all 4 constituents
	assert.equal(compState.factor_attribution["OIL_ENERGY"].damping_factor, 0.25)
	assert.equal(compState.factor_attribution["OIL_ENERGY"].multi_constituent_count, 4)
	assert.equal(compState.factor_attribution["OIL_ENERGY"].score, 0.60)

	// Undamped sum: 0.25*0.6 + 0.25*0.4 + 0.25*0.5 + 0.25*0.5 = 0.50
	// Damped score: 0.50 * 0.25 = 0.125
	assert.equal(compState.score, 0.125)

	engine.stop()
	try { rmSync(testDb, { force: true }) } catch (e) {}
})

test("Topic meta: extractTopicTickers and getTopicTemplateContext support meta.tickers", function() {
	const topicWithMeta = {
		id: "AAPL",
		name: "Apple Inc.",
		meta: {
			tickers: ["AAPL"],
			cik: "0000320193",
			sector: "Technology"
		}
	}
	assert.deepEqual(extractTopicTickers(topicWithMeta), ["AAPL"])
	const ctx = getTopicTemplateContext(topicWithMeta)
	assert.equal(ctx.cik, "0000320193")
	assert.equal(ctx.sector, "Technology")
	assert.deepEqual(ctx.tickers, ["AAPL"])

	const urls = interpolateTopicTemplate("https://news.google.com/rss/search?q={tickers}+{sector}", topicWithMeta)
	assert.deepEqual(urls, ["https://news.google.com/rss/search?q=AAPL+Technology"])
})

test("Topic validation: rejects composite topics declaring meta.tickers", function() {
	assert.throws(function() {
		validateTopicDefinition({
			id: "COMPOSITE_WITH_META_TICKERS",
			dependencies: { "AAPL": 1.0 },
			meta: {
				tickers: ["AAPL"]
			}
		})
	}, /Composite topics cannot declare direct tickers/)
})

test("DB topics: saves and hydrates meta.tickers properly", function() {
	const store = new Store(":memory:")
	store.upsertTopic({
		id: "NVDA",
		name: "NVIDIA Corp.",
		meta: {
			tickers: ["NVDA"],
			sector: "Semiconductors"
		}
	})
	const retrieved = store.getTopic("NVDA", "")
	assert.ok(retrieved)
	assert.deepEqual(retrieved.meta, { tickers: ["NVDA"], sector: "Semiconductors" })
	store.close()
})

test("validateAndQualifyDependencies: resolves local and global topics, rejects self-references and missing dependencies", function() {
	const mockDb = {
		topics: {
			get: function(id, ownerId) {
				if (id === "GLOBAL_TOPIC" && ownerId === "") {
					return { id: "GLOBAL_TOPIC", owner_id: "", is_public: 1 }
				}
				if (id === "USER_LOCAL_TOPIC" && ownerId === "user_123") {
					return { id: "USER_LOCAL_TOPIC", owner_id: "user_123", is_public: 0 }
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
		"GLOBAL_TOPIC",
		"~/USER_LOCAL_TOPIC"
	], user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	assert.deepEqual(qualifiedThemes, [
		"GLOBAL_TOPIC",
		"user_123/USER_LOCAL_TOPIC"
	])
	assert.throws(function() {
		validateAndQualifyThemes(["MY_COMP"], user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /cannot subscribe to itself/)
	assert.throws(function() {
		validateAndQualifyThemes(["DOES_NOT_EXIST"], user, mockDb, { id: "MY_COMP", owner_id: "user_123" })
	}, /Theme topic "DOES_NOT_EXIST" does not exist/)
})

test("api.topics.getState and list: dynamically calculates tier-1 rollup for unevaluated composite topics", function() {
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

	const state = getState({ db, actor: user, topic: "MY_COMPOSITE" })
	assert.ok(state)
	assert.equal(state.topic_id, "MY_COMPOSITE")
	assert.equal(state.score, 0.8) // 0.6 * 1.0 + 0.4 * 0.5 = 0.8
	assert.ok(state.confidence > 0)
	assert.ok(state.factor_attribution)
	assert.equal(state.factor_attribution[`${user.id}/LEAF_A`].contribution, 0.6)
	assert.equal(state.factor_attribution[`${user.id}/LEAF_B`].contribution, 0.2)

	const topicsList = list({ db, actor: user })
	const compInList = topicsList.find(function(t) { return t.id === "MY_COMPOSITE" })
	assert.ok(compInList)
	assert.equal(compInList.score, 0.8)
	db.close()
})

test("Path-templated SQL LIMIT isolation, partial/string topic source resolution, inherited template themes in DAG, and CLI output", async function() {
	const db = createDb(":memory:")
	const { isArticleSourceAllowedForTopic, resolveEffectiveTopic } = await import("../resolver.js")
	const { execFileSync } = await import("node:child_process")

	// 1. Partial/string topic resolution in isArticleSourceAllowedForTopic
	db.topics.upsert({
		id: "MY_AAPL",
		owner_id: "u1",
		name: "Custom Apple Tracker",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	const stocktwitsArt = {
		id: "st_aapl_1",
		title: "Apple iPhone shipments climb",
		source: "StockTwits",
		source_instance: "https://api.stocktwits.com/api/2/streams/symbol/AAPL.json",
		source_template: "https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json",
		published_at: Date.now()
	}
	assert.equal(isArticleSourceAllowedForTopic("u1/MY_AAPL", stocktwitsArt, db), true, "String ref must resolve stored meta.tickers and extends")
	assert.equal(isArticleSourceAllowedForTopic({ id: "MY_AAPL", owner_id: "u1" }, stocktwitsArt, db), true, "Partial object without extends must resolve stored topic")
	assert.equal(isArticleSourceAllowedForTopic({ id: "MY_AAPL", owner_id: "u1", extends: "equity" }, stocktwitsArt, db), true, "Partial object with extends must still merge stored meta.tickers")
	assert.equal(resolveEffectiveTopic("u1/MY_AAPL", db).meta.tickers[0], "AAPL")

	// 2. Path-templated SQL LIMIT isolation in getIncompleteArticlesForTopic
	const xom = db.topics.get("XOM", "")
	const now = Date.now()
	db.articles.insert({
		id: "st_xom_1",
		title: "ExxonMobil Guyana production record",
		content: "XOM upstream output reaches new peak",
		source: "StockTwits",
		source_instance: "https://api.stocktwits.com/api/2/streams/symbol/XOM.json",
		source_template: "https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json",
		published_at: now - 60000
	})
	for (let i = 1; i <= 50; i++) {
		db.articles.insert({
			id: `st_nvda_${i}`,
			title: `NVIDIA GPU update ${i}`,
			content: `NVDA datacenter news ${i}`,
			source: "StockTwits",
			source_instance: "https://api.stocktwits.com/api/2/streams/symbol/NVDA.json",
			source_template: "https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json",
			published_at: now - (50 - i) * 500
		})
	}
	const xomIncomplete = db.logs.getIncompleteArticlesForTopic(xom, "routing", { maxArticles: 10 })
	assert.equal(xomIncomplete.length, 1, "50 newer NVDA StockTwits posts must not starve XOM's SQL LIMIT")
	assert.equal(xomIncomplete[0].id, "st_xom_1")

	// 3. Inherited template themes in DAGResolver.getActiveLeaves
	db.topics.upsert({
		id: "energy_equity_tpl",
		owner_id: "",
		name: "Energy Equity Blueprint",
		is_template: 1,
		extends: "equity",
		themes: ["oil_energy", "geopolitics"]
	})
	db.topics.upsert({
		id: "OXY",
		owner_id: "",
		name: "Occidental Petroleum",
		extends: "energy_equity_tpl",
		meta: { tickers: ["OXY"] }
	})
	const dag = new DAGResolver()
	const activeLeaves = await dag.getActiveLeaves(["OXY"], function(id, owner) {
		return db.topics.get(id, owner)
	})
	assert.ok(activeLeaves.includes("OXY"))
	assert.ok(activeLeaves.includes("oil_energy"), "getActiveLeaves must expand themes inherited from parent template")
	assert.ok(activeLeaves.includes("geopolitics"), "getActiveLeaves must expand all inherited themes")
	db.close()

	// 4. Verify bin/cli --topics and bin/cli --topic XOM --config
	const topicsOut = execFileSync(process.execPath, ["bin/cli", "--topics"], {
		env: { ...process.env, DB_PATH: ":memory:" },
		encoding: "utf8"
	})
	assert.ok(topicsOut.includes("REGISTERED TOPICS"), "bin/cli --topics must render table header")
	assert.ok(topicsOut.includes("XOM") && topicsOut.includes("equity"), "bin/cli --topics must display topic and template type")

	const configOut = execFileSync(process.execPath, ["bin/cli", "--topic", "XOM", "--config"], {
		env: { ...process.env, DB_PATH: ":memory:" },
		encoding: "utf8"
	})
	assert.ok(configOut.includes("TOPIC CONFIGURATION: XOM"), "bin/cli --topic XOM --config must render header")
	assert.ok(configOut.includes("Themes:") && configOut.includes("oil_energy"), "bin/cli --topic XOM --config must display Themes")
})


