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

	// Verify evaluation log exists for duplicate
	const evalLogs = db.logs.getLogs({ articleId: "art_2", event: "analyzed" })
	assert.strictEqual(evalLogs.length, 1)
	assert.strictEqual(evalLogs[0].score_delta, 0)
	assert.ok(evalLogs[0].reason.includes("Duplicate coverage of"))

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

test("Semantic Deduplication - Batch intra-deduplication collapses raw feeds before routing", async function() {
	const deduplicator = new SemanticDeduplicator({ threshold: 0.78 })
	const batch = [
		{
			id: "batch_1",
			title: "Trump pauses 50% tariffs on goods from Canada, says two sides have a deal - The Detroit News",
			content: "President Trump announced a pause on planned 50% tariffs on Canadian imports citing ongoing negotiations.",
			source: "The Detroit News"
		},
		{
			id: "batch_2",
			title: "Trump says US and Canada strike deal, temporarily pauses tariffs - The Lufkin Daily News",
			content: "President Trump announced a pause on planned 50% tariffs on Canadian goods as trade talks continue.",
			source: "The Lufkin Daily News"
		},
		{
			id: "batch_3",
			title: "Nvidia H200 chips reach China in small shipments, FT reports",
			content: "Shipments of Nvidia advanced H200 chips are arriving in China through specialized distribution channels.",
			source: "Reuters"
		},
		{
			id: "batch_4",
			title: "US pauses 50% tariffs on Canadian imports after last-minute deal - livenowfox.com",
			content: "Tariffs on Canadian goods have been delayed by 50% following high-level bilateral discussions.",
			source: "LiveNowFox"
		}
	]

	const result = await deduplicator.deduplicateArticleBatch(batch)
	assert.strictEqual(result.uniqueArticles.length, 2, "4 raw articles should collapse to 2 unique stories")
	assert.strictEqual(result.duplicates.length, 2, "2 syndicated duplicates should be identified")
	assert.strictEqual(result.uniqueArticles[0].id, "batch_1")
	assert.strictEqual(result.uniqueArticles[1].id, "batch_3")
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
	const evalLogs = db.logs.getRecentForTopic("geopolitics", 10, "")
	assert.strictEqual(evalLogs.length, 3, "All 3 articles should have evaluation logs recorded")

	db.close()
	if (existsSync(dbPath)) unlinkSync(dbPath)
})

test("Semantic Deduplication - In-flight queued articles suppress incoming duplicates before evaluation completes", async function() {
	const dbPath = "tmp/test_dedup_inflight.db"
	if (existsSync(dbPath)) unlinkSync(dbPath)

	const db = createDb(dbPath)
	db.topics.upsert({
		id: "GE",
		owner_id: "",
		name: "General Electric",
		match: "Match GE news",
		score: "Score defense contracts"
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
					confidence: 0.85,
					score_delta: 0.10,
					reason: "Defense contracts awarded"
				})
			}
			return map
		}
	}

	const deduplicator = new SemanticDeduplicator({ threshold: 0.78 })
	const scorer = new Scorer(mockProvider, deduplicator)

	const art1 = {
		id: "art_q1",
		title: "[StockTwits: GE] US Air Force plans Mach 1.6 target drones to test weapons against simulated enemy jets",
		content: "US Air Force contracts GE Aerospace for advanced target drone engines.",
		published_at: Date.now() - 10000
	}
	db.articles.insert(art1)

	const art2 = {
		id: "art_q2",
		title: "US Air Force plans Mach 1.6 target drones to test weapons against simulated enemy jets - NewsBreak",
		content: "Air Force plans Mach 1.6 target drones using GE propulsion systems.",
		published_at: Date.now() - 5000
	}
	db.articles.insert(art2)

	// Process art1: first novel article -> evaluated by LLM
	const res1 = await scorer.evaluateArticle(db, "GE", art1)
	assert.strictEqual(llmCallCount, 1, "LLM must be called for first novel article")
	assert.strictEqual(res1.duplicate, undefined)

	// Now art2 (duplicate) arrives -> suppressed as duplicate without calling LLM
	const res2 = await scorer.evaluateArticle(db, "GE", art2)
	assert.strictEqual(res2.duplicate, true, "art2 must be flagged as duplicate")
	assert.strictEqual(llmCallCount, 1, "LLM must not be called for duplicate art2")

	// Verify in-flight tracking on art3
	const art3 = {
		id: "art_q3",
		title: "Boeing and GE Aerospace ink multi-year defense supplier partnership",
		content: "Boeing and GE expand collaboration for advanced jet turbine components.",
		published_at: Date.now()
	}
	db.articles.insert(art3)
	deduplicator.trackInFlightArticle("GE", art3)

	// art4 (duplicate of queued art3) arrives before art3 is scored -> suppressed against queued art3
	const art4 = {
		id: "art_q4",
		title: "Boeing and GE Aerospace announce multi-year defense supplier agreement",
		content: "Boeing and GE expand partnership on jet turbine parts.",
		published_at: Date.now()
	}
	db.articles.insert(art4)

	const res4 = await scorer.evaluateArticle(db, "GE", art4)
	assert.strictEqual(res4.duplicate, true, "art4 must be suppressed against queued art3")
	assert.strictEqual(llmCallCount, 1, "LLM must still not be called")

	deduplicator.untrackInFlightArticle("GE", art3)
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

