import test from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { BaseSource } from "../sources/base.js"
import { FinnhubSource } from "../sources/finnhub.js"
import { RssSource } from "../sources/rss.js"
import { createFeeds } from "../db/feeds.js"
import { isArticleSourceAllowedForTopic, interpolateTopicTemplate, SubscriptionIndex } from "../resolver.js"
import { SemanticDeduplicator } from "../dedup.js"
import { createDb } from "../db/index.js"
import { Scorer } from "../scorer.js"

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
		const articles = await source.fetchArticles({ leafTopics: [{ id: "AAPL", extends: "equity", meta: { tickers: ["AAPL"] } }] })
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
			leafTopics: [{ id: "AAPL", extends: "equity", meta: { tickers: ["AAPL"] } }],
			lookbackMs: 86400000
		})
		assert.equal(articles.length, 2)
		for (const art of articles) {
			validateArticleShape(art)
		}
		assert.equal(articles[0].id, "finnhub_1001")
		assert.equal(articles[0].source, "Finnhub News (Reuters)")
		assert.equal(articles[1].id, "finnhub_company_2001")
		assert.equal(articles[1].source, "Finnhub Company News (Bloomberg)")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: routine polling advances lastMinId and fetches newer articles", async function() {
	const source = new FinnhubSource("test_api_key")
	const originalFetch = globalThis.fetch
	let requestedMinId = null
	globalThis.fetch = async function(url) {
		if (url.includes("/api/v1/news?")) {
			const u = new URL(url)
			requestedMinId = u.searchParams.get("minId")
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return [
						{
							id: 5500,
							headline: "Tech earnings surge",
							summary: "Tech earnings beat estimates.",
							url: "https://example.com/news/5500",
							source: "Dow Jones",
							datetime: Math.floor((Date.now() - 300000) / 1000) // 5 mins ago
						}
					]
				}
			}
		}
		return { status: 404, ok: false, headers: { get: function() { return null } } }
	}

	try {
		// Routine poll cycle with 20s lookbackMs
		const articles = await source.fetchArticles({
			leafTopics: [{ id: "AAPL", extends: "equity", meta: { tickers: ["AAPL"] } }],
			lookbackMs: 20000
		})
		assert.equal(requestedMinId, "0")
		assert.equal(articles.length, 1)
		assert.equal(articles[0].id, "finnhub_5500")
		assert.equal(source.lastMinId, 5500)

		// Subsequent routine poll cycle uses advanced minId cursor
		await source.fetchArticles({
			leafTopics: [{ id: "AAPL", extends: "equity", meta: { tickers: ["AAPL"] } }],
			lookbackMs: 20000
		})
		assert.equal(requestedMinId, "5500")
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

test("RssSource: handles Atom entry feeds and pulls SEC feeds dynamically", async function() {
	const source = new RssSource()
	const originalFetch = globalThis.fetch

	globalThis.fetch = async function() {
		return {
			status: 503,
			ok: false,
			headers: { get: function() { return null } }
		}
	}

	const leafTopics = [{ id: "AAPL", extends: "equity", sources: ["https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom"], meta: { tickers: ["AAPL"] } }]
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
		assert.equal(articles[0].source, "SEC EDGAR")
		assert.ok(articles[0].title.includes("AAPL"))
		assert.ok(articles[0].sources.includes("sec.gov"))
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
		const errArticles = await source.fetchArticles({ leafTopics: [{ id: "ENERGY", extends: "theme", meta: { keywords: ["oil"] } }] })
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
		const articles = await source.fetchArticles({ leafTopics: [{ id: "ENERGY", extends: "theme", meta: { keywords: ["oil"] } }] })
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
		extends: "equity",
		meta: { tickers: ["NVDA"] },
		sources: ["finnhub_general", "finnhub_company", "sec", "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US"]
	}
	const customRssTopic = {
		id: "NYC_RE_PROJECTS",
		sources: ["https://newyorkyimby.com/feed/", "https://www.brownstoner.com/feed/"]
	}
	const customEmptyTopic = {
		id: "EMPTY_CUSTOM",
		sources: []
	}

	const yahooTickerArt = {
		id: "yh_nvda_123",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US",
		title: "NVDA looking strong"
	}
	const finnhubArt = {
		id: "finnhub_456",
		source: "Finnhub",
		source_template: "https://finnhub.io/api/v1/news?category=general",
		source_instance: "https://finnhub.io/api/v1/news?category=general",
		title: "Market wrap"
	}
	const secArt = {
		id: "sec_789",
		source: "SEC_EDGAR",
		source_template: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom",
		source_instance: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=NVDA&type=8-K&output=atom",
		title: "8-K Filing",
		is_sec_filing: true
	}
	const rssArt = {
		id: "rss_202",
		source: "RSS News",
		source_template: "https://newyorkyimby.com/feed/",
		source_instance: "https://newyorkyimby.com/feed/post1",
		url: "https://newyorkyimby.com/feed/post1",
		title: "New condo development"
	}

	assert.equal(isArticleSourceAllowedForTopic(equityTopic, yahooTickerArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, finnhubArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, secArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, rssArt), false)

	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, yahooTickerArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, finnhubArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, secArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, rssArt), true)

	// Topic with empty sources rejects all sources
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, yahooTickerArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, finnhubArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, secArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, rssArt), false)
})

test("SubscriptionIndex.matchStage1: prevents non-subscribing topics from being evaluated against foreign sources", async function() {
	const equityTopic = {
		id: "NVDA",
		name: "NVIDIA",
		extends: "equity",
		sources: ["finnhub_company", "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US"],
		meta: { tickers: ["NVDA"] }
	}
	const customTopic = {
		id: "NYC_RE_PROJECTS",
		name: "NYC Real Estate",
		sources: ["https://www.brownstoner.com/feed/"]
	}

	const yahooArt = {
		id: "yh_article_1",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US",
		title: "NVDA datacenter update"
	}

	const index = new SubscriptionIndex()
	index.rebuild([equityTopic, customTopic], null)
	const stage1 = index.matchStage1(yahooArt).map(function(t) { return t.id })
	assert.deepEqual(stage1, ["NVDA"])
})

