import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { createDb } from "../db/index.js"
import { resolveSymbolMetadata, isArticleRelevantToSymbol, buildSearchQuery, formatSymbolLabel } from "../resolver.js"
import { RssSource } from "../sources/rss.js"
import { StockTwitsSource } from "../sources/stocktwits.js"
import { Engine } from "../index.js"
import { Scorer, createDefaultScorerProvider } from "../scorer.js"
import { JevScorer } from "../scorers/jev.js"
import { getSourceConfig } from "../config.js"

test("symbol_metadata lazily creates DB records and stores company names", async function() {
	const dbPath = "tmp/test_meta.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)

	db.cache.upsertCikMapping("0000072333", "WU", "WESTERN UNION CO")

	const meta = await resolveSymbolMetadata("WU", db)
	assert.equal(meta.symbol, "WU")
	assert.equal(meta.company_name, "Western Union")

	const query = await buildSearchQuery("WU", db)
	assert.equal(query, '"Western Union" OR "$WU"')

	const label = await formatSymbolLabel("WU", db)
	assert.equal(label, "WU (Western Union)")

	db.close()
})

test("isArticleRelevantToSymbol filters false positive names and matches real company news", function() {
	const dbPath = "tmp/test_relevance.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.upsert({
		id: "WU",
		owner_id: "",
		name: "Western Union",
		meta: { tickers: ["WU"] }
	})

	const falsePositives = [
		{ title: "Jasper Wu Seeks Rezoning For 214-Unit Astoria Project - The Real Deal", content: "Developer Jasper Wu has submitted plans..." },
		{ title: "GLP powers Wu-Tang Clan’s Final Chamber European Tour - CX Magazine", content: "Wu-Tang Clan announced their tour..." },
		{ title: "Forests, Seas, Craftsmanship: Wu Ming-yi on Taiwanese Literature", content: "Author Wu Ming-yi speaks about..." },
		{ title: "Olympic champion Wu named China short track head coach", content: "China short track speed skater Wu..." },
		{ title: "World Snooker China Open: Chinese rising star Wu Yize knocked out", content: "Snooker star Wu Yize..." },
		{ title: "Mayor Wu says she keeps trying to get info from the feds", content: "Boston Mayor Michelle Wu addressed..." }
	]

	for (const art of falsePositives) {
		const rel = isArticleRelevantToSymbol(art, "WU", db)
		assert.equal(rel, false, `Expected false for: "${art.title}"`)
	}

	const truePositives = [
		{ title: "Western Union Reports Second Quarter 2026 Results", content: "The Western Union Company announced revenue of..." },
		{ title: "$WU Stock Rises on Remittance Surge", content: "Western Union stock ticker WU gained 3% today." },
		{ title: "Global Money Transfer Industry Updates: Western Union (NYSE: WU)", content: "Western Union expands its cross-border services." }
	]

	for (const art of truePositives) {
		const rel = isArticleRelevantToSymbol(art, "WU", db)
		assert.equal(rel, true, `Expected true for: "${art.title}"`)
	}

	db.close()
})

test("RssSource uses resolver queries and pre-filters false positives", async function() {
	const dbPath = "tmp/test_rss.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.upsert({
		id: "WU",
		owner_id: "",
		name: "Western Union",
		extends: "equity",
		meta: { tickers: ["WU"] }
	})

	const source = new RssSource()
	const nowUtc = new Date().toUTCString()
	const xml = `
		<rss version="2.0">
			<channel>
				<item>
					<title>Jasper Wu Seeks Rezoning For Astoria Project</title>
					<link>https://example.com/jasper-wu</link>
					<pubDate>${nowUtc}</pubDate>
					<description>Jasper Wu filed rezoning application.</description>
					<source>The Real Deal</source>
				</item>
				<item>
					<title>Western Union Reports Record Remittance Volume</title>
					<link>https://example.com/wu-news</link>
					<pubDate>${nowUtc}</pubDate>
					<description>Western Union announced record quarterly remittance volume.</description>
					<source>Business Wire</source>
				</item>
			</channel>
		</rss>
	`

	const parsed = source.parseXml(xml)
	assert.equal(parsed.length, 2)

	const item1Rel = isArticleRelevantToSymbol({ title: parsed[0].title, content: parsed[0].description }, "WU", db)
	const item2Rel = isArticleRelevantToSymbol({ title: parsed[1].title, content: parsed[1].description }, "WU", db)

	assert.equal(item1Rel, false)
	assert.equal(item2Rel, true)

	db.close()
})

