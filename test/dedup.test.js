import test from "node:test"
import assert from "node:assert"
import { createDb } from "../db/index.js"
import { Scorer } from "../scorer.js"
import { SemanticDeduplicator, cleanHeadlineTitle } from "../dedup.js"

test("Semantic Deduplication - Detects syndicated reprints and skips LLM scoring", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "MSFT",
		owner_id: "",
		name: "Microsoft Corporation",
		match: "Match MSFT news",
		score: "Score acquisition news"
	})
	let llmCallCount = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function (article, topicEntries) {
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
	assert.strictEqual(res1.state.score, 0.4621)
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
	assert.strictEqual(res2.state.score, 0.4621)
	const evalLogs = db.logs.list({ articleId: "art_2", event: "duplicate" })
	assert.strictEqual(evalLogs.length, 1)
	assert.strictEqual(evalLogs[0].score_delta, 0)
	assert.ok(evalLogs[0].reason.includes("Duplicate coverage of"))
	const matchedCount = db.logs.countMatchedArticlesInWindow("MSFT", "", now - 60000, now + 60000)
	assert.strictEqual(matchedCount, 1, "Duplicate article must not inflate matched article count in window")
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
})

test("Semantic Deduplication - Engine-level threshold configuration", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "STRICT_TOPIC",
		owner_id: "",
		name: "Strict Deduplication Topic",
		match: "Match news",
		score: "Score news"
	})
	let llmCallCount = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function (article, topicEntries) {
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
})

test("Semantic Deduplication - In-memory queue deduplication suppresses duplicate in backfill batch", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "geopolitics",
		owner_id: "",
		name: "Global Geopolitics",
		match: "Match geopolitics news",
		score: "Score tariffs"
	})
	let llmCallCount = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function (article, topicEntries) {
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
	const evalLogs = db.logs.list({ topicId: "geopolitics", ownerId: "", limit: 10 })
	assert.strictEqual(evalLogs.length, 3, "All 3 articles should have evaluation logs recorded")
	db.close()
})

test("Semantic Deduplication - Handles high article volume (>20 articles) in lookback window", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA Corp",
		match: "Match NVDA news",
		score: "Score news"
	})
	let llmCallCount = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function (article, topicEntries) {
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
	const earn1 = {
		id: "earn_1",
		title: "Scholar Rock Reports Third Quarter 2026 Financial Results",
		content: "Scholar Rock Reports Third Quarter 2026 Financial Results",
		source: "PR Newswire"
	}
	const earn2 = {
		id: "earn_2",
		title: "Eupraxia Pharmaceuticals Reports Third Quarter 2026 Financial Results",
		content: "Eupraxia Pharmaceuticals Reports Third Quarter 2026 Financial Results",
		source: "PR Newswire"
	}
	const articles = [st1, st2, sec1, sec2, sec3, earn1, earn2]
	const inMemory = []
	for (const art of articles) {
		const dup = await deduplicator.checkDuplicate(db, "AMZN", art, null, inMemory)
		assert.strictEqual(dup, null, `Distinct article ${art.id} should not be flagged as duplicate`)
		inMemory.push(art)
	}
	db.close()
})