test("Semantic Deduplication - deduplicateIngestedBatch checks against historical store articles before routing", async function() {
	const dbPath = "tmp/test_dedup_ingest_batch.db"
	if (existsSync(dbPath)) unlinkSync(dbPath)

	const db = createDb(dbPath)
	const deduplicator = new SemanticDeduplicator({ threshold: 0.78, lookbackMs: 86400000 })

	// Older article in database from 2 hours ago
	const historicalArticle = {
		id: "hist_1",
		title: "What the closure of Saudi Arabia's East-West pipeline could mean for oil flows",
		content: "The temporary closure of Saudi East-West pipeline will redirect crude shipments through alternative channels.",
		source: "Temple Daily Telegram",
		published_at: Date.now() - 7200000
	}
	db.articles.insert(historicalArticle)

	// Newly ingested batch with one duplicate of historical article and one novel article
	const incomingBatch = [
		{
			id: "inc_dup",
			title: "What the Closure of Saudi Arabia's East-West Pipeline Could Mean for Oil Flows",
			content: "Closure of Saudi East-West pipeline redirects crude oil shipment routes across international energy markets.",
			source: "The Daily Star",
			published_at: Date.now() - 1000
		},
		{
			id: "inc_novel",
			title: "Federal Reserve signals potential rate adjustments in upcoming quarterly meeting",
			content: "Central bank officials indicate benchmark interest rate policy may adjust based on labor market signals.",
			source: "Reuters",
			published_at: Date.now()
		}
	]

	const result = await deduplicator.deduplicateIngestedBatch(incomingBatch, db)
	assert.strictEqual(result.uniqueArticles.length, 1, "Only novel article should pass to routing")
	assert.strictEqual(result.uniqueArticles[0].id, "inc_novel")
	assert.strictEqual(result.duplicates.length, 1, "Historical near-duplicate must be suppressed before routing")
	assert.strictEqual(result.duplicates[0].matchedArticle.id, "hist_1")
	assert.ok(result.duplicates[0].similarity >= 0.78)

	db.close()
	if (existsSync(dbPath)) unlinkSync(dbPath)
})

test("Semantic Deduplication - Does not false-match generic StockTwits titles or distinct SEC 8-K filings", async function() {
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
	const batchRes = await deduplicator.deduplicateArticleBatch([st1, st2, sec1, sec2, sec3])
	assert.strictEqual(batchRes.uniqueArticles.length, 5, "All 5 distinct articles sharing generic/short titles must be preserved as unique")
	assert.strictEqual(batchRes.duplicates.length, 0, "Zero false-positive duplicates should be flagged")
})


