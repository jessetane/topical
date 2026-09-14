import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { Store } from "../store.js"
import { backfillHistoricalArticles, parseDurationMs } from "../backfill.js"
import { BaseSource } from "../sources/base.js"

class MockHistoricalSource extends BaseSource {
	constructor(name = "MockHistorical") {
		super(name)
		this.fetchCallCount = 0
		this.lastOptions = null
	}

	async fetchArticles(options = {}) {
		this.fetchCallCount++
		this.lastOptions = options
		const now = Date.now()
		const articles = [
			{
				id: "mock_art_1",
				url: "https://example.com/aci-news-1",
				title: "Albertsons Reports Q2 2026 Earnings",
				content: "Albertsons Companies grocery retail sales grew 3%...",
				source: this.name,
				published_at: now - 86400000
			},
			{
				id: "mock_art_2",
				url: "https://example.com/aci-news-2",
				title: "Safeway and Vons Expand Pharmacy Services",
				content: "Albertsons banner stores expand pharmacy operations...",
				source: this.name,
				published_at: now - 2 * 86400000
			}
		]
		return articles
	}
}

test("parseDurationMs correctly converts string durations to milliseconds", function() {
	assert.equal(parseDurationMs("24h"), 24 * 3600000)
	assert.equal(parseDurationMs("3d"), 3 * 86400000)
	assert.equal(parseDurationMs("7d"), 7 * 86400000)
	assert.equal(parseDurationMs("60m"), 60 * 60000)
	assert.equal(parseDurationMs(null), 3 * 86400000)
})

test("backfillHistoricalArticles throws when target topics are missing", async function() {
	await assert.rejects(async function() {
		await backfillHistoricalArticles({ targetTopics: [] })
	}, /requires specifying target topic/)
})

test("backfillHistoricalArticles fetches and inserts historical articles without routing or scoring", async function() {
	const dbPath = "tmp/test_sentinel_manual_backfill.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)

	store.upsertTopic({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "EQUITY",
		tickers: ["ACI"],
		keywords: ["Albertsons Companies", "Safeway"]
	})

	const mockSource = new MockHistoricalSource()
	const progressLogs = []

	const res = await backfillHistoricalArticles({
		targetTopics: ["ACI"],
		windowStr: "3d",
		store: store,
		sources: [mockSource],
		onProgress: function(msg) {
			progressLogs.push(msg)
		}
	})

	assert.equal(res.totalFetched, 2)
	assert.equal(res.totalInserted, 2)
	assert.equal(res.totalDuplicates, 0)
	assert.equal(mockSource.fetchCallCount, 1)
	assert.equal(mockSource.lastOptions.lookbackMs, 3 * 86400000)
	assert.equal(mockSource.lastOptions.leafTopics[0].id, "ACI")

	const art1 = store.db.prepare("SELECT * FROM articles WHERE id = ?").get("mock_art_1")
	assert.ok(art1)
	assert.equal(art1.title, "Albertsons Reports Q2 2026 Earnings")

	// Ensure no routing logs or evaluation logs were generated (pure ingest)
	const evalLogs = store.db.prepare("SELECT * FROM evaluation_logs WHERE topic_id = ?").all("ACI")
	assert.equal(evalLogs.length, 0, "Backfill ingest should not evaluate articles directly")

	const thesis = store.getThesis("ACI", "")
	assert.equal(thesis, null, "Backfill ingest should not alter topic thesis")

	// Re-run backfill with same articles to verify duplicate suppression
	const res2 = await backfillHistoricalArticles({
		targetTopics: ["ACI"],
		windowStr: "3d",
		store: store,
		sources: [mockSource]
	})

	assert.equal(res2.totalFetched, 2)
	assert.equal(res2.totalInserted, 0)
	assert.equal(res2.totalDuplicates, 2)

	store.close()
})

test("SentinelEngine.backfillUnevaluatedArticles routes and scores unrouted articles when lookbackMs is 0", async function() {
	const dbPath = "tmp/test_sentinel_eval_unrouted.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)

	store.upsertTopic({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "EQUITY",
		tickers: ["ACI"],
		keywords: ["Albertsons", "Safeway"]
	})

	const oldArt = {
		id: "art_ancient_aci",
		url: "https://example.com/ancient-aci",
		title: "Albertsons Historic Announcement",
		content: "Old Albertsons news",
		source: "Mock",
		published_at: Date.now() - (60 * 24 * 3600000) // 60 days old
	}
	store.insertArticle(oldArt)

	const { SentinelEngine } = await import("../index.js")
	const engine = new SentinelEngine({ dbPath: dbPath })

	engine.router = {
		provider: { name: "MockRouter" },
		routeArticles: async function(articles) {
			const matches = new Map()
			for (const a of articles) {
				matches.set(a.id, ["ACI"])
			}
			return matches
		}
	}

	const scored = []
	engine.scorer = {
		provider: { name: "MockScorer" },
		processArticle: async function(s, topicRef, article) {
			scored.push({ topic: topicRef, articleId: article.id })
			return {
				topicId: "ACI",
				ownerId: "",
				analyzed: { reason: "Old ACI news impact" },
				score_delta: 0.15,
				isShift: true
			}
		}
	}

	await engine.backfillUnevaluatedArticles(["ACI"], { lookbackMs: 0, maxArticles: 50 })

	assert.equal(scored.length, 1)
	assert.equal(scored[0].topic, "ACI")
	assert.equal(scored[0].articleId, "art_ancient_aci")

	const routingLog = store.getRoutingLog("art_ancient_aci", "ACI", "")
	assert.ok(routingLog)
	assert.equal(routingLog.matched, 1)

	engine.stop()
	store.close()
	rmSync(dbPath, { force: true })
})

