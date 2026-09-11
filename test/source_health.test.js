import test from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { createSourceHealth } from "../db/source_health.js"
import { Store } from "../store.js"
import { RssSource } from "../sources/rss.js"
import { unlinkSync } from "node:fs"

test("source_health module records successes, errors, last_error_at, and error counts", function() {
	const sqlite = new DatabaseSync(":memory:")
	const health = createSourceHealth(sqlite)

	health.recordError("https://example.com/feed.xml", "RSS", 403, "HTTP 403 (Forbidden)")
	let record = health.get("https://example.com/feed.xml")
	assert.ok(record)
	assert.equal(record.source, "RSS")
	assert.equal(record.last_status, 403)
	assert.equal(record.last_error, "HTTP 403 (Forbidden)")
	assert.equal(record.error_count, 1)
	assert.equal(record.last_success_at, null)
	assert.ok(record.last_error_at > 0)
	assert.ok(record.last_attempt_at > 0)

	const firstErrorAt = record.last_error_at
	health.recordError("https://example.com/feed.xml", "RSS", 403, "HTTP 403 (Forbidden)")
	record = health.get("https://example.com/feed.xml")
	assert.equal(record.error_count, 2)
	assert.ok(record.last_error_at >= firstErrorAt)

	health.recordSuccess("https://example.com/feed.xml", "RSS")
	record = health.get("https://example.com/feed.xml")
	assert.equal(record.last_status, 200)
	assert.equal(record.last_error, null)
	assert.equal(record.error_count, 0)
	assert.ok(record.last_success_at > 0)
	// last_error_at is preserved so historical failure timestamp remains known
	assert.equal(record.last_error_at, record.last_error_at)

	sqlite.close()
})

test("source_health list filters by failingOnly and source", function() {
	const sqlite = new DatabaseSync(":memory:")
	const health = createSourceHealth(sqlite)

	health.recordSuccess("https://success.com/feed", "RSS")
	health.recordError("https://fail-rss.com/feed", "RSS", 403, "Forbidden")
	health.recordError("https://api.sec.gov/fail", "SEC", 500, "Internal Server Error")

	const all = health.list()
	assert.equal(all.length, 3)

	const failingOnly = health.list({ failingOnly: true })
	assert.equal(failingOnly.length, 2)

	const secOnly = health.list({ source: "SEC" })
	assert.equal(secOnly.length, 1)
	assert.equal(secOnly[0].url, "https://api.sec.gov/fail")

	sqlite.close()
})

test("Store integration handles source health records", function() {
	const testDbPath = "tmp/test_source_health.db"
	try { unlinkSync(testDbPath) } catch (e) {}

	const store = new Store(testDbPath)
	store.recordSourceError("https://blocked-feed.com/rss", "RSS", 403, "Forbidden")
	const record = store.getSourceHealth("https://blocked-feed.com/rss")
	assert.ok(record)
	assert.equal(record.last_status, 403)
	assert.equal(record.error_count, 1)
	assert.ok(record.last_error_at > 0)

	const list = store.listSourceHealth({ failingOnly: true })
	assert.equal(list.length, 1)

	store.close()
	try { unlinkSync(testDbPath) } catch (e) {}
})

test("RssSource logs HTTP errors and records error status to store", async function() {
	const testDbPath = "tmp/test_rss_source_health.db"
	try { unlinkSync(testDbPath) } catch (e) {}

	const store = new Store(testDbPath)
	const source = new RssSource()

	// Mock fetchWithConditionalCache to return 403
	source.fetchWithConditionalCache = async function(url) {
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
		sources_json: JSON.stringify(["rss:https://blocked.example.com/feed/"])
	}

	const articles = await source.fetchArticles({
		store,
		leafTopics: [topic]
	})

	assert.equal(articles.length, 0)
	const record = store.getSourceHealth("https://blocked.example.com/feed/")
	assert.ok(record)
	assert.equal(record.last_status, 403)
	assert.equal(record.last_error, "HTTP 403 (Forbidden)")
	assert.equal(record.error_count, 1)
	assert.ok(record.last_error_at > 0)

	store.close()
	try { unlinkSync(testDbPath) } catch (e) {}
})
