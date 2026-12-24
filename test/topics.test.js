import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { DAGResolver } from "../dag.js"
import { calculateTier1Rollup } from "../composite.js"
import { parseTopicId, toQualifiedTopicId, formatTopicDisplay, formatTopic, loadTopicsFromDir, validateTopicDefinition, resolveEffectiveTopic, DEFAULT_OWNER } from "../topic.js"
import { validateAndQualifyDependencies, validateAndQualifyThemes, SubscriptionIndex } from "../resolver.js"
import { getTopicTemplateContext, interpolateTopicTemplate } from "../sources/index.js"
import { loadEngineConfig, loadPromptTemplate, loadSourceConfig } from "../config.js"
import { Synthesizer } from "../synthesizer.js"
import { BaseScorer } from "../scorers/base.js"
import { JevScorer } from "../scorers/jev.js"
import { createDb } from "../db/index.js"
import { get } from "../api/topics.js"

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

test("Topic validation: validateTopicDefinition enforces ID, extends, and flat imperative fields", function() {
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
		themes: ["energy", "geopolitics"],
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
						sources: ["sec"],
						themes: ["monetary_policy"],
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
	assert.deepEqual(effective.sources, ["sec"])
	assert.deepEqual(effective.themes, ["monetary_policy", "geopolitics"])
	assert.deepEqual(effective.meta.tickers, ["NVDA"])
	assert.equal(effective.match, "Match NVIDIA GPU and AI news")
	assert.equal(effective.score, "Score price pressure")
	assert.equal(effective.synthesize, "Synthesize company equity thesis")
	assert.equal(effective.is_template, false)

	assert.throws(function() {
		resolveEffectiveTopic({ id: "CYCLIC_A", extends: "CYCLIC_B" }, mockDb)
	}, /Cyclic or excessive template inheritance/)
})

