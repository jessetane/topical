import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { createDb } from "../db/index.js"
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
		topic: { id: "NVDA", match: "Match GPU and AI hardware", score: "Score GPU revenue", extract: { product: "Product name" } }
	})
	assert.equal(qualifiedTopic, "NVDA")
	assert.ok(prompt.includes("[ARTICLE 0]"))
	assert.ok(prompt.includes("First Article"))
	assert.ok(prompt.includes("[ARTICLE 1]"))
	assert.ok(prompt.includes("Second Article"))
	assert.ok(prompt.includes("Match GPU and AI hardware"))
	assert.ok(prompt.includes("results"))
})

test("Scorer.evaluateArticleAcrossTopics: evaluates articles and updates topic state and logs only for matches", async function() {
	const dbPath = "tmp/test_scorer_batch.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.seedStandardTopics()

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

	// Check DB logs: only the 2 matched articles are logged
	const logs = db.logs.getRecentForTopic("NVDA", 10, "")
	assert.equal(logs.length, 2)
	db.close()
	rmSync(dbPath, { force: true })
})

test("Engine: routes and evaluates articles via routeArticles and emits analyzed events properly", async function() {
	const dbPath = "tmp/test_engine_batch.db"
	rmSync(dbPath, { force: true })

	let evalCalls = 0
	const mockProvider = {
		name: "MockBatchProvider",
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			evalCalls++
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, {
					match: true,
					confidence: 0.9,
					reason: "EV delivery beat",
					score_delta: 0.05,
					entities: ["Tesla"]
				})
			}
			return map
		}
	}

	const scorer = new Scorer(mockProvider, null)
	const engine = new Engine({
		dbPath: dbPath,
		scorer: scorer,
		topics: ["TSLA"]
	})

	engine.db.topics.upsert({
		id: "TSLA",
		owner_id: "",
		name: "Tesla Inc",
		extends: "equity",
		meta: { tickers: ["TSLA"] },
		match: "Match EV news",
		score: "Score delivery numbers"
	})

	const analyzedEvents = []
	engine.addEventListener("analyzed", function(evt) { analyzedEvents.push(evt.detail || evt) })

	const now = Date.now()
	const articles = [
		{ id: "tsla_1", title: "Tesla Q1 Deliveries Beat", source: "Finnhub News", source_template: "finnhub_general", source_instance: "finnhub_general", published_at: now - 2000 },
		{ id: "tsla_2", title: "Tesla Q2 Deliveries Record", source: "Finnhub News", source_template: "finnhub_general", source_instance: "finnhub_general", published_at: now - 1000 }
	]

	for (const art of articles) {
		engine.db.articles.insert(art)
	}

	await engine.routeArticles(articles)

	assert.equal(evalCalls, 2)
	assert.equal(analyzedEvents.length, 2)

	const state = engine.db.topicState.get("TSLA", "")
	assert.equal(state.score, 0.0975)
	engine.stop()
	rmSync(dbPath, { force: true })
})
