import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { SubscriptionIndex, isArticleSourceAllowedForTopic } from "../resolver.js"
import { interpolateTopicTemplate } from "../sources/index.js"
import { extractDomainDescriptors } from "../sources/url.js"
import { Scorer } from "../scorer.js"
import { MockScorer } from "../scorers/mock.js"

test("SubscriptionIndex: O(1) inverted lookup across instance, domain, and two-stage theme cross-pollination", function() {
	const db = createDb(":memory:")
	const t1 = db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	const t2 = db.topics.upsert({
		id: "AMZN",
		owner_id: "",
		name: "Amazon",
		extends: "equity",
		meta: { tickers: ["AMZN"] },
		themes: ["logistics"]
	})
	const t3 = db.topics.upsert({
		id: "FDX",
		owner_id: "",
		name: "FedEx",
		extends: "equity",
		meta: { tickers: ["FDX"] },
		themes: ["logistics"]
	})
	const t4 = db.topics.upsert({
		id: "logistics",
		owner_id: "",
		name: "Global Logistics & Freight",
		extends: "theme",
		meta: { keywords: ["freight", "parcel delivery"] }
	})
	const t4b = db.topics.upsert({
		id: "healthcare",
		owner_id: "",
		name: "Healthcare & Biopharma",
		extends: "theme",
		meta: { keywords: ["biotech"] }
	})
	const t4c = db.topics.upsert({
		id: "LLY",
		owner_id: "",
		name: "Eli Lilly",
		extends: "equity",
		meta: { tickers: ["LLY"] },
		themes: ["healthcare"]
	})
	const t5 = db.topics.upsert({
		id: "SEMI_NEWS",
		owner_id: "",
		name: "Semiconductor News",
		sources: ["https://semianalysis.com/feed"],
		match: "Semiconductor supply chain news",
		score: "Score chip supply"
	})
	const idx = new SubscriptionIndex()
	const urls = idx.rebuild([t1, t2, t3, t4, t4b, t4c, t5], db)
	assert.ok(urls.includes("https://feeds.finance.yahoo.com/rss/2.0/headline?s=AAPL&region=US&lang=en-US"))
	assert.ok(urls.includes("https://semianalysis.com/feed"))
	// 1. Templated source matches ONLY its interpolated source_instance (no cross-equity byTemplate broadcast!)
	const amznArt = {
		id: "art_amzn_yh",
		title: "Amazon expands same-day parcel delivery fleet",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AMZN&region=US&lang=en-US",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		sources: ["feeds.finance.yahoo.com"]
	}
	const directAmzn = idx.matchArticle(amznArt)
	assert.deepEqual(directAmzn.map(function(t) { return t.id }), ["AMZN"], "Templated AMZN RSS post must only direct-match AMZN, not AAPL or FDX")
	// 2. Stage 1 includes direct subscriber (AMZN) + AMZN's subscribed active theme (logistics), NOT unrelated active theme (healthcare) or AAPL/FDX/SEMI_NEWS
	const stage1 = idx.matchStage1(amznArt)
	assert.deepEqual(stage1.map(function(t) { return t.id }).sort(), ["AMZN", "logistics"].sort())
	// 3. Stage 2 routes to FDX when logistics matches in Stage 1
	const stage2 = idx.matchStage2(["logistics"], ["AMZN", "logistics"])
	assert.deepEqual(stage2.map(function(t) { return t.id }), ["FDX"])
	// 4. Static domain feed matches SEMI_NEWS only in direct match
	const semiArt = {
		id: "art_semi",
		title: "TSMC CoWoS capacity expansion",
		url: "https://semianalysis.com/2026/10/cowos-expansion",
		source_instance: "https://semianalysis.com/feed"
	}
	const matchedSemi = idx.matchArticle(semiArt)
	assert.equal(matchedSemi.length, 1)
	assert.equal(matchedSemi[0].id, "SEMI_NEWS")
	db.close()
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
		title: "8-K Filing"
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
		sources: ["sec", "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US"],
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

test("Templated RSS query URLs isolate per-topic instances and niche domains", function() {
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
	const customTopic = { id: "NYC_RE_PROJECTS", sources: ["https://newyorkyimby.com/feed"] }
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
})

test("Un-expanded template matching pools shared template rules while isolating custom literals", function() {
	const nvdaTopic = { id: "NVDA", extends: "equity", sources: ["https://news.google.com/rss/search?q={tickers}"], meta: { tickers: ["NVDA"] } }
	const amdTopic = { id: "AMD", extends: "equity", sources: ["https://news.google.com/rss/search?q={tickers}"], meta: { tickers: ["AMD"] } }
	const restTopic = { id: "REST_WEEK", sources: ["https://foodnyc.com/feed"] }

	const nvdaPost = {
		id: "rss_post_nvda",
		source: "RSS News",
		source_template: "https://news.google.com/rss/search?q=NVDA",
		source_instance: "https://news.google.com/rss/search?q=NVDA",
		title: "Nvidia GPU pricing cuts vs AMD"
	}
	const restPost = {
		id: "rss_post_food",
		source: "RSS News",
		source_template: "https://foodnyc.com/feed",
		source_instance: "https://foodnyc.com/feed",
		title: "Top 10 Restaurant Week spots"
	}
	// NVDA matches via interpolated source_instance; AMD and Restaurant Week do not
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, nvdaPost), true)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, nvdaPost), false)
	assert.equal(isArticleSourceAllowedForTopic(restTopic, nvdaPost), false)
	// Only Restaurant Week matches literal https://foodnyc.com/feed
	assert.equal(isArticleSourceAllowedForTopic(nvdaTopic, restPost), false)
	assert.equal(isArticleSourceAllowedForTopic(amdTopic, restPost), false)
	assert.equal(isArticleSourceAllowedForTopic(restTopic, restPost), true)
})

