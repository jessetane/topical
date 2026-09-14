import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { Store } from "../store.js"
import { resolveSymbolMetadata, isArticleRelevantToSymbol, buildSearchQuery, formatSymbolLabel } from "../resolver.js"
import { RssSource } from "../sources/rss.js"
import { StockTwitsSource } from "../sources/stocktwits.js"
import { SentinelEngine } from "../index.js"
import { Router } from "../router.js"
import { Scorer, createDefaultScorerProvider } from "../scorer.js"
import { NativeScorer } from "../scorers/native.js"
import { VectorRouter } from "../routers/vector.js"
import { getScorerMaxWords, getSourceConfig } from "../config.js"

test("symbol_metadata lazily creates DB records and stores company names", async function() {
	const dbPath = "tmp/test_sentinel_meta.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)

	store.upsertCikMapping("0000072333", "WU", "WESTERN UNION CO")

	const meta = await resolveSymbolMetadata("WU", store)
	assert.equal(meta.symbol, "WU")
	assert.equal(meta.company_name, "Western Union")

	const dbMeta = store.getSymbolMetadata("WU")
	assert.ok(dbMeta)
	assert.equal(dbMeta.company_name, "Western Union")

	const query = await buildSearchQuery("WU", store)
	assert.equal(query, '"Western Union" OR "$WU"')

	const label = await formatSymbolLabel("WU", store)
	assert.equal(label, "WU (Western Union)")

	store.close()
})

test("isArticleRelevantToSymbol filters false positive names and matches real company news", function() {
	const dbPath = "tmp/test_sentinel_relevance.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	store.upsertSymbolMetadata({
		symbol: "WU",
		company_name: "Western Union",
		search_query: '"Western Union" OR "$WU"',
		keywords: ["Western Union", "$WU"]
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
		const rel = isArticleRelevantToSymbol(art, "WU", store)
		assert.equal(rel, false, `Expected false for: "${art.title}"`)
	}

	const truePositives = [
		{ title: "Western Union Reports Second Quarter 2026 Results", content: "The Western Union Company announced revenue of..." },
		{ title: "$WU Stock Rises on Remittance Surge", content: "Western Union stock ticker WU gained 3% today." },
		{ title: "Global Money Transfer Industry Updates: Western Union (NYSE: WU)", content: "Western Union expands its cross-border services." }
	]

	for (const art of truePositives) {
		const rel = isArticleRelevantToSymbol(art, "WU", store)
		assert.equal(rel, true, `Expected true for: "${art.title}"`)
	}

	store.close()
})

test("RssSource uses resolver queries and pre-filters false positives", async function() {
	const dbPath = "tmp/test_sentinel_rss.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	store.upsertSymbolMetadata({
		symbol: "WU",
		company_name: "Western Union",
		search_query: '"Western Union" OR "$WU"',
		keywords: ["Western Union", "$WU"]
	})

	const source = new RssSource()
	const xml = `
		<rss version="2.0">
			<channel>
				<item>
					<title>Jasper Wu Seeks Rezoning For Astoria Project</title>
					<link>https://example.com/jasper-wu</link>
					<pubDate>Wed, 12 Aug 2026 12:00:00 GMT</pubDate>
					<description>Jasper Wu filed rezoning application.</description>
				</item>
				<item>
					<title>Western Union Announces Quarterly Dividend</title>
					<link>https://example.com/wu-dividend</link>
					<pubDate>Wed, 12 Aug 2026 12:05:00 GMT</pubDate>
					<description>Western Union announced a dividend payment.</description>
				</item>
			</channel>
		</rss>
	`

	const parsed = source.parseXml(xml)
	assert.equal(parsed.length, 2)

	const item1Rel = isArticleRelevantToSymbol({ title: parsed[0].title, content: parsed[0].description }, "WU", store)
	const item2Rel = isArticleRelevantToSymbol({ title: parsed[1].title, content: parsed[1].description }, "WU", store)

	assert.equal(item1Rel, false)
	assert.equal(item2Rel, true)

	store.close()
})