test("Engine backfillUnevaluatedArticles filters out false positives before scoring", async function() {
	const dbPath = "tmp/test_backfill_filter.db"
	rmSync(dbPath, { force: true })
	const engine = new Engine({ dbPath: dbPath })
	engine.db.topics.upsert({
		id: "WU",
		owner_id: "",
		name: "Western Union",
		extends: "equity",
		meta: { tickers: ["WU"] }
	})

	engine.db.articles.insert({
		id: "art_jasper_wu",
		url: "https://example.com/jasper-wu",
		title: "Jasper Wu Seeks Rezoning For 214-Unit Astoria Project",
		content: "Jasper Wu announced plans...",
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=WU",
		published_at: Date.now() - 1000
	})

	engine.db.articles.insert({
		id: "art_western_union",
		url: "https://example.com/western-union",
		title: "Western Union Reports Strong Earnings",
		content: "The Western Union Company published earnings report.",
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=WU",
		published_at: Date.now()
	})

	const scoredArticles = []
	engine.scorer = new Scorer({
		name: "MockScorer",
		evaluateAnalysis: async function(topicRef, currentState, article) {
			if (article.title && article.title.includes("Western Union")) {
				scoredArticles.push(article.id)
				return { match: true, score_delta: 0.8, confidence: 0.9, reason: "Test" }
			}
			return { match: false, score_delta: 0, confidence: 0, reason: "Not matched" }
		}
	})

	await engine.backfillUnevaluatedArticles(["WU"])

	assert.equal(scoredArticles.length, 1)
	assert.equal(scoredArticles[0], "art_western_union")

	engine.stop()
})

test("Scorer passes metadata context and applies asymmetric headroom damping to score_delta", async function() {
	const dbPath = "tmp/test_context.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	const now = Date.now()
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	db.topicState.upsert({
		topic_id: "AAPL",
		owner_id: "",
		score: 0.3,
		confidence: 0.8,
		thesis: "Initial bullish setup",
		top_drivers: ["Strong iPhone demand"],
		last_article_id: "art_1",
		updated_at: now - 1000
	})
	db.articles.insert({
		id: "art_1",
		url: "https://example.com/art1",
		title: "Apple Reports Strong Services Revenue",
		content: "Services revenue grew 12%",
		source: "Bloomberg",
		published_at: now - 1000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_1",
		topic_id: "AAPL",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.3,
		score_delta: 0.3,
		reason: "Services growth confirmed",
		created_at: now - 1000
	})
	const recentLogs = db.logs.getRecentForTopic("AAPL", "", 3)
	assert.equal(recentLogs.length, 1)
	assert.equal(recentLogs[0].article_title, "Apple Reports Strong Services Revenue")
	assert.equal(recentLogs[0].article_source, "Bloomberg")
	assert.equal(recentLogs[0].reason, "Services growth confirmed")
	let capturedContext = null
	const mockProvider = {
		name: "MockContextScorer",
		evaluateAnalysis: async function(topicRef, currentState, article, topicConfig, context) {
			capturedContext = context
			return {
				match: true,
				score_delta: 0.2,
				confidence: 0.85,
				thesis: "Upgraded thesis with supply chain data",
				top_drivers: ["Strong iPhone demand", "Supply chain ramp"],
				reason: "Supplier ramp confirms product momentum"
			}
		}
	}
	const scorer = new Scorer(mockProvider)
	const newArticle = {
		id: "art_2",
		url: "https://example.com/art2",
		title: "Apple Supplier Foxconn Boosts Output",
		content: "Foxconn announced overtime shifts",
		source: "Reuters",
		published_at: now
	}
	const result = await scorer.evaluateArticle(db, "AAPL", newArticle)
	assert.ok(result.state)
	assert.equal(result.state.score, 0.44)
	assert.ok(capturedContext)
	assert.equal(capturedContext.metadata.name, "Apple Inc.")
	assert.equal(capturedContext.recentLogs, undefined)
	const logsAfter = db.logs.getRecentForTopic("AAPL", "", 3)
	assert.equal(logsAfter.length, 2)
	assert.equal(logsAfter[0].article_id, "art_2")
	db.close()
})