test("Semantic Deduplication - Detects cross-outlet same-event coverage despite asymmetric body snippets and varied verbs", async function() {
	const db = createDb(":memory:")
	const deduplicator = new SemanticDeduplicator({ threshold: 0.78 })
	const mexico1 = {
		id: "mex_1",
		title: "Mexico’s Inflation Accelerates With Banxico Rate Policy in Focus - Bloomberg.com",
		content: "Mexico’s Inflation Accelerates With Banxico Rate Policy in Focus Bloomberg.com",
		published_at: Date.now() - 10000
	}
	const mexico2 = {
		id: "mex_2",
		title: "Mexico's headline inflation accelerates more than expected in October - Reuters",
		content: "Mexico's headline inflation accelerates more than expected in October Reuters",
		published_at: Date.now() - 5000
	}
	const mexico3 = {
		id: "mex_3",
		title: "Mexico Inflation Rises to 3.75% in October, Third Consecutive Acceleration - IndexBox",
		content: "Mexico Inflation Rises to 3.75% in October, Third Consecutive Acceleration IndexBox",
		published_at: Date.now() - 1000
	}
	const dupMex2 = await deduplicator.checkDuplicate(db, "inflation", mexico2, null, [mexico1])
	assert.ok(dupMex2 && dupMex2.isDuplicate, "Reuters Mexico CPI headline should match Bloomberg Mexico CPI headline")
	const dupMex3 = await deduplicator.checkDuplicate(db, "inflation", mexico3, null, [mexico1, mexico2])
	assert.ok(dupMex3 && dupMex3.isDuplicate, "IndexBox Mexico CPI headline should match prior Mexico CPI headlines")
	const nvda1 = {
		id: "nvda_probe_1",
		title: "Nvidia stock falls as Jensen Huang faces unexpected probe",
		content: "Nvidia shares fell in premarket trading Monday after the chipmaker confirmed its board is investigating CEO Jensen Huang.",
		published_at: Date.now() - 10000
	}
	const nvda2 = {
		id: "nvda_probe_2",
		title: "Nvidia's out-of-hour shares fall as firm probes CEO Jensen Huang - Yahoo! Finance Canada",
		content: "Nvidia's out-of-hour shares fall as firm probes CEO Jensen Huang Yahoo! Finance Canada",
		published_at: Date.now() - 5000
	}
	const nvdaDistinct = {
		id: "nvda_coreweave",
		title: "CoreWeave lands major AI deal ahead of critical earnings test",
		content: "The multi-year agreement will give Wayve access to Nvidia Blackwell GPUs for developing self-driving technology.",
		published_at: Date.now() - 1000
	}
	const dupNvda2 = await deduplicator.checkDuplicate(db, "NVDA", nvda2, null, [nvda1])
	assert.ok(dupNvda2 && dupNvda2.isDuplicate, "Title-only NVDA probe article should match teaser-equipped NVDA probe article")
	const dupNvdaDistinct = await deduplicator.checkDuplicate(db, "NVDA", nvdaDistinct, null, [nvda1, nvda2])
	assert.strictEqual(dupNvdaDistinct, null, "Distinct NVDA story must not be flagged as duplicate")
	const food1 = {
		id: "food_1",
		title: "FDA Expands Nationwide Recall of Organic Spinach Over Listeria Contamination - Food Safety News",
		content: "The Food and Drug Administration announced a nationwide recall of fresh organic spinach packages after testing revealed Listeria bacteria.",
		published_at: Date.now() - 10000
	}
	const food2 = {
		id: "food_2",
		title: "Organic Spinach Recalled Nationwide Over Listeria Bacteria Contamination - Consumer Reports",
		content: "Supermarkets are pulling fresh organic spinach packages following the nationwide FDA recall over Listeria bacteria contamination.",
		published_at: Date.now() - 5000
	}
	const dupFood = await deduplicator.checkDuplicate(db, "food_safety", food2, null, [food1])
	assert.ok(dupFood && dupFood.isDuplicate, "Paraphrased food recall coverage should be detected as duplicate")
	const art1 = {
		id: "art_kiefer_1",
		title: "Gagosian Announces Monumental Anselm Kiefer Exhibition Opening in Chelsea - Artforum",
		content: "Gagosian gallery in New York will present a major exhibition of new paintings by German artist Anselm Kiefer in Chelsea.",
		published_at: Date.now() - 10000
	}
	const art2 = {
		id: "art_kiefer_2",
		title: "Anselm Kiefer Unveils Monumental New Paintings at Gagosian Chelsea - The Art Newspaper",
		content: "The German painter opens a major exhibition of new paintings at Gagosian's Chelsea gallery in New York.",
		published_at: Date.now() - 5000
	}
	const dupArt = await deduplicator.checkDuplicate(db, "NYC_ART", art2, null, [art1])
	assert.ok(dupArt && dupArt.isDuplicate, "Paraphrased art exhibition coverage should be detected as duplicate")
	db.close()
})