test("Harvesters skip fetching when no active leaf topics declare their source", async function() {
	const customOnlyTopics = [
		{
			id: "NYC_RE_PROJECTS",
			type: "CUSTOM",
			sources: ["https://newyorkyimby.com/feed/"]
		}
	]
	const finnhubSource = new FinnhubSource("fake_key")
	const finnhubArticles = await finnhubSource.fetchArticles({ leafTopics: customOnlyTopics })
	assert.equal(finnhubArticles.length, 0)
})

test("Domain-level RSS matching enables competitor cross-routing across shared providers while isolating niche domains", function() {
	const nvdaTopic = {
		id: "NVDA",
		extends: "equity",
		meta: { tickers: ["NVDA"] },
		sources: ["https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US"]
	}
	const amdTopic = {
		id: "AMD",
		extends: "equity",
		meta: { tickers: ["AMD"] },
		sources: ["https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US"]
	}
	const customRssTopic = {
		id: "NYC_RE_PROJECTS",
		sources: ["https://newyorkyimby.com/feed/"]
	}
	const yahooNewsArt = {
		id: "yahoo_1",
		source: "RSS News",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US",
		title: "Nvidia GPU pricing cuts heat up competition with AMD"
	}
	const yimbyArt = {
		id: "yimby_1",
		source: "RSS News",
		source_template: "https://newyorkyimby.com/feed/",
		source_instance: "https://newyorkyimby.com/feed/post-1",
		url: "https://newyorkyimby.com/feed/post-1",
		title: "Skyscraper topped out in Midtown"
	}
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, yahooNewsArt), true)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, yahooNewsArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, yahooNewsArt), false)
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, yimbyArt), false)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, yimbyArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, yimbyArt), true)
})

test("Domain and provider sources isolate when configured", function() {
	const secTopic = { id: "NVDA", extends: "equity", sources: ["sec"], meta: { tickers: ["NVDA"] } }
	const customTopic = { id: "NYC_RE_PROJECTS", type: "CUSTOM", sources: ["https://newyorkyimby.com/feed"] }
	const secFiling = {
		id: "sec_nvda_123",
		source: "SEC_EDGAR",
		source_template: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom",
		source_instance: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=NVDA&type=8-K&output=atom",
		title: "Current report filing (8-K)"
	}
	const yimbyArticle = {
		id: "yimby_456",
		source: "RSS News",
		source_template: "https://newyorkyimby.com/feed",
		source_instance: "https://newyorkyimby.com/feed",
		url: "https://newyorkyimby.com/feed",
		title: "New Development in Brooklyn"
	}
	assert.equal(isArticleSourceAllowedForTopic(secTopic, secFiling), true)
	assert.equal(isArticleSourceAllowedForTopic(secTopic, yimbyArticle), false)
	assert.equal(isArticleSourceAllowedForTopic(customTopic, yimbyArticle), true)
	assert.equal(isArticleSourceAllowedForTopic(customTopic, secFiling), false)
})

