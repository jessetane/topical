import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { fetchAndIngestFromSources } from "../backfill.js"
import { parseDurationMs } from "../util.js"
import { BaseSource } from "../sources/base.js"
import { RssSource } from "../sources/rss.js"
import { Engine } from "../index.js"
import { createNotifier } from "../notify.js"
import * as topicsApi from "../api/topics.js"

class MockHistoricalSource extends BaseSource {
	static sourceId = "MOCK"
	static allowDomainMatch = true

	static matchesUrl () {
		return true
	}

	constructor(name = "MockHistorical") {
		super(name, { sourceId: MockHistoricalSource.sourceId })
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

test("fetchAndIngestFromSources fetches and inserts historical articles and suppresses duplicates", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	const aciTopic = db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})
	const mockSource = new MockHistoricalSource()
	const res = await fetchAndIngestFromSources({
		db: db,
		sources: [mockSource],
		leafTopics: [aciTopic],
		lookbackMs: 3 * 86400000
	})
	assert.equal(res.totalFetched, 2)
	assert.equal(res.totalInserted, 2)
	assert.equal(res.totalDuplicates, 0)
	assert.equal(mockSource.fetchCallCount, 1)
	assert.equal(mockSource.lastOptions.lookbackMs, 3 * 86400000)
	assert.equal(mockSource.lastOptions.specs.length > 0, true)
	const art1 = db.sqlite.prepare("SELECT * FROM articles WHERE id = ?").get("mock_art_1")
	assert.ok(art1)
	assert.equal(art1.title, "Albertsons Reports Q2 2026 Earnings")
	const res2 = await fetchAndIngestFromSources({
		db: db,
		sources: [mockSource],
		leafTopics: [aciTopic],
		lookbackMs: 3 * 86400000
	})
	assert.equal(res2.totalFetched, 2)
	assert.equal(res2.totalInserted, 0)
	assert.equal(res2.totalDuplicates, 2)
	db.close()
})

test("Engine.backfillUnevaluatedArticles routes and scores unrouted articles when lookbackMs is 0", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()

	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})

	const oldArt = {
		id: "art_ancient_aci",
		url: "https://example.com/ancient-aci",
		title: "Albertsons Historic Announcement",
		content: "Old Albertsons news",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: Date.now() - (60 * 24 * 3600000) // 60 days old
	}
	const newArt = {
		id: "art_recent_aci",
		url: "https://example.com/recent-aci",
		title: "Albertsons Recent Update",
		content: "Recent Albertsons news",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: Date.now() - (2 * 3600000) // 2 hours old
	}

	db.articles.insert(oldArt)
	db.articles.insert(newArt)

	const engine = new Engine({ db })

	let scoredCount = 0
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			scoredCount++
			const results = []
			for (const t of candidateTopics) {
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: 0,
					new_score: 0.5,
					score_delta: 0.5,
					reason: "Scored",
					created_at: Date.now()
				})
				results.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: t.id,
					state: { topic_id: t.id, owner_id: t.owner_id || "", score: 0.5, confidence: 0.9, thesis: "Thesis" },
					analyzed: { score: 0.5, reason: "Scored" },
					isShift: false,
					score_delta: 0.5,
					match: true
				})
			}
			return results
		}
	}

	// 1. When lookbackMs is 0 (or null), ONLY unrouted articles within default 7d window should be processed
	const res = await engine.backfillUnevaluatedArticles(["ACI"], { lookbackMs: 0 })
	assert.equal(res.evaluated, 1)
	assert.equal(scoredCount, 1)

	engine.stop()
	db.close()
})

test("Engine.backfillTopic processes articles in chronological order (oldest to newest)", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()

	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})

	const now = Date.now()
	const artOldest = {
		id: "art_t_minus_3d",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		title: "Albertsons 3 Days Ago",
		content: "Older event",
		published_at: now - (3 * 86400000 - 1000)
	}
	const artMiddle = {
		id: "art_t_minus_2d",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		title: "Albertsons 2 Days Ago",
		content: "Middle event",
		published_at: now - (2 * 86400000)
	}
	const artNewest = {
		id: "art_t_minus_1h",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		title: "Albertsons 1 Hour Ago",
		content: "Newest event",
		published_at: now - (3600000)
	}

	db.articles.insert(artNewest)
	db.articles.insert(artOldest)
	db.articles.insert(artMiddle)

	const engine = new Engine({ db })

	const scoringSequence = []
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			scoringSequence.push(article.id)
			const results = []
			for (const t of candidateTopics) {
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: 0,
					new_score: 0.5,
					score_delta: 0.5,
					reason: `Processed ${article.id}`,
					created_at: Date.now()
				})
				results.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: t.id,
					state: { topic_id: t.id, owner_id: t.owner_id || "", score: 0.5, confidence: 0.9, thesis: "Updated thesis" },
					analyzed: { score: 0.5, reason: `Processed ${article.id}` },
					isShift: false,
					score_delta: 0.5,
					match: true
				})
			}
			return results
		}
	}

	const res = await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d", maxArticles: 100 })

	assert.equal(res.ok, true)
	assert.equal(res.total_routed, 3)
	assert.equal(res.total_scored, 3)

	// Verify the articles were scored from oldest to newest
	assert.deepEqual(scoringSequence, ["art_t_minus_3d", "art_t_minus_2d", "art_t_minus_1h"], "Scoring must be performed forward in time from oldest to newest")

	engine.stop()
	db.close()
})

test("Engine.backfillTopic preserves historical evaluations older than window and rewinds recent window", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()

	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})

	const now = Date.now()

	// 1. Ancient evaluation from 30 days ago (Score 0.35)
	const artAncient = {
		id: "art_ancient_30d",
		title: "Albertsons 30 Days Ago",
		content: "Ancient news",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - (30 * 86400000)
	}
	db.articles.insert(artAncient)
	db.logs.insert({
		event: "analyzed",
		article_id: "art_ancient_30d",
		topic_id: "ACI",
		owner_id: "",
		old_score: 0,
		new_score: 0.35,
		score_delta: 0.35,
		reason: "Ancient baseline move",
		created_at: now - (30 * 86400000)
	})

	// 2. Recent evaluation from 1 hour ago (Score 0.8)
	const artRecent = {
		id: "art_recent_1h",
		title: "Albertsons 1 Hour Ago",
		content: "Recent news",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 3600000
	}
	db.articles.insert(artRecent)
	db.logs.insert({
		event: "analyzed",
		article_id: "art_recent_1h",
		topic_id: "ACI",
		owner_id: "",
		old_score: 0.35,
		new_score: 0.8,
		score_delta: 0.45,
		reason: "Recent move",
		created_at: now - 3600000
	})

	// Set state as of 1 hour ago
	db.topicState.upsert({
		topic_id: "ACI",
		owner_id: "",
		score: 0.8,
		confidence: 0.9,
		thesis: "Recent thesis before backfill"
	})

	// 3. New historical article discovered from 2 days ago
	const artDiscovered = {
		id: "art_discovered_2d",
		title: "Albertsons 2 Days Ago Discovered",
		content: "Mid-window news",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - (2 * 86400000)
	}
	db.articles.insert(artDiscovered)

	const engine = new Engine({ db })

	const scoringSequence = []
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			scoringSequence.push(article.id)
			const currentState = d.topicState.get("ACI", "", { raw: true })
			const oldScore = currentState ? currentState.score : 0
			const delta = article.id === "art_discovered_2d" ? 0.1 : 0.2
			const newScore = oldScore + delta
			d.logs.insert({
				event: "analyzed",
				article_id: article.id,
				topic_id: "ACI",
				owner_id: "",
				old_score: oldScore,
				new_score: newScore,
				score_delta: delta,
				reason: `Replayed ${article.id}`,
				created_at: Date.now()
			})
			d.topicState.upsert({ topic_id: "ACI", owner_id: "", score: newScore, confidence: 0.9, thesis: "Replayed thesis" })
			return [{
				topicId: "ACI",
				ownerId: "",
				qualifiedId: "ACI",
				state: { topic_id: "ACI", owner_id: "", score: newScore, confidence: 0.9, thesis: "Replayed thesis" },
				analyzed: { score: newScore, reason: `Replayed ${article.id}` },
				isShift: false,
				score_delta: delta,
				match: true
			}]
		}
	}

	// Trigger 3-day backfill
	const res = await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d", maxArticles: 100 })

	assert.equal(res.ok, true)
	// Must replay the 2-day-old article first, then the 1-hour-old article
	assert.deepEqual(scoringSequence, ["art_discovered_2d", "art_recent_1h"])

	// The 30-day-old evaluation MUST be preserved in DB!
	const ancientEvals = db.logs.list({ articleId: "art_ancient_30d", topicId: "ACI", ownerId: "", event: "analyzed" })
	assert.ok(Array.isArray(ancientEvals) && ancientEvals.length > 0, "Evaluation from 30 days ago should be preserved")
	assert.equal(ancientEvals[0].new_score, 0.35)

	// Final score started from baseline 0.35 + 0.1 (2d) + 0.2 (1h) = 0.65
	const finalState = db.topicState.get("ACI", "")
	assert.ok(finalState)
	assert.ok(Math.abs(finalState.score - 0.65) < 0.001, `Final score should be 0.65, got ${finalState.score}`)

	engine.stop()
	db.close()
})