test("SentinelEngine backfill skips non-relevant articles without scoring", async function() {
	const dbPath = "tmp/test_sentinel_backfill.db"
	rmSync(dbPath, { force: true })
	const engine = new SentinelEngine({ dbPath: dbPath, topics: ["WU"] })
	engine.router = new Router(new VectorRouter())

	engine.store.upsertTopic({
		id: "WU",
		owner_id: "",
		name: "Western Union",
		extends: "EQUITY",
		tickers: ["WU"],
		keywords: ["Western Union", "$WU"]
	})

	engine.store.insertArticle({
		id: "art_jasper_wu",
		url: "https://example.com/jasper-wu",
		title: "Jasper Wu Seeks Rezoning For 214-Unit Astoria Project",
		content: "Jasper Wu announced plans...",
		source: "Test",
		published_at: Date.now() - 1000
	})

	engine.store.insertArticle({
		id: "art_western_union",
		url: "https://example.com/western-union",
		title: "Western Union Reports Strong Earnings",
		content: "The Western Union Company published earnings report.",
		source: "Test",
		published_at: Date.now()
	})

	let scoredArticles = []
	engine.scorer = {
		provider: { name: "MockScorer" },
		processArticle: async function(store, symbol, article) {
			scoredArticles.push(article.id)
			store.insertEvaluationLog({
				article_id: article.id,
				symbol: symbol,
				old_score: 0.0,
				new_score: 0.8,
				score_delta: 0.8,
				significance: "HIGH",
				reason: "Test",
				created_at: Date.now()
			})
			return { thesis: { symbol: symbol, score: 0.8 } }
		}
	}

	await engine.backfillUnevaluatedArticles(["WU"])

	assert.equal(scoredArticles.length, 1)
	assert.equal(scoredArticles[0], "art_western_union")

	engine.stop()
})

test("Scorer passes enriched context (metadata, recent trajectory, catalysts) to provider", async function() {
	const dbPath = "tmp/test_sentinel_context.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	store.upsertTopic({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "EQUITY",
		tickers: ["AAPL"],
		keywords: ["Apple Inc", "$AAPL"]
	})
	store.upsertThesis({
		topic_id: "AAPL",
		owner_id: "",
		score: 0.3,
		confidence: 0.8,
		thesis_summary: "Initial bullish setup",
		top_drivers: JSON.stringify(["Strong iPhone demand"]),
		last_article_id: "art_1",
		updated_at: Date.now() - 3600000
	})
	store.insertArticle({
		id: "art_1",
		url: "https://example.com/art1",
		title: "Apple Reports Strong Services Revenue",
		content: "Services revenue grew 12%",
		source: "Bloomberg",
		published_at: Date.now() - 3600000
	})
	store.insertEvaluationLog({
		article_id: "art_1",
		symbol: "AAPL",
		old_score: 0.0,
		new_score: 0.3,
		score_delta: 0.3,
		significance: "MEDIUM",
		reason: "Services growth confirmed",
		created_at: Date.now() - 3600000
	})
	const recentLogs = store.getRecentEvaluationLogsForSymbol("AAPL", 3)
	assert.equal(recentLogs.length, 1)
	assert.equal(recentLogs[0].article_title, "Apple Reports Strong Services Revenue")
	assert.equal(recentLogs[0].article_source, "Bloomberg")
	assert.equal(recentLogs[0].reason, "Services growth confirmed")
	let capturedContext = null
	const mockProvider = {
		name: "MockContextScorer",
		evaluateThesis: async function(symbol, currentThesis, article, context) {
			capturedContext = context
			return {
				score: 0.5,
				confidence: 0.85,
				thesis_summary: "Upgraded thesis with supply chain data",
				top_drivers: ["Strong iPhone demand", "Supply chain ramp"],
				score_delta: 0.2,
				significance: "MEDIUM",
				reason: "Supplier ramp confirms product momentum",
				clean_title: "Apple Supplier Boosts Output"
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
		published_at: Date.now()
	}
	const result = await scorer.processArticle(store, "AAPL", newArticle)
	assert.ok(result.thesis)
	assert.equal(result.thesis.score, 0.5)
	assert.ok(capturedContext)
	assert.equal(capturedContext.metadata.company_name, "Apple Inc.")
	assert.equal(capturedContext.recentLogs.length, 1)
	assert.equal(capturedContext.recentLogs[0].score_delta, 0.3)
	const logsAfter = store.getRecentEvaluationLogsForSymbol("AAPL", 3)
	assert.equal(logsAfter.length, 2)
	assert.equal(logsAfter[0].article_id, "art_2")
	store.close()
})