test("Topic source validation enforces valid URIs or recognized source IDs", async function() {
	const { validateTopicSource, validateTopicDefinition } = await import("../topic.js")
	assert.equal(validateTopicSource("sec"), true)
	assert.equal(validateTopicSource("sec:filings"), true)
	assert.equal(validateTopicSource("custom_wire"), true)
	assert.equal(validateTopicSource("https://newyorkyimby.com/feed/"), true)
	assert.equal(validateTopicSource("http://example.com/rss"), true)
	assert.equal(validateTopicSource("https://news.google.com/rss/search?q={keywords}"), true)
	assert.equal(validateTopicSource("at://did:plc:abc123/app.bsky.feed.post?q={keywords}"), true)
	assert.equal(validateTopicSource("jetstream://jetstream.example.com/subscribe?wantedCollections=app.bsky.feed.post"), true)
	assert.ok(validateTopicDefinition({
		id: "TEST_TOPIC",
		sources: ["https://example.com/feed", "sec"]
	}))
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
	engine.scorer = new Scorer(new MockScorer({
		evaluator: async function(topicRef) {
			return { match: topicRef === "ENERGY", confidence: 0.9, reason: "Matched" }
		}
	}))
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
		sources: ["sec", "https://news.google.com/rss/search?q=%24{tickers}"]
	}
	const equityMsft = {
		id: "MSFT",
		meta: { tickers: ["MSFT"] },
		sources: ["sec", "https://news.google.com/rss/search?q=%24{tickers}"]
	}
	const sndkTopic = {
		id: "SNDK",
		meta: { tickers: ["SNDK"] },
		sources: [
			"https://data.sec.gov/submissions/CIK0002023554.json",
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
	const vixIncomplete = db.logs.getIncompleteArticlesForTopic(vix, { subscriptionIndex: idx })
	assert.deepEqual(vixIncomplete.map(function (a) { return a.id }), ["art_vix_rss"], "Standalone topic VIX must filter out foreign-source articles in getIncompleteArticlesForTopic")
	const geoIncomplete = db.logs.getIncompleteArticlesForTopic(geopolitics, { subscriptionIndex: idx })
	assert.deepEqual(geoIncomplete.map(function (a) { return a.id }), ["art_nvda_sec"], "Subscribed theme geopolitics must only include cross-source articles from topics subscribing to geopolitics")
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

test("SubscriptionIndex and isArticleSourceAllowedForTopic block domain leaks from non-domain-match sources", function () {
	const db = createDb(":memory:")
	const bskyRssTopic = { id: "BSKY_RSS", owner_id: "", sources: ["https://bsky.app/profile/news.bsky.social/rss"] }
	const bskyProfileTopic = { id: "ALICE_BSKY", owner_id: "", sources: ["https://bsky.app/profile/alice.bsky.social"] }
	const aliceAtTopic = { id: "ALICE_AT", owner_id: "", sources: ["at://did:plc:alice/app.bsky.feed.post"] }
	const idx = new SubscriptionIndex()
	idx.rebuild([bskyRssTopic, bskyProfileTopic, aliceAtTopic], db)
	const alicePost = {
		id: "at_alice_1",
		url: "https://bsky.app/profile/alice.bsky.social/post/3k1",
		source: "Bluesky",
		source_instance: "https://bsky.app/profile/alice.bsky.social",
		source_template: "https://bsky.app/profile/alice.bsky.social",
		sources: ["https://bsky.app/profile/alice.bsky.social", "at://did:plc:alice/app.bsky.feed.post/3k1"]
	}
	const aliceAtPost = {
		...alicePost,
		source_instance: "at://did:plc:alice/app.bsky.feed.post",
		source_template: "at://did:plc:alice/app.bsky.feed.post",
		sources: ["at://did:plc:alice/app.bsky.feed.post", "at://did:plc:alice/app.bsky.feed.post/3k1"]
	}
	const aliceTemplateOnlyPost = {
		id: "at_alice_tpl",
		url: "https://bsky.app/profile/alice.bsky.social/post/3k2",
		source: "Bluesky",
		source_template: "https://bsky.app/profile/alice.bsky.social",
		sources: ["https://bsky.app/profile/alice.bsky.social"]
	}
	const rssPost = {
		id: "rss_bsky_1",
		url: "https://bsky.app/profile/news.bsky.social/post/3krss",
		source: "RSS (Bluesky)",
		source_instance: "https://bsky.app/profile/news.bsky.social/rss",
		source_template: "https://bsky.app/profile/news.bsky.social/rss",
		sources: ["https://bsky.app/profile/news.bsky.social/rss", "bsky.app"]
	}
	assert.deepEqual(idx.matchArticle(alicePost).map(function (t) { return t.id }), ["ALICE_BSKY"])
	assert.equal(isArticleSourceAllowedForTopic(bskyRssTopic, alicePost), false)
	assert.deepEqual(idx.matchArticle(aliceAtPost).map(function (t) { return t.id }), ["ALICE_AT"])
	assert.equal(isArticleSourceAllowedForTopic(bskyRssTopic, aliceAtPost), false)
	assert.deepEqual(idx.matchArticle(aliceTemplateOnlyPost).map(function (t) { return t.id }), ["ALICE_BSKY"])
	assert.equal(isArticleSourceAllowedForTopic(bskyRssTopic, aliceTemplateOnlyPost), false)
	assert.deepEqual(idx.matchArticle(rssPost).map(function (t) { return t.id }), ["BSKY_RSS"])
	const wireTopic = { id: "WIRE_RSS", owner_id: "", name: "Wire RSS", sources: ["https://www.reuters.com/rss"] }
	db.topics.upsert(wireTopic)
	idx.rebuild([wireTopic], db)
	const plainLabelPost = {
		id: "manual_reuters_1",
		url: "https://www.reuters.com/world/story",
		source: "Reuters",
		source_instance: "Reuters",
		source_template: "Reuters",
		sources: ["Reuters"]
	}
	assert.equal(isArticleSourceAllowedForTopic(wireTopic, plainLabelPost), true)
	assert.deepEqual(idx.matchArticle(plainLabelPost).map(function (t) { return t.id }), ["WIRE_RSS"])
	db.close()
})