test("Semantic Deduplication - Prevents headline truncation black holes, boilerplate body false positives, and long template collisions", async function() {
	const db = createDb(":memory:")
	const deduplicator = new SemanticDeduplicator({ threshold: 0.78 })
	assert.strictEqual(
		cleanHeadlineTitle("14 rescued by helicopter after cargo ship sinks in China - South China Morning Post"),
		"14 rescued by helicopter after cargo ship sinks in China"
	)
	assert.strictEqual(
		cleanHeadlineTitle("Analysis | Fed chair hints at pause - The Washington Post"),
		"Fed chair hints at pause"
	)
	const shortStub = {
		id: "stub_1",
		title: "[Feed] i predicted this:",
		content: "i predicted this:",
		published_at: Date.now() - 10000
	}
	const unrelatedLong = {
		id: "long_1",
		title: "Buy Nebius Bounce Even Though It Is Down 30% Over a Month? One Analyst Predicts 165% Returns",
		content: "Cloud GPU provider Nebius Group saw shares rebound following European datacenter expansion plans.",
		published_at: Date.now() - 5000
	}
	const dupStub = await deduplicator.checkDuplicate(db, "TECH", unrelatedLong, null, [shortStub])
	assert.strictEqual(dupStub, null, "1-token stub must not swallow longer article containing that word")
	const sharedIntro = "In its third-quarter investor letter, the institutional asset management team reviewed global market conditions, portfolio positioning across major sectors, benchmark index performance, and quarterly capital allocation commentary before highlighting select individual holdings."
	const boiler1 = {
		id: "boiler_1",
		title: "Pershing Square Calls Meta Platforms Business Model One of the Finest",
		content: `${sharedIntro} Meta Platforms delivered strong advertising impressions and monetization gains.`,
		published_at: Date.now() - 10000
	}
	const boiler2 = {
		id: "boiler_2",
		title: "Baron Funds Sees Eli Lilly Doubling Revenue Over Five Years",
		content: `${sharedIntro} Eli Lilly continues expanding manufacturing capacity for metabolic therapeutics.`,
		published_at: Date.now() - 5000
	}
	const dupBoiler = await deduplicator.checkDuplicate(db, "TECH", boiler2, null, [boiler1])
	assert.strictEqual(dupBoiler, null, "Zero-title-overlap articles sharing syndicated intro boilerplate must not collide")
	const tmpl1 = {
		id: "tmpl_1",
		title: "Century Therapeutics Reports Third Quarter 2026 Financial Results and Provides Business Updates",
		content: "Century Therapeutics Reports Third Quarter 2026 Financial Results and Provides Business Updates",
		published_at: Date.now() - 10000
	}
	const tmpl2 = {
		id: "tmpl_2",
		title: "SeaStar Medical Reports Third Quarter 2026 Financial Results and Provides Business Update",
		content: "SeaStar Medical Reports Third Quarter 2026 Financial Results and Provides Business Update",
		published_at: Date.now() - 5000
	}
	const dupTmpl = await deduplicator.checkDuplicate(db, "BIOTECH", tmpl2, null, [tmpl1])
	assert.strictEqual(dupTmpl, null, "Long template headlines with disjoint leading entities must not collide")
	const windowArticles = []
	const tickers = ["AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA", "JPM", "COST", "WMT", "UNH", "XOM"]
	for (let i = 0; i < tickers.length; i++) {
		windowArticles.push({
			id: `etf_win_${i}`,
			title: `ETFs Are Buying ${tickers[i]} Stock on Nov. 11`,
			content: `ETFs bought $120 million of ${tickers[i]} shares in Wednesday trading on Nov. 11.`,
			published_at: Date.now() - (20000 - i * 500)
		})
	}
	const etfAvgo = {
		id: "etf_avgo",
		title: "ETFs Are Buying Broadcom (AVGO) on Nov. 11",
		content: "ETFs bought $198.2 million of Broadcom (AVGO) on Wednesday, Nov. 11.",
		published_at: Date.now() - 8000
	}
	const etfLly = {
		id: "etf_lly",
		title: "ETFs Are Buying Eli Lilly (LLY) on Nov. 11",
		content: "ETFs bought $154.5 million of Eli Lilly (LLY) on Wednesday, Nov. 11.",
		published_at: Date.now() - 4000
	}
	const dupEtf = await deduplicator.checkDuplicate(db, "TECH", etfLly, null, [...windowArticles, etfAvgo])
	assert.strictEqual(dupEtf, null, "IDF-weighted cosine must downweight recurring template boilerplate across distinct entities")
	const madlibs1 = {
		id: "madlibs_dx",
		title: "Here's How Much $10,000 in Dynex Capital Stock 10 Years Ago Would Be Worth Today",
		content: "Investing $10,000 in Dynex Capital (DX) ten years ago would have compounded with dividends.",
		published_at: Date.now() - 3000
	}
	const madlibs2 = {
		id: "madlibs_glw",
		title: "Here's How Much $10,000 in Corning (GLW) Stock 10 Years Ago Would Be Worth Today",
		content: "Investing $10,000 in Corning (GLW) ten years ago would have compounded with dividends.",
		published_at: Date.now() - 2000
	}
	const dupMadlibs = await deduplicator.checkDuplicate(db, "FINANCE", madlibs2, null, [madlibs1])
	assert.strictEqual(dupMadlibs, null, "Disjoint parenthesized codes (DX vs GLW) must prevent rare Mad-Libs template collisions")
	const oneSideCode1 = {
		id: "apple_code",
		title: "Apple (AAPL) Unveils Next-Generation Custom Modem Silicon for iPhone Lineup",
		content: "Apple (NASDAQ: AAPL) announced its new custom cellular modem chip for upcoming iPhone models.",
		published_at: Date.now() - 1500
	}
	const oneSideCode2 = {
		id: "apple_nocode",
		title: "Apple unveils next-generation custom modem chip for upcoming iPhone lineup - Reuters",
		content: "Apple announced a new custom cellular modem silicon chip for its upcoming iPhone models.",
		published_at: Date.now() - 1000
	}
	const dupOneSide = await deduplicator.checkDuplicate(db, "AAPL", oneSideCode2, null, [oneSideCode1])
	assert.ok(dupOneSide && dupOneSide.isDuplicate, "One-sided parenthesized code must still match unparenthesized reprint of same story")
	db.close()
})