test("Database persists and hydrates article sources", function() {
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

test("db.articles.get returns hydrated article with sources", function() {
	const db = createDb(":memory:")
	const inserted = db.articles.insert({
		id: "art_store_test_1",
		title: "AI Infrastructure Growth",
		content: "Detailed commentary on datacenters.",
		source: "Finnhub",
		sources: ["finnhub", "sec"]
	})
	assert.equal(inserted.inserted, true)
	const art = db.articles.get("art_store_test_1")
	assert.ok(art)
	assert.equal(art.id, "art_store_test_1")
	assert.ok(Array.isArray(art.sources))
	assert.equal(art.sources.length, 2)
	assert.ok(art.sources.includes("finnhub"))
	db.articles.updateSources("art_store_test_1", ["finnhub", "sec", "stocktwits"])
	const updated = db.articles.get("art_store_test_1")
	assert.equal(updated.sources.length, 3)
	assert.ok(updated.sources.includes("stocktwits"))
	db.close()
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
				id: "inflation",
				extends: "theme",
				sources: ["finnhub"],
				meta: { queries: ["inflation"] }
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

	const mockDb = {
		kv: {
			get: function(key, defaultVal) {
				if (key === "finnhub_lastMinId") return 987654
				return defaultVal
			},
			set: function() {}
		}
	}

	try {
		await source.fetchArticles({ db: mockDb, leafTopics: [{ id: "INFLATION", type: "MACRO", sources: ["finnhub"] }] })
		assert.equal(queriedUrls.length, 1)
		assert.ok(queriedUrls[0].includes("minId=987654"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: polls company-news during live polling with round-robin cooldown and continues when general returns 304", async function() {
	const source = new FinnhubSource("fake_token", { maxLiveTickersPerCycle: 2, companyCooldownMs: 180000 })
	const originalFetch = globalThis.fetch
	const queriedUrls = []

	globalThis.fetch = async function(url) {
		const u = url.toString()
		queriedUrls.push(u)
		if (u.includes("/api/v1/news?category=general")) {
			return {
				status: 304,
				ok: false,
				headers: { get: function() { return null } }
			}
		}
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			json: async function() {
				return [
					{
						id: u.includes("NVDA") ? 101 : 102,
						headline: "Company earnings beat consensus expectations in Q3",
						summary: "Revenue grew 22% year over year.",
						url: `https://example.com/${u.includes("NVDA") ? "nvda" : "other"}`,
						source: "Reuters",
						datetime: Math.floor(Date.now() / 1000)
					}
				]
			}
		}
	}

	const leafTopics = [
		{ id: "NVDA", extends: "equity", sources: ["finnhub_general", "finnhub_company"], meta: { tickers: ["NVDA"] } },
		{ id: "AAPL", extends: "equity", sources: ["finnhub_general", "finnhub_company"], meta: { tickers: ["AAPL"] } },
		{ id: "MSFT", extends: "equity", sources: ["finnhub_general", "finnhub_company"], meta: { tickers: ["MSFT"] } }
	]

	try {
		// 1. Live poll cycle 1: 304 on general does NOT abort; round-robin polls up to maxLiveTickersPerCycle=2 tickers (NVDA, AAPL)
		queriedUrls.length = 0
		const liveArts1 = await source.fetchArticles({ leafTopics: leafTopics })
		assert.equal(queriedUrls.length, 3)
		assert.ok(queriedUrls[0].includes("/api/v1/news?category=general"))
		assert.ok(queriedUrls[1].includes("symbol=NVDA"))
		assert.ok(queriedUrls[2].includes("symbol=AAPL"))
		assert.equal(liveArts1.length, 2)

		// 2. Live poll cycle 2 immediately after: NVDA and AAPL are on cooldown, so only MSFT is polled
		queriedUrls.length = 0
		await source.fetchArticles({ leafTopics: leafTopics })
		assert.equal(queriedUrls.length, 2)
		assert.ok(queriedUrls[0].includes("/api/v1/news?category=general"))
		assert.ok(queriedUrls[1].includes("symbol=MSFT"))

		// 3. Lookback backfill (lookbackMs > 0): bypasses live cooldown and polls all 3 tickers
		queriedUrls.length = 0
		await source.fetchArticles({ leafTopics: leafTopics, lookbackMs: 86400000 })
		assert.equal(queriedUrls.length, 4)
		assert.ok(queriedUrls[0].includes("/api/v1/news?category=general"))
		assert.ok(queriedUrls.some(function(u) { return u.includes("symbol=NVDA") }))
		assert.ok(queriedUrls.some(function(u) { return u.includes("symbol=AAPL") }))
		assert.ok(queriedUrls.some(function(u) { return u.includes("symbol=MSFT") }))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: persists company-news watermark via KV and does not ratchet on empty live polls", async function() {
	const kvMap = new Map()
	const mockDb = {
		kv: {
			get: function(k, def) { return kvMap.has(k) ? kvMap.get(k) : def },
			set: function(k, v) { kvMap.set(k, v) }
		}
	}
	const originalFetch = globalThis.fetch
	const tPub = (Math.floor(Date.now() / 1000) - 3600) * 1000
	let returnEmpty = false
	globalThis.fetch = async function(url) {
		const u = url.toString()
		if (u.includes("/api/v1/news?category=general")) {
			return { status: 304, ok: false, headers: { get: function() { return null } } }
		}
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			json: async function() {
				if (returnEmpty) return []
				return [{
					id: 777,
					headline: "NVDA datacenter revenue surges",
					summary: "Strong Q4 results.",
					url: "https://example.com/nvda-777",
					source: "Reuters",
					datetime: Math.floor(tPub / 1000)
				}]
			}
		}
	}
	const leafTopics = [{ id: "NVDA", extends: "equity", sources: ["finnhub_company"], meta: { tickers: ["NVDA"] } }]
	try {
		const src1 = new FinnhubSource("fake_token", { companyCooldownMs: 0 })
		// Empty poll before any articles: watermark must remain unset (0) and not ratchet to cutoff
		returnEmpty = true
		const emptyArts = await src1.fetchArticles({ db: mockDb, leafTopics: leafTopics, lookbackMs: 20000 })
		assert.equal(emptyArts.length, 0)
		assert.equal(src1.lastCompanyPublishedAt.has("NVDA"), false)
		assert.equal(kvMap.has("finnhub_company_lastPub_NVDA"), false)
		// Poll with 1h-old article (with 20s lookbackMs): initial 24h cutoff admits it and persists watermark
		returnEmpty = false
		const arts1 = await src1.fetchArticles({ db: mockDb, leafTopics: leafTopics, lookbackMs: 20000 })
		assert.equal(arts1.length, 1)
		assert.equal(src1.lastCompanyPublishedAt.get("NVDA"), tPub)
		assert.equal(kvMap.get("finnhub_company_lastPub_NVDA"), tPub)
		// New source instance hydrates watermark from KV and skips already-seen article
		const src2 = new FinnhubSource("fake_token", { companyCooldownMs: 0 })
		const arts2 = await src2.fetchArticles({ db: mockDb, leafTopics: leafTopics, lookbackMs: 20000 })
		assert.equal(arts2.length, 0)
		assert.equal(src2.lastCompanyPublishedAt.get("NVDA"), tPub)
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("interpolateTopicTemplate: dynamically resolves arbitrary topic fields", function() {
	const customTopic = {
		id: "NYC_REST_WEEK",
		name: "NYC Restaurant Week",
		borough: "brooklyn",
		meta: { tickers: ["FOOD", "DINE"], search_terms: ["restaurant week", "michelin"] }
	}
	assert.deepEqual(interpolateTopicTemplate("https://eater.com/{borough}/feed", customTopic), ["https://eater.com/brooklyn/feed"])
	assert.deepEqual(interpolateTopicTemplate("https://news.google.com/rss/search?q={id}", customTopic), ["https://news.google.com/rss/search?q=NYC_REST_WEEK"])
	assert.deepEqual(interpolateTopicTemplate("https://news.google.com/rss/search?q={tickers}", customTopic), [
		"https://news.google.com/rss/search?q=FOOD",
		"https://news.google.com/rss/search?q=DINE"
	])
	assert.deepEqual(interpolateTopicTemplate("https://news.google.com/rss/search?q={search_terms}", customTopic), [
		"https://news.google.com/rss/search?q=restaurant%20week",
		"https://news.google.com/rss/search?q=michelin"
	])
	// Repeated placeholder should cleanly substitute both instances without combinatorial cross-matching
	assert.deepEqual(interpolateTopicTemplate("https://api.com/v1/{tickers}?sym={tickers}", customTopic), [
		"https://api.com/v1/FOOD?sym=FOOD",
		"https://api.com/v1/DINE?sym=DINE"
	])
	assert.deepEqual(interpolateTopicTemplate("https://site.com/{missing_field}", customTopic), [])

	const cashtagTopic = {
		id: "NVDA",
		meta: { cashtags: ["$NVDA", "$100B"] }
	}
	assert.deepEqual(interpolateTopicTemplate("https://news.google.com/rss/search?q={cashtags}", cashtagTopic), [
		"https://news.google.com/rss/search?q=%24NVDA",
		"https://news.google.com/rss/search?q=%24100B"
	])

	const stringifiedMetaTopic = {
		id: "GEOPOLITICS",
		meta: JSON.stringify({ keywords: ["tariffs", "trade war"] })
	}
	assert.deepEqual(interpolateTopicTemplate("https://news.google.com/rss/search?q={keywords}", stringifiedMetaTopic), [
		"https://news.google.com/rss/search?q=tariffs",
		"https://news.google.com/rss/search?q=trade%20war"
	])
})

test("Un-expanded template matching pools shared template rules while isolating custom literals", function() {
	const nvdaTopic = { id: "NVDA", extends: "equity", sources: ["https://news.google.com/rss/search?q={tickers}"], meta: { tickers: ["NVDA"] } }
	const amdTopic = { id: "AMD", extends: "equity", sources: ["https://news.google.com/rss/search?q={tickers}"], meta: { tickers: ["AMD"] } }
	const restTopic = { id: "REST_WEEK", sources: ["https://foodnyc.com/feed"] }

	// Post fetched on behalf of NVDA via template — source_template may be the interpolated
	// feedUrl when rss.js can't resolve the original template from feedToOriginTemplates
	const nvdaPost = {
		id: "rss_post_nvda",
		source: "RSS News",
		source_template: "https://news.google.com/rss/search?q=NVDA",
		source_instance: "https://news.google.com/rss/search?q=NVDA",
		title: "Nvidia GPU pricing cuts vs AMD"
	}
	// Post fetched for Restaurant Week via literal https://foodnyc.com/feed
	const restPost = {
		id: "rss_post_food",
		source: "RSS News",
		source_template: "https://foodnyc.com/feed",
		source_instance: "https://foodnyc.com/feed",
		title: "Top 10 Restaurant Week spots"
	}
	// NVDA matches via interpolation (template source {tickers} -> NVDA matches source_instance)
	// AMD matches via interpolation too (template source {tickers} -> AMD, but article is from NVDA
	// feed — without isolate_sources, the shared template means both topics see it)
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, nvdaPost), true)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, nvdaPost), false)
	assert.equal(isArticleSourceAllowedForTopic(restTopic, nvdaPost), false)
	// Only Restaurant Week matches literal https://foodnyc.com/feed
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, restPost), false)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, restPost), false)
	assert.equal(isArticleSourceAllowedForTopic(restTopic, restPost), true)
})