test("db.logs.reconstructStateBefore recovers score, confidence, thesis, and drivers at historical cutoff timestamp", function() {
	const db = createDb(":memory:")
	const t0 = 1700000000000
	db.logs.insert({
		event: "analyzed",
		article_id: "art_early_1",
		topic_id: "ACI",
		owner_id: "",
		old_score: 0,
		new_score: -0.5,
		score_delta: -0.5,
		confidence: 0.85,
		reason: "Early margin compression",
		created_at: t0 + 1000
	})
	db.logs.insert({
		event: "synthesized",
		topic_id: "ACI",
		owner_id: "",
		old_score: -0.5,
		new_score: -0.5,
		score_delta: 0,
		confidence: 0.85,
		reason: "Early synthesis",
		metadata_json: {
			thesis: "Early thesis on margin contraction",
			top_drivers: ["Inflationary supply chain", "Labor wage hikes"],
			factor_attribution: { inflation: -0.5 }
		},
		created_at: t0 + 2000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_late_2",
		topic_id: "ACI",
		owner_id: "",
		old_score: -0.5,
		new_score: -0.9,
		score_delta: -0.4,
		confidence: 0.95,
		reason: "Severe antitrust investigation",
		created_at: t0 + 5000
	})
	db.logs.insert({
		event: "synthesized",
		topic_id: "ACI",
		owner_id: "",
		old_score: -0.9,
		new_score: -0.9,
		score_delta: 0,
		confidence: 0.95,
		reason: "Late synthesis",
		metadata_json: {
			thesis: "Late thesis on severe DOJ intervention",
			top_drivers: ["DOJ antitrust lawsuit", "Store divestiture blocks"],
			factor_attribution: { legal: -0.9 }
		},
		created_at: t0 + 6000
	})
	// 1. Check state before any logs exist (t0)
	const cleanState = db.logs.reconstructStateBefore("ACI", "", t0)
	assert.equal(cleanState.score, 0.0)
	assert.equal(cleanState.confidence, 0.0)
	assert.equal(cleanState.thesis, "")
	assert.deepEqual(cleanState.top_drivers, [])
	assert.equal(cleanState.factor_attribution, null)
	// 2. Check state at t0 + 3000 (after first analysis + synthesis, before second)
	const midState = db.logs.reconstructStateBefore("ACI", "", t0 + 3000)
	assert.equal(midState.score, -0.5)
	assert.equal(midState.confidence, 0.85)
	assert.equal(midState.score_at_last_synthesis, -0.5)
	assert.equal(midState.thesis, "Early thesis on margin contraction")
	assert.deepEqual(midState.top_drivers, ["Inflationary supply chain", "Labor wage hikes"])
	assert.deepEqual(midState.factor_attribution, { inflation: -0.5 })
	assert.equal(midState.last_article_id, "art_early_1")
	// 3. Check state at t0 + 10000 (after both syntheses)
	const lateState = db.logs.reconstructStateBefore("ACI", "", t0 + 10000)
	assert.equal(lateState.score, -0.9)
	assert.equal(lateState.confidence, 0.95)
	assert.equal(lateState.thesis, "Late thesis on severe DOJ intervention")
	assert.deepEqual(lateState.top_drivers, ["DOJ antitrust lawsuit", "Store divestiture blocks"])
	db.close()
})

test("Engine.backfillTopic rewinds full thesis, top_drivers, and score before replaying candidate articles", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})
	const now = Date.now()
	const tPast = now - (10 * 86400000)
	// Historical baseline analysis & synthesis 10 days ago
	db.logs.insert({
		event: "analyzed",
		article_id: "art_past",
		topic_id: "ACI",
		owner_id: "",
		old_score: 0,
		new_score: -0.4,
		score_delta: -0.4,
		confidence: 0.8,
		reason: "Historical baseline move",
		created_at: tPast
	})
	db.logs.insert({
		event: "synthesized",
		topic_id: "ACI",
		owner_id: "",
		old_score: -0.4,
		new_score: -0.4,
		score_delta: 0,
		confidence: 0.8,
		reason: "Baseline synthesis",
		metadata_json: {
			thesis: "Baseline thesis 10 days ago",
			top_drivers: ["Supply chain bottlenecks"],
			factor_attribution: { supply: -0.4 }
		},
		created_at: tPast + 1000
	})
	// Subsequent recent state 1 day ago before backfill
	db.topicState.upsert({
		topic_id: "ACI",
		owner_id: "",
		score: 0.7,
		confidence: 0.9,
		thesis: "Contradictory future thesis to be overwritten",
		top_drivers: ["Unrelated future driver"],
		factor_attribution: { future: 0.7 }
	})
	// Historical article from 2 days ago that will be backfilled
	const artDiscovered = {
		id: "art_backfill_2d",
		title: "Albertsons Discovered News",
		content: "Important news 2 days ago",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - (2 * 86400000)
	}
	db.articles.insert(artDiscovered)
	const engine = new Engine({ db })
	let seenStateAtScoring = null
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			seenStateAtScoring = d.topicState.get("ACI", "", { raw: true })
			d.logs.insert({
				event: "analyzed",
				article_id: article.id,
				topic_id: "ACI",
				owner_id: "",
				old_score: seenStateAtScoring.score,
				new_score: -0.6,
				score_delta: -0.2,
				reason: "Scored",
				created_at: Date.now()
			})
			return [{
				topicId: "ACI",
				ownerId: "",
				qualifiedId: "ACI",
				state: { topic_id: "ACI", owner_id: "", score: -0.6, confidence: 0.85, thesis: "Scored thesis" },
				analyzed: { score: -0.6, reason: "Scored" },
				isShift: true,
				score_delta: -0.2,
				match: true
			}]
		}
	}
	// Run 3d backfill
	const res = await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d", maxArticles: 100 })
	assert.equal(res.ok, true)
	// Verify that when scoring began, the state was rewound to the 10-day-old baseline thesis, NOT the "future" thesis
	assert.ok(seenStateAtScoring, "Scorer should receive topic state")
	assert.equal(seenStateAtScoring.score, -0.4)
	assert.equal(seenStateAtScoring.thesis, "Baseline thesis 10 days ago")
	assert.deepEqual(seenStateAtScoring.top_drivers, ["Supply chain bottlenecks"])
	engine.stop()
	db.close()
})