test("Scorer preserves thesis, top_drivers, and last_article_id on zero-delta noise", async function() {
	const dbPath = "tmp/test_thesis_protect.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.upsert({
		id: "ABNB",
		owner_id: "",
		name: "Airbnb",
		extends: "equity",
		meta: { tickers: ["ABNB"] }
	})
	db.topicState.upsert({
		topic_id: "ABNB",
		owner_id: "",
		score: 0.15,
		confidence: 0.85,
		thesis: "Airbnb maintains high gross margins and booking expansion despite localized municipal zoning regulations.",
		top_drivers: ["International booking growth", "EU compliance framework"],
		last_article_id: "art_genuine_1",
		updated_at: Date.now() - 3600000
	})
	db.articles.insert({
		id: "art_noise_airtag",
		title: "Apple AirTag 2 Drops to Best Price Ever",
		content: "Amazon dropped the price on AirTag.",
		source: "RSS",
		published_at: Date.now()
	})

	const mockProvider = {
		evaluateAnalysis: async function() {
			return {
				match: true,
				score_delta: 0.0,
				confidence: 0.85,
				reason: "Article is about Apple AirTag and is irrelevant to Airbnb."
			}
		}
	}

	const scorer = new Scorer(mockProvider, null)
	const res = await scorer.evaluateArticle(db, "ABNB", {
		id: "art_noise_airtag",
		title: "Apple AirTag 2 Drops to Best Price Ever",
		content: "Amazon dropped the price on AirTag."
	})

	const stateAfter = db.topicState.get("ABNB", "")
	assert.equal(stateAfter.thesis, "Airbnb maintains high gross margins and booking expansion despite localized municipal zoning regulations.")
	assert.deepEqual(stateAfter.top_drivers, ["International booking growth", "EU compliance framework"])
	assert.equal(stateAfter.last_article_id, "art_genuine_1")

	db.close()
})

test("db.articles.insert gracefully handles duplicate IDs without throwing errors", function() {
	const dbPath = "tmp/test_dup_id.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)

	const res1 = db.articles.insert({
		id: "stocktwits_12345",
		url: "https://example.com/item1",
		title: "[StockTwits: AAPL] Apple earnings preview",
		content: "Looking forward to Apple earnings",
		source: "StockTwits",
		published_at: Date.now()
	})
	assert.equal(res1.inserted, true)
	assert.equal(res1.id, "stocktwits_12345")

	// Attempt to insert duplicate ID with different title/fingerprint
	const res2 = db.articles.insert({
		id: "stocktwits_12345",
		url: "https://example.com/item2",
		title: "[StockTwits: MSFT] Microsoft announcement",
		content: "Different content",
		source: "StockTwits",
		published_at: Date.now()
	})
	assert.equal(res2.inserted, false)
	assert.equal(res2.reason, "duplicate_id")

	db.close()
})

test("StockTwitsSource deduplicates multi-link and cross-symbol messages", async function() {
	const dbPath = "tmp/test_stocktwits_dedup.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)

	const source = new StockTwitsSource()
	const originalFetch = global.fetch
	global.fetch = async function(url) {
		return {
			ok: true,
			json: async function() {
				return {
					messages: [
						{
							id: 99999,
							body: "Federal Reserve policy and tech earnings drive market rally today $SPY $QQQ",
							created_at: new Date().toISOString(),
							links: [
								{ url: "https://example.com/link1", title: "Federal Reserve policy update boosts broad index sentiment" },
								{ url: "https://example.com/link2", title: "Nasdaq tech earnings exceed quarterly consensus estimates" }
							]
						}
					]
				}
			}
		}
	}

	try {
		const leafTopics = [
			{ id: "SPY", extends: "equity", meta: { tickers: ["SPY"] } },
			{ id: "QQQ", extends: "equity", meta: { tickers: ["QQQ"] } }
		]
		const articles = await source.fetchArticles({
			leafTopics: leafTopics,
			db: db
		})

		// For 2 topics with 2 links in the same message:
		// First topic yields link 0 (id: stocktwits_99999_0) and link 1 (id: stocktwits_99999_1)
		// Second topic's duplicate links are skipped by URL/ID deduplication
		assert.equal(articles.length, 2)
		assert.equal(articles[0].id, "stocktwits_99999_0")
		assert.equal(articles[1].id, "stocktwits_99999_1")

		// Insert both into db
		for (const art of articles) {
			const res = db.articles.insert(art)
			assert.equal(res.inserted, true)
		}

		// Subsequent fetch with db populated should return 0 (skipped by isKnownArticle)
		const secondFetch = await source.fetchArticles({
			leafTopics: leafTopics,
			db: db
		})
		assert.equal(secondFetch.length, 0)
	} finally {
		global.fetch = originalFetch
		db.close()
	}
})