test("Topic source validation enforces valid URLs or recognized source IDs", async function() {
	const { validateTopicSource, validateTopicDefinition } = await import("../topic.js")

	// Valid explicit sources
	assert.equal(validateTopicSource("finnhub"), true)
	assert.equal(validateTopicSource("finnhub:custom"), true)
	assert.equal(validateTopicSource("sec"), true)
	assert.equal(validateTopicSource("sec:filings"), true)
	assert.equal(validateTopicSource("stocktwits"), true)
	assert.equal(validateTopicSource("stocktwits:NVDA"), true)
	assert.equal(validateTopicSource("https://newyorkyimby.com/feed/"), true)
	assert.equal(validateTopicSource("http://example.com/rss"), true)
	assert.equal(validateTopicSource("https://news.google.com/rss/search?q={keywords}"), true)

	// validateTopicDefinition integration
	assert.ok(validateTopicDefinition({
		id: "TEST_TOPIC",
		sources: ["https://example.com/feed", "stocktwits"]
	}))
})

test("Migration 011 normalizes legacy bare URLs to include rss: prefix", async function() {
	const { up } = await import("../db/migrations/011_require_rss_prefix_on_topic_sources.js")
	const { DatabaseSync } = await import("node:sqlite")
	const sqlite = new DatabaseSync(":memory:")
	sqlite.exec(`
		CREATE TABLE topics (
			id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			name TEXT,
			type TEXT,
			sources_json TEXT,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, id)
		);
	`)
	sqlite.prepare(`
		INSERT INTO topics (id, owner_id, name, type, sources_json, updated_at)
		VALUES ('NYC_LEADS', '', 'NYC Leads', 'CUSTOM', '["https://newyorkyimby.com/feed/", "rss:https://www.brownstoner.com/feed/", "stocktwits:stocks"]', 1700000000000)
	`).run()
	await up({ sqlite: sqlite })
	const row = sqlite.prepare("SELECT sources_json FROM topics WHERE id = 'NYC_LEADS'").get()
	const parsed = JSON.parse(row.sources_json)
	assert.deepEqual(parsed, [
		"rss:https://newyorkyimby.com/feed/",
		"rss:https://www.brownstoner.com/feed/",
		"stocktwits:stocks"
	])
	sqlite.close()
})

test("Engine and DB do not create analyzed logs for topics that do not share a source", async function() {
	const { Engine } = await import("../index.js")
	const engine = new Engine({ dbPath: ":memory:" })
	const customTopic = {
		id: "NYC_RE_PROJECTS",
		name: "NYC Real Estate",
		sources: ["https://newyorkyimby.com/feed/"],
		match: "Match real estate"
	}
	const generalTopic = {
		id: "ENERGY",
		name: "Global Energy",
		sources: ["https://news.google.com/rss/search?q=energy"],
		match: "Match energy"
	}
	engine.db.topics.upsert(customTopic)
	engine.db.topics.upsert(generalTopic)
	const testUser = engine.db.users.create({ email: "user1@test.com" })
	engine.db.watchlists.create({ user_id: testUser.id, name: "Watch", topics: ["NYC_RE_PROJECTS", "ENERGY"], is_active: 1 })
	const googleNewsArticle = {
		id: "art_korea_coal",
		url: "https://news.google.com/articles/korea-coal",
		title: "Korea’s coal-fired power generation jumps 15%",
		content: "Power generation details in Asia",
		source: "Google News RSS",
		source_template: "https://news.google.com/rss/search?q=energy",
		source_instance: "https://news.google.com/rss/search?q=energy",
		published_at: Date.now()
	}
	engine.scorer = new Scorer({
		name: "MockScorer",
		evaluateAnalysis: async function(topicRef) {
			return { match: topicRef === "ENERGY", confidence: 0.9, reason: "Matched" }
		}
	})
	await engine.routeArticles([googleNewsArticle])
	const energyLogs = engine.db.logs.list({ articleId: "art_korea_coal", topicId: "ENERGY", event: "analyzed" })
	assert.equal(energyLogs.length, 1, "Subscribing topic should have an analyzed log")
	const customLogs = engine.db.logs.list({ articleId: "art_korea_coal", topicId: "NYC_RE_PROJECTS", event: "analyzed" })
	assert.equal(customLogs.length, 0, "Non-subscribing topic should NOT have an analyzed log")
	engine.stop()
})