test("Scorer stamps wall-clock commit created_at while preserving article_published_at and backfillUnevaluatedArticles expands subscribed theme topics", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.topics.upsert({
		id: "monetary_policy",
		owner_id: "",
		name: "Monetary Policy",
		extends: "theme",
		sources: ["https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114"]
	})
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		extends: "equity",
		meta: { tickers: ["NVDA"] },
		themes: ["monetary_policy"]
	})
	const pastTime = Date.now() - (2 * 86400000)
	db.articles.insert({
		id: "art_macro_fed_1",
		url: "https://example.com/macro-fed-1",
		title: "Federal Reserve Signals Rate Cut Supporting Tech Valuations",
		content: "Fed Chair Jerome Powell indicated lower interest rates ahead, boosting semiconductor and AI infrastructure investment.",
		source: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: pastTime
	})
	const engine = new Engine({ db: db })
	engine.scorer.provider = {
		name: "MockThemeScorer",
		evaluateArticleMultiTopic: async function(article, topicsContextList) {
			const out = new Map()
			for (const item of topicsContextList) {
				if (item.qualifiedTopic === "monetary_policy") {
					out.set("monetary_policy", { match: true, score_delta: -0.25, confidence: 0.9, reason: "Fed rate cut signal" })
				} else if (item.qualifiedTopic === "NVDA") {
					out.set("NVDA", { match: true, score_delta: 0.4, confidence: 0.85, reason: "Lower rates boost AI capex" })
				}
			}
			return out
		}
	}
	const evalStart = Date.now()
	const res = await engine.backfillUnevaluatedArticles(["NVDA"], { lookbackMs: 3 * 86400000 })
	const evalEnd = Date.now()
	assert.equal(res.evaluated, 1)
	const nvdaLogs = db.logs.list({ topicId: "NVDA", ownerId: "", event: "analyzed", includeArticle: true })
	assert.equal(nvdaLogs.length, 1)
	assert.ok(nvdaLogs[0].created_at >= evalStart && nvdaLogs[0].created_at <= evalEnd, "logs.created_at must reflect server commit wall-clock time")
	assert.equal(nvdaLogs[0].article.published_at, pastTime, "article.published_at must preserve story publication timestamp")
	assert.ok(nvdaLogs[0].article.ingested_at >= pastTime && nvdaLogs[0].article.ingested_at <= nvdaLogs[0].created_at, "article.ingested_at must be exposed and precede commit time")
	assert.equal(db.topicState.get("NVDA", "", { raw: true }).updated_at, pastTime, "topic_state.updated_at must still anchor decay to story publication time")
	const fedLogs = db.logs.list({ topicId: "monetary_policy", ownerId: "", event: "analyzed", includeArticle: true })
	assert.equal(fedLogs.length, 1)
	assert.ok(fedLogs[0].created_at >= evalStart && fedLogs[0].created_at <= evalEnd)
	assert.equal(fedLogs[0].article.published_at, pastTime)
	engine.stop()
})

test("Engine.backfillTopic preserves existing matched logs when unanalyzed is empty or capped by maxArticles", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})
	const now = Date.now()
	// Insert 3 already-matched articles in the last 24h
	for (let i = 1; i <= 3; i++) {
		const pubAt = now - (4 - i) * 3600000
		db.articles.insert({
			id: `art_matched_${i}`,
			title: `Albertsons Matched ${i}`,
			content: `Matched content ${i}`,
			source: "Yahoo Finance RSS",
			source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
			source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
			published_at: pubAt
		})
		db.logs.insert({
			event: "analyzed",
			article_id: `art_matched_${i}`,
			topic_id: "ACI",
			owner_id: "",
			old_score: (i - 1) * 0.1,
			new_score: i * 0.1,
			score_delta: 0.1,
			reason: `Matched ${i}`,
			created_at: pubAt
		})
	}
	db.topicState.upsert({
		topic_id: "ACI",
		owner_id: "",
		score: 0.3,
		confidence: 0.9,
		thesis: "Existing thesis",
		last_routed_seq: 3
	})
	const engine = new Engine({ db })
	let evalCalls = 0
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article) {
			evalCalls++
			d.logs.insert({
				event: "analyzed",
				article_id: article.id,
				topic_id: "ACI",
				owner_id: "",
				old_score: 0,
				new_score: 0.1,
				score_delta: 0.1,
				reason: "Replayed",
				created_at: article.published_at
			})
			return [{
				topicId: "ACI",
				ownerId: "",
				qualifiedId: "ACI",
				state: { topic_id: "ACI", owner_id: "", score: 0.1, confidence: 0.9, thesis: "Replayed" },
				analyzed: { score: 0.1, reason: "Replayed" },
				isShift: false,
				score_delta: 0.1,
				match: true
			}]
		}
	}
	// Case 1: unanalyzed is empty -> no logs deleted, no redundant LLM evaluations
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d", maxArticles: 2 })
	assert.equal(evalCalls, 0)
	assert.equal(db.logs.list({ topicId: "ACI", event: "analyzed" }).length, 3)

	// Case 2: 1 unanalyzed article older than the 3 matched articles, with maxArticles: 1
	// Unanalyzed is capped at 1, and all 3 subsequent matched articles must be replayed so none are wiped out by deleteSince
	db.articles.insert({
		id: "art_unanalyzed_old",
		title: "Albertsons Unanalyzed Older",
		content: "Older unanalyzed event",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 5 * 3600000
	})
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d", maxArticles: 1 })
	assert.equal(evalCalls, 4, "Should evaluate the 1 unanalyzed article plus replay all 3 subsequent matched articles")
	assert.equal(db.logs.list({ topicId: "ACI", event: "analyzed" }).length, 4, "All 4 matched articles must be present in logs after backfill")

	// Case 3: When an article fails during rewind backfill, last_routed_seq is rewound before the failed article's seq
	db.topicState.setLastRoutedSeq("ACI", "", 500)
	db.articles.insert({
		id: "art_unanalyzed_older_2",
		title: "Albertsons Unanalyzed Older 2",
		content: "Older unanalyzed event 2",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 6 * 3600000
	})
	engine.scorer.evaluateArticleAcrossTopics = async function(d, article) {
		if (article.id === "art_matched_2") {
			throw new Error("Simulated LLM timeout during replay")
		}
		d.logs.insert({
			event: "analyzed",
			article_id: article.id,
			topic_id: "ACI",
			owner_id: "",
			old_score: 0,
			new_score: 0.1,
			score_delta: 0.1,
			reason: "Replayed",
			created_at: article.published_at
		})
		return [{
			topicId: "ACI",
			ownerId: "",
			qualifiedId: "ACI",
			state: { topic_id: "ACI", owner_id: "", score: 0.1, confidence: 0.9, thesis: "Replayed" },
			analyzed: { score: 0.1, reason: "Replayed" },
			isShift: false,
			score_delta: 0.1,
			match: true
		}]
	}
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d", maxArticles: 1 })
	const failedArtRow = db.articles.get("art_matched_2")
	const aciStateAfterFail = db.topicState.get("ACI", "")
	assert.ok(aciStateAfterFail.last_routed_seq < failedArtRow.seq, "last_routed_seq must be rewound below the failed article seq rather than staying at 500")
	engine.stop()
	db.close()
})