test("Semantic Deduplication - Upgrades weak, zero-impact, or stub prior matches without double-counting and blocks retry chains", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA Corporation",
		match: "Match NVDA news",
		score: "Score NVDA developments"
	})
	db.topics.upsert({
		id: "TSLA",
		owner_id: "",
		name: "Tesla Inc.",
		match: "Match TSLA news",
		score: "Score TSLA developments"
	})
	db.topics.upsert({
		id: "UNH",
		owner_id: "",
		name: "UnitedHealth Group",
		match: "Match UNH news",
		score: "Score UNH developments"
	})
	const verdicts = new Map([
		["sec_stub", { match: true, score_delta: -0.185, confidence: 0.80, reason: "SEC inquiry reported" }],
		["sec_full", { match: true, score_delta: -0.429, confidence: 0.96, reason: "SEC probing misleading investor disclosures" }],
		["sec_followup_copy", { match: true, score_delta: -0.40, confidence: 0.90, reason: "Syndicated follow-up" }],
		["zero_1", { match: true, score_delta: 0.0, confidence: 0.90, reason: "No concrete impact" }],
		["zero_2", { match: true, score_delta: 0.0, confidence: 0.90, reason: "Still neutral" }],
		["zero_3", { match: true, score_delta: 0.0, confidence: 0.90, reason: "Third neutral syndication" }],
		["weak_1", { match: true, score_delta: 0.02, confidence: 0.35, reason: "Uncertain buried merger mention" }],
		["weak_2", { match: true, score_delta: 0.16, confidence: 0.78, reason: "Board merger talks confirmed" }]
	])
	const mockProvider = {
		evaluateArticleMultiTopic: async function (article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, verdicts.get(article.id) || { match: false, score_delta: 0, confidence: 0.5 })
			}
			return map
		}
	}
	const deduplicator = new SemanticDeduplicator({ threshold: 0.78, lookbackMs: 86400000 })
	const scorer = new Scorer(mockProvider, deduplicator)
	const now = Date.now()
	// 1. Stub (< 400 chars) followed by rich detailed report (> old + 150) upgrades cleanly without double-counting
	const secStub = {
		id: "sec_stub",
		title: "SEC Looking Into Nvidia: Report",
		content: "The Securities and Exchange Commission is investigating Nvidia, The Wall Street Journal reported on Tuesday afternoon.",
		source: "Yahoo Finance",
		published_at: now - 10000
	}
	const secFull = {
		id: "sec_full",
		title: "Nvidia faces SEC investigation as crisis deepens following Huang resignation",
		content: "Investing.com -- Nvidia (NASDAQ: NVDA) is facing a Securities and Exchange Commission investigation into whether the company misled investors through its disclosures, adding to mounting scrutiny following the resignation of CEO Jensen Huang, The Wall Street Journal reported Tuesday afternoon, citing people familiar with the matter.",
		source: "Yahoo Finance",
		published_at: now - 5000
	}
	const secStubCopy = {
		id: "sec_followup_copy",
		title: "Nvidia faces SEC inquiry over investor disclosures",
		content: "The SEC is investigating Nvidia disclosures following Huang exit.",
		source: "Blog",
		published_at: now - 1000
	}
	db.articles.insert(secStub)
	const resStub1 = await scorer.evaluateArticle(db, "NVDA", secStub)
	assert.strictEqual(resStub1.score_delta, -0.1829)
	db.articles.insert(secFull)
	const resStub2 = await scorer.evaluateArticle(db, "NVDA", secFull)
	assert.strictEqual(resStub2.duplicate, undefined, "Detailed report must upgrade earlier thin SEC stub")
	assert.strictEqual(resStub2.state.score, -0.4045, "Total latent score must match evaluating secFull alone (-0.429 raw => -0.4045 tanh) without double-counting")
	assert.strictEqual(db.logs.get("sec_full", "NVDA", "", "analyzed").metadata_json.upgraded_from.old_raw_delta, -0.185)
	db.articles.insert(secStubCopy)
	const resStub3 = await scorer.evaluateArticle(db, "NVDA", secStubCopy)
	assert.strictEqual(resStub3.duplicate, true, "Subsequent thinner summary must be deduped against full upgraded report")
	// 2. Zero-impact cluster caps at 1 non-stub retry so 0.0 syndications do not chain infinitely
	const zero1 = { id: "zero_1", title: "Elizabeth Warren Targets CVS, UnitedHealth and Cigna Over Pharmacy Rebates", content: "Senator Elizabeth Warren criticized major healthcare companies over drug pricing.", published_at: now - 10000 }
	const zero2 = { id: "zero_2", title: "Sen. Elizabeth Warren Slams CVS, UnitedHealth and Cigna Over Drug Rebates", content: "Senator Warren criticized UnitedHealth and peers in comments Monday morning over rebates.", published_at: now - 5000 }
	const zero3 = { id: "zero_3", title: "Elizabeth Warren Criticizes UnitedHealth, CVS and Cigna Over Pharmacy Rebates", content: "Senator Elizabeth Warren criticized UnitedHealth and peers in remarks Monday afternoon.", published_at: now - 1000 }
	db.articles.insert(zero1)
	await scorer.evaluateArticle(db, "UNH", zero1)
	db.articles.insert(zero2)
	const resZ2 = await scorer.evaluateArticle(db, "UNH", zero2)
	assert.strictEqual(resZ2.duplicate, undefined, "Second article should get 1 upgrade attempt when prior matched score_delta === 0")
	assert.strictEqual(db.logs.get("zero_2", "UNH", "", "analyzed").metadata_json.upgraded_from.article_id, "zero_1")
	db.articles.insert(zero3)
	const resZ3 = await scorer.evaluateArticle(db, "UNH", zero3)
	assert.strictEqual(resZ3.duplicate, true, "Third neutral article must be deduped once cluster already used its 0.0 upgrade retry")
	// 3. Low-confidence prior match upgrades with residual delta
	const weak1 = { id: "weak_1", title: "Tesla (TSLA) Is Advancing Toward A $3.5 Trillion Merger", content: "Tesla plans software updates; merger discussions are also briefly noted by sources.", published_at: now - 10000 }
	const weak2 = { id: "weak_2", title: "SpaceX, Tesla directors negotiate potential $3.5 trillion merger", content: "SpaceX and Tesla directors are negotiating terms of a $3.5 trillion corporate merger.", published_at: now - 5000 }
	db.articles.insert(weak1)
	const resW1 = await scorer.evaluateArticle(db, "TSLA", weak1)
	assert.strictEqual(resW1.score_delta, 0.02)
	db.articles.insert(weak2)
	const resW2 = await scorer.evaluateArticle(db, "TSLA", weak2)
	assert.strictEqual(resW2.duplicate, undefined, "Low-confidence prior match (0.35 < 0.65) must allow richer follow-up")
	assert.strictEqual(resW2.state.score, 0.1587, "Low-confidence upgrade must bring total score cleanly to +0.16 latent (~0.1587 tanh) without double-counting")
	// 4. Engine.recompute() parity on upgraded log preserves exact anti-double-counting score
	const { Engine } = await import("../index.js")
	const eng = new Engine({ db, scorer })
	await eng.recompute({ topics: ["NVDA"], synthesize: false })
	const recomputedScore = db.topicState.get("NVDA", "", { raw: true }).score
	assert.ok(Math.abs(recomputedScore - -0.4045) < 0.003, `Engine.recompute() must stay aligned without double-counting (got ${recomputedScore})`)
	eng.stop()
	db.close()
})

