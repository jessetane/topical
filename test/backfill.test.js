import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { fetchAndIngestFromSources } from "../backfill.js"
import { parseDurationMs } from "../util.js"
import { BaseSource } from "../sources/base.js"
import { Engine } from "../index.js"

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

test("fetchAndIngestFromSources skips push-only non-scheduled sources, backfills hybrid ones, and fails loud on broken scheduled sources", async function() {
	class PushOnlySource extends BaseSource {
		static sourceId = "PUSH_ONLY"
		static scheduled = false
		static allowDomainMatch = false
		static matchesUrl(url) { return typeof url === "string" && url.startsWith("push://") }
	}
	class HybridStreamSource extends BaseSource {
		static sourceId = "HYBRID"
		static scheduled = false
		static allowDomainMatch = false
		static matchesUrl(url) { return typeof url === "string" && url.startsWith("hybrid://") }
		async fetchArticles({ specs }) {
			return specs.map(function(spec) {
				return {
					id: "hybrid_hist_1",
					url: "https://events.example.org/item-1",
					title: "Historical stream item",
					content: "Fetched via history API",
					source: this.name,
					source_instance: spec.url,
					published_at: Date.now() - 1000
				}
			}, this)
		}
	}
	class BrokenScheduledSource extends BaseSource {
		static sourceId = "BROKEN_POLL"
		static allowDomainMatch = false
		static matchesUrl() { return false }
	}
	const db = createDb(":memory:")
	const pushSource = new PushOnlySource("PushOnly")
	const hybridSource = new HybridStreamSource("Hybrid")
	const brokenSource = new BrokenScheduledSource("BrokenPoll")
	const errors = []
	const res = await fetchAndIngestFromSources({
		db,
		sources: [pushSource, hybridSource, brokenSource],
		leafTopics: [
			{ id: "LIVE_ONLY", owner_id: "", sources: ["push://events.example.org/feed"] },
			{ id: "HYBRID_TOPIC", owner_id: "", sources: ["hybrid://events.example.org/feed"] }
		],
		lookbackMs: 3600000,
		onSourceError: function(source, err) {
			errors.push({ name: source.name, message: err.message })
		}
	})
	assert.equal(res.totalInserted, 1)
	assert.equal(res.breakdown.PushOnly, undefined, "Push-only non-scheduled source must be skipped cleanly")
	assert.equal(res.breakdown.Hybrid.inserted, 1, "Hybrid non-scheduled source implementing fetchArticles must still backfill")
	assert.equal(db.feeds.get("hybrid://events.example.org/feed"), null, "Hybrid source must not create db.feeds poll rows")
	assert.deepEqual(errors.map(function(e) { return e.name }), ["BrokenPoll"], "Scheduled source missing fetchArticles must still fail loud")
	assert.match(res.breakdown.BrokenPoll.error, /fetchArticles must be implemented/)
	db.close()
})
