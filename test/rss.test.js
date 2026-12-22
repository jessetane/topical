import test from "node:test"
import assert from "node:assert/strict"
import { RssSource, SecSource, partitionTopicSources, syncFeedSchedules } from "../sources/index.js"

test("RssSource parses XML items correctly", function() {
	const source = new RssSource()
	const xml = `
		<rss version="2.0">
			<channel>
				<title>Test Feed</title>
				<item>
					<title><![CDATA[Albertsons Companies Pushes for Fall Free Flu Immunizations]]></title>
					<link>https://example.com/article/123</link>
					<pubDate>Wed, 12 Aug 2026 12:00:00 GMT</pubDate>
					<description>Albertsons announced its fall immunization campaign today.</description>
					<source>Business Wire</source>
				</item>
			</channel>
		</rss>
	`

	const parsed = source.parseXml(xml)
	assert.equal(parsed.length, 1)
	assert.equal(parsed[0].title, "Albertsons Companies Pushes for Fall Free Flu Immunizations")
	assert.equal(parsed[0].url, "https://example.com/article/123")
	assert.equal(parsed[0].source, "Business Wire")
	assert.equal(parsed[0].publishedAt, Date.parse("Wed, 12 Aug 2026 12:00:00 GMT"))
})

test("RssSource parses CDATA-wrapped pubDate and dc:date fallback timestamps", function() {
	const source = new RssSource()
	const xml = `
		<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
			<channel>
				<title>FRB &amp; RDF Feeds</title>
				<item>
					<title>Minutes of the Federal Open Market Committee</title>
					<link><![CDATA[https://www.federalreserve.gov/newsevents/pressreleases/monetary20261118a.htm]]></link>
					<pubDate><![CDATA[Wed, 18 Nov 2026 19:00:00 GMT]]></pubDate>
				</item>
				<item>
					<title>Global Trade Ministers Meet</title>
					<link>https://example.org/world/2026/nov/17/trade</link>
					<dc:date>2026-11-17T14:30:00Z</dc:date>
				</item>
			</channel>
		</rss>
	`
	const parsed = source.parseXml(xml)
	assert.equal(parsed.length, 2)
	assert.equal(parsed[0].publishedAt, Date.parse("Wed, 18 Nov 2026 19:00:00 GMT"))
	assert.equal(parsed[1].publishedAt, Date.parse("2026-11-17T14:30:00Z"))
})

test("RssSource strips HTML tags and Google News URL links from descriptions", function() {
	const source = new RssSource()
	const xml = `
		<rss version="2.0">
			<channel>
				<item>
					<title><![CDATA[Amazon plans robotic sorting facility in Norwich - fox61.com]]></title>
					<link>https://news.google.com/rss/articles/12345</link>
					<pubDate>Wed, 18 Aug 2026 23:21:36 GMT</pubDate>
					<description>&lt;a href="https://news.google.com/rss/articles/12345" target="_blank"&gt;Amazon plans robotic sorting facility in Norwich&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;fox61.com&lt;/font&gt;</description>
					<source>fox61.com</source>
				</item>
			</channel>
		</rss>
	`

	const parsed = source.parseXml(xml)
	assert.equal(parsed.length, 1)
	assert.equal(parsed[0].title, "Amazon plans robotic sorting facility in Norwich - fox61.com")
	assert.equal(parsed[0].description, "Amazon plans robotic sorting facility in Norwich fox61.com")
	assert.equal(parsed[0].description.includes("google.com"), false)
	assert.equal(parsed[0].description.includes("<a"), false)
})

test("RssSource isLowContent filters out robo-spam stubs while allowing valid headlines", function() {
	const source = new RssSource()
	const marketBeatStub = {
		title: "Cidel Asset Management Inc. Grows Stock Position in Meta Platforms, Inc. $META - MarketBeat",
		description: "Cidel Asset Management Inc. Grows Stock Position in Meta Platforms, Inc. $META MarketBeat"
	}
	assert.equal(source.isLowContent(marketBeatStub), true)
	const emptyDescStub = {
		title: "180 Wealth Advisors LLC Trims Stock Position in Apple Inc. $AAPL",
		description: ""
	}
	assert.equal(source.isLowContent(emptyDescStub), true)
	const shortStub = {
		title: "Tech update",
		description: ""
	}
	assert.equal(source.isLowContent(shortStub), true)
	const optionsChainStub = {
		title: "ABNB 260828 172.50C (ABNB260828C172500) Stock Options Chain | Quotes & News - Moomoo",
		description: ""
	}
	assert.equal(source.isLowContent(optionsChainStub), true)
	const passiveBoughtStub = {
		title: "11,103 NVIDIA Corporation $NVDA Shares Bought by WealthPlan Investment Management LLC - MarketBeat",
		description: ""
	}
	assert.equal(source.isLowContent(passiveBoughtStub), true)
	const cutsPositionStub = {
		title: "NVIDIA Corporation $NVDA Stock: Ninety One North America Inc. Cuts Position - MarketBeat",
		description: ""
	}
	assert.equal(source.isLowContent(cutsPositionStub), true)
	const increasesPositionStub = {
		title: "Costco Wholesale Corporation $COST Stock: Allspring Global Investments Holdings LLC Increases Position - MarketBeat",
		description: ""
	}
	assert.equal(source.isLowContent(increasesPositionStub), true)
	const realArticle = {
		title: "Federal Reserve Signals Potential Interest Rate Cut in September",
		description: "Federal Reserve officials indicated during today's monetary policy symposium that easing inflationary pressures and softening labor market conditions may warrant an initial benchmark rate reduction at the upcoming FOMC meeting."
	}
	assert.equal(source.isLowContent(realArticle), false)
	const googleNewsHeadline = {
		title: "Airbnb (ABNB) Faces Fresh EU Pressure On Short Term Rentals - simplywall.st",
		description: "Airbnb (ABNB) Faces Fresh EU Pressure On Short Term Rentals simplywall.st"
	}
	assert.equal(source.isLowContent(googleNewsHeadline), false)
})

