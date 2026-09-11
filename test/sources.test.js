import test from "node:test"
import assert from "node:assert/strict"
import { FinnhubSource } from "../sources/finnhub.js"
import { RedditSource } from "../sources/reddit.js"
import { RssSource } from "../sources/rss.js"
import { SecSource } from "../sources/sec.js"
import { StockTwitsSource } from "../sources/stocktwits.js"
import { isArticleSourceAllowedForTopic, extractTopicTickers, interpolateTopicTemplate } from "../resolver.js"
import { Router } from "../router.js"
import { SemanticDeduplicator } from "../dedup.js"
import { createDb } from "../db/index.js"
import { Store } from "../store.js"

function validateArticleShape(art) {
	assert.ok(art.id, "Article must have an id")
	assert.ok(art.url, "Article must have a url")
	assert.ok(art.title, "Article must have a title")
	assert.ok(typeof art.content === "string", "Article content must be a string")
	assert.ok(art.source, "Article must have a source name")
	assert.ok(typeof art.published_at === "number", "published_at must be a timestamp number")
}

test("FinnhubSource: gracefully handles 503 Service Unavailable without throwing", async function() {
	const source = new FinnhubSource("test_api_key")
	const originalFetch = globalThis.fetch
	globalThis.fetch = async function() {
		return {
			status: 503,
			ok: false,
			statusText: "Service Unavailable",
			headers: { get: function() { return null } },
			json: async function() { return { error: "Service Unavailable" } },
			text: async function() { return "Service Unavailable" }
		}
	}

	try {
		const articles = await source.fetchArticles({ leafTopics: [{ id: "AAPL", queries_json: { tickers: ["AAPL"] } }] })
		assert.ok(Array.isArray(articles))
		assert.equal(articles.length, 0)
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: parses general and company news correctly", async function() {
	const source = new FinnhubSource("test_api_key")
	const originalFetch = globalThis.fetch
	globalThis.fetch = async function(url) {
		if (url.includes("/api/v1/news?")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return [
						{
							id: 1001,
							headline: "Fed cuts interest rates",
							summary: "Federal Reserve announced rate reduction today.",
							url: "https://example.com/news/1001",
							source: "Reuters",
							datetime: Math.floor(Date.now() / 1000)
						}
					]
				}
			}
		}
		if (url.includes("/api/v1/company-news?")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return [
						{
							id: 2001,
							headline: "Apple announces quarterly dividend",
							summary: "Apple Inc declared a cash dividend.",
							url: "https://example.com/news/2001",
							source: "Bloomberg",
							datetime: Math.floor(Date.now() / 1000)
						}
					]
				}
			}
		}
		return { status: 404, ok: false, headers: { get: function() { return null } } }
	}

	try {
		const articles = await source.fetchArticles({
			leafTopics: [{ id: "AAPL", queries_json: { tickers: ["AAPL"] } }],
			lookbackMs: 86400000
		})
		assert.equal(articles.length, 2)
		for (const art of articles) {
			validateArticleShape(art)
		}
		assert.equal(articles[0].id, "finnhub_1001")
		assert.equal(articles[1].id, "finnhub_company_2001")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: returns empty array when API key is not configured", async function() {
	const source = new FinnhubSource("")
	const articles = await source.fetchArticles()
	assert.ok(Array.isArray(articles))
	assert.equal(articles.length, 0)
})

