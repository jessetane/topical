import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { SubscriptionIndex, isArticleSourceAllowedForTopic } from "../resolver.js"
import { RssSource, SecSource, partitionTopicSources, syncFeedSchedules } from "../sources/index.js"
import { DatabaseSync } from "node:sqlite"
import { createFeeds } from "../db/feeds.js"

test("Persistent feeds table: adaptive interval scheduling and exponential backoff", function() {
	const db = createDb(":memory:")
	const url = "https://feeds.example.com/tech.xml"
	db.feeds.syncUrls([url])
	let feed = db.feeds.get(url)
	assert.ok(feed)
	assert.equal(feed.avg_interval_ms, 300000)
	assert.equal(feed.next_fetch_at, 0)
	const t0 = 1700000000000
	feed = db.feeds.recordFetchResult(url, { now: t0, status: 200, newItems: 5, etag: "\"v1\"" })
	assert.equal(feed.avg_interval_ms, 225000, "Active feed with new items should shorten interval by 0.75x")
	assert.equal(feed.etag, "\"v1\"")
	assert.equal(feed.next_fetch_at, t0 + 225000)
	feed = db.feeds.recordFetchResult(url, { now: t0 + 225000, status: 304, newItems: 0 })
	assert.equal(feed.avg_interval_ms, 281250, "304 Not Modified should lengthen interval by 1.25x")
	assert.equal(feed.etag, "\"v1\"")
	feed = db.feeds.recordFetchResult(url, { now: t0 + 500000, status: 503, error: "HTTP 503" })
	assert.equal(feed.error_count, 1)
	assert.equal(feed.last_status, 503)
	assert.equal(feed.next_fetch_at, t0 + 500000 + 281250 * 2, "Error should apply exponential backoff")
	db.close()
})

test("RssSource respectSchedule & logs.deleteSince", async function() {
	const db = createDb(":memory:")
	const feedUrl = "https://feeds.example.com/scheduled.xml"
	db.feeds.syncUrls([feedUrl])
	const now = Date.now()
	db.feeds.recordFetchResult(feedUrl, { now: now, status: 200, newItems: 1, etag: "\"etag-123\"" })
	const freshRss = new RssSource()
	let networkCalled = false
	freshRss.fetchWithConditionalCache = async function() {
		networkCalled = true
		return { notModified: true, status: 304, response: null }
	}
	const topic = { id: "SCHED_TEST", owner_id: "", sources: [feedUrl] }
	const schedPart = partitionTopicSources([topic], [freshRss], db)
	syncFeedSchedules(db, schedPart, { prune: true })
	await freshRss.fetchArticles({ db: db, specs: schedPart.get(freshRss), respectSchedule: true })
	assert.equal(networkCalled, false, "RssSource with respectSchedule=true must skip feeds whose next_fetch_at is in the future even with a cold httpCache")
	assert.equal(freshRss.httpCache.has(feedUrl), false, "Non-due skipped feed must not populate httpCache")
	await freshRss.fetchArticles({ db: db, specs: schedPart.get(freshRss), forceFetch: true })
	assert.equal(networkCalled, true, "forceFetch=true must bypass next_fetch_at schedule")
	assert.equal(freshRss.httpCache.get(feedUrl)?.etag, "\"etag-123\"", "Cold httpCache must be hydrated from persistent feeds row when due")
	db.articles.insert({ id: "art_del_1", url: "https://example.com/del1", title: "Test deleteSince", content: "Content", source: "RSS", published_at: now })
	db.logs.insert({ event: "analyzed", article_id: "art_del_1", topic_id: "SCHED_TEST", owner_id: "", score_delta: 0.2, created_at: now })
	db.logs.deleteSince("SCHED_TEST", "", now - 1000)
	const remainingAnalyzed = db.logs.list({ topicId: "SCHED_TEST", event: "analyzed", isAdmin: true })
	assert.equal(remainingAnalyzed.length, 0, "deleteSince must delete analyzed logs since cutoff")
	db.close()
})