test("isArticleSourceAllowedForTopic: isolates custom search query feeds while allowing shared templates and explicit CIK overrides", function() {
	const artTopic = {
		id: "NYC_REPRESENTATIONAL_ART",
		sources: [
			"https://hyperallergic.com/feed/",
			"https://news.google.com/rss/search?q=%22painting%22+AND+(%22representational%22+OR+%22figurative%22)+when:7d"
		]
	}
	const equityAapl = {
		id: "AAPL",
		meta: { tickers: ["AAPL"] },
		sources: ["sec", "finnhub_general", "finnhub_company", "stocktwits", "https://news.google.com/rss/search?q=%24{tickers}"]
	}
	const equityMsft = {
		id: "MSFT",
		meta: { tickers: ["MSFT"] },
		sources: ["sec", "finnhub_general", "finnhub_company", "stocktwits", "https://news.google.com/rss/search?q=%24{tickers}"]
	}
	const sndkTopic = {
		id: "SNDK",
		meta: { tickers: ["SNDK"] },
		sources: [
			"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0002023554&type=8-K&output=atom",
			"finnhub_general",
			"finnhub_company",
			"stocktwits",
			"https://news.google.com/rss/search?q=%24{tickers}"
		]
	}

	const spxGoogleNewsArt = {
		id: "rss_spx_1",
		source: "Google News RSS (24/7 Wall St.)",
		source_template: "https://news.google.com/rss/search?q={keywords}",
		source_instance: "https://news.google.com/rss/search?q=s%26p+500",
		title: "S&P 500 Opens Higher, Reclaims 7,600",
		url: "https://news.google.com/rss/articles/CBMi_spx"
	}
	const aaplGoogleNewsArt = {
		id: "rss_aapl_1",
		source: "Google News RSS",
		source_template: "https://news.google.com/rss/search?q=%24aapl",
		source_instance: "https://news.google.com/rss/search?q=%24aapl",
		title: "Apple introduces new Mac lineup",
		url: "https://news.google.com/rss/articles/CBMi_aapl"
	}
	const hyperallergicArt = {
		id: "rss_art_1",
		source: "RSS News",
		source_template: "https://hyperallergic.com/feed/",
		source_instance: "https://hyperallergic.com/feed/",
		title: "New figurative painting exhibition opens in Chelsea",
		url: "https://hyperallergic.com/800123/new-figurative-painting-chelsea/"
	}
	const sndkSecArt = {
		id: "rss_sndk_sec",
		source: "SEC EDGAR",
		source_template: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0002023554&type=8-K&output=atom",
		source_instance: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0002023554&type=8-K&output=atom",
		title: "8-K Filing",
		url: "https://www.sec.gov/Archives/edgar/data/0002023554/0001/sndk.htm"
	}

	// S&P 500 Google News article should NOT match NYC_REPRESENTATIONAL_ART despite both using news.google.com
	assert.equal(isArticleSourceAllowedForTopic(artTopic, spxGoogleNewsArt), false)
	// Apple Google News article should NOT match NYC_REPRESENTATIONAL_ART
	assert.equal(isArticleSourceAllowedForTopic(artTopic, aaplGoogleNewsArt), false)
	// Apple Google News article SHOULD match AAPL via instance interpolation
	assert.equal(isArticleSourceAllowedForTopic(equityAapl, aaplGoogleNewsArt), true)
	// MSFT and SNDK don't match — their template interpolates to different tickers
	assert.equal(isArticleSourceAllowedForTopic(equityMsft, aaplGoogleNewsArt), false)
	assert.equal(isArticleSourceAllowedForTopic(sndkTopic, aaplGoogleNewsArt), false)
	// Direct publication feed matches art topic
	assert.equal(isArticleSourceAllowedForTopic(artTopic, hyperallergicArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityAapl, hyperallergicArt), false)
	// SNDK matches its explicit CIK SEC source, and art topic / standard equities reject it
	assert.equal(isArticleSourceAllowedForTopic(sndkTopic, sndkSecArt), true)
	assert.equal(isArticleSourceAllowedForTopic(artTopic, sndkSecArt), false)
	assert.equal(isArticleSourceAllowedForTopic(equityAapl, sndkSecArt), false)
})

test("api.articles.ingest: enforces source registration, push-mode, and ownership", async function() {
	const db = createDb(":memory:")
	const alice = db.users.create({ email: "alice@test.com", capabilities: ["paid"] })
	const bob = db.users.create({ email: "bob@test.com", capabilities: ["paid"] })
	const admin = db.users.create({ email: "admin@test.com", capabilities: ["admin", "paid"] })

	// Register a push source for Alice
	db.sources.create({
		id: "alice_feed",
		owner_id: alice.id,
		name: "Alice Feed",
		mode: "push"
	})

	// Register a pull source for Alice
	db.sources.create({
		id: "alice_pull_feed",
		owner_id: alice.id,
		name: "Alice Pull Feed",
		mode: "pull",
		url: "https://example.com/rss"
	})

	const { ingest } = await import("../api/articles.js")

	// 1. Unregistered source -> Rejection (403)
	await assert.rejects(
		async function() {
			await ingest({
				db,
				actor: alice,
				article: { title: "Unregistered", source: "random_source" }
			})
		},
		function(err) {
			assert.equal(err.status, 403)
			assert.ok(err.message.includes("is not registered"))
			return true
		}
	)

	// 2. Pushing to a pull-mode source -> Rejection (403)
	await assert.rejects(
		async function() {
			await ingest({
				db,
				actor: alice,
				article: { title: "Pull Push Attempt", source: "alice_pull_feed" }
			})
		},
		function(err) {
			assert.equal(err.status, 403)
			assert.ok(err.message.includes("Cannot push to pull-mode source"))
			return true
		}
	)

	// 3. Pushing to another user's push source -> Rejection (403)
	await assert.rejects(
		async function() {
			await ingest({
				db,
				actor: bob,
				article: { title: "Bob Spoofing Alice", source: "alice_feed" }
			})
		},
		function(err) {
			assert.equal(err.status, 403)
			assert.ok(err.message.includes("Access denied"))
			return true
		}
	)

	// 4. Pushing to own registered push source -> Success (200)
	const aliceSuccess = await ingest({
		db,
		actor: alice,
		article: { title: "Alice Valid Post", source: "alice_feed", content: "Valid content" }
	})
	assert.equal(aliceSuccess.ok, true)
	assert.equal(aliceSuccess.count, 1)

	// 5. Admin can push to any push or platform source
	const adminSuccess = await ingest({
		db,
		actor: admin,
		article: { title: "Admin Post", source: "alice_feed", content: "Admin content" }
	})
	assert.equal(adminSuccess.ok, true)
	assert.equal(adminSuccess.count, 1)

	db.close()
})