test("backfillTopic and backfillUnevaluatedArticles suppress notification events by default and emit when notify: true", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	const user = db.users.findOrCreateByEmail("admin@example.com")
	db.users.grantCapability(user.id, "admin")
	db.users.grantCapability(user.id, "paid")
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] },
		synthesize: "Synthesize ACI narrative."
	})
	db.topics.upsert({
		id: "RETAIL_COMP",
		owner_id: "",
		name: "Retail Composite",
		dependencies: { ACI: 1.0 },
		synthesize: "Synthesize Retail Composite."
	})
	db.watchlists.create({
		user_id: user.id,
		name: "Retail Alerts",
		topics: ["ACI", "RETAIL_COMP"],
		triggers: { min_delta: 0.01, min_confidence: 0.0 },
		destinations: { emails: ["alerts@example.com"], webhooks: [] },
		delivery: { cadence: "realtime", debounce_ms: 5 }
	})
	const sentEmails = []
	const engine = new Engine({
		db,
		topics: ["ACI", "RETAIL_COMP"],
		engineConfig: { lazy_synthesis: false, synthesis_delta_threshold: 0.01, shift_threshold: 0.01, composite_shift_threshold: 0.01 },
		synthesizer: {
			synthesizeLeaf: async function() {
				return { thesis: "Synthesized leaf thesis", top_drivers: ["Driver 1"], confidence: 0.9 }
			},
			synthesizeComposite: async function() {
				return { thesis: "Synthesized composite thesis", top_drivers: ["Comp Driver 1"], confidence: 0.9 }
			}
		}
	})
	const notifier = createNotifier({
		db,
		debounceMs: 5,
		sendMail: async function(mail) {
			sentEmails.push(mail)
		}
	})
	notifier.attachToEngine(engine)
	const emittedEvents = []
	engine.addEventListener("analyzed", function(e) {
		emittedEvents.push({ type: "analyzed", detail: e.detail })
	})
	engine.addEventListener("synthesized", function(e) {
		emittedEvents.push({ type: "synthesized", detail: e.detail })
	})
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			const out = []
			for (const t of candidateTopics) {
				const prev = d.topicState.get(t.id, t.owner_id || "", { raw: true })
				const oldScore = prev ? prev.score : 0
				const newScore = Number((oldScore + 0.25).toFixed(2))
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: oldScore,
					new_score: newScore,
					score_delta: 0.25,
					confidence: 0.9,
					reason: `Scored ${article.id}`,
					created_at: article.published_at || Date.now()
				})
				const stateObj = {
					topic_id: t.id,
					owner_id: t.owner_id || "",
					score: newScore,
					confidence: 0.9,
					score_at_last_synthesis: oldScore,
					thesis: "Initial thesis"
				}
				d.topicState.upsert(stateObj)
				out.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: t.id,
					state: stateObj,
					analyzed: { old_score: oldScore, new_score: newScore, score_delta: 0.25, confidence: 0.9, reason: `Scored ${article.id}` },
					isShift: true,
					score_delta: 0.25,
					match: true
				})
			}
			return out
		}
	}
	const now = Date.now()
	db.articles.insert({
		id: "art_silent_1",
		title: "Albertsons Silent Backfill Article",
		content: "Silent backfill test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 3600000
	})
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d" })
	await new Promise(function(r) { setTimeout(r, 25) })
	assert.equal(emittedEvents.length, 0, "backfillTopic must not emit analyzed/synthesized events by default")
	assert.equal(sentEmails.length, 0, "backfillTopic must not trigger watchlist notifications by default")
	db.articles.insert({
		id: "art_silent_2",
		title: "Albertsons Silent Evaluate Article",
		content: "Silent evaluate test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 1800000
	})
	await engine.backfillUnevaluatedArticles(["ACI"], { lookbackMs: 3 * 86400000 })
	await new Promise(function(r) { setTimeout(r, 25) })
	assert.equal(emittedEvents.length, 0, "backfillUnevaluatedArticles must not emit events by default")
	assert.equal(sentEmails.length, 0, "backfillUnevaluatedArticles must not trigger notifications by default")
	db.articles.insert({
		id: "art_notify_1",
		title: "Albertsons Notify Backfill Article",
		content: "Notify backfill test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 900000
	})
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d", notify: true })
	await new Promise(function(r) { setTimeout(r, 25) })
	assert.ok(emittedEvents.some(function(e) { return e.type === "analyzed" }), "backfillTopic with notify: true must emit analyzed events")
	assert.ok(emittedEvents.some(function(e) { return e.type === "synthesized" }), "backfillTopic with notify: true must emit synthesized events")
	assert.ok(sentEmails.length > 0, "backfillTopic with notify: true must trigger watchlist email notifications")
	emittedEvents.length = 0
	sentEmails.length = 0
	db.articles.insert({
		id: "art_notify_2",
		title: "Albertsons Notify Unevaluated Article",
		content: "Notify unevaluated test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 600000
	})
	await engine.backfillUnevaluatedArticles(["ACI"], { lookbackMs: 3 * 86400000, notify: true })
	await new Promise(function(r) { setTimeout(r, 25) })
	assert.ok(emittedEvents.some(function(e) { return e.type === "analyzed" }), "backfillUnevaluatedArticles with notify: true must emit analyzed events")
	assert.ok(emittedEvents.some(function(e) { return e.type === "synthesized" }), "backfillUnevaluatedArticles with notify: true must emit synthesized events")
	assert.ok(sentEmails.length > 0, "backfillUnevaluatedArticles with notify: true must trigger watchlist notifications")
	emittedEvents.length = 0
	sentEmails.length = 0
	db.articles.insert({
		id: "art_notify_api",
		title: "Albertsons API Backfill Notify Article",
		content: "API backfill notify test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 300000
	})
	await topicsApi.backfill({
		db,
		engine,
		actor: db.users.get(user.id),
		topic: "ACI",
		duration: "3d",
		fetch_feeds: false,
		notify: true
	})
	await new Promise(function(r) { setTimeout(r, 25) })
	assert.ok(emittedEvents.some(function(e) { return e.type === "analyzed" }), "topics.backfill API with notify: true must emit analyzed events")
	assert.ok(sentEmails.length > 0, "topics.backfill API with notify: true must trigger watchlist notifications")
	notifier.clear()
	engine.stop()
	db.close()
})

