import test from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { createFeeds } from "../db/feeds.js"
import { createDb } from "../db/index.js"
import { RssSource } from "../sources/rss.js"
import { unlinkSync } from "node:fs"

test("feeds module records successes, errors, and error counts", function() {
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

test("feeds list filters by failingOnly and source_id", function() {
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

test("DB integration handles feed health records", function() {
	const testDbPath = "tmp/test_source_health.db"
	try { unlinkSync(testDbPath) } catch (e) {}
	const db = createDb(testDbPath)
	db.feeds.recordFetchResult("https://blocked-feed.com/rss", { source_id: "RSS", status: 403, error: "Forbidden" })
	const record = db.feeds.get("https://blocked-feed.com/rss")
	assert.ok(record)
	assert.equal(record.last_status, 403)
	assert.equal(record.error_count, 1)
	assert.ok(record.last_fetched_at > 0)
	const list = db.feeds.list({ failingOnly: true })
	assert.equal(list.length, 1)
	db.close()
	try { unlinkSync(testDbPath) } catch (e) {}
})

test("RssSource logs HTTP errors and records error status to db.feeds", async function() {
	const testDbPath = "tmp/test_rss_source_health.db"
	try { unlinkSync(testDbPath) } catch (e) {}
	const db = createDb(testDbPath)
	const source = new RssSource()
	source.fetchWithConditionalCache = async function() {
		return {
			notModified: false,
			status: 403,
			response: {
				ok: false,
				status: 403,
				statusText: "Forbidden",
				text: async function() { return "Cloudflare Challenge" }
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
	try { unlinkSync(testDbPath) } catch (e) {}
})