test("RedditSource: handles 503 and parses Reddit JSON format", async function() {
	const source = new RedditSource()
	const originalFetch = globalThis.fetch

	globalThis.fetch = async function() {
		return {
			status: 503,
			ok: false,
			statusText: "Service Unavailable",
			headers: { get: function() { return null } },
			text: async function() { return "Service Unavailable" }
		}
	}

	try {
		const errArticles = await source.fetchArticles({ subreddits: ["wallstreetbets"] })
		assert.ok(Array.isArray(errArticles))
		assert.equal(errArticles.length, 0)
	} finally {
		globalThis.fetch = originalFetch
	}

	globalThis.fetch = async function() {
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			json: async function() {
				return {
					data: {
						children: [
							{
								data: {
									id: "wsb123",
									title: "Weekly Discussion Thread",
									selftext: "Daily discussions on equities and derivatives.",
									url: "https://reddit.com/r/wallstreetbets/comments/wsb123",
									permalink: "/r/wallstreetbets/comments/wsb123",
									created_utc: Math.floor(Date.now() / 1000)
								}
							}
						]
					}
				}
			}
		}
	}

	try {
		const articles = await source.fetchArticles({ subreddits: ["wallstreetbets"] })
		assert.equal(articles.length, 1)
		validateArticleShape(articles[0])
		assert.equal(articles[0].id, "reddit_wsb123")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("StockTwitsSource: handles 503 and parses stream messages", async function() {
	const source = new StockTwitsSource()
	const originalFetch = globalThis.fetch

	globalThis.fetch = async function() {
		return {
			status: 503,
			ok: false,
			headers: { get: function() { return null } }
		}
	}

	const leafTopics = [{ id: "TSLA", type: "EQUITY", queries_json: { tickers: ["TSLA"] } }]
	try {
		const errArticles = await source.fetchArticles({ leafTopics })
		assert.ok(Array.isArray(errArticles))
		assert.equal(errArticles.length, 0)
	} finally {
		globalThis.fetch = originalFetch
	}

	globalThis.fetch = async function() {
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			json: async function() {
				return {
					messages: [
						{
							id: 999123,
							body: "Tesla expanding battery production https://example.com/tsla-battery",
							created_at: new Date().toISOString(),
							links: [{ url: "https://example.com/tsla-battery" }]
						}
					]
				}
			}
		}
	}

	try {
		const articles = await source.fetchArticles({ leafTopics })
		assert.equal(articles.length, 1)
		validateArticleShape(articles[0])
		assert.equal(articles[0].id, "stocktwits_999123")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("SecSource: handles 503 and parses Atom entry feeds", async function() {
	const source = new SecSource()
	source.minIntervalMs = 0
	const originalFetch = globalThis.fetch

	globalThis.fetch = async function() {
		return {
			status: 503,
			ok: false,
			headers: { get: function() { return null } }
		}
	}

	const leafTopics = [{ id: "AAPL", type: "EQUITY", sources: ["sec"], queries_json: { tickers: ["AAPL"] } }]
	try {
		const errArticles = await source.fetchArticles({ leafTopics })
		assert.ok(Array.isArray(errArticles))
		assert.equal(errArticles.length, 0)
	} finally {
		globalThis.fetch = originalFetch
	}

	const nowIso = new Date().toISOString()
	const atomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>SEC Filings</title>
  <entry>
    <title>8-K - Current report</title>
    <link href="https://www.sec.gov/Archives/edgar/data/320193/000032019326000100/aapl-8k.htm" />
    <summary type="html">&lt;b&gt;Item 2.02 Results of Operations&lt;/b&gt;</summary>
    <updated>${nowIso}</updated>
  </entry>
</feed>`

	globalThis.fetch = async function() {
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() { return atomXml }
		}
	}

	try {
		const articles = await source.fetchArticles({ leafTopics })
		assert.equal(articles.length, 1)
		validateArticleShape(articles[0])
		assert.ok(articles[0].id.startsWith("sec_"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("RssSource: handles 503 and parses RSS channels", async function() {
	const source = new RssSource()
	const originalFetch = globalThis.fetch

	globalThis.fetch = async function() {
		return {
			status: 503,
			ok: false,
			headers: { get: function() { return null } }
		}
	}

	try {
		const errArticles = await source.fetchArticles({ leafTopics: [{ id: "ENERGY", queries_json: { keywords: ["oil"] } }] })
		assert.ok(Array.isArray(errArticles))
		assert.equal(errArticles.length, 0)
	} finally {
		globalThis.fetch = originalFetch
	}

	const nowUtc = new Date().toUTCString()
	const rssXml = `
		<rss version="2.0">
			<channel>
				<title>Market News</title>
				<item>
					<title>Global crude oil prices stabilize after supply updates</title>
					<link>https://example.com/oil-prices-update</link>
					<pubDate>${nowUtc}</pubDate>
					<description>Crude oil benchmarks held steady on Monday as global refinery operators reported consistent seasonal inventory drawdowns alongside steady demand forecasts from major international industrial consumers and transportation networks worldwide.</description>
					<source>Energy Weekly</source>
				</item>
			</channel>
		</rss>
	`

	globalThis.fetch = async function() {
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() { return rssXml }
		}
	}

	try {
		const articles = await source.fetchArticles({ leafTopics: [{ id: "ENERGY", queries_json: { keywords: ["oil"] } }] })
		assert.equal(articles.length, 1)
		validateArticleShape(articles[0])
		assert.equal(articles[0].title, "Global crude oil prices stabilize after supply updates")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("TokenBucket: enforces minimum spacing between requests to prevent micro-bursts", async function() {
	const { TokenBucket } = await import("../sources/finnhub.js")
	const bucket = new TokenBucket(10, 60000, 50)
	const start = Date.now()

	await bucket.consume()
	await bucket.consume()
	await bucket.consume()

	const elapsed = Date.now() - start
	// 3 consumes with 50ms spacing should take at least ~100ms
	assert.ok(elapsed >= 90, `Expected elapsed time >= 90ms, got ${elapsed}ms`)
})

test("isArticleSourceAllowedForTopic: filters sources by topic configuration", function() {
	const equityTopic = {
		id: "NVDA",
		type: "EQUITY",
		sources: ["finnhub", "sec", "stocktwits", "reddit:stocks", "rss:https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US"]
	}
	const customRssTopic = {
		id: "NYC_RE_PROJECTS",
		type: "CUSTOM",
		sources_json: ["rss:https://newyorkyimby.com/feed/", "rss:https://www.brownstoner.com/feed/"]
	}
	const customEmptyTopic = {
		id: "EMPTY_CUSTOM",
		type: "CUSTOM",
		sources_json: []
	}

	const stocktwitsArt = { id: "stocktwits_123", source: "StockTwits", title: "NVDA looking strong" }
	const finnhubArt = { id: "finnhub_456", source: "Finnhub", title: "Market wrap" }
	const secArt = { id: "sec_789", source: "SEC_EDGAR", title: "8-K Filing", is_sec_filing: true }
	const redditArt = { id: "reddit_101", source: "Reddit", title: "Thoughts on NVDA?" }
	const rssArt = { id: "rss_202", source: "RSS News", title: "New condo development" }

	assert.equal(isArticleSourceAllowedForTopic(equityTopic, stocktwitsArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, finnhubArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, secArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, redditArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, rssArt), true)

	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, stocktwitsArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, finnhubArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, secArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, redditArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, rssArt), true)

	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, stocktwitsArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, finnhubArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, secArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, redditArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, rssArt), false)
})

test("isArticleSourceAllowedForTopic: matches origin sources descriptor and multi-source origins", function() {
	const topicA = { id: "TOPIC_A", type: "CUSTOM", sources: ["rss:https://feed-a.com/rss"] }
	const topicB = { id: "TOPIC_B", type: "CUSTOM", sources: ["rss:https://feed-b.com/rss"] }
	const topicC = { id: "NVDA", type: "EQUITY", sources: ["stocktwits"] }

	const artA = {
		id: "art_a",
		source: "RSS News",
		title: "Feed A article",
		sources: ["rss:https://feed-a.com/rss", "rss:feed-a.com"]
	}
	const dedupedArt = {
		id: "art_multi",
		source: "RSS News",
		title: "Multi-feed article",
		sources: ["rss:https://feed-a.com/rss", "rss:https://feed-b.com/rss"]
	}

	assert.equal(isArticleSourceAllowedForTopic(topicA, artA), true)
	assert.equal(isArticleSourceAllowedForTopic(topicB, artA), false)
	assert.equal(isArticleSourceAllowedForTopic(topicC, artA), false)

	// Deduped article matching both topicA and topicB but not topicC
	assert.equal(isArticleSourceAllowedForTopic(topicA, dedupedArt), true)
	assert.equal(isArticleSourceAllowedForTopic(topicB, dedupedArt), true)
	assert.equal(isArticleSourceAllowedForTopic(topicC, dedupedArt), false)
})

test("Router.routeArticles: prevents non-subscribing topics from being evaluated against foreign sources", async function() {
	const equityTopic = {
		id: "NVDA",
		name: "NVIDIA",
		type: "EQUITY",
		sources: ["stocktwits", "finnhub"]
	}
	const customTopic = {
		id: "NYC_RE_PROJECTS",
		name: "NYC Real Estate",
		type: "CUSTOM",
		sources: ["rss:https://www.brownstoner.com/feed/"]
	}

	let evaluatedCandidateCount = 0
	const mockProvider = {
		routeArticlesBatch: async function(articles, candidateRefs) {
			evaluatedCandidateCount += candidateRefs.length
			const result = new Map()
			for (const art of articles) {
				result.set(art.id, candidateRefs.slice())
			}
			return result
		}
	}

	const stocktwitsArt = {
		id: "st_article_1",
		source: "StockTwits",
		title: "NVDA news on stocktwits"
	}

	const router = new Router(mockProvider)
	const activeLeaves = [equityTopic, customTopic]
	const results = await router.routeArticles([stocktwitsArt], activeLeaves)
	assert.deepEqual(results.get("st_article_1"), ["NVDA"])
	assert.equal(evaluatedCandidateCount, 1)
})

test("Harvesters skip fetching when no active leaf topics declare their source", async function() {
	const customOnlyTopics = [
		{
			id: "NYC_RE_PROJECTS",
			type: "CUSTOM",
			sources: ["rss:https://newyorkyimby.com/feed/"]
		}
	]
	const stSource = new StockTwitsSource()
	const stArticles = await stSource.fetchArticles({ leafTopics: customOnlyTopics })
	assert.equal(stArticles.length, 0)
	const finnhubSource = new FinnhubSource("fake_key")
	const finnhubArticles = await finnhubSource.fetchArticles({ leafTopics: customOnlyTopics })
	assert.equal(finnhubArticles.length, 0)
	const secSource = new SecSource()
	const secArticles = await secSource.fetchArticles({ leafTopics: customOnlyTopics })
	assert.equal(secArticles.length, 0)
})

test("Domain-level RSS matching enables competitor cross-routing across shared providers while isolating niche domains", function() {
	const nvdaTopic = {
		id: "NVDA",
		type: "EQUITY",
		sources: ["rss:https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US"]
	}
	const amdTopic = {
		id: "AMD",
		type: "EQUITY",
		sources: ["rss:https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US"]
	}
	const customRssTopic = {
		id: "NYC_RE_PROJECTS",
		type: "CUSTOM",
		sources: ["rss:https://newyorkyimby.com/feed/"]
	}
	const yahooNewsArt = {
		id: "yahoo_1",
		source: "RSS News",
		title: "Nvidia GPU pricing cuts heat up competition with AMD",
		sources: ["rss:https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA", "rss:feeds.finance.yahoo.com", "rss:yahoo.com"]
	}
	const yimbyArt = {
		id: "yimby_1",
		source: "RSS News",
		title: "Skyscraper topped out in Midtown",
		sources: ["rss:https://newyorkyimby.com/feed/post-1", "rss:newyorkyimby.com"]
	}
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, yahooNewsArt), true)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, yahooNewsArt), true)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, yahooNewsArt), false)
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, yimbyArt), false)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, yimbyArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, yimbyArt), true)
})

test("Domain and provider sources isolate when configured", function() {
	const secTopic = { id: "EQUITY_TRACKER", type: "EQUITY", sources: ["sec"] }
	const customTopic = { id: "NYC_RE_PROJECTS", type: "CUSTOM", sources: ["rss:newyorkyimby.com"] }
	const secFiling = {
		id: "sec_nvda_123",
		source: "SEC_EDGAR",
		title: "Current report filing (8-K)",
		sources: ["sec"]
	}
	const yimbyArticle = {
		id: "yimby_456",
		source: "RSS News",
		title: "New Development in Brooklyn",
		sources: ["rss:newyorkyimby.com"]
	}
	assert.equal(isArticleSourceAllowedForTopic(secTopic, secFiling), true)
	assert.equal(isArticleSourceAllowedForTopic(secTopic, yimbyArticle), false)
	assert.equal(isArticleSourceAllowedForTopic(customTopic, yimbyArticle), true)
	assert.equal(isArticleSourceAllowedForTopic(customTopic, secFiling), false)
})

test("SemanticDeduplicator.deduplicateArticleBatch merges origin sources across syndicated feeds", async function() {
	const deduplicator = new SemanticDeduplicator({ semantic_dedup_threshold: 0.80 })
	const artA = {
		id: "syndicated_1",
		title: "Federal Reserve holds interest rates steady at latest FOMC meeting",
		content: "The Federal Reserve concluded its two-day policy meeting today and decided to maintain the benchmark federal funds rate.",
		sources: ["https://reuters.com/rss/fed"]
	}
	const artB = {
		id: "syndicated_2",
		title: "Federal Reserve holds interest rates steady after FOMC meeting",
		content: "The Federal Reserve concluded its policy meeting today and decided to maintain benchmark interest rates.",
		sources: ["https://apnews.com/rss/business"]
	}
	const result = await deduplicator.deduplicateArticleBatch([artA, artB])
	assert.equal(result.uniqueArticles.length, 1)
	assert.equal(result.duplicates.length, 1)
	assert.ok(result.uniqueArticles[0].sources.includes("https://reuters.com/rss/fed"))
	assert.ok(result.uniqueArticles[0].sources.includes("https://apnews.com/rss/business"))
})

test("Database persists and hydrates article sources_json", function() {
	const db = createDb(":memory:")
	const inserted = db.articles.insert({
		id: "art_persisted_1",
		title: "Tech Sector Review",
		content: "Detailed review of semiconductors.",
		source: "RSS News",
		sources: ["https://techfeed.com/rss", "rss:https://techfeed.com/rss"]
	})
	assert.equal(inserted.inserted, true)
	const fetched = db.articles.get("art_persisted_1")
	assert.ok(Array.isArray(fetched.sources))
	assert.equal(fetched.sources.length, 2)
	assert.ok(fetched.sources.includes("https://techfeed.com/rss"))
	db.articles.updateSources("art_persisted_1", ["https://techfeed.com/rss", "https://extrafeed.com/rss"])
	const updated = db.articles.get("art_persisted_1")
	assert.equal(updated.sources.length, 2)
	assert.ok(updated.sources.includes("https://extrafeed.com/rss"))
	db.sqlite.close()
})

test("RedditSource: interpolates {tickers} in topic sources descriptor", async function() {
	const source = new RedditSource()
	const originalFetch = globalThis.fetch
	const queriedUrls = []

	globalThis.fetch = async function(url) {
		queriedUrls.push(url.toString())
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			json: async function() {
				return {
					data: {
						children: [
							{
								kind: "t3",
								data: {
									id: "reddit_post_1",
									name: "t3_reddit_post_1",
									title: "Deep dive on NVDA margins",
									selftext: "Analysis of datacenter gross margins.",
									permalink: "/r/nvda/comments/123/deep_dive/",
									url: "https://reddit.com/r/nvda/comments/123/deep_dive/",
									created_utc: Math.floor(Date.now() / 1000)
								}
							}
						]
					}
				}
			}
		}
	}

	try {
		const leafTopics = [
			{
				id: "NVDA",
				type: "EQUITY",
				sources: ["reddit:{tickers}"],
				queries_json: { tickers: ["NVDA"] }
			}
		]
		const articles = await source.fetchArticles({ leafTopics: leafTopics })
		assert.equal(articles.length, 1)
		assert.ok(queriedUrls.some(function(u) { return u.includes("/r/nvda/") }))
		assert.ok(articles[0].sources.includes("reddit:{tickers}"))
		assert.ok(articles[0].sources.includes("reddit:nvda"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("Store.getArticle returns hydrated article with sources", function() {
	const store = new Store(":memory:")
	const inserted = store.insertArticle({
		id: "art_store_test_1",
		title: "AI Infrastructure Growth",
		content: "Detailed commentary on datacenters.",
		source: "Finnhub",
		sources: ["finnhub", "sec"]
	})
	assert.equal(inserted.inserted, true)
	const art = store.getArticle("art_store_test_1")
	assert.ok(art)
	assert.equal(art.id, "art_store_test_1")
	assert.ok(Array.isArray(art.sources))
	assert.equal(art.sources.length, 2)
	assert.ok(art.sources.includes("finnhub"))
	store.updateArticleSources("art_store_test_1", ["finnhub", "sec", "stocktwits"])
	const updated = store.getArticle("art_store_test_1")
	assert.equal(updated.sources.length, 3)
	assert.ok(updated.sources.includes("stocktwits"))
	store.close()
})

test("extractTopicTickers extracts explicitly declared tickers and returns empty for untracked topics", function() {
	const equityTopic = { id: "NVDA", type: "EQUITY", queries_json: { tickers: ["NVDA"] } }
	assert.deepEqual(extractTopicTickers(equityTopic), ["NVDA"])

	const multiTickerTopic = { id: "ENERGY", type: "MACRO", queries_json: JSON.stringify({ tickers: ["USO", "XLE"] }) }
	assert.deepEqual(extractTopicTickers(multiTickerTopic), ["USO", "XLE"])

	const macroUntracked = { id: "INFLATION", type: "MACRO", queries_json: { keywords: ["CPI", "PPI"] } }
	assert.deepEqual(extractTopicTickers(macroUntracked), [])

	const customUntracked = { id: "alex/NYC_RE_PROJECTS", type: "CUSTOM", sources: ["https://example.com/rss"] }
	assert.deepEqual(extractTopicTickers(customUntracked), [])
})

test("FinnhubSource: only fetches general news and skips company-news for macro topics without tickers", async function() {
	const source = new FinnhubSource("fake_token")
	const originalFetch = globalThis.fetch
	const queriedUrls = []

	globalThis.fetch = async function(url) {
		queriedUrls.push(url.toString())
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			json: async function() { return [] }
		}
	}

	try {
		const macroLeaf = [
			{
				id: "INFLATION",
				type: "MACRO",
				sources: ["finnhub"],
				queries_json: { keywords: ["inflation"] }
			}
		]
		await source.fetchArticles({ leafTopics: macroLeaf })
		assert.equal(queriedUrls.length, 1)
		assert.ok(queriedUrls[0].includes("/api/v1/news?category=general"))
		assert.ok(!queriedUrls.some(function(u) { return u.includes("/api/v1/company-news") }))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: hydrates and uses lastMinId from KV store when options.minId is omitted", async function() {
	const source = new FinnhubSource("fake_token")
	const originalFetch = globalThis.fetch
	const queriedUrls = []

	globalThis.fetch = async function(url) {
		queriedUrls.push(url.toString())
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			json: async function() { return [] }
		}
	}

	const mockStore = {
		getKV: function(key, defaultVal) {
			if (key === "finnhub_lastMinId") return 987654
			return defaultVal
		},
		setKV: function() {}
	}

	try {
		await source.fetchArticles({ store: mockStore, leafTopics: [{ id: "INFLATION", type: "MACRO", sources: ["finnhub"] }] })
		assert.equal(queriedUrls.length, 1)
		assert.ok(queriedUrls[0].includes("minId=987654"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: uses single general firehose request during steady state and company-news during lookback", async function() {
	const source = new FinnhubSource("fake_token")
	const originalFetch = globalThis.fetch
	const queriedUrls = []

	globalThis.fetch = async function(url) {
		queriedUrls.push(url.toString())
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			json: async function() { return [] }
		}
	}

	const leafTopics = [
		{ id: "NVDA", type: "EQUITY", sources: ["finnhub"], queries_json: { tickers: ["NVDA"] } },
		{ id: "AAPL", type: "EQUITY", sources: ["finnhub"], queries_json: { tickers: ["AAPL"] } },
		{ id: "MSFT", type: "EQUITY", sources: ["finnhub"], queries_json: { tickers: ["MSFT"] } }
	]

	try {
		// 1. Steady state (lookbackMs = 0): only 1 request to general news firehose
		queriedUrls.length = 0
		await source.fetchArticles({ leafTopics: leafTopics })
		assert.equal(queriedUrls.length, 1)
		assert.ok(queriedUrls[0].includes("/api/v1/news?category=general"))

		// 2. Lookback backfill (lookbackMs > 0): requests general firehose + per-ticker company news
		queriedUrls.length = 0
		await source.fetchArticles({ leafTopics: leafTopics, lookbackMs: 86400000 })
		assert.equal(queriedUrls.length, 4) // 1 general + 3 tickers
		assert.ok(queriedUrls[0].includes("/api/v1/news?category=general"))
		assert.ok(queriedUrls.some(function(u) { return u.includes("symbol=NVDA") }))
		assert.ok(queriedUrls.some(function(u) { return u.includes("symbol=AAPL") }))
		assert.ok(queriedUrls.some(function(u) { return u.includes("symbol=MSFT") }))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("interpolateTopicTemplate: dynamically resolves arbitrary topic and queries_json fields", function() {
	const customTopic = {
		id: "NYC_REST_WEEK",
		name: "NYC Restaurant Week",
		queries_json: {
			borough: "brooklyn",
			subreddits: ["FoodNYC", "nyc"],
			tickers: ["FOOD", "DINE"],
			keywords: ["restaurant week", "michelin"]
		}
	}
	assert.deepEqual(interpolateTopicTemplate("rss:https://eater.com/{borough}/feed", customTopic), ["rss:https://eater.com/brooklyn/feed"])
	assert.deepEqual(interpolateTopicTemplate("reddit:{id}", customTopic), ["reddit:NYC_REST_WEEK"])
	assert.deepEqual(interpolateTopicTemplate("reddit:{subreddits}", customTopic), ["reddit:FoodNYC", "reddit:nyc"])
	assert.deepEqual(interpolateTopicTemplate("reddit:{tickers}", customTopic), ["reddit:FOOD", "reddit:DINE"])
	assert.deepEqual(interpolateTopicTemplate("rss:https://news.google.com/rss/search?q={keywords}", customTopic), [
		"rss:https://news.google.com/rss/search?q=restaurant%20week",
		"rss:https://news.google.com/rss/search?q=michelin"
	])
	// Repeated placeholder should cleanly substitute both instances without combinatorial cross-matching
	assert.deepEqual(interpolateTopicTemplate("https://api.com/v1/{tickers}?sym={tickers}", customTopic), [
		"https://api.com/v1/FOOD?sym=FOOD",
		"https://api.com/v1/DINE?sym=DINE"
	])
	assert.deepEqual(interpolateTopicTemplate("rss:https://site.com/{missing_field}", customTopic), [])

	const cashtagTopic = {
		id: "NVDA",
		queries_json: {
			keywords: ["$NVDA", "$100B"]
		}
	}
	assert.deepEqual(interpolateTopicTemplate("rss:https://news.google.com/rss/search?q={keywords}", cashtagTopic), [
		"rss:https://news.google.com/rss/search?q=%24NVDA",
		"rss:https://news.google.com/rss/search?q=%24100B"
	])
})

test("Un-expanded template matching pools shared template rules while isolating custom literals", function() {
	const nvdaTopic = { id: "NVDA", type: "EQUITY", sources: ["reddit:{tickers}"], queries_json: { tickers: ["NVDA"] } }
	const amdTopic = { id: "AMD", type: "EQUITY", sources: ["reddit:{tickers}"], queries_json: { tickers: ["AMD"] } }
	const restTopic = { id: "REST_WEEK", type: "CUSTOM", sources: ["reddit:foodnyc"] }

	// Post fetched on behalf of NVDA via reddit:{tickers} carries both its un-expanded template descriptor and concrete origin
	const nvdaRedditPost = {
		id: "reddit_post_nvda",
		source: "Reddit (r/nvda)",
		title: "Nvidia GPU pricing cuts vs AMD",
		sources: ["reddit:nvda", "reddit:{tickers}"]
	}

	// Post fetched for Restaurant Week via literal reddit:foodnyc
	const restPost = {
		id: "reddit_post_food",
		source: "Reddit (r/FoodNYC)",
		title: "Top 10 Restaurant Week spots",
		sources: ["reddit:foodnyc"]
	}

	// Both NVDA and AMD match the shared reddit:{tickers} template
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, nvdaRedditPost), true)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, nvdaRedditPost), true)
	assert.equal(isArticleSourceAllowedForTopic(restTopic, nvdaRedditPost), false)

	// Only Restaurant Week matches literal reddit:foodnyc
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, restPost), false)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, restPost), false)
	assert.equal(isArticleSourceAllowedForTopic(restTopic, restPost), true)
})

test("SecSource: returns empty array immediately when leafTopics is empty or contains no SEC tickers", async function() {
	const source = new SecSource()
	const originalFetch = globalThis.fetch
	let fetchCalled = false
	globalThis.fetch = async function() {
		fetchCalled = true
		return { status: 200, ok: true, text: async function() { return "<feed></feed>" } }
	}
	try {
		const resEmpty = await source.fetchArticles({ leafTopics: [] })
		assert.deepEqual(resEmpty, [])
		assert.equal(fetchCalled, false)
		const resNoSec = await source.fetchArticles({ leafTopics: [{ id: "INFLATION", type: "MACRO", sources: ["finnhub"] }] })
		assert.deepEqual(resNoSec, [])
		assert.equal(fetchCalled, false)
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("Topic source validation enforces explicit source type prefixes", async function() {
	const { validateTopicSource, validateTopicDefinition } = await import("../topic.js")

	// Valid explicit sources
	assert.equal(validateTopicSource("finnhub"), true)
	assert.equal(validateTopicSource("finnhub:custom"), true)
	assert.equal(validateTopicSource("sec"), true)
	assert.equal(validateTopicSource("sec:filings"), true)
	assert.equal(validateTopicSource("stocktwits"), true)
	assert.equal(validateTopicSource("stocktwits:NVDA"), true)
	assert.equal(validateTopicSource("reddit:wallstreetbets"), true)
	assert.equal(validateTopicSource("rss:https://newyorkyimby.com/feed/"), true)
	assert.equal(validateTopicSource("rss:http://example.com/rss"), true)
	assert.equal(validateTopicSource("rss:https://news.google.com/rss/search?q={keywords}"), true)

	// Invalid sources without prefix
	assert.throws(function() {
		validateTopicSource("https://newyorkyimby.com/feed/")
	}, /All sources must explicitly specify a recognized source type/)

	assert.throws(function() {
		validateTopicSource("http://example.com/rss")
	}, /All sources must explicitly specify a recognized source type/)

	assert.throws(function() {
		validateTopicSource("random_unrecognized_source")
	}, /All sources must explicitly specify a recognized source type/)

	// validateTopicDefinition integration
	assert.ok(validateTopicDefinition({
		id: "TEST_TOPIC",
		type: "CUSTOM",
		sources: ["rss:https://example.com/feed", "reddit:stocks"]
	}))

	assert.throws(function() {
		validateTopicDefinition({
			id: "TEST_TOPIC",
			type: "CUSTOM",
			sources: ["https://example.com/feed"]
		})
	}, /All sources must explicitly specify a recognized source type/)
})

test("Migration 011 normalizes legacy bare URLs to include rss: prefix", async function() {
	const { up } = await import("../db/migrations/011_require_rss_prefix_on_topic_sources.js")
	const db = createDb(":memory:")
	
	db.sqlite.prepare(`
		INSERT INTO topics (id, owner_id, name, type, sources_json, updated_at)
		VALUES ('NYC_LEADS', '', 'NYC Leads', 'CUSTOM', '["https://newyorkyimby.com/feed/", "rss:https://www.brownstoner.com/feed/", "reddit:stocks"]', 1700000000000)
	`).run()

	await up({ sqlite: db.sqlite })

	const row = db.sqlite.prepare("SELECT sources_json FROM topics WHERE id = 'NYC_LEADS'").get()
	const parsed = JSON.parse(row.sources_json)
	assert.deepEqual(parsed, [
		"rss:https://newyorkyimby.com/feed/",
		"rss:https://www.brownstoner.com/feed/",
		"reddit:stocks"
	])
	db.sqlite.close()
})