test("Scorer preserves thesis_summary, top_drivers, and last_article_id on zero-delta/low-significance noise", async function() {
	const dbPath = "tmp/test_sentinel_thesis_protect.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	store.upsertTopic({
		id: "ABNB",
		owner_id: "",
		name: "Airbnb",
		extends: "EQUITY",
		tickers: ["ABNB"],
		keywords: ["Airbnb"]
	})
	store.upsertThesis({
		topic_id: "ABNB",
		owner_id: "",
		score: 0.15,
		confidence: 0.85,
		thesis_summary: "Airbnb maintains high gross margins and booking expansion despite localized municipal zoning regulations.",
		top_drivers: ["International booking growth", "EU compliance framework"],
		last_article_id: "art_genuine_1",
		updated_at: Date.now() - 3600000
	})
	store.insertArticle({
		id: "art_noise_airtag",
		title: "Apple AirTag 2 Drops to Best Price Ever",
		content: "Amazon dropped the price on AirTag.",
		source: "RSS",
		published_at: Date.now()
	})

	const mockProvider = {
		evaluateThesis: async function() {
			return {
				score: 0.15,
				confidence: 0.85,
				thesis_summary: "Apple AirTag 2 Drops to Best Price Ever",
				top_drivers: ["Apple AirTag 2 Drops to Best Price Ever"],
				significance: "LOW",
				reason: "Article is about Apple AirTag and is irrelevant to Airbnb.",
				clean_title: "Apple AirTag 2 Drops to Best Price Ever"
			}
		}
	}

	const scorer = new Scorer(mockProvider, null)
	const res = await scorer.processArticle(store, "ABNB", {
		id: "art_noise_airtag",
		title: "Apple AirTag 2 Drops to Best Price Ever",
		content: "Amazon dropped the price on AirTag."
	})

	const thesisAfter = store.getThesis("ABNB", "")
	// Core narrative and catalysts MUST be preserved from the established thesis
	assert.equal(thesisAfter.thesis_summary, "Airbnb maintains high gross margins and booking expansion despite localized municipal zoning regulations.")
	assert.deepEqual(thesisAfter.top_drivers, ["International booking growth", "EU compliance framework"])
	// last_article_id MUST remain unchanged
	assert.equal(thesisAfter.last_article_id, "art_genuine_1")

	store.close()
})

test("Store.insertArticle gracefully handles duplicate IDs without throwing errors", function() {
	const dbPath = "tmp/test_sentinel_dup_id.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)

	const res1 = store.insertArticle({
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
	const res2 = store.insertArticle({
		id: "stocktwits_12345",
		url: "https://example.com/item2",
		title: "[StockTwits: MSFT] Microsoft announcement",
		content: "Different content",
		source: "StockTwits",
		published_at: Date.now()
	})
	assert.equal(res2.inserted, false)
	assert.equal(res2.reason, "duplicate_id")

	store.close()
})

test("StockTwitsSource deduplicates multi-link and cross-symbol messages", async function() {
	const dbPath = "tmp/test_sentinel_stocktwits_dedup.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)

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
							body: "Check these updates $SPY $QQQ",
							created_at: new Date().toISOString(),
							links: [
								{ url: "https://example.com/link1", title: "Link 1" },
								{ url: "https://example.com/link2", title: "Link 2" }
							]
						}
					]
				}
			}
		}
	}

	try {
		const leafTopics = [
			{ id: "SPY", extends: "EQUITY", tickers: ["SPY"] },
			{ id: "QQQ", extends: "EQUITY", tickers: ["QQQ"] }
		]
		const articles = await source.fetchArticles({
			leafTopics: leafTopics,
			store: store
		})

		// For 2 topics with 2 links in the same message:
		// First topic yields link 0 (id: stocktwits_99999_0) and link 1 (id: stocktwits_99999_1)
		// Second topic's duplicate links are skipped by URL/ID deduplication
		assert.equal(articles.length, 2)
		assert.equal(articles[0].id, "stocktwits_99999_0")
		assert.equal(articles[1].id, "stocktwits_99999_1")

		// Insert both into store
		for (const art of articles) {
			const res = store.insertArticle(art)
			assert.equal(res.inserted, true)
		}

		// Subsequent fetch with store populated should return 0 (skipped by isKnownArticle)
		const secondFetch = await source.fetchArticles({
			leafTopics: leafTopics,
			store: store
		})
		assert.equal(secondFetch.length, 0)
	} finally {
		global.fetch = originalFetch
		store.close()
	}
})