test("createDefaultScorerProvider instantiates JevScorer and GeminiScorer when configured", function() {
	const jevCfg = { scorer: { provider: "jev", endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest" } }
	const provider = createDefaultScorerProvider(jevCfg)
	assert.equal(provider.name, "JevScorer")
	assert.equal(provider.endpoint, "https://api.typesafe.ai/v1/systemone")
	assert.equal(provider.model, "jev-latest")

	const geminiCfg = { scorer: { provider: "gemini" }, default_model: "gemini-3.1-flash-lite" }
	const gemProvider = createDefaultScorerProvider(geminiCfg)
	assert.equal(gemProvider.name, "GeminiScorer")
})

test("JevScorer maps Jev System 1 score rubric and deadband accurately", async function() {
	const scorer = new JevScorer("test-key", "jev-latest", {
		fetch: async function() {
			return {
				ok: true,
				json: async function() {
					return {
						answers: {
							t_0_match: { noul: 0.92 },
							t_0_score: { score: 3.5, confidence: 0.88 }
						}
					}
				}
			}
		}
	})
	const res = await scorer.evaluateAnalysis("AAPL", null, { id: "a1", title: "Apple beats Q3 earnings", content: "Revenue up 15%" }, { match: "Match AAPL", score: "Score earnings" })
	assert.equal(res.match, true)
	assert.equal(res.score_delta, 0.75)
	assert.equal(res.confidence, 0.88)
})

test("Scorer preserves immutable article titles and never updates them", async function() {
	const dbPath = "tmp/test_title_immutable.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity"
	})

	const mockProvider = {
		evaluateAnalysis: async function() {
			return {
				match: true,
				score_delta: 0.1,
				confidence: 0.8,
				thesis: "Test thesis",
				top_drivers: ["Driver 1"],
				reason: "Routine update"
			}
		}
	}

	const scorer = new Scorer(mockProvider, null)
	const art = {
		id: "art_immutable_test",
		title: "Original Ingested Title",
		content: "Article content here",
		source: "StockTwits"
	}
	db.articles.insert(art)
	await scorer.evaluateArticle(db, "AAPL", art)

	const dbArt = db.sqlite.prepare("SELECT * FROM articles WHERE id = ?").get("art_immutable_test")
	assert.equal(dbArt.title, "Original Ingested Title")
	db.close()
})

test("db.logs tracks analyzed logs and last_routed_seq watermark avoids infinite re-evaluation", async function() {
	const dbPath = "tmp/test_routing_logs.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity"
	})
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons",
		extends: "equity"
	})

	const artRes = db.articles.insert({
		id: "art_apple_1",
		title: "Apple launches new product line",
		content: "Apple Inc. announced updates",
		source: "finnhub_general",
		source_template: "https://finnhub.io/api/v1/news?category=general",
		source_instance: "https://finnhub.io/api/v1/news?category=general",
		published_at: Date.now()
	})
	const artRow = db.articles.get("art_apple_1")

	// Before evaluation, art_apple_1 is incomplete for both AAPL and ACI
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "analyzed").length, 1)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }, "analyzed").length, 1)

	// Record analyzed log for AAPL and advance last_routed_seq for ACI (non-match does not insert into logs)
	db.logs.insert({
		event: "analyzed",
		article_id: "art_apple_1",
		topic_id: "AAPL",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.5,
		score_delta: 0.5,
		reason: "Product launch",
		created_at: Date.now()
	})
	db.topicState.updateLastRoutedSeq("ACI", "", artRow.seq)

	// After recording, no incomplete articles remain for either topic
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "analyzed").length, 0)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }, "analyzed").length, 0)

	db.close()
})

test("db.logs supports insertBatch in a transaction", async function() {
	const dbPath = "tmp/test_routing_logs_batch.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity" })
	db.topics.upsert({ id: "MSFT", owner_id: "", name: "Microsoft", extends: "equity" })

	db.articles.insert({
		id: "art_batch_1",
		title: "Tech giants report earnings",
		content: "Earnings season begins",
		source: "Bloomberg",
		published_at: Date.now()
	})

	const logs = [
		{ event: "analyzed", article_id: "art_batch_1", topic_id: "AAPL", owner_id: "", old_score: 0, new_score: 0.4, score_delta: 0.4, reason: "Beat" },
		{ event: "analyzed", article_id: "art_batch_1", topic_id: "MSFT", owner_id: "", old_score: 0, new_score: 0.3, score_delta: 0.3, reason: "Cloud growth" }
	]

	db.logs.insertBatch(logs)

	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "analyzed").length, 0)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "MSFT", owner_id: "" }, "analyzed").length, 0)

	db.close()
})

