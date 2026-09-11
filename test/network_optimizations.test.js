import test from "node:test"
import assert from "node:assert/strict"
import { BaseSource } from "../sources/base.js"
import { RssSource } from "../sources/rss.js"
import { FinnhubSource } from "../sources/finnhub.js"
import { StockTwitsSource } from "../sources/stocktwits.js"
import { RedditSource } from "../sources/reddit.js"
import { SecSource } from "../sources/sec.js"
import { Store } from "../store.js"
import { unlinkSync } from "node:fs"

test("BaseSource: fetchWithConditionalCache saves ETag/Last-Modified and sends conditional headers", async function() {
	const source = new BaseSource("TestSource")
	const originalFetch = globalThis.fetch

	let fetchCallCount = 0
	let lastHeaders = {}

	globalThis.fetch = async function(url, options = {}) {
		fetchCallCount++
		lastHeaders = options.headers || {}
		if (lastHeaders["If-None-Match"] === '"etag-123"' && lastHeaders["If-Modified-Since"] === 'Wed, 21 Aug 2026 12:00:00 GMT') {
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
				get: (name) => {
					if (name.toLowerCase() === "etag") return '"etag-123"'
					if (name.toLowerCase() === "last-modified") return "Wed, 21 Aug 2026 12:00:00 GMT"
					return null
				}
			},
			json: async () => ({ data: "sample" }),
			text: async () => "<xml>sample</xml>"
		}
	}

	try {
		// First call: 200 OK, captures etag & last-modified
		const res1 = await source.fetchWithConditionalCache("https://api.example.com/data")
		assert.equal(res1.notModified, false)
		assert.equal(res1.status, 200)
		assert.equal(fetchCallCount, 1)

		// Second call: sends If-None-Match & If-Modified-Since, receives 304 Not Modified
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

test("RssSource: deduplicates feed URLs across topics in the same cycle", async function() {
	const source = new RssSource()
	const originalFetch = globalThis.fetch

	const requestedUrls = []
	globalThis.fetch = async function(url) {
		requestedUrls.push(url)
		return {
			status: 200,
			ok: true,
			headers: { get: () => null },
			text: async () => "<rss><channel></channel></rss>"
		}
	}

	try {
		const leafTopics = [
			{ id: "NVDA", queries_json: { tickers: ["NVDA"], keywords: ["Nvidia AI"] } },
			{ id: "NVDA_LEAF", queries_json: { tickers: ["NVDA"], keywords: ["Nvidia AI"] } },
			{ id: "AI_CHIPS", queries_json: { tickers: ["NVDA"], keywords: ["Nvidia AI"] } }
		]

		await source.fetchArticles({ leafTopics })

		// Even though 3 topics share NVDA ticker and Nvidia AI keywords, each distinct URL should only be fetched once!
		const tickerUrls = requestedUrls.filter(u => u.includes("NVDA"))
		const keywordUrls = requestedUrls.filter(u => u.includes("Nvidia"))
		assert.equal(tickerUrls.length, 1)
		assert.equal(keywordUrls.length, 1)
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("FinnhubSource: tracks minId across polling cycles", async function() {
	const source = new FinnhubSource("fake_key")
	const originalFetch = globalThis.fetch

	const queriedUrls = []
	globalThis.fetch = async function(url) {
		queriedUrls.push(url)
		return {
			status: 200,
			ok: true,
			headers: { get: () => null },
			json: async () => [
				{ id: 101, headline: "News 1", summary: "Summary 1", datetime: 1700000000 },
				{ id: 105, headline: "News 2", summary: "Summary 2", datetime: 1700000005 }
			]
		}
	}

	try {
		const leafTopics = [{ id: "SPX", type: "INDEX", sources: ["finnhub"] }]
		assert.equal(source.lastMinId, 0)
		await source.fetchArticles({ leafTopics })
		assert.equal(source.lastMinId, 105)
		assert.ok(queriedUrls[0].includes("minId=0"))

		// Next call should use minId=105
		await source.fetchArticles({ leafTopics })
		assert.ok(queriedUrls[1].includes("minId=105"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("StockTwitsSource: tracks since message ID per symbol", async function() {
	const source = new StockTwitsSource()
	const originalFetch = globalThis.fetch

	const queriedUrls = []
	globalThis.fetch = async function(url) {
		queriedUrls.push(url)
		return {
			status: 200,
			ok: true,
			headers: { get: () => null },
			json: async () => ({
				messages: [
					{ id: 5001, body: "Bullish on $AAPL", created_at: "2026-08-21T12:00:00Z" },
					{ id: 5010, body: "Apple new product", created_at: "2026-08-21T12:01:00Z" }
				]
			})
		}
	}

	try {
		const leafTopics = [{ id: "AAPL", type: "EQUITY", queries_json: { tickers: ["AAPL"] } }]
		await source.fetchArticles({ leafTopics })
		assert.equal(source.lastMessageIds.get("AAPL"), 5010)
		assert.ok(!queriedUrls[0].includes("since="))

		// Next fetch should pass ?since=5010
		await source.fetchArticles({ leafTopics })
		assert.ok(queriedUrls[1].includes("since=5010"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("RedditSource: tracks before cursor per subreddit", async function() {
	const source = new RedditSource()
	const originalFetch = globalThis.fetch

	const queriedUrls = []
	globalThis.fetch = async function(url) {
		queriedUrls.push(url)
		return {
			status: 200,
			ok: true,
			headers: { get: () => null },
			json: async () => ({
				data: {
					children: [
						{ data: { id: "post_999", name: "t3_post_999", title: "Market Discussion", selftext: "Daily thread", created_utc: 1700000000 } }
					]
				}
			})
		}
	}

	try {
		await source.fetchArticles({ subreddits: ["stocks"] })
		assert.equal(source.lastSubredditPost.get("stocks"), "t3_post_999")
		assert.ok(!queriedUrls[0].includes("before="))

		// Next fetch should pass &before=t3_post_999
		await source.fetchArticles({ subreddits: ["stocks"] })
		assert.ok(queriedUrls[1].includes("before=t3_post_999"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("SecSource & Store: bulk saves CIK mappings avoiding repeat company_tickers.json downloads", async function() {
	const dbPath = "tmp/test_sec_bulk.db"
	try { unlinkSync(dbPath) } catch (e) {}
	const store = new Store(dbPath)
	const source = new SecSource()
	const originalFetch = globalThis.fetch

	let tickerJsonFetchCount = 0
	globalThis.fetch = async function(url) {
		if (url.includes("company_tickers.json")) {
			tickerJsonFetchCount++
			return {
				status: 200,
				ok: true,
				headers: { get: () => null },
				json: async () => ({
					"0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
					"1": { cik_str: 1045810, ticker: "NVDA", title: "NVIDIA CORP" },
					"2": { cik_str: 1652044, ticker: "GOOG", title: "Alphabet Inc." },
					"3": { cik_str: 1652044, ticker: "GOOGL", title: "Alphabet Inc." },
					"4": { cik_str: 9999999, ticker: "AAPL", title: "Duplicate Old CIK" }
				})
			}
		}
		return { status: 200, ok: true, headers: { get: () => null }, text: async () => "" }
	}

	try {
		const cik = await source.lazyLookupCikForTicker(store, "AAPL")
		assert.equal(cik, "0009999999")
		assert.equal(tickerJsonFetchCount, 1)

		// NVDA, GOOG, GOOGL should already be stored in SQLite via bulk upsert
		const nvdaCik = store.getCikForTicker("NVDA")
		assert.equal(nvdaCik, "0001045810")
		assert.equal(store.getCikForTicker("GOOG"), "0001652044")
		assert.equal(store.getCikForTicker("GOOGL"), "0001652044")

		// Another lookup should hit SQLite without fetching over network
		const cik2 = await source.lazyLookupCikForTicker(store, "NVDA")
		assert.equal(cik2, "0001045810")
		assert.equal(tickerJsonFetchCount, 1)
	} finally {
		globalThis.fetch = originalFetch
		store.close()
		try { unlinkSync(dbPath) } catch (e) {}
	}
})
