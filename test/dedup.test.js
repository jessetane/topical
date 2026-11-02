import test from "node:test"
import assert from "node:assert"
import { createDb } from "../db/index.js"
import { Scorer } from "../scorer.js"
import { SemanticDeduplicator } from "../dedup.js"
import { unlinkSync, existsSync } from "node:fs"

test("Semantic Deduplication - Detects syndicated reprints and skips LLM scoring", async function() {
	const dbPath = "tmp/test_dedup.db"
	if (existsSync(dbPath)) unlinkSync(dbPath)

	const db = createDb(dbPath)
	db.topics.upsert({
		id: "MSFT",
		owner_id: "",
		name: "Microsoft Corporation",
		match: "Match MSFT news",
		score: "Score acquisition news"
	})

	let llmCallCount = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			llmCallCount++
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, {
					match: true,
					score: 0.50,
					confidence: 0.85,
					score_delta: 0.50,
					reason: "Strategic acquisition rumors"
				})
			}
			return map
		}
	}

	const deduplicator = new SemanticDeduplicator({ threshold: 0.80, lookbackMs: 86400000 })
	const scorer = new Scorer(mockProvider, deduplicator)

	// 1. First article on Darwinbox acquisition
	const now = Date.now()
	const art1 = {
		id: "art_1",
		title: "Microsoft and Salesforce Reportedly Considering Darwinbox Acquisition",
		content: "Microsoft is exploring potential acquisition targets in HR software including Darwinbox to expand its cloud footprint.",
		source: "TradingView",
		published_at: now
	}
	db.articles.insert(art1)

	const res1 = await scorer.evaluateArticle(db, "MSFT", art1)
	assert.strictEqual(llmCallCount, 1, "LLM should be called for first novel article")
	assert.strictEqual(res1.duplicate, undefined)
	assert.strictEqual(res1.state.score, 0.50)

	// 2. Syndicated duplicate from another source with slightly different phrasing
	const art2 = {
		id: "art_2",
		title: "Microsoft and Salesforce Reportedly Evaluating Potential Darwinbox Acquisition",
		content: "Reports indicate Microsoft and Salesforce are in talks considering acquisition of Darwinbox human resources platform.",
		source: "Investing.com",
		published_at: now
	}
	db.articles.insert(art2)

	const res2 = await scorer.evaluateArticle(db, "MSFT", art2)
	assert.strictEqual(llmCallCount, 1, "LLM must NOT be called for syndicated near-duplicate")
	assert.strictEqual(res2.duplicate, true)
	assert.strictEqual(res2.state.score, 0.50)

	// Verify evaluation log exists for duplicate and does not inflate matched article counts
	const evalLogs = db.logs.getLogs({ articleId: "art_2", event: "duplicate" })
	assert.strictEqual(evalLogs.length, 1)
	assert.strictEqual(evalLogs[0].score_delta, 0)
	assert.ok(evalLogs[0].reason.includes("Duplicate coverage of"))
	const matchedCount = db.logs.countMatchedArticlesInWindow("MSFT", "", now - 60000, now + 60000)
	assert.strictEqual(matchedCount, 1, "Duplicate article must not inflate matched article count in window")

	// 3. Genuinely distinct new story arrives -> LLM should be called
	const art3 = {
		id: "art_3",
		title: "Nvidia, OpenAI, and SB Energy Announce 8 GW AI Compute Campus in Ohio",
		content: "Massive 8 GW compute data center campus announced in Ohio to scale AI cloud infrastructure.",
		source: "StockTwits",
		published_at: Date.now()
	}
	db.articles.insert(art3)

	const res3 = await scorer.evaluateArticle(db, "MSFT", art3)
	assert.strictEqual(llmCallCount, 2, "LLM must be called for distinct new story")
	assert.strictEqual(res3.duplicate, undefined)

	db.close()
	if (existsSync(dbPath)) unlinkSync(dbPath)
})

