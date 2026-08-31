import test from "node:test"
import assert from "node:assert/strict"
import { FinnhubSource } from "../sources/finnhub.js"
import { RedditSource } from "../sources/reddit.js"
import { RssSource } from "../sources/rss.js"
import { SecSource } from "../sources/sec.js"
import { StockTwitsSource } from "../sources/stocktwits.js"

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
			leafTopics: [{ id: "AAPL", queries_json: { tickers: ["AAPL"] } }]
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

	try {
		const errArticles = await source.fetchArticles({ symbols: ["TSLA"] })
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
		const articles = await source.fetchArticles({ symbols: ["TSLA"] })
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

	try {
		const errArticles = await source.fetchArticles()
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
		const articles = await source.fetchArticles()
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