test("BaseScorer safeParseJson handles markdown fences, preamble, and raw JSON", async function() {
	const { BaseScorer } = await import("../scorers/base.js")
	const scorer = new BaseScorer("TestScorer")

	const raw = '{"score": 0.5, "confidence": 0.8}'
	assert.deepEqual(scorer.safeParseJson(raw), { score: 0.5, confidence: 0.8 })

	const fenced = '```json\n{"score": -0.2, "confidence": 0.9}\n```'
	assert.deepEqual(scorer.safeParseJson(fenced), { score: -0.2, confidence: 0.9 })

	const withPreamble = 'Here is the JSON evaluation you requested:\n{"score": 0.0, "confidence": 0.6}\nHope this helps!'
	assert.deepEqual(scorer.safeParseJson(withPreamble), { score: 0.0, confidence: 0.6 })
})

test("BaseScorer prompt cleanly omits trajectory to prevent model bias and echoing", async function() {
	const { BaseScorer } = await import("../scorers/base.js")
	const scorer = new BaseScorer("TestScorer")

	const { prompt } = scorer.buildAnalysisPrompt("AMZN", {
		score: 0.1,
		confidence: 0.8,
		thesis: "Amazon cloud growth steady",
		top_drivers: ["AWS expansion"]
	}, {
		source: "Reuters",
		title: "Amazon Announces New Logistics Hub",
		published_at: Date.now(),
		content: "Amazon announced a new 500,000 sq ft logistics facility to expand Prime delivery operations."
	}, {
		topic: { id: "AMZN", name: "Amazon.com Inc.", extends: "equity" }
	})

	assert.ok(!prompt.includes("Recent Sentiment Trajectory"))
	assert.ok(!prompt.includes("Current Topic State"))
	assert.ok(!prompt.includes("Amazon cloud growth steady"))
	assert.ok(prompt.includes("Evaluate each incoming article statelessly on its own merits against the topic matching criteria."))
})

test("BaseScorer validateAnalysisOutput normalizes scores and delta bounds deterministically", async function() {
	const { BaseScorer } = await import("../scorers/base.js")
	const scorer = new BaseScorer("TestScorer")

	const llmOutput = {
		match: true,
		score_delta: 0.16,
		confidence: 0.85,
		reason: "Solid earnings beat"
	}
	assert.ok(scorer.validateAnalysisOutput(llmOutput))
	assert.equal(llmOutput.score_delta, 0.16)
	assert.equal(llmOutput.confidence, 0.85)
})

test("expandTopicSources expands ticker, template, and static feeds by source adapter", async function() {
	const { expandTopicSources } = await import("../sources/index.js")
	const equityTopic = {
		id: "NVDA",
		name: "NVIDIA Corp.",
		extends: "equity",
		meta: { tickers: ["NVDA"] }
	}
	const equityRssFeeds = expandTopicSources(equityTopic, null, { sourceId: "RSS" })
	assert.ok(equityRssFeeds.some(function(f) { return f.includes("feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA") }))
	assert.equal(equityRssFeeds.some(function(f) { return f.includes("data.sec.gov/submissions") }), false)
	const equitySecFeeds = expandTopicSources(equityTopic, null, { sourceId: "SEC" })
	assert.deepEqual(equitySecFeeds, ["https://data.sec.gov/submissions/CIKNVDA.json"])
	const customTopic = {
		id: "NYC_CONSTRUCTION",
		sources: [
			"https://newyorkyimby.com/feed",
			"https://www.brownstoner.com/feed/"
		]
	}
	const customFeeds = expandTopicSources(customTopic, null, { sourceId: "RSS" })
	assert.equal(customFeeds.length, 2)
	assert.equal(customFeeds[0], "https://newyorkyimby.com/feed")
	assert.equal(customFeeds[1], "https://www.brownstoner.com/feed/")
	const multiTickerTopic = {
		id: "GOOGL",
		name: "Google LLC",
		extends: "equity",
		meta: { tickers: ["GOOGL", "GOOG"] }
	}
	const multiFeeds = expandTopicSources(multiTickerTopic, null, { sourceId: "RSS" })
	assert.ok(multiFeeds.some(function(f) { return f.includes("feeds.finance.yahoo.com/rss/2.0/headline?s=GOOGL") }))
	assert.ok(multiFeeds.some(function(f) { return f.includes("feeds.finance.yahoo.com/rss/2.0/headline?s=GOOG") }))
})