test("Adaptive feed polling: max_interval_ms overrides, 304 conditional caps, Cache-Control floors, and error backoff", async function() {
	const { validateTopicDefinition } = await import("../topic.js")
	const { isArticleSourceAllowedForTopic, SubscriptionIndex } = await import("../resolver.js")
	const db = createDb(":memory:")
	assert.doesNotThrow(function() {
		validateTopicDefinition({
			id: "CUSTOM_MACRO",
			name: "Custom Macro",
			sources: [
				{ url: "https://www.bls.gov/feed/ppi.rss", max_interval_ms: 60000 },
				{ url: "https://example.com/custom.xml", max_interval_ms: 180000 },
				"https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114"
			],
			match: "Match macro prints",
			score: "Score macro prints"
		}, db)
	})
	assert.throws(function() {
		validateTopicDefinition({
			id: "BAD_MAX",
			name: "Bad Max",
			sources: [{ url: "https://www.bls.gov/feed/ppi.rss", max_interval_ms: -10 }],
			match: "m"
		}, db)
	}, /max_interval_ms/)
	const inflation = db.topics.get("inflation", "")
	const nvda = db.topics.get("NVDA", "")
	const ppiArticle = {
		id: "bls_ppi_1",
		url: "https://www.bls.gov/news.release/ppi.nr0.htm",
		title: "Producer Price Index Summary",
		source_instance: "https://www.bls.gov/feed/ppi.rss",
		sources: ["https://www.bls.gov/feed/ppi.rss", "bls.gov"]
	}
	assert.equal(isArticleSourceAllowedForTopic(inflation, ppiArticle, db), true, "Object source descriptor must remain routable in isArticleSourceAllowedForTopic")
	const subIdx = new SubscriptionIndex()
	subIdx.rebuild([inflation, nvda], db)
	const matched = subIdx.matchStage1(ppiArticle)
	assert.ok(matched.some(function(t) { return t.id === "inflation" }), "SubscriptionIndex must index object source descriptors")
	const rss = new RssSource()
	rss.fetchWithConditionalCache = async function() {
		return { notModified: true, status: 304, response: null }
	}
	const sec = new SecSource()
	sec.tickerToCik.set("NVDA", "0001045810")
	sec.cikMapLoadedAt = Date.now()
	sec.fetchWithConditionalCache = async function() {
		return { notModified: true, status: 304, response: null }
	}
	const userCustom = db.topics.upsert({
		id: "USER_CUSTOM",
		owner_id: "u_alice",
		name: "User Custom",
		sources: [
			"https://example.com/user-blog.xml",
			{ url: "https://example.com/user-sneaky-fast.xml", max_interval_ms: 60000 }
		],
		match: "Match user blog"
	})
	const sources = [sec, rss]
	const partitioned = partitionTopicSources([inflation, nvda, userCustom], sources, db)
	syncFeedSchedules(db, partitioned, { prune: true })
	await rss.fetchArticles({ db, specs: partitioned.get(rss), respectSchedule: true })
	await sec.fetchArticles({ db, specs: partitioned.get(sec), respectSchedule: true })
	const ppiFeed = db.feeds.get("https://www.bls.gov/feed/ppi.rss")
	const wsjFeed = db.feeds.get("https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness")
	const secNvdaFeed = db.feeds.get("https://data.sec.gov/submissions/CIKNVDA.json")
	const userBlogFeed = db.feeds.get("https://example.com/user-blog.xml")
	const userSneakyFeed = db.feeds.get("https://example.com/user-sneaky-fast.xml")
	assert.equal(ppiFeed.max_interval_ms, 60000, "Explicit max_interval_ms=60000 feed (BLS PPI) must cap at 60s")
	assert.equal(ppiFeed.avg_interval_ms, 60000, "60s feed must stay pinned at 60s across 304 Not Modified responses")
	assert.equal(secNvdaFeed.max_interval_ms, 120000, "Equity 'sec' source must inherit max_interval_ms=120000 from sec.json")
	assert.equal(wsjFeed.max_interval_ms, 300000, "Platform-owned RSS feed base max_interval_ms starts at 5m (300000ms)")
	assert.equal(userBlogFeed.max_interval_ms, 900000, "User-owned RSS feed must cap max_interval_ms at 15m (900000ms)")
	assert.equal(userSneakyFeed.max_interval_ms, 900000, "User-owned topic must not self-escalate max_interval_ms below 15m")
	let t = 1700000000000
	let ppiRow = ppiFeed
	let wsjRow = wsjFeed
	let userRow = userBlogFeed
	const uncachedPlatformFeed = db.feeds.get("https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258")
	let uncachedRow = uncachedPlatformFeed
	for (let i = 0; i < 12; i++) {
		t += 60000
		ppiRow = db.feeds.recordFetchResult(ppiFeed.url, { now: t, status: 304, newItems: 0 })
		wsjRow = db.feeds.recordFetchResult(wsjFeed.url, { now: t, status: 304, newItems: 0, etag: "\"wsj-etag-1\"" })
		uncachedRow = db.feeds.recordFetchResult(uncachedPlatformFeed.url, { now: t, status: 200, newItems: 0 })
		userRow = db.feeds.recordFetchResult(userBlogFeed.url, { now: t, status: 304, newItems: 0, etag: "\"user-etag\"" })
	}
	assert.equal(ppiRow.avg_interval_ms, 60000, "60s feed must never back off past 60s on weeks of 304 responses")
	assert.equal(wsjRow.avg_interval_ms, 120000, "Validator-backed (ETag/304) platform feed dynamically tightens cap to 2m (120000ms)")
	assert.equal(uncachedRow.avg_interval_ms, 300000, "Uncached platform feed (no ETag/Last-Modified) stays capped at 5m (300000ms)")
	assert.equal(userRow.avg_interval_ms, 900000, "User secondary feed must cap 304 backoff at 15m")
	const ccBurstRow = db.feeds.recordFetchResult(uncachedPlatformFeed.url, {
		now: t + 60000,
		status: 200,
		newItems: 3,
		cache_control: "public, max-age=300, stale-while-revalidate=75"
	})
	assert.equal(ccBurstRow.avg_interval_ms, 300000, "Uncached feed advertising Cache-Control max-age=300 must not poll faster than its CDN max-age")
	let errRow = db.feeds.recordFetchResult(ppiFeed.url, { now: t + 60000, status: 503, error: "HTTP 503" })
	for (let i = 0; i < 5; i++) {
		errRow = db.feeds.recordFetchResult(ppiFeed.url, { now: t + (i + 2) * 60000, status: 503, error: "HTTP 503" })
	}
	assert.equal(errRow.next_fetch_at - errRow.last_fetched_at, 60000 * 32, "HTTP 5xx/429 errors on 60s feeds must still apply full exponential backoff")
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

test("syncFeedSchedules prunes stale feed rows without touching unmanaged source_ids", function () {
	const db = createDb(":memory:")
	db.feeds.recordFetchResult("https://orphan.example.com/rss", { source_id: "RSS", status: 429, error: "HTTP 429" })
	db.feeds.recordFetchResult("https://active.example.com/rss", { source_id: "RSS", status: 200, newItems: 1 })
	db.feeds.recordFetchResult("https://external.example.com/stream", { source_id: "EXTERNAL", status: 200, newItems: 2 })
	const source = new RssSource()
	const partitioned = partitionTopicSources([{ id: "ACTIVE_T", sources: ["https://active.example.com/rss"] }], [source], db)
	syncFeedSchedules(db, partitioned, { prune: true })
	assert.equal(db.feeds.get("https://orphan.example.com/rss"), null, "Orphan RSS feed row must be pruned")
	assert.ok(db.feeds.get("https://active.example.com/rss"), "Active RSS feed row must be retained")
	assert.ok(db.feeds.get("https://external.example.com/stream"), "Unmanaged source_id feed row must not be touched by RSS prune")
	db.close()
})

test("syncFeedSchedules skips non-scheduled streaming sources without creating feed rows or pruning them", function () {
	const db = createDb(":memory:")
	db.feeds.recordFetchResult("stream://example.com/events", { source_id: "STREAM", status: 200, newItems: 1 })
	const streamSource = {
		name: "MockStream",
		sourceId: "STREAM",
		scheduled: false,
		matchesUrl: function (url) { return url.startsWith("stream://") }
	}
	const partitioned = partitionTopicSources([{ id: "LIVE_T", sources: ["stream://example.com/live"] }], [streamSource], db)
	syncFeedSchedules(db, partitioned, { prune: true })
	assert.equal(db.feeds.get("stream://example.com/live"), null, "Non-scheduled streaming source must not create db.feeds poll rows")
	assert.ok(db.feeds.get("stream://example.com/events"), "Non-scheduled source_id must not be pruned by syncFeedSchedules")
	db.close()
})
