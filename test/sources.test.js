import test from "node:test"
import assert from "node:assert/strict"
import { BaseSource, RssSource, SecSource, matchSource, allowsDomainMatch, getDomainMatchDescriptors, createDefaultSources, partitionTopicSources, syncFeedSchedules } from "../sources/index.js"
import { extractArticleText } from "../sources/article_text.js"
import { extractDomainDescriptors } from "../sources/url.js"
import { resolveUserAgent } from "../config.js"
import { createDb } from "../db/index.js"
import { SubscriptionIndex } from "../resolver.js"

function validateArticleShape(art) {
	assert.ok(art.id, "Article must have an id")
	assert.ok(art.url, "Article must have a url")
	assert.ok(art.title, "Article must have a title")
	assert.ok(typeof art.content === "string", "Article content must be a string")
	assert.ok(art.source, "Article must have a source name")
	assert.ok(typeof art.published_at === "number", "published_at must be a timestamp number")
}

test("RssSource: handles Atom entry feeds and SecSource pulls SEC submissions dynamically", async function() {
	const rssSource = new RssSource()
	const secSource = new SecSource()
	const originalFetch = globalThis.fetch

	globalThis.fetch = async function() {
		return {
			status: 503,
			ok: false,
			headers: { get: function() { return null } }
		}
	}

	const leafTopics = [{ id: "AAPL", extends: "equity", sources: ["sec"], meta: { tickers: ["AAPL"] } }]
	try {
		const errArticles = await secSource.fetchArticles({ specs: partitionTopicSources(leafTopics, [secSource]).get(secSource) })
		assert.ok(Array.isArray(errArticles))
		assert.equal(errArticles.length, 0)
	} finally {
		globalThis.fetch = originalFetch
	}

	const nowIso = new Date().toISOString()
	const atomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Industry Releases</title>
  <entry>
    <title>New Semiconductor Node Announced</title>
    <link href="https://example.org/releases/node-2nm" />
    <summary type="html">&lt;b&gt;Production slated for Q4&lt;/b&gt;</summary>
    <updated>${nowIso}</updated>
  </entry>
</feed>`

	globalThis.fetch = async function(url) {
		if (String(url).includes("company_tickers.json")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() { return { "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } } }
			}
		}
		if (String(url).includes("CIK0000320193.json")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return {
						cik: "0000320193",
						tickers: ["AAPL"],
						filings: {
							recent: {
								accessionNumber: ["0000320193-26-000100"],
								acceptanceDateTime: [nowIso],
								form: ["8-K"],
								primaryDocument: ["aapl-8k.htm"],
								primaryDocDescription: ["8-K"],
								items: ["2.02"]
							}
						}
					}
				}
			}
		}
		if (String(url).includes("sec.gov/Archives")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				text: async function() { return "<html><body>Item 2.02 Results of Operations</body></html>" }
			}
		}
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() { return atomXml }
		}
	}

	try {
		const atomArticles = await rssSource.fetchArticles({ specs: partitionTopicSources([{ id: "SEMI", sources: ["https://example.org/atom.xml"] }], [rssSource]).get(rssSource) })
		assert.equal(atomArticles.length, 1)
		validateArticleShape(atomArticles[0])
		assert.equal(atomArticles[0].source, "RSS (Industry Releases)")

		const secArticles = await secSource.fetchArticles({ specs: partitionTopicSources(leafTopics, [secSource]).get(secSource) })
		assert.equal(secArticles.length, 1)
		validateArticleShape(secArticles[0])
		assert.equal(secArticles[0].source, "SEC EDGAR")
		assert.ok(secArticles[0].title.includes("AAPL"))
		assert.ok(secArticles[0].sources.includes("sec.gov"))
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("RssSource: parses RSS channels", async function() {
	const source = new RssSource()
	const originalFetch = globalThis.fetch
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
		const articles = await source.fetchArticles({ specs: partitionTopicSources([{ id: "ENERGY", extends: "theme", sources: ["https://energy-weekly.example.com/rss.xml"], meta: { keywords: ["oil"] } }], [source]).get(source) })
		assert.equal(articles.length, 1)
		validateArticleShape(articles[0])
		assert.equal(articles[0].title, "Global crude oil prices stabilize after supply updates")
	} finally {
		globalThis.fetch = originalFetch
	}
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
	const partitioned = partitionTopicSources([topic], [source], db)
	syncFeedSchedules(db, partitioned, { prune: false })
	const articles = await source.fetchArticles({
		db,
		specs: partitioned.get(source)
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
		await source.fetchArticles({ specs: partitionTopicSources(leafTopics, [source]).get(source) })
		const tickerUrls = requestedUrls.filter(function (u) { return u.includes("NVDA") })
		const queryUrls = requestedUrls.filter(function (u) { return u.includes("Nvidia") })
		assert.equal(tickerUrls.length, 1)
		assert.equal(queryUrls.length, 1)
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("BaseSource fetchWithConditionalCache attaches default AbortSignal timeout and SecSource enriches SEC 8-K filings", async function () {
	const originalFetch = globalThis.fetch
	let capturedSignal = null
	try {
		globalThis.fetch = async function (url, opts = {}) {
			if (url === "https://example.com/timeout-check") {
				capturedSignal = opts.signal
				return { ok: true, status: 200, headers: { get: function () { return null } }, text: async function () { return "" } }
			}
			const nowIso = new Date().toISOString()
			if (String(url).includes("company_tickers.json")) {
				return {
					ok: true,
					status: 200,
					headers: { get: function () { return null } },
					json: async function () { return { "0": { cik_str: 1045810, ticker: "NVDA", title: "NVIDIA CORP" } } }
				}
			}
			if (String(url).includes("CIK0001045810.json")) {
				return {
					ok: true,
					status: 200,
					headers: { get: function () { return null } },
					json: async function () {
						return {
							cik: "0001045810",
							tickers: ["NVDA"],
							filings: {
								recent: {
									accessionNumber: ["0001045810-26-000082"],
									acceptanceDateTime: [nowIso],
									form: ["8-K"],
									primaryDocument: ["nvda-8k.htm"],
									primaryDocDescription: ["8-K"],
									items: ["5.02"]
								}
							}
						}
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
		const sec = new SecSource()
		const secTopics = [{
			id: "NVDA",
			extends: "equity",
			sources: ["sec"],
			meta: { tickers: ["NVDA"] }
		}]
		const articles = await sec.fetchArticles({
			specs: partitionTopicSources(secTopics, [sec]).get(sec)
		})
		assert.equal(articles.length, 1)
		assert.ok(articles[0].content.includes("NVIDIA\u2019s Chief Executive Officer"), "8-K body text must be extracted and numeric entities decoded")
		assert.ok(!articles[0].content.includes("hidden xbrl"), "ix:header XBRL metadata must be stripped")
		assert.ok(articles[0].content.includes("Exhibit 99.1: NVIDIA Announces CEO Transition"), "Exhibit 99.1 press release must be appended when referenced")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("RssSource resolves relative item links against feedUrl", async function () {
	const originalFetch = globalThis.fetch
	const nowUtc = new Date().toUTCString()
	globalThis.fetch = async function () {
		return {
			ok: true,
			status: 200,
			headers: { get: function () { return null } },
			text: async function () {
				return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>EIA Press Releases</title>
	<item>
		<title>EIA raises November natural gas storage forecast after warm start</title>
		<link>/pressroom/releases/press594.php?utm_source=rss#top</link>
		<description>EIA expects 70 Bcf more natural gas in storage.</description>
		<pubDate>${nowUtc}</pubDate>
	</item>
</channel></rss>`
			}
		}
	}
	try {
		const rss = new RssSource()
		const articles = await rss.fetchArticles({
			specs: partitionTopicSources([{ id: "energy", owner_id: "", sources: ["https://www.eia.gov/rss/press_rss.xml"] }], [rss]).get(rss)
		})
		assert.equal(articles.length, 1)
		assert.equal(articles[0].url, "https://www.eia.gov/pressroom/releases/press594.php")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("RssSource hydrates linked release body text and FOMC minutes hop for stub primary feeds without fetching secondary feeds", async function () {
	const originalFetch = globalThis.fetch
	const nowUtc = new Date().toUTCString()
	const fetchedUrls = []
	globalThis.fetch = async function (url) {
		const u = String(url)
		fetchedUrls.push(u)
		if (u === "https://www.federalreserve.gov/feeds/press_all.xml") {
			return {
				ok: true,
				status: 200,
				headers: { get: function () { return null } },
				text: async function () {
					return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>FRB: Press Release - All Releases</title>
	<item>
		<title>Minutes of the Federal Open Market Committee, October 27-28, 2026</title>
		<link>https://www.federalreserve.gov/newsevents/pressreleases/monetary20261118a.htm</link>
		<description>Minutes of the Federal Open Market Committee, October 27-28, 2026</description>
		<pubDate>${nowUtc}</pubDate>
	</item>
</channel></rss>`
				}
			}
		}
		if (u === "https://www.federalreserve.gov/newsevents/pressreleases/monetary20261118a.htm") {
			return {
				ok: true,
				status: 200,
				headers: { get: function () { return null } },
				text: async function () {
					return `<html><body><div id="article"><p>The Federal Reserve on Wednesday released the minutes of the FOMC meeting.</p><p><a href="/monetarypolicy/fomcminutes20261028.htm">HTML</a></p></div><div class="lastUpdate">Last Update</div></body></html>`
				}
			}
		}
		if (u === "https://www.federalreserve.gov/monetarypolicy/fomcminutes20261028.htm") {
			return {
				ok: true,
				status: 200,
				headers: { get: function () { return null } },
				text: async function () {
					return `<html><head><style>.nav{display:none}</style></head><body><nav>Skip nav</nav><div id="article"><p>Staff Review of the Financial Situation: yields unchanged.</p><p>Policymakers&#8217; Discussion of Current Conditions, the Economic Outlook, and Monetary Policy Considerations Participants acknowledged that inflation remained elevated and almost all participants judged that further action to raise the target range for the federal funds rate would likely be appropriate. Committee Policy Actions 10 members agreed to maintain the target range at 3-3/4 to 4 percent.</p></div><div class="lastUpdate">Last Update</div></body></html>`
				}
			}
		}
		if (u === "https://secondary.example.com/rss.xml") {
			return {
				ok: true,
				status: 200,
				headers: { get: function () { return null } },
				text: async function () {
					return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Secondary Wire</title>
	<item>
		<title>Secondary headline repeating description stub</title>
		<link>https://secondary.example.com/story-1</link>
		<description>Secondary headline repeating description stub</description>
		<pubDate>${nowUtc}</pubDate>
	</item>
</channel></rss>`
				}
			}
		}
		return { ok: false, status: 404, headers: { get: function () { return null } } }
	}
	try {
		const rss = new RssSource()
		const hydrateTopics = [
			{
				id: "monetary_policy",
				owner_id: "",
				sources: ["https://www.federalreserve.gov/feeds/press_all.xml"]
			},
			{
				id: "USER_TOPIC",
				owner_id: "u_bob",
				sources: ["https://secondary.example.com/rss.xml"]
			}
		]
		const articles = await rss.fetchArticles({
			specs: partitionTopicSources(hydrateTopics, [rss]).get(rss)
		})
		assert.equal(articles.length, 2)
		const fedArt = articles.find(function (a) { return a.url.includes("federalreserve.gov") })
		const secArt = articles.find(function (a) { return a.url.includes("secondary.example.com") })
		assert.ok(fedArt.content.includes("Policymakers\u2019 Discussion of Current Conditions"), "Platform Fed release must hydrate FOMC minutes discussion text")
		assert.ok(fedArt.content.includes("further action to raise the target range"), "Hydrated FOMC content must include monetary policy outlook")
		assert.ok(!fedArt.content.includes("Staff Review of the Financial Situation"), "FOMC minutes slicer must skip boilerplate staff review prelude")
		assert.equal(secArt.content, "Secondary headline repeating description stub")
		assert.ok(!fetchedUrls.includes("https://secondary.example.com/story-1"), "User-owned feeds must not trigger linked HTML fetches")
		const pdfSkip = await rss.fetchPrimaryReleaseSnippet("https://www.ecb.europa.eu/press/key/date/2026/html/ecb.sp261118.en.pdf", rss.userAgent)
		assert.equal(pdfSkip, "", "Binary PDF URLs on primary feeds must be skipped without fetching")
		assert.ok(!fetchedUrls.some(function (u) { return u.endsWith(".pdf") }))
		assert.equal(extractArticleText("<html><body><app-root>The Earthquake Event Page application supports most recent browsers</app-root></body></html>", 3500), "", "JS SPA shells without an article container must return empty rather than boilerplate")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("resolveUserAgent honors explicit override, env vars, config value, and APP_CONTACT_EMAIL", function() {
	const saved = {
		APP_NAME: process.env.APP_NAME,
		APP_CONTACT_EMAIL: process.env.APP_CONTACT_EMAIL,
		USER_AGENT: process.env.USER_AGENT,
		RSS_USER_AGENT: process.env.RSS_USER_AGENT,
		SEC_USER_AGENT: process.env.SEC_USER_AGENT
	}
	try {
		delete process.env.RSS_USER_AGENT
		delete process.env.SEC_USER_AGENT
		delete process.env.USER_AGENT
		delete process.env.APP_CONTACT_EMAIL
		process.env.APP_NAME = "DemoApp"
		assert.equal(resolveUserAgent(), "DemoApp/1.0")
		process.env.APP_CONTACT_EMAIL = "ops@example.com"
		assert.equal(resolveUserAgent(), "DemoApp/1.0 (ops@example.com)")
		assert.equal(resolveUserAgent(null, { envVar: "SEC_USER_AGENT", configValue: "SecCfg/1.0" }), "SecCfg/1.0")
		process.env.USER_AGENT = "GlobalUA/1.0"
		assert.equal(resolveUserAgent(null, { envVar: "SEC_USER_AGENT", configValue: "SecCfg/1.0" }), "GlobalUA/1.0")
		process.env.SEC_USER_AGENT = "SecEnv/1.0"
		assert.equal(resolveUserAgent(null, { envVar: "SEC_USER_AGENT", configValue: "SecCfg/1.0" }), "SecEnv/1.0")
		assert.equal(resolveUserAgent("Explicit/1.0", { envVar: "SEC_USER_AGENT", configValue: "SecCfg/1.0" }), "Explicit/1.0")
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k]
			else process.env[k] = v
		}
	}
})

class CustomSchemeSource extends BaseSource {
	static sourceId = "CUSTOM"
	static allowDomainMatch = false
	static matchesUrl(url) {
		return typeof url === "string" && url.trim().toLowerCase().startsWith("custom://")
	}
	constructor() {
		super("Custom", { sourceId: CustomSchemeSource.sourceId })
	}
}

class OverridePressSource extends BaseSource {
	static sourceId = "OVERRIDE"
	static allowDomainMatch = false
	static matchesUrl(url) {
		return typeof url === "string" && url.includes("pressreleases.rss")
	}
	constructor() {
		super("Override", { sourceId: OverridePressSource.sourceId })
	}
}

const MIXED_SOURCE_TOPIC = {
	id: "MIXED",
	owner_id: "",
	sources: [
		"custom://alice/posts",
		"https://www.sec.gov/news/pressreleases.rss",
		"https://data.sec.gov/submissions/CIKNVDA.json"
	]
}

test("matchSource, allowsDomainMatch, and createDefaultSources dispatch URLs by priority", function () {
	const orderedTypes = [CustomSchemeSource, SecSource, RssSource]
	assert.equal(matchSource("custom://actor/feed", orderedTypes), CustomSchemeSource)
	assert.equal(matchSource("https://data.sec.gov/submissions/CIKNVDA.json", orderedTypes), SecSource)
	assert.equal(matchSource("https://www.sec.gov/news/pressreleases.rss", orderedTypes), RssSource)
	assert.equal(allowsDomainMatch("custom://actor/feed", orderedTypes), false)
	assert.equal(allowsDomainMatch("https://data.sec.gov/submissions/CIKNVDA.json", orderedTypes), false)
	assert.equal(allowsDomainMatch("https://www.sec.gov/news/pressreleases.rss", orderedTypes), true)
	assert.deepEqual(createDefaultSources().map(function (s) { return s.sourceId }), ["SEC", "ATPROTO", "RSS"])
})

test("partitionTopicSources interpolates inherited template meta", function () {
	const db = createDb(":memory:")
	const rss = new RssSource()
	db.topics.upsert({ id: "tpl_news", owner_id: "", name: "Template News", is_template: 1, sources: ["https://example.com/{tag}.xml"], meta: { tag: "default-tag" } })
	const childTopic = { id: "CHILD_NEWS", owner_id: "", extends: "tpl_news" }
	const childPart = partitionTopicSources([childTopic], [rss], db)
	assert.deepEqual(childPart.get(rss).map(function (s) { return s.url }), ["https://example.com/default-tag.xml"])
	db.close()
})

test("getDomainMatchDescriptors and extractDomainDescriptors handle edge-case URIs", function () {
	const orderedTypes = [CustomSchemeSource, SecSource, RssSource]
	assert.deepEqual(getDomainMatchDescriptors("https://www.sec.gov/news/pressreleases.rss", orderedTypes), ["sec.gov"])
	assert.deepEqual(getDomainMatchDescriptors("https://www.sec.gov/news/pressreleases.rss", []), [])
	assert.deepEqual(getDomainMatchDescriptors("https://www.sec.gov/news/pressreleases.rss?foo=1", orderedTypes), [])
	assert.deepEqual(getDomainMatchDescriptors("https://example.com/{section}/feed.xml", orderedTypes), [])
	assert.deepEqual(getDomainMatchDescriptors("https://data.sec.gov/submissions/CIKNVDA.json", orderedTypes), [])
	assert.deepEqual(extractDomainDescriptors("https://example.com:bad/feed"), [])
	assert.deepEqual(extractDomainDescriptors("https://{host}/feed.xml"), [])
})

test("RssSource and SecSource reject fetchArticles calls missing specs", async function () {
	const db = createDb(":memory:")
	const rss = new RssSource()
	const sec = new SecSource()
	await assert.rejects(
		function () { return rss.fetchArticles({ db }) },
		TypeError
	)
	await assert.rejects(
		function () { return sec.fetchArticles({ db }) },
		TypeError
	)
	db.close()
})

test("partitionTopicSources, syncFeedSchedules, and prepareDueSpecs isolate peer schedules and migrate ownership", function () {
	const db = createDb(":memory:")
	const sec = new SecSource()
	const rss = new RssSource()
	const custom = new CustomSchemeSource()
	const peers = [custom, sec, rss]
	assert.equal(matchSource("https://www.sec.gov/news/pressreleases.rss", peers), rss)
	assert.equal(matchSource("https://data.sec.gov/submissions/CIKNVDA.json", peers), sec)
	const partitioned = partitionTopicSources([MIXED_SOURCE_TOPIC], peers, db)
	syncFeedSchedules(db, partitioned, { prune: true })
	const rssPlan = rss.prepareDueSpecs(partitioned.get(rss), { db, respectSchedule: true })
	const secPlan = sec.prepareDueSpecs(partitioned.get(sec), { db, respectSchedule: true })
	const customSpec = partitioned.get(custom)[0]
	const prevMaxIntervalMs = customSpec.maxIntervalMs
	db.feeds.recordFetchResult(customSpec.url, { source_id: "CUSTOM", status: 200 })
	const customPlan = custom.prepareDueSpecs([customSpec], { db, respectSchedule: true, forceFetch: true })
	assert.notEqual(customPlan.dueSpecs[0], customSpec)
	assert.equal(customSpec.lastFetchedAt, null)
	assert.equal(customSpec.watermarkAt, 0)
	assert.equal(customSpec.maxIntervalMs, prevMaxIntervalMs)
	assert.equal(customPlan.dueSpecs[0].lastFetchedAt > 0, true)
	assert.deepEqual(rssPlan.dueSpecs.map(function (s) { return s.url }), ["https://www.sec.gov/news/pressreleases.rss"])
	assert.deepEqual(secPlan.dueSpecs.map(function (s) { return s.url }), ["https://data.sec.gov/submissions/CIKNVDA.json"])
	assert.deepEqual(customPlan.dueSpecs.map(function (s) { return s.url }), ["custom://alice/posts"])
	assert.equal(db.feeds.get("https://www.sec.gov/news/pressreleases.rss").source_id, "RSS")
	assert.equal(db.feeds.get("https://data.sec.gov/submissions/CIKNVDA.json").source_id, "SEC")
	assert.equal(db.feeds.get("custom://alice/posts").source_id, "CUSTOM")
	// URL previously owned by RSS moves to higher-priority adapter without losing etag or being pruned
	db.feeds.recordFetchResult("https://www.sec.gov/news/pressreleases.rss", { source_id: "RSS", status: 200, etag: "\"keep-etag\"" })
	const override = new OverridePressSource()
	const migrated = partitionTopicSources([MIXED_SOURCE_TOPIC], [override, sec, rss], db)
	syncFeedSchedules(db, migrated, { prune: true })
	const migratedRow = db.feeds.get("https://www.sec.gov/news/pressreleases.rss")
	assert.ok(migratedRow, "Migrated feed row must survive single-pass sync + prune")
	assert.equal(migratedRow.source_id, "OVERRIDE")
	assert.equal(migratedRow.etag, "\"keep-etag\"")
	db.close()
})

test("SubscriptionIndex and getIncompleteArticlesForTopic enforce allowDomainMatch: false", function () {
	const idx = new SubscriptionIndex()
	const concrete = idx.rebuild([MIXED_SOURCE_TOPIC], null)
	assert.ok(concrete.includes("custom://alice/posts"))
	assert.equal(idx.byDomain.has("data.sec.gov"), false)
	assert.equal(idx.byDomain.has("sec.gov"), true)
	const customArt = {
		id: "art_custom_1",
		url: "custom://alice/posts/1",
		source_instance: "custom://alice/posts",
		sources: ["custom://alice/posts"]
	}
	assert.deepEqual(idx.matchArticle(customArt).map(function (t) { return t.id }), ["MIXED"])
	const db = createDb(":memory:")
	const customIdx = new SubscriptionIndex()
	customIdx.rebuild([MIXED_SOURCE_TOPIC], null, [new OverridePressSource(), new SecSource(), new RssSource()])
	assert.equal(customIdx.byDomain.has("sec.gov"), false)
	const now = Date.now()
	db.articles.insert({ id: "art_override_exact", title: "Exact", content: "Body", url: "https://www.sec.gov/exact", sources: ["https://www.sec.gov/news/pressreleases.rss"], published_at: now })
	db.articles.insert({ id: "art_override_domain", title: "Domain", content: "Body", url: "https://www.sec.gov/other", sources: ["https://www.sec.gov/other.rss"], published_at: now })
	const backlog = db.logs.getIncompleteArticlesForTopic(MIXED_SOURCE_TOPIC, { subscriptionIndex: customIdx })
	assert.deepEqual(backlog.map(function (a) { return a.id }), ["art_override_exact"])
	db.close()
})

test("SecSource keeps distinct filings unique across issuers, periods, and shared 8-K items", async function () {
	const db = createDb(":memory:")
	const originalFetch = globalThis.fetch
	const nowIso = new Date().toISOString()
	const prevIso = new Date(Date.now() - 3600000).toISOString()
	const payloads = {
		CIK0000104169: {
			cik: "0000104169",
			tickers: ["WMT"],
			filings: {
				recent: {
					accessionNumber: ["0000104169-26-000001", "0000104169-26-000002"],
					filingDate: [nowIso.slice(0, 10), nowIso.slice(0, 10)],
					acceptanceDateTime: [nowIso, prevIso],
					form: ["10-Q", "8-K"],
					primaryDocument: ["wmt-q.htm", "wmt-8k.htm"],
					primaryDocDescription: ["10-Q", "8-K"],
					items: [[], ["7.01"]]
				}
			}
		},
		CIK0000909832: {
			cik: "0000909832",
			tickers: ["COST"],
			filings: {
				recent: {
					accessionNumber: ["0000909832-26-000001", "0000909832-26-000002", "0000909832-26-000003"],
					filingDate: [nowIso.slice(0, 10), prevIso.slice(0, 10), nowIso.slice(0, 10)],
					acceptanceDateTime: [nowIso, prevIso, nowIso],
					form: ["10-Q", "10-Q", "8-K"],
					primaryDocument: ["cost-q1.htm", "cost-q0.htm", "cost-8k.htm"],
					primaryDocDescription: ["10-Q", "10-Q", "8-K"],
					items: [[], [], ["7.01"]]
				}
			}
		}
	}
	try {
		const snippetFetches = []
		globalThis.fetch = async function (url) {
			const u = String(url)
			if (u.includes("company_tickers.json")) {
				return {
					status: 200,
					ok: true,
					headers: { get: function () { return null } },
					json: async function () {
						return {
							"0": { cik_str: 104169, ticker: "WMT", title: "Walmart" },
							"1": { cik_str: 909832, ticker: "COST", title: "Costco" }
						}
					}
				}
			}
			for (const [key, data] of Object.entries(payloads)) {
				if (u.includes(`${key}.json`)) {
					return {
						status: 200,
						ok: true,
						headers: { get: function () { return null } },
						json: async function () { return data }
					}
				}
			}
			snippetFetches.push(u)
			return {
				status: 200,
				ok: true,
				headers: { get: function () { return null } },
				text: async function () { return "<html><body>Item 7.01 Disclosure body</body></html>" }
			}
		}
		const sec = new SecSource()
		const specs = partitionTopicSources([
			{ id: "WMT", extends: "equity", sources: ["sec"], meta: { tickers: ["WMT"] } },
			{ id: "COST", extends: "equity", sources: ["sec"], meta: { tickers: ["COST"] } }
		], [sec], db).get(sec)
		const first = await sec.fetchArticles({ db, specs })
		assert.equal(first.length, 5)
		for (const art of first) {
			const res = db.articles.insert(art)
			assert.equal(res.inserted, true, `Expected unique insert for ${art.title} (${art.content})`)
		}
		assert.ok(snippetFetches.some(function (u) { return u.includes("wmt-8k.htm") }))
		assert.ok(snippetFetches.some(function (u) { return u.includes("cost-8k.htm") }))
		const repeat = await sec.fetchArticles({ db, specs })
		assert.equal(repeat.length, 0)
	} finally {
		globalThis.fetch = originalFetch
		db.close()
	}
})

test("SecSource: ensureTickerMap uses conditional caching across restarts and bypasses on force", async function () {
	const db = createDb(":memory:")
	const originalFetch = globalThis.fetch
	const seenHeaders = []
	const lastModified = "Mon, 28 Dec 2026 22:29:10 GMT"
	globalThis.fetch = async function (_url, opts) {
		seenHeaders.push(opts?.headers || {})
		if (opts?.headers?.["If-Modified-Since"] === lastModified) {
			return { status: 304, ok: false, headers: { get: function () { return lastModified } } }
		}
		return {
			status: 200,
			ok: true,
			headers: { get: function (h) { return h.toLowerCase() === "last-modified" ? lastModified : null } },
			json: async function () { return { "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } } }
		}
	}
	try {
		await new SecSource().ensureTickerMap(db)
		const stored = db.kv.get("sec_ticker_cik_map", null)
		const staleAt = Date.now() - 2 * 60 * 60 * 1000
		db.kv.set("sec_ticker_cik_map", { ...stored, updatedAt: staleAt })
		const reloaded = new SecSource()
		assert.equal((await reloaded.ensureTickerMap(db)).get("AAPL"), "0000320193")
		assert.equal(seenHeaders[1]["If-Modified-Since"], lastModified)
		assert.equal(db.kv.get("sec_ticker_cik_map", null).updatedAt, staleAt)
		await reloaded.ensureTickerMap(db, true)
		assert.equal(seenHeaders[2]["If-Modified-Since"], undefined)
	} finally {
		globalThis.fetch = originalFetch
		db.close()
	}
})