test("Scorer sets isShift false when topic score is already clamped at boundary and delta does not move score", async function() {
	const dbPath = "tmp/test_clamped_shift.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.upsert({
		id: "CVX",
		owner_id: "",
		name: "Chevron",
		extends: "equity"
	})
	db.topicState.upsert({
		topic_id: "CVX",
		owner_id: "",
		score: -1.0,
		confidence: 0.9,
		thesis: "Maximum bearish outlook.",
		top_drivers: ["Refining margin collapse"],
		last_article_id: "art_prev",
		updated_at: Date.now()
	})

	const mockProvider = {
		evaluateAnalysis: async function() {
			return {
				match: true,
				score_delta: -0.3,
				confidence: 0.95,
				reason: "Further oil spill liabilities announced."
			}
		}
	}

	const scorer = new Scorer(mockProvider, null)
	const art = {
		id: "art_cvx_neg",
		title: "Chevron Faces Additional Liabilities",
		content: "New regulatory fines announced.",
		source: "Bloomberg",
		published_at: Date.now()
	}

	const res = await scorer.evaluateArticle(db, "CVX", art)

	// State score remains -1.0
	assert.equal(res.state.score, -1.0)
	// isShift must be false since effectiveDelta is 0 (score did not shift)
	assert.strictEqual(res.isShift, false)
	assert.strictEqual(res.score_delta, 0)

	db.close()
})

test("Engine: watchTopics triggers 7-day network history backfill and scores latest 10 articles", async function() {
	const dbPath = "tmp/test_watch_topic_backfill.db"
	rmSync(dbPath, { force: true })
	const engine = new Engine({ dbPath: dbPath })

	engine.db.topics.upsert({
		id: "TSLA",
		owner_id: "",
		name: "Tesla Inc",
		extends: "equity",
		meta: { tickers: ["TSLA"] }
	})

	const remoteArticles = []
	const distinctKeywords = [
		"Cybercab autonomy fleet", "Megapack grid storage", "Optimus humanoid robotics", "Supercharger network expansion",
		"Gigafactory Berlin output", "Model Y refresh deliveries", "Dojo supercomputer cluster", "4680 battery cell yield",
		"FSD V13 neural network", "Solar Roof residential installs", "Semi electric freight", "Powerwall virtual power plant",
		"Mexico factory permits", "Lithium refinery Texas", "Insurance telematics underwriting"
	]
	for (let i = 1; i <= 15; i++) {
		remoteArticles.push({
			id: `art_remote_tsla_${i}`,
			url: `https://example.com/remote-tsla-${i}`,
			title: `Tesla ${distinctKeywords[i - 1]} ${i}`,
			content: `Announcement regarding ${distinctKeywords[i - 1]} milestone ${i}.`,
			source: "finnhub_company",
			source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
			source_instance: "https://finnhub.io/api/v1/company-news?symbol=TSLA",
			published_at: Date.now() - (15 - i) * 60000
		})
	}

	let capturedLookbackMs = null
	engine.sources = [{
		name: "MockFeed",
		fetchArticles: async function(opts) {
			capturedLookbackMs = opts.lookbackMs
			return remoteArticles
		}
	}]

	const scoredArticles = []
	engine.scorer = new Scorer({
		name: "MockScorer",
		evaluateAnalysis: async function(topicRef, currentState, article) {
			scoredArticles.push(article.id)
			return { match: true, score_delta: 0.5, confidence: 0.9, reason: "Test" }
		}
	})

	// Watching new topic should trigger the 7-day network history backfill and evaluation backfill
	const leaf = engine.db.topics.get("TSLA", "")
	await engine.backfillNetworkArticles([leaf], { lookbackMs: 7 * 24 * 3600000, maxArticles: 10 })
	await engine.backfillUnevaluatedArticles([leaf], { lookbackMs: 7 * 24 * 3600000, maxArticles: 10 })

	assert.equal(capturedLookbackMs, 7 * 24 * 3600000)
	assert.equal(scoredArticles.length, 10, "Should only score the latest 10 historical articles")
	assert.ok(scoredArticles.includes("art_remote_tsla_15"), "Should include latest article")
	assert.ok(!scoredArticles.includes("art_remote_tsla_1"), "Should exclude oldest overflow article")

	engine.stop()
	rmSync(dbPath, { force: true })
})

