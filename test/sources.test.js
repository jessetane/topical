import test from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { BaseSource, RssSource, SecSource, matchSource, matchSourceType, allowsDomainMatch, getDomainMatchDescriptors, createDefaultSources, expandTopicSources, partitionTopicSources, syncFeedSchedules, interpolateTopicTemplate } from "../sources/index.js"
import { extractDomainDescriptors } from "../sources/url.js"
import { resolveUserAgent } from "../config.js"
import { createFeeds } from "../db/feeds.js"
import { isArticleSourceAllowedForTopic, SubscriptionIndex } from "../resolver.js"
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
		const errArticles = await source.fetchArticles({ specs: partitionTopicSources([{ id: "ENERGY", extends: "theme", meta: { keywords: ["oil"] } }], [source]).get(source) })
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
		const articles = await source.fetchArticles({ specs: partitionTopicSources([{ id: "ENERGY", extends: "theme", sources: ["https://energy-weekly.example.com/rss.xml"], meta: { keywords: ["oil"] } }], [source]).get(source) })
		assert.equal(articles.length, 1)
		validateArticleShape(articles[0])
		assert.equal(articles[0].title, "Global crude oil prices stabilize after supply updates")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("isArticleSourceAllowedForTopic: filters sources by topic configuration", function() {
	const equityTopic = {
		id: "NVDA",
		extends: "equity",
		meta: { tickers: ["NVDA"] },
		sources: ["sec", "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US", "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114"]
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
	const cnbcArt = {
		id: "cnbc_456",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		title: "Market wrap"
	}
	const secArt = {
		id: "sec_789",
		source: "SEC_EDGAR",
		source_template: "https://data.sec.gov/submissions/CIK{tickers}.json",
		source_instance: "https://data.sec.gov/submissions/CIKNVDA.json",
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
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, cnbcArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, secArt), true)
	assert.equal(isArticleSourceAllowedForTopic(equityTopic, rssArt), false)

	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, yahooTickerArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, cnbcArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, secArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customRssTopic, rssArt), true)

	// Topic with empty sources rejects all sources
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, yahooTickerArt), false)
	assert.equal(isArticleSourceAllowedForTopic(customEmptyTopic, cnbcArt), false)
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
		source_template: "https://data.sec.gov/submissions/CIK{tickers}.json",
		source_instance: "https://data.sec.gov/submissions/CIKNVDA.json",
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
	assert.equal(validateTopicSource("at://did:plc:abc123/app.bsky.feed.post?q={keywords}"), true)
	assert.equal(validateTopicSource("jetstream://jetstream.example.com/subscribe?wantedCollections=app.bsky.feed.post"), true)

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
			"https://data.sec.gov/submissions/CIK0002023554.json",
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
		source_template: "https://data.sec.gov/submissions/CIK0002023554.json",
		source_instance: "https://data.sec.gov/submissions/CIK0002023554.json",
		sources: ["https://data.sec.gov/submissions/cik0002023554.json", "data.sec.gov", "sec.gov"],
		title: "8-K Filing",
		url: "https://www.sec.gov/Archives/edgar/data/2023554/0001/sndk.htm"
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