test("Semantic Deduplication - Engine-level threshold configuration", async function() {
	const dbPath = "tmp/test_dedup_topic.db"
	if (existsSync(dbPath)) unlinkSync(dbPath)

	const db = createDb(dbPath)
	db.topics.upsert({
		id: "STRICT_TOPIC",
		owner_id: "",
		name: "Strict Deduplication Topic",
		match: "Match news",
		score: "Score news"
	})

	let llmCallCount = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			llmCallCount++
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, {
					match: true,
					score: 0.10,
					confidence: 0.80,
					score_delta: 0.10,
					reason: "Evaluated"
				})
			}
			return map
		}
	}

	const deduplicator = new SemanticDeduplicator({ threshold: 0.95 })
	const scorer = new Scorer(mockProvider, deduplicator)

	const art1 = {
		id: "art_s1",
		title: "Tech giant considers minor software acquisition",
		content: "Company is evaluating small software acquisitions to boost growth.",
		source: "News",
		published_at: Date.now() - 3600000
	}
	db.articles.insert(art1)
	await scorer.evaluateArticle(db, "STRICT_TOPIC", art1)
	assert.strictEqual(llmCallCount, 1)

	// Article with moderate similarity (~0.85) will pass strict 0.95 threshold and be evaluated
	const art2 = {
		id: "art_s2",
		title: "Tech conglomerate in talks to purchase boutique software maker",
		content: "Company executives are in preliminary discussions to buy a small software studio.",
		source: "News",
		published_at: Date.now()
	}
	db.articles.insert(art2)
	const res2 = await scorer.evaluateArticle(db, "STRICT_TOPIC", art2)
	assert.strictEqual(llmCallCount, 2, "Strict 0.95 threshold should allow ~0.85 similarity article through")
	assert.strictEqual(res2.duplicate, undefined)

	db.close()
	if (existsSync(dbPath)) unlinkSync(dbPath)
})

test("Semantic Deduplication - In-memory queue deduplication suppresses duplicate in backfill batch", async function() {
	const dbPath = "tmp/test_dedup_queue.db"
	if (existsSync(dbPath)) unlinkSync(dbPath)

	const db = createDb(dbPath)
	db.topics.upsert({
		id: "geopolitics",
		owner_id: "",
		name: "Global Geopolitics",
		match: "Match geopolitics news",
		score: "Score tariffs"
	})

	let llmCallCount = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			llmCallCount++
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, {
					match: true,
					score: 0.85,
					confidence: 0.90,
					score_delta: 0.85,
					reason: "Tariff pause announced"
				})
			}
			return map
		}
	}

	const deduplicator = new SemanticDeduplicator({ threshold: 0.78 })
	const scorer = new Scorer(mockProvider, deduplicator)

	const candidateArticles = [
		{
			id: "bf_1",
			title: "Trump pauses 50% tariffs on goods from Canada, says two sides have a deal",
			content: "Trump announced a pause on planned 50% tariffs on Canadian imports citing trade agreement negotiations.",
			published_at: Date.now() - 5000
		},
		{
			id: "bf_2",
			title: "Trump says US and Canada strike deal, temporarily pauses tariffs",
			content: "Trump announced a pause on planned 50% tariffs on Canadian imports citing trade agreement negotiations.",
			published_at: Date.now() - 4000
		},
		{
			id: "bf_3",
			title: "US pauses 50% tariffs on Canadian imports after deal reached",
			content: "Trump announced a pause on planned 50% tariffs on Canadian imports citing trade agreement negotiations.",
			published_at: Date.now() - 3000
		}
	]

	for (const art of candidateArticles) {
		db.articles.insert(art)
	}

	const inMemory = []
	for (const art of candidateArticles) {
		await scorer.evaluateArticle(db, "geopolitics", art, inMemory)
		inMemory.push(art)
	}

	assert.strictEqual(llmCallCount, 1, "Only 1 LLM call should be made for 3 near-duplicates in backfill queue")
	const evalLogs = db.logs.getLogs({ topicId: "geopolitics", ownerId: "", limit: 10 })
	assert.strictEqual(evalLogs.length, 3, "All 3 articles should have evaluation logs recorded")

	db.close()
	if (existsSync(dbPath)) unlinkSync(dbPath)
})