test("resolveTopicSources correctly resolves defaults and topic overrides", async function() {
	const { resolveTopicSources } = await import("../sources/index.js")
	// Template inheritance
	assert.ok(resolveTopicSources({ extends: "equity" }).some(function(s) { return s.includes("cnbc.com") }))
	assert.ok(resolveTopicSources({ extends: "equity" }).some(function(s) { return s.includes("sec.gov") }))
	assert.equal(resolveTopicSources({ extends: "theme" }).length, 0)
	assert.equal(resolveTopicSources({ id: "CUSTOM" }).length, 0)

	// Explicit override completely replaces defaults
	const overrideTopic = {
		id: "YIMBY_LEADS",
		sources: ["https://newyorkyimby.com/feed"]
	}
	const resolved = resolveTopicSources(overrideTopic)
	assert.equal(resolved.length, 1)
	assert.equal(resolved[0], "https://newyorkyimby.com/feed")
})

test("RssSource formats source attribution for Google News vs standard RSS feeds", async function() {
	const source = new RssSource()
	const originalFetch = globalThis.fetch
	const nowUtc = new Date().toUTCString()
	const xmlContent = `
		<rss version="2.0">
			<channel>
				<title>Feed</title>
				<item>
					<title>Airbnb expands host protection policy with new security features</title>
					<link>https://example.com/abnb-news</link>
					<pubDate>${nowUtc}</pubDate>
					<description>Airbnb announced expanded host protection policies and verification tools today across North American markets to improve stay reliability and guest trust.</description>
					<source>Pluang</source>
				</item>
			</channel>
		</rss>
	`

	globalThis.fetch = async function() {
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() { return xmlContent }
		}
	}

	try {
		// Google News RSS feed
		const gnewsArticles = await source.fetchArticles({
			specs: partitionTopicSources([{ id: "ABNB", sources: ["https://news.google.com/rss/search?q=%24{tickers}"], meta: { tickers: ["ABNB"] } }], [source]).get(source)
		})
		assert.equal(gnewsArticles.length, 1)
		assert.equal(gnewsArticles[0].source, "Google News RSS (Pluang)")

		// Custom RSS feed
		const customArticles = await source.fetchArticles({
			specs: partitionTopicSources([{ id: "CUSTOM", sources: ["https://newyorkyimby.com/feed"] }], [source]).get(source)
		})
		assert.equal(customArticles.length, 1)
		assert.equal(customArticles[0].source, "RSS (Pluang)")

		// Custom RSS feed with channel title
		const channelTitleXml = `
			<rss version="2.0">
				<channel>
					<title>New York YIMBY - Construction News</title>
					<item>
						<title>New Development Topping Out In Brooklyn</title>
						<link>https://newyorkyimby.com/brooklyn-tower</link>
						<pubDate>${nowUtc}</pubDate>
						<description>Construction milestone reached today in Downtown Brooklyn with structural framing finished.</description>
					</item>
				</channel>
			</rss>
		`
		globalThis.fetch = async function() {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				text: async function() { return channelTitleXml }
			}
		}
		const channelTitleArticles = await source.fetchArticles({
			specs: partitionTopicSources([{ id: "CUSTOM2", sources: ["https://newyorkyimby.com/feed"] }], [source]).get(source)
		})
		assert.equal(channelTitleArticles.length, 1)
		assert.equal(channelTitleArticles[0].source, "RSS (New York YIMBY - Construction News)")

		// Custom RSS feed without item source or channel title falls back to domain or path descriptor
		const noTitleXml = `
			<rss version="2.0">
				<channel>
					<item>
						<title>New Development Topping Out In Brooklyn</title>
						<link>https://newyorkyimby.com/brooklyn-tower</link>
						<pubDate>${nowUtc}</pubDate>
						<description>Construction milestone reached today in Downtown Brooklyn with structural framing finished.</description>
					</item>
				</channel>
			</rss>
		`
		globalThis.fetch = async function() {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				text: async function() { return noTitleXml }
			}
		}
		const domainArticles = await source.fetchArticles({
			specs: partitionTopicSources([{ id: "CUSTOM3", sources: ["https://newyorkyimby.com/category/real-estate/feed"] }], [source]).get(source)
		})
		assert.equal(domainArticles.length, 1)
		assert.equal(domainArticles[0].source, "RSS (newyorkyimby.com/category/real-estate)")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("RssSource parses Atom entry feeds and extracts entries correctly", function() {
	const source = new RssSource()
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

	const parsed = source.parseXml(atomXml)
	assert.equal(parsed.length, 1)
	assert.equal(parsed[0].title, "8-K - Current report")
	assert.equal(parsed[0].url, "https://www.sec.gov/Archives/edgar/data/320193/000032019326000100/aapl-8k.htm")
	assert.equal(parsed[0].description, "Item 2.02 Results of Operations")
	assert.equal(typeof parsed[0].publishedAt, "number")
})

