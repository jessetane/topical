import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { Store } from "../store.js"
import { Scorer } from "../scorer.js"
import { BaseScorer } from "../scorers/base.js"
import { GeminiScorer } from "../scorers/gemini.js"
import { Engine } from "../index.js"

test("BaseScorer: evaluateProcessingBatch defaults to sequential evaluateProcessing", async function() {
	let calls = 0
	class CustomScorer extends BaseScorer {
		constructor() {
			super("CustomScorer")
		}
		async evaluateProcessing(topicRef, article, processingConfig, context) {
			calls++
			return {
				match: true,
				confidence: 0.9,
				reason: `Evaluated ${article.id}`,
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
	const results = await scorer.evaluateProcessingBatch("TECH", articles, { rules: "match tech" })
	assert.equal(results.length, 3)
	assert.equal(calls, 3)
	assert.equal(results[0].match, true)
	assert.equal(results[0].reason, "Evaluated art1")
})

test("BaseScorer: buildProcessingBatchPrompt creates structured batch prompt", function() {
	const scorer = new BaseScorer("TestScorer")
	const articles = [
		{ id: "art1", title: "First Article", source: "Reuters", content: "AI breakthroughs announced." },
		{ id: "art2", title: "Second Article", source: "Bloomberg", content: "Oil prices steady." }
	]
	const { prompt, qualifiedTopic } = scorer.buildProcessingBatchPrompt("NVDA", articles, {
		processingConfig: { rules: "Match GPU and AI hardware", extract: { product: "Product name" } }
	})
	assert.equal(qualifiedTopic, "NVDA")
	assert.ok(prompt.includes("[ARTICLE 0]"))
	assert.ok(prompt.includes("First Article"))
	assert.ok(prompt.includes("[ARTICLE 1]"))
	assert.ok(prompt.includes("Second Article"))
	assert.ok(prompt.includes("Match GPU and AI hardware"))
	assert.ok(prompt.includes("results"))
})

test("Scorer.processArticlesBatch: handles batch Stage 2 processing and sequential Stage 3 analysis", async function() {
	const dbPath = "tmp/test_scorer_batch.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)

	store.upsertTopic({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA Corp",
		processing: { rules: "Match AI datacenter news" },
		analysis: { rules: "Score revenue growth" }
	})

	let batchProcessingCalls = 0
	let analysisCalls = 0

	const mockProvider = {
		name: "MockBatchScorer",
		evaluateProcessingBatch: async function(topicRef, articles, processingConfig, context) {
			batchProcessingCalls++
			return articles.map(function(art, idx) {
				return {
					match: art.id !== "irrelevant_art",
					confidence: 0.95,
					reason: art.id === "irrelevant_art" ? "Irrelevant article" : "AI datacenter expansion",
					entities: ["NVIDIA", "Blackwell"]
				}
			})
		},
		evaluateAnalysis: async function(topicRef, currentThesis, article, analysisConfig, context) {
			analysisCalls++
			const oldScore = currentThesis ? currentThesis.score : 0.0
			return {
				score: oldScore + 0.1,
				score_delta: 0.1,
				confidence: 0.9,
				reason: `Positive update from ${article.id}`,
				thesis_summary: "Strong demand trajectory",
				top_drivers: ["Blackwell ramp"]
			}
		}
	}

	const scorer = new Scorer(mockProvider, null)

	const articles = [
		{ id: "art_1", title: "NVIDIA expands datacenter clusters", content: "New cluster announced", published_at: 1000 },
		{ id: "irrelevant_art", title: "Local park opens in Austin", content: "Green space updated", published_at: 2000 },
		{ id: "art_2", title: "Hyperscalers order more chips", content: "Capex increased", published_at: 3000 }
	]

	const results = await scorer.processArticlesBatch(store, "NVDA", articles)

	// Stage 2 ran once in batch for all 3 articles
	assert.equal(batchProcessingCalls, 1)
	// Stage 3 ran only for the 2 matching articles
	assert.equal(analysisCalls, 2)
	assert.equal(results.length, 3)

	assert.equal(results[0].match, true)
	assert.equal(results[0].isShift, true)
	assert.equal(results[0].thesis.score, 0.1)

	assert.equal(results[1].match, false)
	assert.equal(results[1].isShift, false)
	assert.equal(results[1].thesis.score, 0.1)

	assert.equal(results[2].match, true)
	assert.equal(results[2].isShift, true)
	assert.equal(results[2].thesis.score, 0.2)

	// Check DB evaluation logs
	const logs = store.getRecentEvaluationLogsForTopic("NVDA", "", 10)
	assert.equal(logs.length, 3)
})

test("Engine: processes articles in batch via enqueueTopicScoring and emits events properly", async function() {
	const dbPath = "tmp/test_engine_batch.db"
	rmSync(dbPath, { force: true })

	let batchCalls = 0
	const mockProvider = {
		name: "MockBatchProvider",
		evaluateProcessingBatch: async function(topicRef, articles) {
			batchCalls++
			return articles.map(function(art) {
				return { match: true, confidence: 0.9, reason: "EV delivery beat", entities: ["Tesla"] }
			})
		},
		evaluateAnalysis: async function(topicRef, currentThesis, article) {
			const oldScore = currentThesis ? currentThesis.score : 0.0
			return { score: oldScore + 0.05, score_delta: 0.05, confidence: 0.85, reason: "Delivery beat" }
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
		processing: { rules: "Match EV news" },
		analysis: { rules: "Score delivery numbers" }
	})

	const processedEvents = []
	const analyzedEvents = []

	engine.addEventListener("processed", function(evt) { processedEvents.push(evt.detail || evt) })
	engine.addEventListener("analyzed", function(evt) { analyzedEvents.push(evt.detail || evt) })

	const articles = [
		{ id: "tsla_1", title: "Tesla Q1 Deliveries Beat", published_at: 1000 },
		{ id: "tsla_2", title: "Tesla Q2 Deliveries Record", published_at: 2000 }
	]

	for (const art of articles) {
		engine.store.insertArticle(art)
	}

	const modifiedLeaves = new Set()
	await engine.enqueueTopicScoring("TSLA", articles, modifiedLeaves)

	assert.equal(batchCalls, 1)
	assert.equal(processedEvents.length, 2)
	assert.equal(analyzedEvents.length, 2)
	assert.ok(modifiedLeaves.has("TSLA"))

	const thesis = engine.store.getThesis("TSLA", "")
	assert.equal(thesis.score, 0.1)
})