test("getScorerMaxWords respects article suggestions, source-level JSON config, and engine defaults", function() {
	// 1. Article-level suggested override
	const customArticle = { source: "SEC_EDGAR", max_words: 3500 }
	assert.equal(getScorerMaxWords(customArticle), 3500)

	// 2. Source-level config lookup: SEC (2000 words from config.d/sources/sec.json)
	const secArticle = { source: "SEC_EDGAR" }
	assert.equal(getScorerMaxWords(secArticle), 2000)

	const secLowerArticle = { source: "sec" }
	assert.equal(getScorerMaxWords(secLowerArticle), 2000)

	// 3. Source-level config lookup: RSS (600 words from config.d/sources/rss.json)
	const rssArticle = { source: "yahoo_rss" }
	assert.equal(getScorerMaxWords(rssArticle), 600)

	// 4. Source-level config lookup: Social (200 for stocktwits from config.d/sources/social.json)
	const stocktwitsArticle = { source: "stocktwits" }
	assert.equal(getScorerMaxWords(stocktwitsArticle), 200)

	// 5. Unknown source falls back to engine default (600 words from engine.json)
	const unknownArticle = { source: "unregistered_source" }
	assert.equal(getScorerMaxWords(unknownArticle), 600)

	// 6. Custom engine config fallback
	assert.equal(getScorerMaxWords(unknownArticle, { default_scorer_max_words: 750 }), 750)
})

test("createDefaultScorerProvider instantiates NativeScorer when configured", function() {
	const nativeCfg = { scorer: { provider: "native", endpoint: "http://127.0.0.1:9999/v1/chat/completions", model: "test-model" } }
	const provider = createDefaultScorerProvider(nativeCfg)
	assert.equal(provider.name, "NativeScorer")
	assert.equal(provider.endpoint, "http://127.0.0.1:9999/v1/chat/completions")
	assert.equal(provider.model, "test-model")

	const geminiCfg = { scorer: { provider: "gemini" }, default_model: "gemini-3.1-flash-lite" }
	const gemProvider = createDefaultScorerProvider(geminiCfg)
	assert.equal(gemProvider.name, "GeminiScorer")
})

test("NativeScorer handles autoSpawn=false and availability check gracefully", async function() {
	const scorer = new NativeScorer("http://127.0.0.1:19999/v1/chat/completions", "test-model", { autoSpawn: false })
	const available = await scorer.isAvailable()
	assert.equal(available, false)
	// init should not throw when autoSpawn is false
	await scorer.init()
	scorer.shutdown()
})