test("SecSource resolves registered pull source sec from database and pulls company 8-K submissions", async function() {
	const { createDb } = await import("../db/index.js")
	const db = createDb(":memory:")
	const source = new SecSource()
	const originalFetch = globalThis.fetch
	const fetchedUrls = []
	const nowIso = new Date().toISOString()

	globalThis.fetch = async function(url) {
		fetchedUrls.push(String(url))
		if (String(url).includes("company_tickers.json")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return { "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } }
				}
			}
		}
		if (String(url).includes("submissions/CIK0000320193.json")) {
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
								filingDate: [nowIso.slice(0, 10)],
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
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() { return "<html><body>Item 2.02 Results of Operations</body></html>" }
		}
	}

	try {
		const articles = await source.fetchArticles({
			db,
			specs: partitionTopicSources([{ id: "AAPL", extends: "equity", sources: ["sec"], meta: { tickers: ["AAPL"] } }], [source], db).get(source)
		})

		assert.ok(fetchedUrls.some(function(u) { return u.includes("submissions/CIK0000320193.json") }))
		assert.equal(articles.length, 1)
		assert.equal(articles[0].source, "SEC EDGAR")
		assert.ok(articles[0].title.includes("AAPL"))
		assert.ok(articles[0].sources.includes("sec.gov"))
	} finally {
		globalThis.fetch = originalFetch
		db.close()
	}
})

test("SecSource resolves sec source from store and fetches filings for ACI and ABNB", async function() {
	const source = new SecSource()
	const { createDb } = await import("../db/index.js")
	const bundle = createDb(":memory:")
	const originalFetch = globalThis.fetch
	const fetchedUrls = []
	const nowIso = new Date().toISOString()

	globalThis.fetch = async function(url) {
		fetchedUrls.push(String(url))
		if (String(url).includes("company_tickers.json")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return {
						"0": { cik_str: 1646972, ticker: "ACI", title: "Albertsons Companies" },
						"1": { cik_str: 1559720, ticker: "ABNB", title: "Airbnb Inc" }
					}
				}
			}
		}
		if (String(url).includes("CIK0001646972.json")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return {
						cik: "0001646972",
						tickers: ["ACI"],
						filings: {
							recent: {
								accessionNumber: ["0001646972-26-000011"],
								acceptanceDateTime: [nowIso],
								form: ["8-K"],
								primaryDocument: ["aci-8k.htm"],
								primaryDocDescription: ["8-K"],
								items: ["2.02"]
							}
						}
					}
				}
			}
		}
		if (String(url).includes("CIK0001559720.json")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return {
						cik: "0001559720",
						tickers: ["ABNB"],
						filings: {
							recent: {
								accessionNumber: ["0001559720-26-000022"],
								acceptanceDateTime: [nowIso],
								form: ["8-K"],
								primaryDocument: ["abnb-8k.htm"],
								primaryDocDescription: ["8-K"],
								items: ["2.02"]
							}
						}
					}
				}
			}
		}
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() { return "<html><body>Item 2.02 Results of Operations</body></html>" }
		}
	}

	try {
		const articles = await source.fetchArticles({
			db: bundle,
			specs: partitionTopicSources([
				{ id: "ACI", extends: "equity", meta: { tickers: ["ACI"] } },
				{ id: "ABNB", extends: "equity", meta: { tickers: ["ABNB"] } }
			], [source], bundle).get(source)
		})

		assert.ok(fetchedUrls.some(function(u) { return u.includes("CIK0001646972.json") }))
		assert.ok(fetchedUrls.some(function(u) { return u.includes("CIK0001559720.json") }))
		assert.equal(articles.length, 2)
		assert.ok(articles.some(function(a) { return a.title.includes("[SEC: ACI]") }))
		assert.ok(articles.some(function(a) { return a.title.includes("[SEC: ABNB]") }))
	} finally {
		globalThis.fetch = originalFetch
		bundle.sqlite.close()
	}
})