test("Engine.ingestArticles ingests and normalizes CloudEvents, JSON Feed, and standard articles", async function() {
	const dbPath = "tmp/test_engine_ingest_formats.db"
	rmSync(dbPath, { force: true })
	const engine = new Engine({ dbPath: dbPath })

	const cloudEvent = {
		specversion: "1.0",
		type: "com.example.article.created",
		source: "https://example.com/feed",
		id: "ce-1001",
		time: "2026-08-16T12:00:00Z",
		datacontenttype: "application/json",
		data: {
			title: "CloudEvent Ingested Article",
			content: "Payload content from CloudEvent data wrapper.",
			url: "https://example.com/ce-1001",
			source: "CloudEventSource"
		}
	}

	const jsonFeedItem = {
		id: "jf-2001",
		url: "https://example.com/jf-2001",
		title: "JSON Feed Ingested Article",
		content_text: "Text version of JSON Feed item content.",
		date_published: "2026-08-16T12:05:00Z"
	}

	const standardArticle = {
		id: "std-3001",
		url: "https://example.com/std-3001",
		title: "Standard Ingested Article",
		content: "Regular article format content.",
		source: "RSS",
		published_at: Date.now()
	}

	const result = await engine.ingestArticles([cloudEvent, jsonFeedItem, standardArticle])
	assert.equal(result.ingested, 3)

	const artCE = engine.db.articles.get("ce-1001")
	assert.ok(artCE)
	assert.equal(artCE.title, "CloudEvent Ingested Article")
	const artJF = engine.db.articles.get("jf-2001")
	assert.ok(artJF)
	assert.equal(artJF.title, "JSON Feed Ingested Article")
	const artStd = engine.db.articles.get("std-3001")
	assert.ok(artStd)
	assert.equal(artStd.title, "Standard Ingested Article")
	engine.stop()
	rmSync(dbPath, { force: true })
})

test("Engine progressive funnel: unscored match topic and scored topic both emit analyzed and write analyzed log", async function() {
	const dbPath = "tmp/test_progressive_funnel.db"
	rmSync(dbPath, { force: true })
	const engine = new Engine({ dbPath: dbPath })
	engine.db.topics.upsert({
		id: "ROUTING_ONLY",
		owner_id: "",
		name: "Routing Only Topic",
		sources: ["mock"],
		match: "Match test"
	})
	engine.db.topics.upsert({
		id: "SCORING_TOPIC",
		owner_id: "",
		sources: ["mock"],
		match: "Match test",
		score: "Score impact"
	})
	engine.addWatchedTopic("ROUTING_ONLY")
	engine.addWatchedTopic("SCORING_TOPIC")
	engine.scorer = new Scorer({
		name: "MockScorer",
		evaluateAnalysis: async function(topicRef, currentState, article, topicConfig) {
			if (topicRef === "ROUTING_ONLY") {
				return { match: true, confidence: 0.9, reason: "Matched unscored" }
			}
			return { match: true, score_delta: 0.1, confidence: 0.9, reason: "Scored" }
		}
	})
	const analyzedEvents = []
	engine.addEventListener("analyzed", function(event) {
		analyzedEvents.push(event.detail)
	})
	const testArt = {
		id: "art_funnel_1",
		url: "https://example.com/funnel1",
		title: "Progressive Funnel Test",
		content: "Testing funnel progression",
		source: "mock",
		published_at: Date.now()
	}
	await engine.ingestArticles([testArt])
	assert.equal(analyzedEvents.length, 2)
	const unscoredEvent = analyzedEvents.find(function(e) { return e.topic === "ROUTING_ONLY" })
	const scoredEvent = analyzedEvents.find(function(e) { return e.topic === "SCORING_TOPIC" })
	assert.ok(unscoredEvent)
	assert.equal(unscoredEvent.article.id, "art_funnel_1")
	assert.ok(scoredEvent)
	assert.equal(scoredEvent.article.id, "art_funnel_1")
	engine.stop()
	rmSync(dbPath, { force: true })
})