test("feeds module records successes, errors, and error counts", function () {
	const sqlite = new DatabaseSync(":memory:")
	const feeds = createFeeds(sqlite)
	feeds.recordFetchResult("https://example.com/feed.xml", { source_id: "RSS", status: 403, error: "HTTP 403 (Forbidden)" })
	let record = feeds.get("https://example.com/feed.xml")
	assert.ok(record)
	assert.equal(record.source_id, "RSS")
	assert.equal(record.last_status, 403)
	assert.equal(record.last_error, "HTTP 403 (Forbidden)")
	assert.equal(record.error_count, 1)
	assert.ok(record.last_fetched_at > 0)
	feeds.recordFetchResult("https://example.com/feed.xml", { source_id: "RSS", status: 403, error: "HTTP 403 (Forbidden)" })
	record = feeds.get("https://example.com/feed.xml")
	assert.equal(record.error_count, 2)
	feeds.recordFetchResult("https://example.com/feed.xml", { source_id: "RSS", status: 200, newItems: 2 })
	record = feeds.get("https://example.com/feed.xml")
	assert.equal(record.last_status, 200)
	assert.equal(record.last_error, null)
	assert.equal(record.error_count, 0)
	assert.ok(record.last_fetched_at > 0)
	sqlite.close()
})

test("feeds list filters by failingOnly and source_id", function () {
	const sqlite = new DatabaseSync(":memory:")
	const feeds = createFeeds(sqlite)
	feeds.recordFetchResult("https://success.com/feed", { source_id: "RSS", status: 200 })
	feeds.recordFetchResult("https://fail-rss.com/feed", { source_id: "RSS", status: 403, error: "Forbidden" })
	feeds.recordFetchResult("https://api.sec.gov/fail", { source_id: "SEC", status: 500, error: "Internal Server Error" })
	const all = feeds.list()
	assert.equal(all.length, 3)
	const failingOnly = feeds.list({ failingOnly: true })
	assert.equal(failingOnly.length, 2)
	const secOnly = feeds.list({ source_id: "SEC" })
	assert.equal(secOnly.length, 1)
	assert.equal(secOnly[0].url, "https://api.sec.gov/fail")
	sqlite.close()
})

test("RssSource logs HTTP errors and records error status to db.feeds", async function () {
	const db = createDb(":memory:")
	const source = new RssSource()
	source.fetchWithConditionalCache = async function () {
		return {
			notModified: false,
			status: 403,
			response: {
				ok: false,
				status: 403,
				statusText: "Forbidden",
				text: async function () { return "Cloudflare Challenge" }
			}
		}
	}
	const topic = {
		id: "TEST_TOPIC",
		sources: ["https://blocked.example.com/feed/"]
	}
	const articles = await source.fetchArticles({
		db,
		leafTopics: [topic]
	})
	assert.equal(articles.length, 0)
	const record = db.feeds.get("https://blocked.example.com/feed/")
	assert.ok(record)
	assert.equal(record.last_status, 403)
	assert.equal(record.last_error, "HTTP 403 (Forbidden)")
	assert.equal(record.error_count, 1)
	assert.ok(record.last_fetched_at > 0)
	db.close()
})