test("RssSource live scheduled polling retains articles within maxAgeMs even if caller passes tiny lookbackMs", async function() {
	const source = new RssSource()
	const { createDb } = await import("../db/index.js")
	const bundle = createDb(":memory:")
	const originalFetch = globalThis.fetch
	const twoHoursAgoIso = new Date(Date.now() - 2 * 3600000).toISOString()
	globalThis.fetch = async function(url) {
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() {
				return `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0">
  <channel>
    <item>
      <title>Delayed Syndication RSS Item</title>
      <link>${url}/item-2h</link>
      <description>Published 2 hours before feed poll</description>
      <pubDate>${twoHoursAgoIso}</pubDate>
    </item>
  </channel>
</rss>`
			}
		}
	}
	try {
		bundle.feeds.recordFetchResult("https://example.com/rss.xml", { now: Date.now() - 360000, status: 200, newItems: 0 })
		const schedPart = partitionTopicSources([{ id: "CUSTOM_FEED", sources: ["https://example.com/rss.xml"] }], [source], bundle)
		syncFeedSchedules(bundle, schedPart, { prune: true })
		const articles = await source.fetchArticles({
			db: bundle,
			specs: schedPart.get(source),
			respectSchedule: true,
			lookbackMs: 120000
		})
		assert.equal(articles.length, 1, "Scheduled RSS poll must not drop items older than 2m lookbackMs")
		assert.equal(articles[0].title, "Delayed Syndication RSS Item")
	} finally {
		globalThis.fetch = originalFetch
		bundle.sqlite.close()
	}
})