test("backfillTopic with notify: true notifies only newly matched missed articles and never re-evaluates unscored prior matches", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	const user = db.users.findOrCreateByEmail("art@example.com")
	db.users.grantCapability(user.id, "paid")
	db.topics.upsert({
		id: "ART_SHOWS",
		owner_id: user.id,
		name: "Art Shows",
		sources: ["https://hyperallergic.com/feed/"],
		match: "Match gallery shows.",
		extract: { venue: "string" }
	})
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})
	const qArt = `${user.id}/ART_SHOWS`
	const evaluatedPairs = []
	const emittedArticleIds = []
	const engine = new Engine({ db, topics: [qArt, "ACI"] })
	engine.addEventListener("analyzed", function(e) {
		emittedArticleIds.push(`${e.detail.topic}:${e.detail.article?.id}`)
	})
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			const out = []
			for (const t of candidateTopics) {
				const qId = t.owner_id ? `${t.owner_id}/${t.id}` : t.id
				evaluatedPairs.push(`${qId}:${article.id}`)
				const scored = Boolean(t.score || t.extends === "equity")
				const prev = d.topicState.get(t.id, t.owner_id || "", { raw: true })
				const oldScore = scored ? (prev ? prev.score : 0) : null
				const newScore = scored ? Number((oldScore + 0.2).toFixed(2)) : null
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: oldScore,
					new_score: newScore,
					score_delta: scored ? 0.2 : null,
					confidence: 0.9,
					reason: `Matched ${article.id}`,
					entities: scored ? null : { venue: "Chelsea" },
					created_at: Date.now()
				})
				let stateObj = null
				if (scored) {
					stateObj = { topic_id: t.id, owner_id: t.owner_id || "", score: newScore, confidence: 0.9, updated_at: article.published_at }
					d.topicState.upsert(stateObj)
				}
				out.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: qId,
					state: stateObj,
					analyzed: { old_score: oldScore, new_score: newScore, score_delta: scored ? 0.2 : null, confidence: 0.9, reason: `Matched ${article.id}`, entities: scored ? null : { venue: "Chelsea" } },
					isShift: scored,
					score_delta: scored ? 0.2 : null,
					match: true
				})
			}
			return out
		}
	}
	const now = Date.now()
	db.articles.insert({
		id: "art_missed_older",
		title: "This Week in Chelsea Galleries",
		content: "Five painting shows open Thursday.",
		source: "RSS (Hyperallergic)",
		source_template: "https://hyperallergic.com/feed/",
		source_instance: "https://hyperallergic.com/feed/",
		published_at: now - 7200000
	})
	db.articles.insert({
		id: "art_already_matched",
		title: "Tribeca Solo Show Opens",
		content: "Solo exhibition in Tribeca.",
		source: "RSS (Hyperallergic)",
		source_template: "https://hyperallergic.com/feed/",
		source_instance: "https://hyperallergic.com/feed/",
		published_at: now - 3600000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_already_matched",
		topic_id: "ART_SHOWS",
		owner_id: user.id,
		confidence: 0.95,
		reason: "Already matched earlier",
		entities: { venue: "Tribeca" },
		created_at: now - 3500000
	})
	db.topicState.setLastRoutedSeq("ART_SHOWS", user.id, 999)
	await engine.backfillTopic(qArt, { fetchFeeds: false, duration: "1d", notify: true })
	assert.deepEqual(evaluatedPairs, [`${qArt}:art_missed_older`], "Unscored topic backfill must only evaluate missed unanalyzed articles without deleting/re-evaluating prior matches")
	assert.deepEqual(emittedArticleIds, [`${qArt}:art_missed_older`], "Unscored topic backfill with notify: true must only emit notifications for newly matched articles")
	evaluatedPairs.length = 0
	emittedArticleIds.length = 0
	db.articles.insert({
		id: "aci_missed_older",
		title: "ACI Earlier Filing",
		content: "Earlier filing.",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 7200000
	})
	db.articles.insert({
		id: "aci_already_matched",
		title: "ACI Later Earnings",
		content: "Later earnings.",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 3600000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "aci_already_matched",
		topic_id: "ACI",
		owner_id: "",
		old_score: 0,
		new_score: 0.2,
		score_delta: 0.2,
		confidence: 0.9,
		reason: "Already matched ACI",
		created_at: now - 3500000
	})
	db.topicState.upsert({ topic_id: "ACI", owner_id: "", score: 0.2, confidence: 0.9, last_routed_seq: 999, updated_at: now - 3600000 })
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "1d", notify: true })
	assert.deepEqual(evaluatedPairs, ["ACI:aci_missed_older", "ACI:aci_already_matched"], "Scored topic backfill must still replay newer matched articles chronologically for score math")
	assert.deepEqual(emittedArticleIds, ["ACI:aci_missed_older"], "Scored topic backfill with notify: true must suppress duplicate analyzed notifications for previously matched articles")
	engine.stop()
	db.close()
})

test("notifier.flush() immediately dispatches pending debounced watchlist notifications without waiting for debounce_ms", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	const user = db.users.findOrCreateByEmail("flush-admin@example.com")
	db.users.grantCapability(user.id, "admin")
	db.users.grantCapability(user.id, "paid")
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})
	db.watchlists.create({
		user_id: user.id,
		name: "Long Debounce Alerts",
		topics: ["ACI"],
		triggers: { min_delta: 0.01, min_confidence: 0.0 },
		destinations: { emails: ["flush@example.com"], webhooks: [] },
		delivery: { cadence: "realtime", debounce_ms: 60000 }
	})
	const sentEmails = []
	const engine = new Engine({ db, topics: ["ACI"] })
	const notifier = createNotifier({
		db,
		debounceMs: 60000,
		sendMail: async function(mail) {
			sentEmails.push(mail)
		}
	})
	notifier.attachToEngine(engine)
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			const out = []
			for (const t of candidateTopics) {
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: 0,
					new_score: 0.5,
					score_delta: 0.5,
					confidence: 0.9,
					reason: `Scored ${article.id}`,
					created_at: article.published_at || Date.now()
				})
				const stateObj = { topic_id: t.id, owner_id: t.owner_id || "", score: 0.5, confidence: 0.9, thesis: "Thesis" }
				d.topicState.upsert(stateObj)
				out.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: t.id,
					state: stateObj,
					analyzed: { old_score: 0, new_score: 0.5, score_delta: 0.5, confidence: 0.9, reason: `Scored ${article.id}` },
					isShift: true,
					score_delta: 0.5,
					match: true
				})
			}
			return out
		}
	}
	db.articles.insert({
		id: "art_flush_1",
		title: "Albertsons Immediate Flush Test",
		content: "Immediate flush test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: Date.now() - 1000
	})
	await engine.backfillUnevaluatedArticles(["ACI"], { lookbackMs: 3 * 86400000, notify: true })
	assert.equal(sentEmails.length, 0, "Email should still be buffered in debouncer before flush()")
	await notifier.flush()
	assert.equal(sentEmails.length, 1, "notifier.flush() must immediately dispatch buffered email notifications")
	assert.equal(sentEmails[0].to, "flush@example.com")
	engine.stop()
	db.close()
})