test("api.articles.create: enforces admin capability and required source", async function() {
	const db = createDb(":memory:")
	const alice = db.users.create({ email: "alice@test.com", capabilities: ["paid"] })
	const admin = db.users.create({ email: "admin@test.com", capabilities: ["admin", "paid"] })
	const { create } = await import("../api/articles.js")
	await assert.rejects(
		async function() {
			await create({
				db,
				actor: null,
				article: { title: "Anonymous", source: "wire_a" }
			})
		},
		function(err) {
			assert.equal(err.status, 401)
			return true
		}
	)
	await assert.rejects(
		async function() {
			await create({
				db,
				actor: alice,
				article: { title: "Non-Admin Push", source: "wire_a" }
			})
		},
		function(err) {
			assert.equal(err.status, 403)
			assert.ok(err.message.includes("admin capability required"))
			return true
		}
	)
	await assert.rejects(
		async function() {
			await create({
				db,
				actor: admin,
				article: { title: "Missing Source" }
			})
		},
		function(err) {
			assert.equal(err.status, 400)
			assert.ok(err.message.includes("source is required"))
			return true
		}
	)
	const adminSuccess = await create({
		db,
		actor: admin,
		article: { title: "Admin Post", source: "wire_a", content: "Admin content" }
	})
	assert.equal(adminSuccess.ok, true)
	assert.equal(adminSuccess.count, 1)
	const stored = db.articles.list({ source: "wire_a", limit: 1 })
	assert.equal(stored.length, 1)
	assert.equal(stored[0].source_instance, "wire_a")
	assert.equal(stored[0].source_template, "wire_a")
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
		source_template: "https://data.sec.gov/submissions/CIK{tickers}.json",
		source_instance: "https://data.sec.gov/submissions/CIKNVDA.json",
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

function initLegacySourcesTable (sqlite) {
	sqlite.exec("CREATE TABLE IF NOT EXISTS sources (id TEXT NOT NULL, owner_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', description TEXT DEFAULT '', mode TEXT NOT NULL DEFAULT 'pull', url TEXT, parameters TEXT, is_public INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (owner_id, id));")
}

test("Migration 028 removes stocktwits source, feed health, topic references, and legacy articles", async function () {
	const { up: up028 } = await import("../db/migrations/028_remove_stocktwits.js")
	const db = createDb(":memory:")
	initLegacySourcesTable(db.sqlite)
	db.sqlite.prepare("INSERT INTO sources (id, owner_id, name, mode, is_public) VALUES ('stocktwits', '', 'StockTwits', 'push', 1)").run()
	db.feeds.recordFetchResult("https://api.stocktwits.com/api/2/streams/symbol/NVDA.json", { source_id: "StockTwits", status: 429, error: "HTTP 429" })
	db.kv.set("stocktwits_lastId_NVDA", 12345)
	db.topics.upsert({ id: "CUSTOM_EQ", owner_id: "", name: "Custom Eq", sources: ["stocktwits", "https://example.com/rss"] })
	db.articles.insert({ id: "stocktwits_999", url: "https://stocktwits.com/1", title: "[StockTwits: NVDA] noise", content: "noise", source: "StockTwits", published_at: Date.now() })
	db.articles.insert({ id: "rss_real_1", url: "https://finance.yahoo.com/1", title: "[NVDA] Real report", content: "real", source: "RSS", published_at: Date.now() })
	db.logs.insert({ event: "analyzed", article_id: "stocktwits_999", topic_id: "CUSTOM_EQ", owner_id: "", score_delta: 0 })
	db.logs.insert({ event: "duplicate", article_id: "rss_real_1", topic_id: "CUSTOM_EQ", owner_id: "", score_delta: 0, reason: "Duplicate coverage of \"[StockTwits: NVDA] noise\" (similarity: 0.91)" })
	up028({ sqlite: db.sqlite })
	assert.equal(db.sqlite.prepare("SELECT 1 FROM sources WHERE owner_id = '' AND id = 'stocktwits'").get(), undefined)
	assert.equal(db.feeds.get("https://api.stocktwits.com/api/2/streams/symbol/NVDA.json"), null)
	assert.equal(db.kv.get("stocktwits_lastId_NVDA", null), null)
	assert.deepEqual(db.topics.get("CUSTOM_EQ", "").sources, ["https://example.com/rss"])
	assert.equal(db.articles.get("stocktwits_999"), null)
	assert.equal(db.logs.list({ articleId: "stocktwits_999", isAdmin: true }).length, 0)
	assert.equal(db.logs.list({ articleId: "rss_real_1", isAdmin: true }).length, 0, "Poisoned duplicate logs referencing StockTwits posts must also be cleared")
	db.close()
})

test("syncFeedSchedules prunes stale feed rows without touching unmanaged source_ids", function () {
	const db = createDb(":memory:")
	db.feeds.recordFetchResult("https://orphan.example.com/rss", { source_id: "RSS", status: 429, error: "HTTP 429" })
	db.feeds.recordFetchResult("https://active.example.com/rss", { source_id: "RSS", status: 200, newItems: 1 })
	db.feeds.recordFetchResult("https://finnhub.io/api/v1/news?category=general", { source_id: "Finnhub", status: 200, newItems: 2 })
	const source = new RssSource()
	const partitioned = partitionTopicSources([{ id: "ACTIVE_T", sources: ["https://active.example.com/rss"] }], [source], db)
	syncFeedSchedules(db, partitioned, { prune: true })
	assert.equal(db.feeds.get("https://orphan.example.com/rss"), null, "Orphan RSS feed row must be pruned")
	assert.ok(db.feeds.get("https://active.example.com/rss"), "Active RSS feed row must be retained")
	assert.ok(db.feeds.get("https://finnhub.io/api/v1/news?category=general"), "Finnhub feed row must not be touched by RSS prune")
	db.close()
})

test("Migration 037 removes finnhub sources, feeds, kv cursors, topic references, and legacy finnhub articles", async function () {
	const { up: up037 } = await import("../db/migrations/037_remove_finnhub.js")
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	initLegacySourcesTable(db.sqlite)
	db.sqlite.prepare("INSERT INTO sources (id, owner_id, name, mode, url, is_public) VALUES ('finnhub_general', '', 'Finnhub General', 'push', 'https://finnhub.io/api/v1/news?category=general', 1)").run()
	db.feeds.recordFetchResult("https://finnhub.io/api/v1/news?category=general", { source_id: "Finnhub", status: 200, newItems: 3 })
	db.kv.set("finnhub_lastMinId", 8776000)
	db.kv.set("finnhub_company_lastPub_NVDA", 1795000000000)
	db.topics.upsert({ id: "USER_EQ", owner_id: "u_1", name: "User Eq", sources: ["finnhub_company", "https://user-custom.example.com/feed.xml"] })
	db.articles.insert({ id: "finnhub_8776078", url: "https://news.google.com/rss/articles/stub", title: "Stale Reuters stub", content: "Stub", source: "Finnhub News (Reuters)", published_at: Date.now() - 60000000 })
	db.articles.insert({ id: "rss_keep_1", url: "https://wsj.com/1", title: "Real WSJ story", content: "Body", source: "RSS (WSJ)", published_at: Date.now() })
	db.logs.insert({ event: "analyzed", article_id: "finnhub_8776078", topic_id: "monetary_policy", owner_id: "", score_delta: 0.08 })
	const orphanRollupId = Number(db.logs.insert({
		event: "analyzed",
		article_id: null,
		topic_id: "SPX",
		owner_id: "",
		old_score: 0.02,
		new_score: 0.05,
		score_delta: 0.03,
		metadata_json: { trigger_article_ids: ["finnhub_8776078"], gross_score: 0.25 }
	}))
	const mixedRollupId = Number(db.logs.insert({
		event: "analyzed",
		article_id: null,
		topic_id: "SPX",
		owner_id: "",
		old_score: 0.05,
		new_score: 0.09,
		score_delta: 0.04,
		metadata_json: { trigger_article_ids: ["finnhub_8776078", "rss_keep_1"], gross_score: 0.30 }
	}))
	up037({ sqlite: db.sqlite })
	assert.equal(db.sqlite.prepare("SELECT 1 FROM sources WHERE owner_id = '' AND id = 'finnhub_general'").get(), undefined)
	assert.equal(db.feeds.get("https://finnhub.io/api/v1/news?category=general"), null)
	assert.equal(db.kv.get("finnhub_lastMinId", null), null)
	assert.equal(db.kv.get("finnhub_company_lastPub_NVDA", null), null)
	assert.deepEqual(db.topics.get("USER_EQ", "u_1").sources, ["https://user-custom.example.com/feed.xml"])
	assert.equal(db.articles.get("finnhub_8776078"), null)
	assert.ok(db.articles.get("rss_keep_1"))
	assert.equal(db.logs.list({ articleId: "finnhub_8776078", isAdmin: true }).length, 0)
	const spxShifts = db.logs.getShifts("SPX", "", 10)
	assert.equal(spxShifts.find(function (s) { return s.id === orphanRollupId }), undefined, "Composite rollup triggered solely by Finnhub must be pruned")
	const mixedShift = spxShifts.find(function (s) { return s.id === mixedRollupId })
	assert.ok(mixedShift, "Mixed-trigger composite rollup must be retained")
	assert.deepEqual(mixedShift.metadata_json.trigger_article_ids, ["rss_keep_1"], "Finnhub article IDs must be stripped from mixed-trigger rollups")
	db.close()
})

test("Migration 038 tightens platform-owned secondary feed max_interval_ms to 5m while keeping user feeds at 15m", async function () {
	const { up: up038 } = await import("../db/migrations/038_tier_platform_feed_intervals.js")
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.feeds.upsert({ url: "https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness", source_id: "RSS", max_interval_ms: 900000, avg_interval_ms: 900000 })
	db.feeds.upsert({ url: "https://user-custom.example.com/feed.xml", source_id: "RSS", max_interval_ms: 900000, avg_interval_ms: 900000 })
	up038({ sqlite: db.sqlite, db })
	assert.equal(db.feeds.get("https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness").max_interval_ms, 300000, "Platform feed max_interval_ms must tighten to 5m")
	assert.equal(db.feeds.get("https://user-custom.example.com/feed.xml").max_interval_ms, 900000, "User feed max_interval_ms must remain at 15m")
	db.close()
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
		assert.equal(rss.extractPrimaryReleaseText("<html><body><app-root>The Earthquake Event Page application supports most recent browsers</app-root></body></html>"), "", "JS SPA shells without an article container must return empty rather than boilerplate")
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("Migration 039 migrates sec source, prunes broken browse-edgar feeds, and rewrites legacy SEC topic and article URLs", async function () {
	const db = createDb(":memory:")
	db.runMigrations()
	const { up: up039 } = await import("../db/migrations/039_sec_submissions_api.js")
	db.topics.seedStandardTopics()
	initLegacySourcesTable(db.sqlite)
	db.sqlite.prepare("INSERT INTO sources (id, owner_id, url) VALUES ('sec', '', 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom')").run()
	db.feeds.recordFetchResult("https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=WMT&type=8-K&output=atom", { source_id: "SEC", status: 0, error: "Timeout" })
	db.feeds.recordFetchResult("https://www.sec.gov/news/pressreleases.rss", { source_id: "RSS", status: 200, newItems: 1 })
	db.topics.upsert({
		id: "USER_CIK_EQ",
		owner_id: "u_1",
		name: "User CIK Eq",
		sources: [{ url: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0000104169&type=8-K&output=atom", primary: true }]
	})
	db.articles.insert({
		id: "rss_legacy_sec_nvda",
		url: "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000088/0001045810-26-000088-index.htm",
		title: "[SEC: NVDA] 8-K - Current report",
		content: "Item 2.02",
		source: "SEC EDGAR",
		source_instance: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=NVDA&type=8-K&output=atom",
		source_template: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom",
		sources: ["sec.gov"],
		published_at: Date.now()
	})
	db.sqlite.prepare("UPDATE topics SET sources = ? WHERE owner_id = '' AND id = 'SNDK'").run(
		JSON.stringify([{ url: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0002023554&type=8-K&output=atom", primary: true }])
	)
	assert.ok(db.sqlite.prepare("SELECT 1 FROM migrations WHERE id = '039_sec_submissions_api.js'").get(), "039 must be registered in BUILTIN_MIGRATIONS")
	up039({ sqlite: db.sqlite })
	assert.equal(db.sqlite.prepare("SELECT url FROM sources WHERE owner_id = '' AND id = 'sec'").get().url, "https://data.sec.gov/submissions/CIK{tickers}.json")
	assert.equal(db.topics.get("SNDK", "").sources, null, "SNDK custom CIK override must be cleared so it inherits equity template")
	assert.equal(db.feeds.get("https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=WMT&type=8-K&output=atom"), null)
	assert.ok(db.feeds.get("https://www.sec.gov/news/pressreleases.rss"), "SEC press releases RSS feed must not be deleted")
	assert.equal(db.topics.get("USER_CIK_EQ", "u_1").sources[0].url, "https://data.sec.gov/submissions/CIK0000104169.json")
	const migratedArt = db.articles.get("rss_legacy_sec_nvda")
	assert.equal(migratedArt.source_instance, "https://data.sec.gov/submissions/CIKNVDA.json")
	assert.equal(migratedArt.source_template, "https://data.sec.gov/submissions/CIK{tickers}.json")
	const nvdaTopic = db.topics.get("NVDA", "")
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, migratedArt, db), true, "Migrated legacy SEC article must still match NVDA")
	assert.equal(isArticleSourceAllowedForTopic(db.topics.get("AAPL", ""), migratedArt, db), false, "Migrated NVDA SEC article must not leak into AAPL")
	db.close()
})

test("extractDomainDescriptors and SubscriptionIndex respect multi-label public suffixes", function() {
	assert.deepEqual(extractDomainDescriptors("https://feeds.bbci.co.uk/news/world/rss.xml"), ["feeds.bbci.co.uk", "bbci.co.uk"])
	assert.deepEqual(extractDomainDescriptors("https://www.bbc.co.uk/news/world-123"), ["bbc.co.uk"])
	assert.deepEqual(extractDomainDescriptors("https://www.ema.europa.eu/en/news.xml"), ["ema.europa.eu"])
	assert.deepEqual(extractDomainDescriptors("https://www.ecb.europa.eu/rss/press.html"), ["ecb.europa.eu"])
	assert.deepEqual(extractDomainDescriptors("https://news.abc.net.au/rss/justin.xml"), ["news.abc.net.au", "abc.net.au"])
	assert.deepEqual(extractDomainDescriptors("co.uk"), [])
	assert.deepEqual(extractDomainDescriptors("http://127.0.0.1/feed.xml"), [])
	assert.deepEqual(extractDomainDescriptors("https://rss.nytimes.com/services/xml/rss/nyt/Technology.xml"), ["rss.nytimes.com", "nytimes.com"])
	const idx = new SubscriptionIndex()
	const healthcare = { id: "healthcare", sources: ["https://www.ema.europa.eu/en/news.xml"] }
	const monetary = { id: "monetary_policy", sources: ["https://www.ecb.europa.eu/rss/press.html"] }
	const geopolitics = { id: "geopolitics", sources: ["https://feeds.bbci.co.uk/news/world/rss.xml"] }
	idx.rebuild([healthcare, monetary, geopolitics], null)
	assert.equal(idx.byDomain.has("co.uk"), false, "Public suffix co.uk must never be indexed in byDomain")
	assert.equal(idx.byDomain.has("europa.eu"), false, "Multi-institution suffix europa.eu must never be indexed in byDomain")
	const emaArt = {
		id: "art_ema",
		url: "https://www.ema.europa.eu/en/news/new-drug-approval",
		source_instance: "https://www.ema.europa.eu/en/news.xml",
		sources: ["https://www.ema.europa.eu/en/news.xml", "ema.europa.eu"]
	}
	assert.deepEqual(idx.matchArticle(emaArt).map(function(t) { return t.id }), ["healthcare"])
	const otherUkArt = {
		id: "art_other_uk",
		url: "https://www.independent.co.uk/news/uk/story.html",
		source_instance: "https://www.independent.co.uk/rss",
		sources: ["https://www.independent.co.uk/rss", "independent.co.uk", "co.uk"]
	}
	assert.deepEqual(idx.matchArticle(otherUkArt), [])
	assert.equal(isArticleSourceAllowedForTopic(geopolitics, otherUkArt), false)
	assert.equal(isArticleSourceAllowedForTopic(monetary, emaArt), false)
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

test("Source URL dispatch routes URLs by priority, enforces allowDomainMatch, and isolates peer feed schedules", async function () {
	class CustomSchemeSource extends BaseSource {
		static sourceId = "CUSTOM"
		static allowDomainMatch = false
		static matchesUrl (url) {
			return typeof url === "string" && url.trim().toLowerCase().startsWith("custom://")
		}
		constructor () {
			super("Custom", { sourceId: CustomSchemeSource.sourceId })
		}
	}
	const orderedTypes = [CustomSchemeSource, SecSource, RssSource]
	assert.equal(matchSourceType("custom://actor/feed", orderedTypes), CustomSchemeSource)
	assert.equal(matchSourceType("https://data.sec.gov/submissions/CIKNVDA.json", orderedTypes), SecSource)
	assert.equal(matchSourceType("https://www.sec.gov/news/pressreleases.rss", orderedTypes), RssSource)
	assert.equal(allowsDomainMatch("custom://actor/feed", orderedTypes), false)
	assert.equal(allowsDomainMatch("https://data.sec.gov/submissions/CIKNVDA.json", orderedTypes), false)
	assert.equal(allowsDomainMatch("https://www.sec.gov/news/pressreleases.rss", orderedTypes), true)
	assert.deepEqual(createDefaultSources().map(function (s) { return s.sourceId }), ["SEC", "RSS"])
	const customTopic = {
		id: "MIXED",
		owner_id: "",
		sources: [
			"custom://alice/posts",
			"https://www.sec.gov/news/pressreleases.rss",
			"https://data.sec.gov/submissions/CIKNVDA.json"
		]
	}
	assert.deepEqual(expandTopicSources(customTopic, null, { types: orderedTypes, sourceId: "CUSTOM" }), ["custom://alice/posts"])
	assert.deepEqual(expandTopicSources(customTopic, null, { types: orderedTypes, sourceId: "SEC" }), ["https://data.sec.gov/submissions/CIKNVDA.json"])
	assert.deepEqual(expandTopicSources(customTopic, null, { types: orderedTypes, sourceId: "RSS" }), ["https://www.sec.gov/news/pressreleases.rss"])
	const idx = new SubscriptionIndex()
	const concrete = idx.rebuild([customTopic], null)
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
	const sec = new SecSource()
	const rss = new RssSource()
	const custom = new CustomSchemeSource()
	const peers = [custom, sec, rss]
	assert.equal(matchSource("https://www.sec.gov/news/pressreleases.rss", peers), rss)
	assert.equal(matchSource("https://data.sec.gov/submissions/CIKNVDA.json", peers), sec)
	const partitioned = partitionTopicSources([customTopic], peers, db)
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
	await assert.rejects(
		function () { return rss.fetchArticles({ db, leafTopics: [customTopic] }) },
		TypeError
	)
	await assert.rejects(
		function () { return sec.fetchArticles({ db, leafTopics: [customTopic] }) },
		TypeError
	)
	// Ownership migration: URL previously stored as RSS is claimed by a higher-priority adapter without being pruned
	db.feeds.recordFetchResult("https://www.sec.gov/news/pressreleases.rss", { source_id: "RSS", status: 200, etag: "\"keep-etag\"" })
	class OverridePressSource extends BaseSource {
		static sourceId = "OVERRIDE"
		static allowDomainMatch = false
		static matchesUrl (url) {
			return typeof url === "string" && url.includes("pressreleases.rss")
		}
		constructor () {
			super("Override", { sourceId: OverridePressSource.sourceId })
		}
	}
	const override = new OverridePressSource()
	const migrated = partitionTopicSources([customTopic], [override, sec, rss], db)
	syncFeedSchedules(db, migrated, { prune: true })
	const migratedRow = db.feeds.get("https://www.sec.gov/news/pressreleases.rss")
	assert.ok(migratedRow, "Migrated feed row must survive single-pass sync + prune")
	assert.equal(migratedRow.source_id, "OVERRIDE")
	assert.deepEqual(getDomainMatchDescriptors("https://www.sec.gov/news/pressreleases.rss", orderedTypes), ["sec.gov"])
	assert.deepEqual(getDomainMatchDescriptors("https://www.sec.gov/news/pressreleases.rss", []), [])
	assert.deepEqual(getDomainMatchDescriptors("https://www.sec.gov/news/pressreleases.rss?foo=1", orderedTypes), [])
	assert.deepEqual(getDomainMatchDescriptors("https://example.com/{section}/feed.xml", orderedTypes), [])
	assert.deepEqual(getDomainMatchDescriptors("https://data.sec.gov/submissions/CIKNVDA.json", orderedTypes), [])
	assert.equal(migratedRow.etag, "\"keep-etag\"")
	assert.deepEqual(extractDomainDescriptors("https://example.com:bad/feed"), [])
	assert.deepEqual(extractDomainDescriptors("https://{host}/feed.xml"), [])
	// Inherited template meta defaults interpolate during source expansion and partitioning
	db.topics.upsert({ id: "tpl_news", owner_id: "", name: "Template News", is_template: 1, sources: ["https://example.com/{tag}.xml"], meta: { tag: "default-tag" } })
	const childTopic = { id: "CHILD_NEWS", owner_id: "", extends: "tpl_news" }
	assert.deepEqual(expandTopicSources(childTopic, db, { sourceId: "RSS" }), ["https://example.com/default-tag.xml"])
	const childPart = partitionTopicSources([childTopic], [rss], db)
	assert.deepEqual(childPart.get(rss).map(function (s) { return s.url }), ["https://example.com/default-tag.xml"])
	// Custom HTTP adapter with allowDomainMatch=false suppresses byDomain bleed in SubscriptionIndex and backlog lookup
	const customIdx = new SubscriptionIndex()
	customIdx.rebuild([customTopic], null, [override, sec, rss])
	assert.equal(customIdx.byDomain.has("sec.gov"), false)
	const now = Date.now()
	db.articles.insert({ id: "art_override_exact", title: "Exact", content: "Body", url: "https://www.sec.gov/exact", sources: ["https://www.sec.gov/news/pressreleases.rss"], published_at: now })
	db.articles.insert({ id: "art_override_domain", title: "Domain", content: "Body", url: "https://www.sec.gov/other", sources: ["https://www.sec.gov/other.rss"], published_at: now })
	const backlog = db.logs.getIncompleteArticlesForTopic(customTopic, { isSubscribedTheme: customIdx.activeThemes.has("CUSTOM_SRC"), subscriptionIndex: customIdx })
	assert.deepEqual(backlog.map(function (a) { return a.id }), ["art_override_exact"])
	db.close()
})