test("Cold-start feed watermarking persists watermark_at across subsequent HTTP 200 polls and Poll #1 errors while preserving backfill lookback and refreshing new IPO tickers", async function() {
	const { createDb } = await import("../db/index.js")
	const db = createDb(":memory:")
	const rss = new RssSource()
	const sec = new SecSource()
	const originalFetch = globalThis.fetch
	const now = Date.now()
	const fiveMinAgoIso = new Date(now - 5 * 60000).toUTCString()
	const threeMinAgoIso = new Date(now - 3 * 60000).toUTCString()
	const eighteenHoursAgoIso = new Date(now - 18 * 3600000).toUTCString()
	let tickerFetches = 0
	let fedPollVersion = 1
	let flakyRssCalls = 0
	db.kv.set("sec_ticker_cik_map", { updatedAt: now - 120000, map: { AAPL: "0000320193" } })
	globalThis.fetch = async function(url, opts) {
		const u = String(url)
		if (u.includes("flaky-feed.example.com")) {
			flakyRssCalls++
			if (flakyRssCalls === 1) {
				return { status: 503, statusText: "Service Unavailable", ok: false, headers: { get: function() { return null } }, text: async function() { return "overload" } }
			}
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				text: async function() {
					return `<rss version="2.0"><channel><title>Flaky Feed</title>
						<item><title>Fresh Post Outage Feed Item</title><link>https://example.com/flaky-fresh</link><description>Published within watermark window</description><pubDate>${threeMinAgoIso}</pubDate></item>
						<item><title>Old Pre-Deploy Flaky Item</title><link>https://example.com/flaky-old</link><description>Published 18h ago</description><pubDate>${eighteenHoursAgoIso}</pubDate></item>
					</channel></rss>`
				}
			}
		}
		const currentFedEtag = `"fed-etag-${fedPollVersion}"`
		if (opts?.headers?.["If-None-Match"] === currentFedEtag) {
			return { status: 304, ok: false, headers: { get: function() { return null } } }
		}
		if (u.includes("company_tickers.json")) {
			tickerFetches++
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return {
						"0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
						"1": { cik_str: 2130357, ticker: "ANT", title: "Anthropic, PBC" }
					}
				}
			}
		}
		if (u.includes("CIK0002130357.json")) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				json: async function() {
					return {
						cik: "0002130357",
						tickers: ["ANT"],
						filings: {
							recent: {
								accessionNumber: ["0002130357-26-000002", "0002130357-26-000001"],
								acceptanceDateTime: [new Date(now - 2 * 60000).toISOString(), new Date(now - 18 * 3600000).toISOString()],
								form: ["8-K", "8-K"],
								primaryDocument: ["ant-fresh.htm", "ant-old.htm"],
								primaryDocDescription: ["8-K", "8-K"],
								items: ["8.01", "1.01"]
							}
						}
					}
				}
			}
		}
		if (u.includes("sec.gov/Archives")) {
			return { status: 200, ok: true, headers: { get: function() { return null } }, text: async function() { return "<html><body>Item 8.01 IPO closing</body></html>" } }
		}
		const delayedSyndicationItem = fedPollVersion >= 2
			? `<item><title>Delayed Syndication Speech Post Watermark</title><link>https://example.com/fed-delayed</link><description>Published 3m before cold-start, syndicated on Poll 2</description><pubDate>${threeMinAgoIso}</pubDate></item>`
			: ""
		return {
			status: 200,
			ok: true,
			headers: { get: function(h) { return h.toLowerCase() === "etag" ? currentFedEtag : null } },
			text: async function() {
				return `<rss version="2.0"><channel><title>Fed Speeches</title>
					${delayedSyndicationItem}
					<item><title>Fresh Fed Speech Today</title><link>https://example.com/fed-fresh</link><description>Fresh remarks delivered minutes ago</description><pubDate>${fiveMinAgoIso}</pubDate></item>
					<item><title>Yesterday Afternoon Fed Speech</title><link>https://example.com/fed-yesterday</link><description>Yesterday afternoon remarks</description><pubDate>${eighteenHoursAgoIso}</pubDate></item>
				</channel></rss>`
			}
		}
	}
	try {
		const feedUrl = "https://www.federalreserve.gov/feeds/speeches_and_testimony.xml"
		const newPlatformTopic = { id: "NEW_PLATFORM_FEED", owner_id: "", sources: [feedUrl] }
		const fedPart = partitionTopicSources([newPlatformTopic], [rss], db)
		syncFeedSchedules(db, fedPart, { prune: false })
		const coldRssRes = await rss.fetchArticles({ db, specs: fedPart.get(rss), respectSchedule: true })
		assert.equal(coldRssRes.length, 1, "Cold-start scheduled RSS poll (max_interval_ms = 5m -> 10m cap) must skip 18h-old yesterday items")
		assert.equal(coldRssRes[0].title, "Fresh Fed Speech Today")
		db.articles.insert(coldRssRes[0])
		const feedAfterCold = db.feeds.get(feedUrl)
		assert.ok(feedAfterCold.last_fetched_at > 0 && feedAfterCold.watermark_at > 0, "Cold-start poll must persist both last_fetched_at and watermark_at")
		fedPollVersion = 2
		db.sqlite.prepare("UPDATE feeds SET next_fetch_at = 0 WHERE url = ?").run(feedUrl)
		const poll2RssRes = await rss.fetchArticles({ db, specs: fedPart.get(rss), respectSchedule: true })
		assert.equal(poll2RssRes.length, 1, "Poll #2 returning HTTP 200 MUST still block 18h-old pre-watermark items while ingesting post-watermark delayed syndication")
		assert.equal(poll2RssRes[0].title, "Delayed Syndication Speech Post Watermark")
		db.articles.insert(poll2RssRes[0])
		const flakyUrl = "https://flaky-feed.example.com/rss.xml"
		const flakyTopic = { id: "FLAKY_FEED", owner_id: "", sources: [flakyUrl] }
		const flakyPart = partitionTopicSources([flakyTopic], [rss], db)
		syncFeedSchedules(db, flakyPart, { prune: false })
		const flakyPoll1 = await rss.fetchArticles({ db, specs: flakyPart.get(rss), respectSchedule: true })
		assert.equal(flakyPoll1.length, 0)
		assert.ok(db.feeds.get(flakyUrl).watermark_at > 0, "Cold-start watermark_at must be persisted even if Poll #1 fails with HTTP 503")
		db.sqlite.prepare("UPDATE feeds SET next_fetch_at = 0 WHERE url = ?").run(flakyUrl)
		const flakyPoll2 = await rss.fetchArticles({ db, specs: flakyPart.get(rss), respectSchedule: true })
		assert.equal(flakyPoll2.length, 1, "Poll #2 after Poll #1 HTTP 503 must still block 18h-old items")
		assert.equal(flakyPoll2[0].title, "Fresh Post Outage Feed Item")
		const backfillRssRes = await rss.fetchArticles({ db, specs: fedPart.get(rss), lookbackMs: 3 * 86400000, forceFetch: true })
		assert.equal(backfillRssRes.length, 1, "Backfill (forceFetch: true, respectSchedule: false) must bypass ETag and watermark_at to fetch 18h-old item")
		assert.equal(backfillRssRes[0].title, "Yesterday Afternoon Fed Speech")
		const antTopic = { id: "ANT", owner_id: "", extends: "equity", sources: ["sec"], meta: { tickers: ["ANT"] } }
		const antPart = partitionTopicSources([antTopic], [sec], db)
		syncFeedSchedules(db, antPart, { prune: false })
		const coldSecRes = await sec.fetchArticles({ db, specs: antPart.get(sec), respectSchedule: true })
		assert.equal(tickerFetches, 1, "SecSource must refresh cached company_tickers.json on cache miss for newly listed IPO ticker ANT")
		assert.equal(coldSecRes.length, 1, "Cold-start scheduled SEC poll must ingest 2m-old 8-K and skip 18h-old filing")
		assert.ok(coldSecRes[0].title.includes("[SEC: ANT]"))
		db.articles.insert(coldSecRes[0])
		db.sqlite.prepare("UPDATE feeds SET next_fetch_at = 0 WHERE source_id = 'SEC'").run()
		const poll2SecRes = await sec.fetchArticles({ db, specs: antPart.get(sec), respectSchedule: true })
		assert.equal(poll2SecRes.length, 0, "SEC Poll #2 returning HTTP 200 without ETag must still block 18h-old pre-watermark filing")
	} finally {
		globalThis.fetch = originalFetch
		db.close()
	}
})