test("Scorer preserves immutable article titles and never updates them", async function() {
	const dbPath = "tmp/test_sentinel_title_immutable.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	store.upsertTopic({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "EQUITY"
	})

	const mockProvider = {
		evaluateThesis: async function() {
			return {
				score: 0.1,
				confidence: 0.8,
				thesis_summary: "Test thesis",
				top_drivers: ["Driver 1"],
				significance: "LOW",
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
	store.insertArticle(art)
	await scorer.processArticle(store, "AAPL", art)

	const dbArt = store.db.prepare("SELECT * FROM articles WHERE id = ?").get("art_immutable_test")
	assert.equal(dbArt.title, "Original Ingested Title")
	store.close()
})

test("Store tracks routing_logs and backfill avoids infinite re-routing", async function() {
	const dbPath = "tmp/test_sentinel_routing_logs.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	store.upsertTopic({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "EQUITY"
	})
	store.upsertTopic({
		id: "ACI",
		owner_id: "",
		name: "Albertsons",
		extends: "EQUITY"
	})

	store.insertArticle({
		id: "art_apple_1",
		title: "Apple launches new product line",
		content: "Apple Inc. announced updates",
		source: "Reuters",
		published_at: Date.now()
	})

	// Before routing, art_apple_1 is unrouted for both AAPL and ACI
	assert.equal(store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "routing").length, 1)
	assert.equal(store.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }, "routing").length, 1)

	// Record routing: matched=1 for AAPL, matched=0 for ACI
	store.insertRoutingLog({
		article_id: "art_apple_1",
		topic_id: "AAPL",
		owner_id: "",
		matched: 1,
		meta_json: { provider: "VectorRouter", similarity: 0.85 }
	})
	store.insertRoutingLog({
		article_id: "art_apple_1",
		topic_id: "ACI",
		owner_id: "",
		matched: 0,
		meta_json: { provider: "VectorRouter", similarity: 0.05 }
	})

	// After recording, no unrouted articles remain for either topic
	assert.equal(store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "routing").length, 0)
	assert.equal(store.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }, "routing").length, 0)

	// Matched unscored query finds art_apple_1 for AAPL, but NOT for ACI
	const aaplUnscored = store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "evaluation")
	assert.equal(aaplUnscored.length, 1)
	assert.equal(aaplUnscored[0].id, "art_apple_1")

	const aciUnscored = store.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }, "evaluation")
	assert.equal(aciUnscored.length, 0)

	// Log evaluation for AAPL
	store.insertEvaluationLog({
		article_id: "art_apple_1",
		topic_id: "AAPL",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.5,
		score_delta: 0.5,
		significance: "MODERATE",
		reason: "Product launch",
		created_at: Date.now()
	})

	// Now matched unscored for AAPL is empty as well
	assert.equal(store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "evaluation").length, 0)

	store.close()
})

test("Store supports insertRoutingLogsBatch in a transaction", async function() {
	const dbPath = "tmp/test_sentinel_routing_logs_batch.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	store.upsertTopic({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "EQUITY" })
	store.upsertTopic({ id: "MSFT", owner_id: "", name: "Microsoft", extends: "EQUITY" })

	store.insertArticle({
		id: "art_batch_1",
		title: "Tech giants report earnings",
		content: "Earnings season begins",
		source: "Bloomberg",
		published_at: Date.now()
	})

	const logs = [
		{ article_id: "art_batch_1", topic_id: "AAPL", owner_id: "", matched: 1, meta_json: { provider: "Router" } },
		{ article_id: "art_batch_1", topic_id: "MSFT", owner_id: "", matched: 0, meta_json: { provider: "Router" } }
	]

	store.insertRoutingLogsBatch(logs)

	assert.equal(store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "routing").length, 0)
	assert.equal(store.getIncompleteArticlesForTopic({ id: "MSFT", owner_id: "" }, "routing").length, 0)

	const aaplUnscored = store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "evaluation")
	assert.equal(aaplUnscored.length, 1)
	assert.equal(aaplUnscored[0].id, "art_batch_1")

	const msftUnscored = store.getIncompleteArticlesForTopic({ id: "MSFT", owner_id: "" }, "evaluation")
	assert.equal(msftUnscored.length, 0)

	store.close()
})