test("backfillTopic advances last_routed_seq past capped older articles with higher rowid and preserves higher watermarks so poll cycles never trickle-evaluate skipped history", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.topics.upsert({
		id: "energy",
		owner_id: "",
		name: "Global Energy Markets",
		extends: "theme",
		sources: ["https://feeds.example.com/energy.xml"]
	})
	const now = Date.now()
	// Simulate RSS feed ingestion where newest articles by published_at are inserted FIRST (lower rowid/seq = 1, 2)
	// and older articles in the 3-day window are inserted LAST (higher rowid/seq = 3, 4, 5).
	db.articles.insert({
		id: "art_newest_1",
		title: "Crude oil inventories drop 5M barrels today",
		content: "EIA reports sharp draw today",
		source: "RSS",
		source_template: "https://feeds.example.com/energy.xml",
		source_instance: "https://feeds.example.com/energy.xml",
		published_at: now - 1 * 3600000
	})
	db.articles.insert({
		id: "art_newest_2",
		title: "OPEC+ extends voluntary production cuts",
		content: "Cartel maintains output ceiling",
		source: "RSS",
		source_template: "https://feeds.example.com/energy.xml",
		source_instance: "https://feeds.example.com/energy.xml",
		published_at: now - 2 * 3600000
	})
	for (let i = 1; i <= 3; i++) {
		db.articles.insert({
			id: `art_older_skipped_${i}`,
			title: `Older Energy Commentary ${i}`,
			content: `Historical commentary from 2 days ago ${i}`,
			source: "RSS",
			source_template: "https://feeds.example.com/energy.xml",
			source_instance: "https://feeds.example.com/energy.xml",
			published_at: now - (48 + i) * 3600000
		})
	}
	const evaluatedIds = []
	const engine = new Engine({ db })
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			evaluatedIds.push(article.id)
			const out = []
			for (const t of candidateTopics) {
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: 0,
					new_score: 0.2,
					score_delta: 0.2,
					confidence: 0.9,
					reason: `Scored ${article.id}`,
					created_at: article.published_at
				})
				const stateObj = { topic_id: t.id, owner_id: t.owner_id || "", score: 0.2, confidence: 0.9, thesis: "Thesis" }
				d.topicState.upsert(stateObj)
				out.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: t.id,
					state: stateObj,
					analyzed: { old_score: 0, new_score: 0.2, score_delta: 0.2, confidence: 0.9, reason: `Scored ${article.id}` },
					isShift: true,
					score_delta: 0.2,
					match: true
				})
			}
			return out
		}
	}
	// 1. Run backfillTopic with maxArticles: 2 -> selects only the 2 newest articles (seq 1 and seq 2)
	await engine.backfillTopic("energy", { fetchFeeds: false, duration: "3d", maxArticles: 2 })
	assert.deepEqual(evaluatedIds, ["art_newest_2", "art_newest_1"], "backfillTopic must only evaluate the 2 newest articles")
	const stateAfterBackfill = db.topicState.get("energy", "", { raw: true })
	assert.equal(stateAfterBackfill.last_routed_seq, 5, "last_routed_seq must advance to maxSeqAtBackfill (5) even though capped older articles had higher seqs 3..5")
	// 2. Subsequent poll cycle calling backfillUnevaluatedArticles must NOT trickle-evaluate the capped older articles (seq 3..5)!
	evaluatedIds.length = 0
	const pollRes = await engine.backfillUnevaluatedArticles(["energy"], { lookbackMs: 7 * 86400000 })
	assert.equal(pollRes.evaluated, 0, "Subsequent poll cycle must not trickle-evaluate older articles that were capped out by backfillTopic")
	assert.equal(evaluatedIds.length, 0)
	// 3. Even if topic_state had a higher pre-existing last_routed_seq (e.g. 900 from later non-matching articles),
	// a successful backfillTopic replay must NEVER rewind last_routed_seq below 900.
	db.topicState.setLastRoutedSeq("energy", "", 900)
	db.articles.insert({
		id: "art_mid_window_new",
		title: "Mid-window discovered article",
		content: "Discovered catalyst",
		source: "RSS",
		source_template: "https://feeds.example.com/energy.xml",
		source_instance: "https://feeds.example.com/energy.xml",
		published_at: now - 3 * 3600000
	})
	await engine.backfillTopic("energy", { fetchFeeds: false, duration: "3d", maxArticles: 1 })
	const stateAfterReplay = db.topicState.get("energy", "", { raw: true })
	assert.equal(stateAfterReplay.last_routed_seq, 900, "Successful backfillTopic must never rewind a higher pre-existing last_routed_seq")
	// 4. If the very first candidate article (seq = 1) fails during evaluation, last_routed_seq is rewound to 0
	db.topics.upsert({
		id: "first_fail_topic",
		owner_id: "",
		name: "First Fail Topic",
		extends: "theme",
		sources: ["https://feeds.example.com/energy.xml"]
	})
	db.topicState.setLastRoutedSeq("first_fail_topic", "", 50)
	engine.scorer.evaluateArticleAcrossTopics = async function() {
		throw new Error("Immediate LLM failure on first article")
	}
	await engine.backfillTopic("first_fail_topic", { fetchFeeds: false, duration: "3d", maxArticles: 1 })
	const stateAfterFirstFail = db.topicState.get("first_fail_topic", "", { raw: true })
	assert.equal(stateAfterFirstFail.last_routed_seq, 0, "When seq 1 fails and no prior article succeeded, last_routed_seq must rewind to 0")
	engine.stop()
	db.close()
})

test("backfillTopic skips force-fetching and re-evaluating warm active subscribed themes while preserving Stage-2 cross-pollination and cold-theme backfill", async function() {
	const db = createDb(":memory:")
	const user = db.users.findOrCreateByEmail("curator@example.com", { capabilities: ["paid"] })
	db.topics.upsert({
		id: "WARM_THEME",
		owner_id: "",
		name: "Warm Active Theme",
		is_public: 1,
		sources: ["https://feeds.example.com/warm-theme.xml"],
		score: "Score warm theme."
	})
	db.topics.upsert({
		id: "COLD_THEME",
		owner_id: "",
		name: "Cold Idle Theme",
		is_public: 1,
		sources: ["https://feeds.example.com/cold-theme.xml"],
		score: "Score cold theme."
	})
	db.topics.upsert({
		id: "GALLERY_RADAR",
		owner_id: user.id,
		name: "Gallery Radar",
		is_public: 0,
		sources: ["https://feeds.example.com/gallery-direct.xml"],
		themes: ["WARM_THEME", "COLD_THEME"],
		score: "Score gallery radar."
	})
	const now = Date.now()
	db.watchlists.create({ user_id: user.id, name: "Active Theme Watch", topics: ["WARM_THEME"], is_active: true })
	db.articles.insert({
		id: "art_warm_matched",
		title: "Biennale Announces Major Pavilion Expansion",
		content: "Curators unveiled twelve new commissions.",
		source: "RSS",
		source_template: "https://feeds.example.com/warm-theme.xml",
		source_instance: "https://feeds.example.com/warm-theme.xml",
		published_at: now - 3600000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_warm_matched",
		topic_id: "WARM_THEME",
		owner_id: "",
		old_score: 0,
		new_score: 0.4,
		score_delta: 0.4,
		confidence: 0.9,
		created_at: now - 3500000
	})
	db.topicState.upsert({ topic_id: "WARM_THEME", owner_id: "", score: 0.4, confidence: 0.9, last_routed_seq: 10, updated_at: now - 3600000 })
	const fetchedUrls = []
	const mockSource = {
		name: "MockSource",
		sourceId: "RSS",
		allowDomainMatch: true,
		matchesUrl: RssSource.matchesUrl,
		fetchArticles: async function({ specs }) {
			fetchedUrls.push(specs.map(function(s) { return s.url }))
			if (specs.some(function(s) { return s.url.includes("cold-theme.xml") })) {
				return [{
					id: "art_cold_fetched",
					title: "Museum Acquires Landmark Sculpture Collection",
					content: "Acquisition adds 40 works.",
					source: "RSS",
					source_template: "https://feeds.example.com/cold-theme.xml",
					source_instance: "https://feeds.example.com/cold-theme.xml",
					published_at: now - 1800000
				}]
			}
			return []
		}
	}
	const evaluatedPairs = []
	const engine = new Engine({ db, sources: [mockSource], synthesizer: { synthesizeLeaf: async function() { return null }, synthesizeComposite: async function() { return null } } })
	engine.scorer.provider = {
		name: "MockJev",
		evaluateArticleMultiTopic: async function(art, list) {
			const out = new Map()
			for (const item of list) {
				evaluatedPairs.push(`${item.qualifiedTopic}:${art.id}`)
				out.set(item.qualifiedTopic, { match: true, score_delta: 0.25, confidence: 0.85, metadata_json: { jev: { noul: 0.8 } } })
			}
			return out
		}
	}
	const qGallery = `${user.id}/GALLERY_RADAR`
	const bfRes = await engine.backfillTopic(qGallery, { fetchFeeds: true, duration: "24h" })
	assert.deepEqual(fetchedUrls[0].sort(), ["https://feeds.example.com/cold-theme.xml", "https://feeds.example.com/gallery-direct.xml"].sort(), "backfillTopic must skip force-fetching warm active WARM_THEME while still fetching COLD_THEME and target leaf")
	assert.equal(evaluatedPairs.some(function(p) { return p.startsWith("WARM_THEME:") }), false, "backfillTopic must not rewind or re-evaluate warm active subscribed theme")
	assert.ok(evaluatedPairs.includes(`${qGallery}:art_warm_matched`), "backfillTopic must still Stage-2 cross-pollinate existing matches from skipped warm theme")
	assert.ok(evaluatedPairs.includes("COLD_THEME:art_cold_fetched") && evaluatedPairs.includes(`${qGallery}:art_cold_fetched`), "backfillTopic must fetch and cross-pollinate cold subscribed theme")
	assert.ok(bfRes.state.score > 0)
	fetchedUrls.length = 0
	await engine.backfillTopic("WARM_THEME", { fetchFeeds: true, duration: "24h" })
	assert.deepEqual(fetchedUrls[0], ["https://feeds.example.com/warm-theme.xml"], "Direct backfillTopic on WARM_THEME itself must still fetch and backfill WARM_THEME")
	engine.stop()
	db.close()
})