test("SecSource generates accurate form labels for non-8-K watched forms without watching noisy 424B4 prospectuses", function() {
	const sec = new SecSource()
	assert.equal(sec.watchedForms.has("424B4"), false)
	assert.equal(sec.watchedForms.has("S-1"), false)
	const parsed = sec.parseSubmissionsJson({
		cik: "0001045810",
		tickers: ["NVDA"],
		filings: {
			recent: {
				accessionNumber: ["0001045810-26-000012"],
				acceptanceDateTime: ["2026-11-19T11:05:50.000Z"],
				form: ["10-K"],
				primaryDocument: ["nvda-10k.htm"],
				primaryDocDescription: ["10-K"],
				items: [""]
			}
		}
	}, "NVDA")
	assert.equal(parsed.length, 1)
	assert.equal(parsed[0].title, "[SEC: NVDA] 10-K - Annual report")
	assert.equal(parsed[0].summary, "10-K - Annual report")
})

test("RssSource parses content:encoded cleanly and protects full articles from isLowContent lead regex", function() {
	const rss = new RssSource()
	const longBody = "A new 42-story residential tower at 450 Union St topped out this week. " + "Architectural details include facade terracotta panels and geothermal heating. ".repeat(35) + "A pension fund raises stake in clean construction."
	const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>Local Architecture Journal</title>
<item>
	<title>450 Union St Tops Out in Brooklyn</title>
	<link>https://archjournal.example.com/450-union</link>
	<description>Short excerpt teaser only.</description>
	<content:encoded><![CDATA[<p>${longBody}</p>]]></content:encoded>
</item>
</channel></rss>`
	const items = rss.parseXml(xml)
	assert.equal(items.length, 1)
	assert.ok(items[0].description.length > 2000, "parseXml must prefer fuller <content:encoded> over short teaser <description>")
	assert.equal(rss.isLowContent(items[0]), false, "Full-body <content:encoded> article must not trip lead-only stake regex near the end")
	const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>Gallery Wire</title>
<entry>
	<title>Solo Painting Exhibition Opens in Chelsea</title>
	<link href="https://gallery.example.com/solo-show" />
	<summary>Brief summary.</summary>
	<content type="html">&lt;p&gt;${"Oil on linen works explore maritime light across twelve large canvases. ".repeat(12)}&lt;/p&gt;</content>
</entry>
</feed>`
	const atomItems = rss.parseXml(atomXml)
	assert.equal(atomItems.length, 1)
	assert.ok(atomItems[0].description.length > 500, "Atom parser must prefer fuller <content> over tiny <summary>")
})

