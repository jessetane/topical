import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { Store } from "../store.js"
import { Scorer } from "../scorer.js"
import { BaseScorer } from "../scorers/base.js"
import { Engine } from "../index.js"

test("BaseScorer: evaluateAnalysisBatch defaults to sequential evaluateAnalysis", async function() {
	let calls = 0
	class CustomScorer extends BaseScorer {
		constructor() {
			super("CustomScorer")
		}
		async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig, context) {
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
})

test("BaseScorer: buildAnalysisPrompt creates structured batch prompt", function() {
	const scorer = new BaseScorer("TestScorer")
	const articles = [
		{ id: "art1", title: "First Article", source: "Reuters", content: "AI breakthroughs announced." },
		{ id: "art2", title: "Second Article", source: "Bloomberg", content: "Oil prices steady." }
	]
	const { prompt, qualifiedTopic } = scorer.buildAnalysisPrompt("NVDA", null, articles, {
		analysisConfig: { match: "Match GPU and AI hardware", score_delta: "Score GPU revenue", extract: { product: "Product name" } }
	})
	assert.equal(qualifiedTopic, "NVDA")
	assert.ok(prompt.includes("[ARTICLE 0]"))
	assert.ok(prompt.includes("First Article"))
	assert.ok(prompt.includes("[ARTICLE 1]"))
	assert.ok(prompt.includes("Second Article"))
	assert.ok(prompt.includes("Match GPU and AI hardware"))
	assert.ok(prompt.includes("results"))
})

test("Scorer.processArticlesBatch: handles batch analysis and updates topic state and logs", async function() {
	const dbPath = "tmp/test_scorer_batch.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)

	store.upsertTopic({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA Corp",
		analysis: { match: "Match AI datacenter news", score_delta: "Score revenue growth" }
	})

	let batchAnalysisCalls = 0

	const mockProvider = {
		name: "MockBatchScorer",
		evaluateAnalysisBatch: async function(topicRef, currentThesis, articles, analysisConfig, context) {
			batchAnalysisCalls++
			return articles.map(function(art, idx) {
				if (art.id === "irrelevant_art") {
					return {
						match: false,
						confidence: 0.95,
						reason: "Irrelevant article",
						score_delta: 0.0
					}
				}
				return {
					match: true,
					confidence: 0.95,
					reason: "AI datacenter expansion",
					score_delta: 0.1,
					entities: ["NVIDIA", "Blackwell"]
				}
			})
		}
	}

	const scorer = new Scorer(mockProvider, null)

	const now = Date.now()
	const articles = [
		{ id: "art_1", title: "NVIDIA expands datacenter clusters", content: "New cluster announced", published_at: now - 3000 },
		{ id: "irrelevant_art", title: "Local park opens in Austin", content: "Green space updated", published_at: now - 2000 },
		{ id: "art_2", title: "Hyperscalers order more chips", content: "Capex increased", published_at: now - 1000 }
	]

	const results = await scorer.processArticlesBatch(store, "NVDA", articles)

	assert.equal(batchAnalysisCalls, 1)
	assert.equal(results.length, 3)

	assert.equal(results[0].match, true)
	assert.equal(results[0].isShift, true)
	assert.equal(results[0].state.score, 0.1)

	assert.equal(results[1].match, false)
	assert.equal(results[1].isShift, false)
	assert.equal(results[1].state.score, 0.1)

	assert.equal(results[2].match, true)
	assert.equal(results[2].isShift, true)
	assert.equal(results[2].state.score, 0.19)

	// Check DB logs
	const logs = store.logs.getRecentForTopic("NVDA", "", 10)
	assert.equal(logs.length, 3)
	store.close()
	rmSync(dbPath, { force: true })
})

test("Engine: processes articles in batch via enqueueTopicScoring and emits events properly", async function() {
	const dbPath = "tmp/test_engine_batch.db"
	rmSync(dbPath, { force: true })

	let batchCalls = 0
	const mockProvider = {
		name: "MockBatchProvider",
		evaluateAnalysisBatch: async function(topicRef, currentThesis, articles) {
			batchCalls++
			return articles.map(function(art) {
				return { match: true, confidence: 0.9, reason: "EV delivery beat", score_delta: 0.05, entities: ["Tesla"] }
			})
		}
	}

	const scorer = new Scorer(mockProvider, null)
	const engine = new Engine({
		dbPath: dbPath,
		scorer: scorer
	})

	engine.store.upsertTopic({
		id: "TSLA",
		owner_id: "",
		name: "Tesla Inc",
		analysis: { match: "Match EV news", score_delta: "Score delivery numbers" }
	})

	const analyzedEvents = []
	engine.addEventListener("analyzed", function(evt) { analyzedEvents.push(evt.detail || evt) })

	const now = Date.now()
	const articles = [
		{ id: "tsla_1", title: "Tesla Q1 Deliveries Beat", published_at: now - 2000 },
		{ id: "tsla_2", title: "Tesla Q2 Deliveries Record", published_at: now - 1000 }
	]

	for (const art of articles) {
		engine.store.insertArticle(art)
	}

	const modifiedLeaves = new Set()
	await engine.enqueueTopicScoring("TSLA", articles, modifiedLeaves)

	assert.equal(batchCalls, 1)
	assert.equal(analyzedEvents.length, 2)
	assert.ok(modifiedLeaves.has("TSLA"))

	const state = engine.store.getTopicState("TSLA", "")
	assert.equal(state.score, 0.0975)
	engine.stop()
	rmSync(dbPath, { force: true })
})