test("Semantic Deduplication - JevScorer verifyDuplicateCandidates rescues opposing-direction collisions and caches across topics", async function () {
	const { JevScorer } = await import("../scorers/jev.js")
	const db = createDb(":memory:")
	db.topics.upsert({ id: "VIX", owner_id: "", name: "Volatility Index", match: "Match VIX", score: "Score VIX" })
	db.topics.upsert({ id: "finance", owner_id: "", name: "Finance", match: "Match Finance", score: "Score Finance" })
	let verifyCalls = 0
	let evalCalls = 0
	const jev = new JevScorer("test-key", "jev-latest", {
		fetch: async function (_url, opts) {
			const body = JSON.parse(opts.body)
			const qKeys = Object.keys(body.questions)
			if (qKeys[0].startsWith("dup_")) {
				verifyCalls++
				const isVixFlip = body.state.includes("Fear Gauge Rises") && body.state.includes("Fear Gauge Tumbles")
				return {
					ok: true,
					json: async function () {
						return { answers: { dup_0: { noul: isVixFlip ? 0.04 : 0.47 } } }
					}
				}
			}
			evalCalls++
			const answers = {}
			for (const k of qKeys) {
				if (k.endsWith("_match")) answers[k] = { noul: 0.92 }
				if (k.endsWith("_score")) {
					const scoreVal = body.state.includes("Fear Gauge Rises") ? 3.2 : 1.0
					answers[k] = { score: scoreVal, confidence: 0.88 }
				}
			}
			return { ok: true, json: async function () { return { answers } } }
		}
	})
	const scorer = new Scorer(jev, new SemanticDeduplicator({ threshold: 0.77, lookbackMs: 86400000 }))
	const now = Date.now()
	const vixFall = {
		id: "vix_fall",
		title: "Wall Street’s Fear Gauge Tumbles But Volatility Remains High",
		content: "Wall Street’s main volatility benchmark was retreating sharply this morning as stock futures rebound, signaling an immediate easing in near-term market panic.",
		published_at: now - 60000
	}
	const vixRise = {
		id: "vix_rise",
		title: "Market's Fear Gauge Rises",
		content: "Wall Street’s so-called fear gauge is edging higher again Tuesday morning as tech futures pull back, with the Cboe Volatility Index rising 4.2% to 27.75 in premarket trading.",
		published_at: now - 10000
	}
	db.articles.insert(vixFall)
	await scorer.evaluateArticleAcrossTopics(db, vixFall, ["VIX", "finance"])
	assert.strictEqual(evalCalls, 1)
	assert.strictEqual(verifyCalls, 0)
	db.articles.insert(vixRise)
	const riseRes = await scorer.evaluateArticleAcrossTopics(db, vixRise, ["VIX", "finance"])
	assert.strictEqual(verifyCalls, 1, "Pair verification must run once and cache across multiple topics for the same article pair")
	assert.strictEqual(evalCalls, 2, "Opposing-direction VIX article rescued by Jev (0.04 < 0.35) must proceed to evaluation")
	assert.strictEqual(riseRes.every(function (r) { return !r.duplicate && !r.duplicateUnmatched && r.score_delta > 0 }), true)
	const cw1 = {
		id: "cw_1",
		title: "Cathie Wood Buys $87.8 Million in Anthropic Shares This Week",
		content: "ARK Invest disclosed buying $87.8 million of Anthropic shares across its ETFs this week.",
		published_at: now - 5000
	}
	const cw2 = {
		id: "cw_2",
		title: "Cathie Wood Just Bought $88 Million of Anthropic Stock",
		content: "ARK Invest purchased nearly $88 million of Anthropic stock across its active funds this week.",
		published_at: now - 1000
	}
	db.articles.insert(cw1)
	await scorer.evaluateArticleAcrossTopics(db, cw1, ["finance"])
	db.articles.insert(cw2)
	const cwRes = await scorer.evaluateArticleAcrossTopics(db, cw2, ["finance"])
	assert.strictEqual(cwRes[0].duplicate, true, "True paraphrase scoring 0.47 (>= 0.35 dupVerifyThreshold) must stay deduplicated")
	const multiVerdicts = await jev.verifyDuplicateCandidates(vixRise, [vixFall, cw1])
	assert.strictEqual(multiVerdicts.size, 2)
	db.close()
})