test("Article text fetcher enforces SSRF URL/redirect guards and extracts structured HTML cleanly", async function() {
	const { isSafePublicHttpUrl, extractArticleText, fetchArticleText, cleanHtmlText } = await import("../sources/article_text.js")
	assert.equal(await isSafePublicHttpUrl("http://127.0.0.1:8080/admin", { resolveDns: false }), false)
	assert.equal(await isSafePublicHttpUrl("http://169.254.169.254/latest/meta-data/", { resolveDns: false }), false)
	assert.equal(await isSafePublicHttpUrl("http://10.0.0.5/internal", { resolveDns: false }), false)
	assert.equal(await isSafePublicHttpUrl("http://[::ffff:127.0.0.1]/secret", { resolveDns: false }), false)
	assert.equal(await isSafePublicHttpUrl("http://localhost:3000/status", { resolveDns: false }), false)
	assert.equal(await isSafePublicHttpUrl("file:///etc/passwd", { resolveDns: false }), false)
	assert.equal(await isSafePublicHttpUrl("https://publisher.example.com/article-1", { resolveDns: false }), true)
	const nestedEntryHtml = `<html><body><nav>Site Menu</nav><div class="entry-content"><div class="lead-box"><p>First paragraph describing the building permits and twenty-story tower design at 123 Main Street in Queens.</p></div><p>Second paragraph naming the lead architect Studio North and structural engineer Harbor Partners for the 240-unit project.</p></div><aside>Subscribe now</aside></body></html>`
	const extractedNested = extractArticleText(nestedEntryHtml, 6000)
	assert.ok(extractedNested.includes("Second paragraph naming the lead architect Studio North"), "Balanced container extraction must not truncate on nested </div> inside .entry-content")
	assert.ok(!extractedNested.includes("Site Menu") && !extractedNested.includes("Subscribe now"))
	const cfShell = `<html><head><title>Just a moment...</title></head><body><p>Checking if the site connection is secure.</p></body></html>`
	assert.equal(extractArticleText(cfShell, 6000), "")
	const mockFetch = async function(url) {
		const u = String(url)
		if (u === "https://publisher.example.com/redir-ssrf") {
			return {
				ok: false,
				status: 302,
				headers: { get: function(k) { return k.toLowerCase() === "location" ? "http://169.254.169.254/latest/meta-data/" : null } }
			}
		}
		if (u === "https://publisher.example.com/jsonld-story") {
			return {
				ok: true,
				status: 200,
				headers: { get: function() { return "text/html; charset=utf-8" } },
				text: async function() {
					return `<html><head><script type="application/ld+json">${JSON.stringify({ "@type": "NewsArticle", articleBody: "Opening Thursday at Greene Gallery, 45 Wooster Street, featuring eighteen representational oil paintings curated by Maya Lin through December 20 with a public reception from 6 to 8 PM." })}</script></head><body><main>Navigation</main></body></html>`
				}
			}
		}
		throw new Error(`Unexpected fetch: ${u}`)
	}
	assert.equal(await fetchArticleText("https://publisher.example.com/redir-ssrf", { fetchImpl: mockFetch, resolveDns: false }), "", "Redirects targeting private/metadata IPs must be blocked")
	assert.equal(await fetchArticleText("https://news.google.com/rss/articles/CBMiUkFVX3lxTE91", { fetchImpl: mockFetch, resolveDns: false }), "", "Google News redirect URLs must be skipped")
	const jsonLdExtracted = await fetchArticleText("https://publisher.example.com/jsonld-story", { fetchImpl: mockFetch, resolveDns: false })
	assert.ok(jsonLdExtracted.includes("curated by Maya Lin"))
	const truncatedLdFallbackHtml = `<html><head><script type="application/ld+json">${JSON.stringify({ "@type": "NewsArticle", articleBody: "Sotheby&rsquo;s withdrew a painting valued at $1 million from its sale in New York after a collector flagged an irregularity [&hellip;]" })}</script></head><body><div class="pmc-paywall"><p>Sotheby&rsquo;s withdrew a painting valued at $1 million from its sale in New York after a collector flagged an irregularity.</p><p>The artist and his gallery, Matthew Marks, inspected the work and confirmed it was not authentic, so it was withdrawn before bidding began.</p></div></body></html>`
	const fullBodyFromContainer = extractArticleText(truncatedLdFallbackHtml, 6000)
	assert.ok(fullBodyFromContainer.includes("Matthew Marks"), "Truncated JSON-LD articleBody teaser must fall through to richer container body")
	assert.ok(!fullBodyFromContainer.includes("&hellip;"))
	assert.equal(extractArticleText(`<article><p>Important breaking news story teaser here. Subscribe to continue reading this exclusive report on urban housing policy and development permits.</p></article>`, 6000), "")
	const bloatedPaywallHtml = `<html><body><main><article class="card-item plus"><p>Unrelated sidebar story that exceeds one hundred twenty characters about another organization tightening focus on regional planning.</p></article><div class="story-body"><p>Short chopped fragment before the subscription gate</p><p>Keep reading this article with Publisher Plus Silver. Already a subscriber? Sign in. ${"Related archive headline from 13 days ago with long promotional upsell copy. ".repeat(25)}</p></div></main></body></html>`
	assert.equal(extractArticleText(bloatedPaywallHtml, 6000), "", "Paywall gates padded past 1000 chars with related links and card-item promos must return empty string")
	const substantiveBeforePaywallHtml = `<html><body><article><p>${"The municipal transit authority approved a $2.4 billion rail modernization contract on Tuesday, awarding phase-one tunneling and signaling work across fourteen stations with construction beginning in March. ".repeat(3)}</p><p>Unlock this article by subscribing to Transit Plus. Monthly $39/month.</p></article></body></html>`
	const trimmedBeforeWall = extractArticleText(substantiveBeforePaywallHtml, 6000)
	assert.ok(trimmedBeforeWall.includes("$2.4 billion rail modernization") && !trimmedBeforeWall.includes("Monthly $39"), "Substantive multi-paragraph leads above a paywall gate must slice off the paywall pricing tail cleanly")
	assert.equal(cleanHtmlText(`For questions about this article or underlying research, email help@trefis.com.`), "")
	assert.equal(cleanHtmlText(`Today's big story: Will The Index Jump Before Dec 31.`), "")
	assert.equal(cleanHtmlText(`<p>Museum announces new sculpture wing.</p><p>The post Museum announces new sculpture wing first appeared on Cultural Daily.</p>`), "Museum announces new sculpture wing.")
	const dirtyEncoded = cleanHtmlText(`<style>.wp-block{color:red}</style><script>window.ad=1</script><p>Gallery opens &ldquo;Light &mdash; Form&rdquo; through December.</p>`)
	assert.equal(dirtyEncoded, "Gallery opens “Light — Form” through December.")
})