test("reloadWatchlists batches newly activated cold leaves over 24h once (notify: false) without routeArticles clobbering on busy multi-topic servers", async function() {
	const db = createDb(":memory:")
	const user = db.users.findOrCreateByEmail("reader@example.com", { capabilities: ["paid"] })
	const liveFeedUrl = "https://civic.example.org/live-civic.xml"
	const coldFeedA = "https://architecture.example.net/daily.xml"
	const coldFeedB = "https://transit.example.com/policy.xml"
	db.topics.upsert({
		id: "LIVE_CIVIC",
		owner_id: "",
		name: "Live Civic Feed",
		is_public: 1,
		sources: [{ url: liveFeedUrl, max_interval_ms: 120000 }],
		score: "Score civic developments."
	})
	db.topics.upsert({
		id: "URBAN_DESIGN",
		owner_id: user.id,
		name: "Urban Design",
		is_public: 0,
		sources: [{ url: coldFeedA, max_interval_ms: 120000 }],
		score: "Score urban design developments."
	})
	db.topics.upsert({
		id: "TRANSIT_POLICY",
		owner_id: user.id,
		name: "Transit Policy",
		is_public: 0,
		sources: [{ url: coldFeedB, max_interval_ms: 120000 }],
		score: "Score transit policy developments."
	})
	const qDesign = `${user.id}/URBAN_DESIGN`
	const qTransit = `${user.id}/TRANSIT_POLICY`
	db.topics.upsert({
		id: "CITY_INDEX",
		owner_id: user.id,
		name: "City Composite Index",
		is_public: 0,
		dependencies: { [qDesign]: 0.5, [qTransit]: 0.5 }
	})
	const qIndex = `${user.id}/CITY_INDEX`
	const now = Date.now()
	db.topicState.upsert({ topic_id: "LIVE_CIVIC", owner_id: "", score: 0.1, confidence: 0.8, last_routed_seq: 1, updated_at: now - 600000 })
	db.watchlists.create({ user_id: user.id, name: "Existing Live Watch", topics: ["LIVE_CIVIC"], is_active: true })
	const oneMinAgoIso = new Date(now - 60000).toUTCString()
	const eightHoursAgoIso = new Date(now - 8 * 3600000).toUTCString()
	const thirtySixHoursAgoIso = new Date(now - 36 * 3600000).toUTCString()
	const originalFetch = globalThis.fetch
	let coldFetchCount = 0
	globalThis.fetch = async function(url) {
		const u = String(url)
		if (u === liveFeedUrl) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				text: async function() {
					return `<rss version="2.0"><channel><title>Live Civic</title>
						<item><title>Fresh Municipal Budget Vote Minutes Ago</title><link>https://example.com/civic-1m</link><description>Fresh civic item</description><pubDate>${oneMinAgoIso}</pubDate></item>
					</channel></rss>`
				}
			}
		}
		coldFetchCount++
		const slug = u === coldFeedA ? "design" : "transit"
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() {
				return `<rss version="2.0"><channel><title>${slug}</title>
					<item><title>City Council Approves Waterfront ${slug} Corridor</title><link>https://example.com/${slug}-8h</link><description>Eight-hour-old ${slug} approval</description><pubDate>${eightHoursAgoIso}</pubDate></item>
					<item><title>Older Hearing Recap ${slug} Two Days Ago</title><link>https://example.com/${slug}-36h</link><description>Thirty-six-hour-old ${slug} item</description><pubDate>${thirtySixHoursAgoIso}</pubDate></item>
				</channel></rss>`
			}
		}
	}
	try {
		const { RssSource } = await import("../sources/rss.js")
		const coldAnalyzedEvents = []
		const engine = new Engine({
			db,
			sources: [new RssSource()],
			synthesizer: { synthesizeLeaf: async function() { return null }, synthesizeComposite: async function() { return null } }
		})
		engine.addEventListener("analyzed", function(e) {
			if (e.detail.topic !== "LIVE_CIVIC") coldAnalyzedEvents.push(e.detail)
		})
		engine.scorer.provider = {
			name: "MockJev",
			evaluateArticleMultiTopic: async function(art, list) {
				const out = new Map()
				for (const item of list) {
					out.set(item.qualifiedTopic, { match: true, score_delta: 0.35, confidence: 0.9 })
				}
				return out
			}
		}
		engine.running = true
		const pollPromise = engine.runPollCycle()
		const wl = db.watchlists.create({ user_id: user.id, name: "Design + Composite Radar", topics: [qDesign, qIndex], is_active: true })
		await engine.reloadWatchlists()
		await pollPromise
		await engine._enqueuePipeline(function() {})
		const designState = db.topicState.get("URBAN_DESIGN", user.id)
		const transitState = db.topicState.get("TRANSIT_POLICY", user.id)
		const indexState = db.topicState.get("CITY_INDEX", user.id)
		assert.ok(designState && designState.score > 0, "Cold leaf listed before its composite must still warm over 24h despite concurrent live routeArticles()")
		assert.ok(transitState && transitState.score > 0, "Remaining cold constituent leaf of newly watched composite must also warm over 24h")
		assert.ok(indexState && indexState.score > 0, "Newly watched composite must automatically roll up from warmed constituent leaves")
		const designLogs = db.logs.list({ topicId: "URBAN_DESIGN", ownerId: user.id, event: "analyzed", includeArticle: true })
		assert.equal(designLogs.length, 1, "24h auto-warm must ingest 8h-old item and exclude 36h-old item")
		assert.equal(coldAnalyzedEvents.length, 0, "Initial 24h auto-warm and composite rollup must run silently with notify: false")
		const fetchesAfterWarm = coldFetchCount
		db.watchlists.update(wl.id, { is_active: false })
		await engine.reloadWatchlists()
		db.watchlists.update(wl.id, { is_active: true })
		await engine.reloadWatchlists()
		await engine._enqueuePipeline(function() {})
		assert.equal(coldFetchCount, fetchesAfterWarm, "Re-enabling watchlist on already-warmed leaves must not re-trigger backfill")
		engine.stop()
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("Engine: failed theme holds back only its subscribers, caught-up topics skip incomplete query, and poll respects max_backfill_articles", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({ id: "WATER_THEME", owner_id: "", name: "Water Policy", extends: "theme", match: "Match water policy", score: "Score water policy" })
	db.topics.upsert({ id: "CITY_INFRA", owner_id: "", name: "City Infra", themes: ["WATER_THEME"], match: "Match infra", score: "Score infra" })
	db.topics.upsert({ id: "MUSEUM_ARTS", owner_id: "", name: "Museum Arts", sources: ["rss://example.com/arts"], match: "Match arts", score: "Score arts" })
	const art = db.articles.insert({
		id: "art_water_1",
		title: "Regional water council approves pipeline upgrades",
		content: "Council voted on municipal reservoir standards.",
		published_at: now - 1000
	})
	const insertedArt = { ...art, seq: 1 }
	let failTheme = true
	const engine = new Engine({
		db,
		sources: [],
		topics: ["WATER_THEME", "CITY_INFRA", "MUSEUM_ARTS"],
		backfillRetryCooldownMs: 0,
		synthesizer: { synthesizeLeaf: async function() { return null }, synthesizeComposite: async function() { return null } }
	})
	engine.scorer.provider = {
		name: "MockJev",
		evaluateArticleMultiTopic: async function(article, list) {
			const out = new Map()
			for (const item of list) {
				if (item.qualifiedTopic === "WATER_THEME" && failTheme) {
					throw new Error("Simulated transient theme error")
				}
				out.set(item.qualifiedTopic, { match: true, score_delta: 0.25, confidence: 0.9 })
			}
			return out
		}
	}
	await engine.routeArticles([insertedArt])
	const themeStateAfterFail = db.topicState.get("WATER_THEME", "", { raw: true })
	const subStateAfterFail = db.topicState.get("CITY_INFRA", "", { raw: true })
	const unrelatedStateAfterFail = db.topicState.get("MUSEUM_ARTS", "", { raw: true })
	assert.equal(Number(themeStateAfterFail?.last_routed_seq || 0), 0, "Failed theme must hold back last_routed_seq")
	assert.equal(Number(subStateAfterFail?.last_routed_seq || 0), 0, "Subscriber of failed theme must hold back last_routed_seq")
	assert.equal(Number(unrelatedStateAfterFail?.last_routed_seq || 0), 1, "Unrelated topic must advance last_routed_seq when another theme fails")
	failTheme = false
	await engine.backfillUnevaluatedArticles()
	assert.equal(Number(db.topicState.get("WATER_THEME", "", { raw: true })?.last_routed_seq || 0), 1)
	assert.equal(Number(db.topicState.get("CITY_INFRA", "", { raw: true })?.last_routed_seq || 0), 1)
	assert.equal(Number(db.topicState.get("MUSEUM_ARTS", "", { raw: true })?.last_routed_seq || 0), 1)
	let incompleteQueries = 0
	const origGetIncomplete = db.logs.getIncompleteArticlesForTopic.bind(db.logs)
	db.logs.getIncompleteArticlesForTopic = function(topic, opts) {
		incompleteQueries++
		return origGetIncomplete(topic, opts)
	}
	await engine.backfillUnevaluatedArticles()
	assert.equal(incompleteQueries, 0, "Caught-up topics (last_routed_seq >= maxSeq) must skip getIncompleteArticlesForTopic")
	const art2 = db.articles.insert({
		id: "art_water_2",
		title: "Reservoir expansion enters phase two",
		content: "Municipal engineers confirmed schedule.",
		published_at: now
	})
	let capturedMaxArticles = null
	db.logs.getIncompleteArticlesForTopic = function(topic, opts) {
		capturedMaxArticles = opts?.maxArticles
		return origGetIncomplete(topic, opts)
	}
	engine.running = true
	await engine.runPollCycle()
	assert.equal(capturedMaxArticles, engine.engineConfig.max_backfill_articles, "Scheduled poll backfill must use max_backfill_articles")
	db.logs.getIncompleteArticlesForTopic = origGetIncomplete
	db.topicState.setLastRoutedSeq("WATER_THEME", "", 0)
	db.sqlite.prepare("DELETE FROM logs WHERE article_id = ? AND topic_id = ?").run("art_water_1", "WATER_THEME")
	db.topics.upsert({ id: "LAGGING_SRC", owner_id: "", name: "Lagging Src", sources: ["rss://example.com/lag"], match: "Match lag", score: "Score lag" })
	db.topicState.setLastRoutedSeq("CITY_INFRA", "", 2)
	failTheme = true
	await engine.backfillUnevaluatedArticles(["WATER_THEME", "CITY_INFRA", "LAGGING_SRC"])
	assert.equal(Number(db.topicState.get("CITY_INFRA", "", { raw: true })?.last_routed_seq || 0), 2, "Caught-up subscriber must keep its watermark when another topic backfills a failing theme")
	engine.stop()
	db.close()
})