test("Scorer suppresses shiftEvent when topic score is already clamped at boundary and delta does not move score", async function() {
	const dbPath = "tmp/test_sentinel_clamped_shift.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	store.upsertTopic({
		id: "CVX",
		owner_id: "",
		name: "Chevron",
		extends: "EQUITY"
	})
	store.upsertThesis({
		topic_id: "CVX",
		owner_id: "",
		score: -1.0,
		confidence: 0.9,
		thesis_summary: "Maximum bearish outlook.",
		top_drivers: ["Refining margin collapse"],
		last_article_id: "art_prev",
		updated_at: Date.now()
	})

	const mockProvider = {
		evaluateThesis: async function() {
			return {
				score_delta: -0.3,
				confidence: 0.95,
				significance: "CRITICAL",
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

	const res = await scorer.processArticle(store, "CVX", art)

	// Thesis score remains -1.0
	assert.equal(res.thesis.score, -1.0)
	// shiftEvent must be null since effectiveDelta is 0 (score did not shift)
	assert.strictEqual(res.shiftEvent, null)

	store.close()
})

test("SentinelEngine: watchTopics triggers 7-day network history backfill and scores latest 10 articles", async function() {
	const dbPath = "tmp/test_watch_topic_backfill.db"
	rmSync(dbPath, { force: true })
	const engine = new SentinelEngine({ dbPath: dbPath })

	engine.store.upsertTopic({
		id: "TSLA",
		owner_id: "",
		name: "Tesla Inc",
		extends: "EQUITY",
		tickers: ["TSLA"],
		keywords: ["Tesla"]
	})

	const remoteArticles = []
	for (let i = 1; i <= 15; i++) {
		remoteArticles.push({
			id: `art_remote_tsla_${i}`,
			url: `https://example.com/remote-tsla-${i}`,
			title: `Tesla Quarterly Update ${i}`,
			content: `Details regarding quarterly metric ${i} performance.`,
			source: "MockFeed",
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

	engine.router = {
		provider: { name: "MockRouter" },
		routeArticles: async function(articles, leafTopics) {
			const matches = new Map()
			for (const art of articles) {
				matches.set(art.id, ["TSLA"])
			}
			return matches
		}
	}

	const scoredArticles = []
	engine.scorer = {
		provider: { name: "MockScorer" },
		processArticle: async function(store, symbol, article) {
			scoredArticles.push(article.id)
			store.insertEvaluationLog({
				article_id: article.id,
				symbol: symbol,
				old_score: 0.0,
				new_score: 0.5,
				score_delta: 0.5,
				significance: "MODERATE",
				reason: "Test",
				created_at: Date.now()
			})
			return { thesis: { symbol: symbol, score: 0.5 } }
		}
	}

	// Watching new topic should trigger the 7-day network history backfill and evaluation backfill
	const leaf = engine.store.getTopic("TSLA", "")
	await engine.backfillNetworkArticles([leaf], { lookbackMs: 7 * 24 * 3600000, maxArticles: 10 })
	await engine.backfillUnevaluatedArticles([leaf], { lookbackMs: 7 * 24 * 3600000, maxArticles: 10 })

	assert.equal(capturedLookbackMs, 7 * 24 * 3600000)
	assert.equal(scoredArticles.length, 10, "Should only score the latest 10 historical articles")
	assert.ok(scoredArticles.includes("art_remote_tsla_15"), "Should include latest article")
	assert.ok(!scoredArticles.includes("art_remote_tsla_1"), "Should exclude oldest overflow article")

	engine.stop()
	rmSync(dbPath, { force: true })
})

test("SentinelEngine.ingestArticles ingests and normalizes CloudEvents, JSON Feed, and standard articles", async function() {
	const dbPath = "tmp/test_ingest_formats.db"
	rmSync(dbPath, { force: true })
	const engine = new SentinelEngine({ dbPath: dbPath })
	const eventsCaptured = []
	engine.on("article_ingested", function(detail) {
		eventsCaptured.push(detail)
	})
	const cloudEvent = {
		specversion: "1.0",
		id: "ce-1001",
		source: "https://github.com/cloudevents",
		type: "com.example.news",
		time: "2026-09-14T00:00:00.000Z",
		data: {
			title: "CloudEvent Ingested Article",
			content: "Payload text from CloudEvent",
			url: "https://example.com/ce-1001"
		}
	}
	const jsonFeed = {
		version: "https://jsonfeed.org/version/1.1",
		title: "Sample Feed",
		items: [
			{
				id: "jf-2001",
				url: "https://example.com/jf-2001",
				title: "JSON Feed Ingested Article",
				content_text: "Payload text from JSON Feed",
				date_published: "2026-09-14T01:00:00.000Z"
			}
		]
	}
	const standardArticle = {
		id: "std-3001",
		url: "https://example.com/std-3001",
		title: "Standard Ingested Article",
		content: "Payload text from standard article",
		source: "rss",
		published_at: Date.now()
	}
	const resCE = await engine.ingestArticles([cloudEvent])
	assert.equal(resCE.ingested, 1)
	const resJF = await engine.ingestArticles(jsonFeed)
	assert.equal(resJF.ingested, 1)
	const resStd = await engine.ingestArticles(standardArticle)
	assert.equal(resStd.ingested, 1)
	assert.equal(eventsCaptured.length, 3)
	const artCE = engine.store.getArticle("ce-1001")
	assert.ok(artCE)
	assert.equal(artCE.title, "CloudEvent Ingested Article")
	const artJF = engine.store.getArticle("jf-2001")
	assert.ok(artJF)
	assert.equal(artJF.title, "JSON Feed Ingested Article")
	const artStd = engine.store.getArticle("std-3001")
	assert.ok(artStd)
	assert.equal(artStd.title, "Standard Ingested Article")
	engine.stop()
	rmSync(dbPath, { force: true })
})

test("SentinelEngine progressive funnel: routing-only topic emits routed and writes eval log, topic with analysis enqueues to scoring", async function() {
	const dbPath = "tmp/test_progressive_funnel.db"
	rmSync(dbPath, { force: true })
	const engine = new SentinelEngine({ dbPath: dbPath })
	engine.store.upsertTopic({
		id: "ROUTING_ONLY",
		owner_id: "",
		name: "Routing Only Topic",
		routing: { threshold: 0.3 }
	})
	engine.store.upsertTopic({
		id: "SCORING_TOPIC",
		owner_id: "",
		name: "Scoring Topic",
		routing: { threshold: 0.3 },
		analysis: { rules: "Score impact" }
	})
	engine.explicitTopics.add("ROUTING_ONLY")
	engine.explicitTopics.add("SCORING_TOPIC")
	engine.watchedTopics.add("ROUTING_ONLY")
	engine.watchedTopics.add("SCORING_TOPIC")
	engine.router = {
		provider: { name: "MockRouter" },
		routeArticles: async function(articles) {
			const matches = new Map()
			for (const a of articles) {
				matches.set(a.id, ["ROUTING_ONLY", "SCORING_TOPIC"])
			}
			return matches
		}
	}
	const scored = []
	engine.scorer = {
		provider: { name: "MockScorer" },
		processArticle: async function(store, topicRef, article) {
			scored.push({ topic: topicRef, articleId: article.id })
			return {
				topicId: "SCORING_TOPIC",
				ownerId: "",
				analyzed: { reason: "Scored" },
				score_delta: 0.1,
				isShift: true
			}
		}
	}
	const routedEvents = []
	engine.on("routed", function(detail) {
		routedEvents.push(detail)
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
	assert.equal(routedEvents.length, 1)
	assert.equal(routedEvents[0].topic, "ROUTING_ONLY")
	assert.equal(routedEvents[0].article.id, "art_funnel_1")
	const routingOnlyLogs = engine.store.getRecentEvaluationLogsForTopic("ROUTING_ONLY", "", 10)
	assert.equal(routingOnlyLogs.length, 1)
	assert.equal(routingOnlyLogs[0].reason, "Routing match")
	assert.equal(scored.length, 1)
	assert.equal(scored[0].topic, "SCORING_TOPIC")
	assert.equal(scored[0].articleId, "art_funnel_1")
	engine.stop()
	rmSync(dbPath, { force: true })
})