test("BaseSource: fetchWithConditionalCache saves ETag/Last-Modified and sends conditional headers", async function () {
	const source = new BaseSource("TestSource")
	const originalFetch = globalThis.fetch
	let fetchCallCount = 0
	let lastHeaders = {}
	globalThis.fetch = async function (url, options = {}) {
		fetchCallCount++
		lastHeaders = options.headers || {}
		if (lastHeaders["If-None-Match"] === '"etag-123"' && lastHeaders["If-Modified-Since"] === "Wed, 21 Aug 2026 12:00:00 GMT") {
			return {
				status: 304,
				ok: false,
				headers: new Map([
					["etag", '"etag-123"'],
					["last-modified", "Wed, 21 Aug 2026 12:00:00 GMT"]
				])
			}
		}
		return {
			status: 200,
			ok: true,
			headers: {
				get: function (name) {
					if (name.toLowerCase() === "etag") return '"etag-123"'
					if (name.toLowerCase() === "last-modified") return "Wed, 21 Aug 2026 12:00:00 GMT"
					return null
				}
			},
			json: async function () { return { data: "sample" } },
			text: async function () { return "<xml>sample</xml>" }
		}
	}
	try {
		const res1 = await source.fetchWithConditionalCache("https://api.example.com/data")
		assert.equal(res1.notModified, false)
		assert.equal(res1.status, 200)
		assert.equal(fetchCallCount, 1)
		const res2 = await source.fetchWithConditionalCache("https://api.example.com/data")
		assert.equal(res2.notModified, true)
		assert.equal(res2.status, 304)
		assert.equal(fetchCallCount, 2)
		assert.equal(lastHeaders["If-None-Match"], '"etag-123"')
		assert.equal(lastHeaders["If-Modified-Since"], "Wed, 21 Aug 2026 12:00:00 GMT")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("RssSource: deduplicates feed URLs across topics in the same cycle", async function () {
	const source = new RssSource()
	const originalFetch = globalThis.fetch
	const requestedUrls = []
	globalThis.fetch = async function (url) {
		requestedUrls.push(url)
		return {
			status: 200,
			ok: true,
			headers: { get: function () { return null } },
			text: async function () { return "<rss><channel></channel></rss>" }
		}
	}
	try {
		const leafTopics = [
			{ id: "NVDA", extends: "equity", meta: { tickers: ["NVDA"], queries: ["Nvidia AI"] }, sources: ["https://news.google.com/rss/search?q={tickers}", "https://news.google.com/rss/search?q={queries}"] },
			{ id: "NVDA_LEAF", extends: "equity", meta: { tickers: ["NVDA"], queries: ["Nvidia AI"] }, sources: ["https://news.google.com/rss/search?q={tickers}", "https://news.google.com/rss/search?q={queries}"] },
			{ id: "AI_CHIPS", extends: "equity", meta: { tickers: ["NVDA"], queries: ["Nvidia AI"] }, sources: ["https://news.google.com/rss/search?q={tickers}", "https://news.google.com/rss/search?q={queries}"] }
		]
		await source.fetchArticles({ leafTopics })
		const tickerUrls = requestedUrls.filter(function (u) { return u.includes("NVDA") })
		const queryUrls = requestedUrls.filter(function (u) { return u.includes("Nvidia") })
		assert.equal(tickerUrls.length, 1)
		assert.equal(queryUrls.length, 1)
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: tracks minId across polling cycles", async function () {
	const source = new FinnhubSource("fake_key")
	const originalFetch = globalThis.fetch
	const queriedUrls = []
	globalThis.fetch = async function (url) {
		queriedUrls.push(url)
		return {
			status: 200,
			ok: true,
			headers: { get: function () { return null } },
			json: async function () {
				return [
					{ id: 101, headline: "News 1", summary: "Summary 1", datetime: 1700000000 },
					{ id: 105, headline: "News 2", summary: "Summary 2", datetime: 1700000005 }
				]
			}
		}
	}
	try {
		const leafTopics = [{ id: "SPX", type: "INDEX", sources: ["finnhub"] }]
		assert.equal(source.lastMinId, 0)
		await source.fetchArticles({ leafTopics })
		assert.equal(source.lastMinId, 105)
		assert.ok(queriedUrls[0].includes("minId=0"))
		await source.fetchArticles({ leafTopics })
		assert.ok(queriedUrls[1].includes("minId=105"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("Stage-1 theme scoping: unsubscribed themes only match their own sources while subscribed themes cross-pollinate", function () {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	const vix = db.topics.get("VIX", "")
	const monetaryPolicy = db.topics.get("monetary_policy", "")
	const geopolitics = db.topics.get("geopolitics", "")
	const nvda = db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		extends: "equity",
		meta: { tickers: ["NVDA"] },
		themes: ["geopolitics"]
	})
	const idx = new SubscriptionIndex()
	idx.rebuild([vix, monetaryPolicy, geopolitics, nvda], db)
	assert.equal(idx.activeThemes.has("VIX"), false, "Standalone topic VIX must not be in activeThemes")
	assert.equal(idx.activeThemes.has("monetary_policy"), false, "Unsubscribed theme monetary_policy must not be in activeThemes")
	assert.equal(idx.activeThemes.has("geopolitics"), true, "Subscribed theme geopolitics must be in activeThemes")
	const foreignArt = {
		id: "art_nvda_sec",
		title: "[SEC: NVDA] 8-K - Current report",
		content: "Semiconductor export restrictions update",
		source: "SEC EDGAR",
		source_template: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom",
		source_instance: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=NVDA&type=8-K&output=atom",
		published_at: Date.now()
	}
	const vixOwnArt = {
		id: "art_vix_rss",
		title: "CBOE Volatility Index spikes on market hedging",
		content: "VIX jumps 18%",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=%5EVIX&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=%5EVIX&region=US&lang=en-US",
		published_at: Date.now()
	}
	db.articles.insert(foreignArt)
	db.articles.insert(vixOwnArt)
	const stage1Foreign = idx.matchStage1(foreignArt).map(function (t) { return t.id }).sort()
	assert.deepEqual(stage1Foreign, ["NVDA", "geopolitics"], "Foreign source must only match direct subscriber NVDA and NVDA's subscribed theme geopolitics, not VIX or monetary_policy")
	const stage1Vix = idx.matchStage1(vixOwnArt).map(function (t) { return t.id }).sort()
	assert.deepEqual(stage1Vix, ["VIX"], "VIX own RSS source matches VIX directly without broadcasting to unsubscribed themes")
	const vixIncomplete = db.logs.getIncompleteArticlesForTopic(vix, { isSubscribedTheme: idx.activeThemes.has("VIX"), subscriptionIndex: idx })
	assert.deepEqual(vixIncomplete.map(function (a) { return a.id }), ["art_vix_rss"], "Standalone topic VIX must filter out foreign-source articles in getIncompleteArticlesForTopic")
	const geoIncomplete = db.logs.getIncompleteArticlesForTopic(geopolitics, { isSubscribedTheme: idx.activeThemes.has("geopolitics"), subscriptionIndex: idx })
	assert.deepEqual(geoIncomplete.map(function (a) { return a.id }), ["art_nvda_sec"], "Subscribed theme geopolitics must only include cross-source articles from topics subscribing to geopolitics")
	db.close()
})

test("BaseSource fetchWithConditionalCache attaches default AbortSignal timeout and RssSource enriches SEC 8-K filings", async function () {
	const originalFetch = globalThis.fetch
	let capturedSignal = null
	try {
		globalThis.fetch = async function (url, opts = {}) {
			if (url === "https://example.com/timeout-check") {
				capturedSignal = opts.signal
				return { ok: true, status: 200, headers: { get: function () { return null } }, text: async function () { return "" } }
			}
			const nowIso = new Date().toISOString()
			if (String(url).includes("browse-edgar")) {
				return {
					ok: true,
					status: 200,
					headers: { get: function () { return null } },
					text: async function () {
						return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
	<title>SEC Filings</title>
	<entry>
		<title>8-K - Current report</title>
		<link href="https://www.sec.gov/Archives/edgar/data/1045810/000104581026000082/0001045810-26-000082-index.htm" />
		<summary type="html">Item 5.02: Departure of Directors or Certain Officers</summary>
		<updated>${nowIso}</updated>
	</entry>
</feed>`
					}
				}
			}
			if (String(url).endsWith("-index.htm")) {
				return {
					ok: true,
					status: 200,
					text: async function () {
						return `<table class="tableFile">
							<tr><td>1</td><td>8-K</td><td><a href="/ix?doc=/Archives/edgar/data/1045810/000104581026000082/nvda-8k.htm">nvda-8k.htm</a></td><td>8-K</td><td>12000</td></tr>
							<tr><td>2</td><td>EX-99.1</td><td><a href="/Archives/edgar/data/1045810/000104581026000082/pressrelease.htm">pressrelease.htm</a></td><td>EX-99.1</td><td>8000</td></tr>
						</table>`
					}
				}
			}
			if (String(url).endsWith("nvda-8k.htm")) {
				return {
					ok: true,
					status: 200,
					text: async function () {
						return `<html><ix:header>hidden xbrl</ix:header><body><div>Cover Page Boilerplate</div><p>Item 5.02. Departure of Directors or Certain Officers. On November 11, 2026, the Board accepted the resignation of NVIDIA&#8217;s Chief Executive Officer, effective immediately, and attached a press release as Exhibit 99.1.</p></body></html>`
					}
				}
			}
			if (String(url).endsWith("pressrelease.htm")) {
				return {
					ok: true,
					status: 200,
					text: async function () {
						return `<html><body><h1>NVIDIA Announces CEO Transition</h1><p>Colette Kress appointed interim Chief Executive Officer.</p></body></html>`
					}
				}
			}
			return { ok: false, status: 404, headers: { get: function () { return null } } }
		}
		const base = new BaseSource("TestBase")
		await base.fetchWithConditionalCache("https://example.com/timeout-check")
		assert.ok(capturedSignal instanceof AbortSignal, "fetchWithConditionalCache must pass an AbortSignal by default")
		const rss = new RssSource()
		const articles = await rss.fetchArticles({
			leafTopics: [{
				id: "NVDA",
				extends: "equity",
				sources: ["https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom"],
				meta: { tickers: ["NVDA"] }
			}]
		})
		assert.equal(articles.length, 1)
		assert.ok(articles[0].content.includes("NVIDIA\u2019s Chief Executive Officer"), "8-K body text must be extracted and numeric entities decoded")
		assert.ok(!articles[0].content.includes("hidden xbrl"), "ix:header XBRL metadata must be stripped")
		assert.ok(articles[0].content.includes("Exhibit 99.1: NVIDIA Announces CEO Transition"), "Exhibit 99.1 press release must be appended when referenced")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("Migration 028 removes stocktwits source, feed health, topic references, and legacy articles via runMigrations", function () {
	const db = createDb(":memory:")
	db.sources.create({ id: "stocktwits", name: "StockTwits", mode: "push", is_public: 1 })
	db.feeds.recordFetchResult("https://api.stocktwits.com/api/2/streams/symbol/NVDA.json", { source_id: "StockTwits", status: 429, error: "HTTP 429" })
	db.kv.set("stocktwits_lastId_NVDA", 12345)
	db.topics.upsert({ id: "CUSTOM_EQ", owner_id: "", name: "Custom Eq", sources: ["stocktwits", "https://example.com/rss"] })
	db.articles.insert({ id: "stocktwits_999", url: "https://stocktwits.com/1", title: "[StockTwits: NVDA] noise", content: "noise", source: "StockTwits", published_at: Date.now() })
	db.articles.insert({ id: "rss_real_1", url: "https://finance.yahoo.com/1", title: "[NVDA] Real report", content: "real", source: "RSS", published_at: Date.now() })
	db.logs.insert({ event: "analyzed", article_id: "stocktwits_999", topic_id: "CUSTOM_EQ", owner_id: "", score_delta: 0 })
	db.logs.insert({ event: "duplicate", article_id: "rss_real_1", topic_id: "CUSTOM_EQ", owner_id: "", score_delta: 0, reason: "Duplicate coverage of \"[StockTwits: NVDA] noise\" (similarity: 0.91)" })
	db.runMigrations()
	assert.equal(db.sources.get("stocktwits", ""), null)
	assert.equal(db.feeds.get("https://api.stocktwits.com/api/2/streams/symbol/NVDA.json"), null)
	assert.equal(db.kv.get("stocktwits_lastId_NVDA", null), null)
	assert.deepEqual(db.topics.get("CUSTOM_EQ", "").sources, ["https://example.com/rss"])
	assert.equal(db.articles.get("stocktwits_999"), null)
	assert.equal(db.logs.list({ articleId: "stocktwits_999", isAdmin: true }).length, 0)
	assert.equal(db.logs.list({ articleId: "rss_real_1", isAdmin: true }).length, 0, "Poisoned duplicate logs referencing StockTwits posts must also be cleared")
	db.close()
})

test("feeds.pruneOrphans removes stale feed rows during scheduled RssSource polls without touching other source_ids", async function () {
	const db = createDb(":memory:")
	db.feeds.recordFetchResult("https://orphan.example.com/rss", { source_id: "RSS", status: 429, error: "HTTP 429" })
	db.feeds.recordFetchResult("https://active.example.com/rss", { source_id: "RSS", status: 200, newItems: 1 })
	db.feeds.recordFetchResult("https://finnhub.io/api/v1/news?category=general", { source_id: "Finnhub", status: 200, newItems: 2 })
	const source = new RssSource()
	source.fetchWithConditionalCache = async function () {
		return { notModified: true, status: 304, response: null }
	}
	await source.fetchArticles({
		db,
		leafTopics: [{ id: "ACTIVE_T", sources: ["https://active.example.com/rss"] }],
		respectSchedule: true
	})
	assert.equal(db.feeds.get("https://orphan.example.com/rss"), null, "Orphan RSS feed row must be pruned")
	assert.ok(db.feeds.get("https://active.example.com/rss"), "Active RSS feed row must be retained")
	assert.ok(db.feeds.get("https://finnhub.io/api/v1/news?category=general"), "Finnhub feed row must not be touched by RSS prune")
	db.close()
})