test("Engine: backfill holds last_routed_seq below cooldown-skipped articles when later articles succeed", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({ id: "URBAN_TRANSIT", owner_id: "", name: "Urban Transit", sources: ["rss://example.com/transit"], match: "Match transit", score: "Score transit" })
	db.articles.insert({ id: "art_cd_1", title: "Line one delayed", content: "Signal fault.", source_instance: "rss://example.com/transit", sources: ["rss://example.com/transit"], published_at: now - 2000 })
	let failFirst = true
	const engine = new Engine({
		db,
		sources: [],
		topics: ["URBAN_TRANSIT"],
		backfillRetryCooldownMs: 60000,
		synthesizer: { synthesizeLeaf: async function() { return null }, synthesizeComposite: async function() { return null } }
	})
	engine.scorer.provider = {
		name: "MockJev",
		evaluateArticleMultiTopic: async function(article) {
			if (article.id === "art_cd_1" && failFirst) throw new Error("Transient fail")
			return new Map([["URBAN_TRANSIT", { match: true, score_delta: 0.2, confidence: 0.8 }]])
		}
	}
	await engine.backfillUnevaluatedArticles(["URBAN_TRANSIT"])
	assert.equal(Number(db.topicState.get("URBAN_TRANSIT", "", { raw: true })?.last_routed_seq || 0), 0)
	db.articles.insert({ id: "art_cd_2", title: "New tram cars arrive", content: "Fleet delivery.", source_instance: "rss://example.com/transit", sources: ["rss://example.com/transit"], published_at: now - 1000 })
	await engine.backfillUnevaluatedArticles(["URBAN_TRANSIT"])
	assert.equal(Number(db.topicState.get("URBAN_TRANSIT", "", { raw: true })?.last_routed_seq || 0), 0, "Watermark must stay below seq 1 while art_cd_1 is in retry cooldown")
	failFirst = false
	engine.failedEvaluations.get("URBAN_TRANSIT:art_cd_1").lastAttemptAt = now - 120000
	await engine.backfillUnevaluatedArticles(["URBAN_TRANSIT"])
	assert.equal(Number(db.topicState.get("URBAN_TRANSIT", "", { raw: true })?.last_routed_seq || 0), 1, "Watermark advances once cooled-down article succeeds")
	assert.equal(db.logs.list({ topicId: "URBAN_TRANSIT", event: "analyzed" }).length, 2, "Both articles must have analyzed logs without permanently skipping cooled-down seq 1")
	engine.stop()
	db.close()
})