test("DAGResolver: computes topological ranks and extracts flat leaf dependencies", function() {
	const dag = new DAGResolver()
	const topics = new Map([
		["NVDA", { id: "NVDA", owner_id: "", dependencies: {}, themes: ["geopolitics"] }],
		["MSFT", { id: "MSFT", owner_id: "", dependencies: {} }],
		["monetary_policy", { id: "monetary_policy", owner_id: "", dependencies: {} }],
		["geopolitics", { id: "geopolitics", owner_id: "", dependencies: {} }],
		["TECH_SUB", {
			id: "TECH_SUB",
			owner_id: "",
			dependencies: { "NVDA": 0.6, "MSFT": 0.4 }
		}],
		["MEGA_COMPOSITE", {
			id: "MEGA_COMPOSITE",
			owner_id: "",
			dependencies: { "TECH_SUB": 0.7, "monetary_policy": -0.3 }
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
	assert.deepEqual(megaLeaves.sort(), ["MSFT", "NVDA", "monetary_policy"].sort())

	const activeLeaves = dag.getActiveLeaves(["MEGA_COMPOSITE", "NVDA"], mockDb)
	assert.deepEqual(activeLeaves.sort(), ["MSFT", "NVDA", "monetary_policy", "geopolitics"].sort())
})

test("validateAndQualifyDependencies: cycle detection rejects recursive loops", function() {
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
		validateAndQualifyDependencies({ "B": 0.5 }, { id: "" }, mockDb, topics.get("A"))
	}, /Cyclic dependency detected/)
})

test("validateAndQualifyDependencies: rejects unauthorized dependencies on private topics", function() {
	const topics = new Map([
		["bob/PRIVATE_ALPHA", { id: "PRIVATE_ALPHA", owner_id: "bob", is_public: 0 }],
		["PUBLIC_MACRO", { id: "PUBLIC_MACRO", owner_id: "", is_public: 1 }]
	])
	const mockDb = {
		topics: {
			get: function(id, owner) {
				const key = owner ? `${owner}/${id}` : id
				return topics.get(key) || null
			}
		}
	}
	const aliceTopic = {
		id: "ALICE_PORTFOLIO",
		owner_id: "alice",
		dependencies: { "bob/PRIVATE_ALPHA": 0.5, "PUBLIC_MACRO": 0.5 }
	}
	assert.throws(function() {
		validateAndQualifyDependencies(aliceTopic.dependencies, { id: "alice" }, mockDb, aliceTopic)
	}, /Forbidden: Access to private topic denied/)
})

test("Database: referential integrity guards on topic deletion", function() {
	const db = createDb(":memory:")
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
		sources: ["https://example.com/energy.xml"]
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
		{ id: "LLY", owner_id: "", extends: "equity", sources: ["https://feeds.example.com/equity?s={tickers}"], themes: ["healthcare"], meta: { tickers: ["LLY"] } },
		{ id: "NVDA", owner_id: "", extends: "equity", sources: ["https://feeds.example.com/equity?s={tickers}"], themes: ["energy"], meta: { tickers: ["NVDA"] } },
		{ id: "XOM", owner_id: "", extends: "equity", sources: ["https://feeds.example.com/equity?s={tickers}"], themes: ["energy"], meta: { tickers: ["XOM"] } }
	]
	index.rebuild(activeLeafTopics, null)

	const art = {
		id: "art_nvda_oil",
		source: "RSS",
		source_template: "https://feeds.example.com/equity?s={tickers}",
		source_instance: "https://feeds.example.com/equity?s=NVDA",
		title: "Nvidia GPU Power Consumption Spikes Global Energy Demand",
		content: "Data center expansion drives oil and gas demand"
	}

	const stage1 = index.matchStage1(art).map(function(t) { return t.id }).sort()
	assert.deepEqual(stage1, ["NVDA", "energy"])

	const stage2 = index.matchStage2(["energy"], new Set(["NVDA", "energy"])).map(function(t) { return t.id })
	assert.deepEqual(stage2, ["XOM"])
})

test("Drop-in configurations: loads engine config, prompts, sources, and topic definitions from disk", function() {
	const engine = loadEngineConfig()
	assert.equal(engine.scorer.provider, "jev")
	assert.equal(engine.synthesizer.provider, "gemini")

	const scorerPrompt = loadPromptTemplate("scorer")
	assert.ok(scorerPrompt.length > 0)

	const synthPrompt = loadPromptTemplate("synthesizer")
	assert.ok(synthPrompt.length > 0)

	const secCfg = loadSourceConfig("sec")
	assert.ok(secCfg.watched_forms.includes("8-K"))

	const topics = loadTopicsFromDir()
	assert.ok(topics.length >= 17)
	const spx = topics.find(function(t) { return t.id === "SPX" })
	assert.ok(spx)
	assert.ok(spx.dependencies)
	assert.equal(spx.dependencies["VIX"], undefined)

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

test("Platform Theme Taxonomy (16 themes), VIX standalone separation, and platform-only theme invariant", function() {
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
	db.close()
})

test("Domain-agnosticism mandate: global prompts, JEV guidance, and base theme.json stay free of financial jargon", async function() {
	const { readFileSync } = await import("node:fs")
	const { dirname, join } = await import("node:path")
	const { fileURLToPath } = await import("node:url")
	const { JEV_MATCH_GUIDANCE, JEV_CREDIBILITY_GUIDANCE, JEV_SCORE_CRITERIA, JevScorer } = await import("../scorers/jev.js")
	const { STANDARD_TOPICS } = await import("../topic.js")
	const { BaseScorer } = await import("../scorers/base.js")
	const { Synthesizer } = await import("../synthesizer.js")
	const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
	const themeTplPath = join(repoRoot, "config.d", "topics", "templates", "theme.json")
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
		articleFetch: null,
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

test("Flattened Topic Schema: top-level match, score, score_formula, extract, synthesize resolve cleanly", function() {
	const db = createDb(":memory:")
	const created = db.topics.upsert({
		id: "FLAT_TOPIC",
		owner_id: "",
		name: "Flat Ergonomic Topic",
		sources: ["https://example.com/rss"],
		match: "Match flat topic catalysts",
		score: "Score flat topic impact from -1 to +1",
		extract: { company: "string" },
		synthesize: "Synthesize flat topic narrative"
	})
	assert.equal(created.match, "Match flat topic catalysts")
	assert.equal(created.score, "Score flat topic impact from -1 to +1")
	assert.deepEqual(created.extract, { company: "string" })
	assert.equal(created.synthesize, "Synthesize flat topic narrative")
	const effective = resolveEffectiveTopic(created, db)
	assert.equal(effective.match, "Match flat topic catalysts")
	assert.equal(effective.score, "Score flat topic impact from -1 to +1")
	assert.equal(effective.synthesize, "Synthesize flat topic narrative")
	db.close()
})