test("Semantic Deduplication - Handles high article volume (>20 articles) in lookback window", async function() {
	const dbPath = "tmp/test_dedup_high_vol.db"
	if (existsSync(dbPath)) unlinkSync(dbPath)

	const db = createDb(dbPath)
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA Corp",
		match: "Match NVDA news",
		score: "Score news"
	})

	let llmCallCount = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			llmCallCount++
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, {
					match: true,
					score: 0.70,
					confidence: 0.90,
					score_delta: 0.05,
					reason: "High volume news"
				})
			}
			return map
		}
	}

	const deduplicator = new SemanticDeduplicator({ threshold: 0.80, lookbackMs: 86400000 })
	const scorer = new Scorer(mockProvider, deduplicator)

	// Seed 25 distinct older articles within the 24h lookback window
	const now = Date.now()
	const targetDuplicate = {
		id: "nvda_target",
		title: "Nvidia announces new AI supercomputing cluster Blackwell Ultra NVL72",
		content: "Nvidia officially reveals the Blackwell Ultra NVL72 system for hyperscale datacenter AI training.",
		published_at: now - 3600000 * 20
	}
	db.articles.insert(targetDuplicate)
	await scorer.evaluateArticle(db, "NVDA", targetDuplicate)

	for (let i = 1; i <= 25; i++) {
		const art = {
			id: `nvda_filler_${i}`,
			title: `Nvidia daily financial analyst digest part ${i} on datacenter market trends`,
			content: `General market summary digest number ${i} discussing broader semiconductor macroeconomic environment.`,
			published_at: now - 3600000 * (20 - (i * 0.5))
		}
		db.articles.insert(art)
		await scorer.evaluateArticle(db, "NVDA", art)
	}

	const beforeCount = llmCallCount

	// Incoming syndicated duplicate of targetDuplicate after 25 filler articles
	const incomingDuplicate = {
		id: "nvda_reprint",
		title: "Nvidia announces Blackwell Ultra NVL72 AI supercomputing cluster",
		content: "Nvidia reveals Blackwell Ultra NVL72 system designed for hyperscalers and generative AI training.",
		published_at: now - 1000
	}
	db.articles.insert(incomingDuplicate)

	const res = await scorer.evaluateArticle(db, "NVDA", incomingDuplicate)
	assert.strictEqual(res.duplicate, true, "Duplicate must be detected even after >20 intermediate articles")
	assert.strictEqual(llmCallCount, beforeCount, "LLM must not be invoked for the duplicate")

	db.close()
	if (existsSync(dbPath)) unlinkSync(dbPath)
})

test("Semantic Deduplication - Does not false-match generic StockTwits titles or distinct SEC 8-K filings", async function() {
	const db = createDb(":memory:")
	const deduplicator = new SemanticDeduplicator({ threshold: 0.78 })
	const st1 = {
		id: "st_amzn_1",
		title: "[StockTwits: AMZN] Live News Blog",
		content: "Amazon Web Services announces new Graviton5 custom silicon instances and expands cloud regions in Europe.",
		source: "StockTwits"
	}
	const st2 = {
		id: "st_amzn_2",
		title: "[StockTwits: AMZN] Live News Blog",
		content: "Retail prime membership subscription fees help drive third quarter North American operating margin expansion.",
		source: "StockTwits"
	}
	const sec1 = {
		id: "sec_8k_1",
		title: "[SEC EDGAR: AAPL] 8-K - Current report",
		content: "Item 2.02 Results of Operations and Financial Condition. Apple Inc. announced quarterly revenue of $94.9 billion.",
		source: "SEC EDGAR"
	}
	const sec2 = {
		id: "sec_8k_2",
		title: "[SEC EDGAR: MSFT] 8-K - Current report",
		content: "Item 5.02 Departure of Directors or Certain Officers. Microsoft Corporation appointed a new executive vice president.",
		source: "SEC EDGAR"
	}
	const sec3 = {
		id: "sec_8k_3",
		title: "[SEC EDGAR: AAPL] 8-K - Current report",
		content: "Item 8.01 Other Events. Apple Inc. priced an underwritten public offering of senior unsecured notes due 2036.",
		source: "SEC EDGAR"
	}
	const articles = [st1, st2, sec1, sec2, sec3]
	const inMemory = []
	for (const art of articles) {
		const dup = await deduplicator.checkDuplicate(db, "AMZN", art, null, inMemory)
		assert.strictEqual(dup, null, `Distinct article ${art.id} should not be flagged as duplicate`)
		inMemory.push(art)
	}
	db.close()
})


