import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { createDb } from "../db/index.js"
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
	const dbPath = "tmp/test_manual_backfill.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	db.topics.seedStandardTopics()

	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})

	const mockSource = new MockHistoricalSource()
	const progressLogs = []

	const res = await backfillHistoricalArticles({
		targetTopics: ["ACI"],
		windowStr: "3d",
		db: db,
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

	const art1 = db.sqlite.prepare("SELECT * FROM articles WHERE id = ?").get("mock_art_1")
	assert.ok(art1)
	assert.equal(art1.title, "Albertsons Reports Q2 2026 Earnings")

	// Ensure no routing logs or evaluation logs were generated (pure ingest)
	const evalLogs = db.sqlite.prepare("SELECT * FROM logs WHERE topic_id = ?").all("ACI")
	assert.equal(evalLogs.length, 0, "Backfill ingest should not evaluate articles directly")

	const state = db.topicState.get("ACI", "")
	assert.equal(state, null, "Backfill ingest should not alter topic state")

	// Re-run backfill with same articles to verify duplicate suppression
	const res2 = await backfillHistoricalArticles({
		targetTopics: ["ACI"],
		windowStr: "3d",
		db: db,
		sources: [mockSource]
	})

	assert.equal(res2.totalFetched, 2)
	assert.equal(res2.totalInserted, 0)
	assert.equal(res2.totalDuplicates, 2)

	db.close()
})

test("Engine.backfillUnevaluatedArticles routes and scores unrouted articles when lookbackMs is 0", async function() {
	const dbPath = "tmp/test_eval_unrouted.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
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
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
		published_at: Date.now() - (60 * 24 * 3600000) // 60 days old
	}
	const newArt = {
		id: "art_recent_aci",
		url: "https://example.com/recent-aci",
		title: "Albertsons Recent Update",
		content: "Recent Albertsons news",
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
		published_at: Date.now() - (2 * 3600000) // 2 hours old
	}

	db.articles.insert(oldArt)
	db.articles.insert(newArt)

	const { Engine } = await import("../index.js")
	const engine = new Engine({ dbPath: dbPath })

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
	rmSync(dbPath, { force: true })
})

test("Engine.backfillTopic processes articles in chronological order (oldest to newest)", async function() {
	const dbPath = "tmp/test_chrono_backfill.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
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
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
		title: "Albertsons 3 Days Ago",
		content: "Older event",
		published_at: now - (3 * 86400000 - 1000)
	}
	const artMiddle = {
		id: "art_t_minus_2d",
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
		title: "Albertsons 2 Days Ago",
		content: "Middle event",
		published_at: now - (2 * 86400000)
	}
	const artNewest = {
		id: "art_t_minus_1h",
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
		title: "Albertsons 1 Hour Ago",
		content: "Newest event",
		published_at: now - (3600000)
	}

	db.articles.insert(artNewest)
	db.articles.insert(artOldest)
	db.articles.insert(artMiddle)

	const { Engine } = await import("../index.js")
	const engine = new Engine({ dbPath: dbPath })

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
	rmSync(dbPath, { force: true })
})

test("Engine.backfillTopic preserves historical evaluations older than window and rewinds recent window", async function() {
	const dbPath = "tmp/test_targeted_rewind.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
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
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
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
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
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
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
		published_at: now - (2 * 86400000)
	}
	db.articles.insert(artDiscovered)

	const { Engine } = await import("../index.js")
	const engine = new Engine({ dbPath: dbPath })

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
	const ancientEvals = db.logs.getLogs({ articleId: "art_ancient_30d", topicId: "ACI", ownerId: "", event: "analyzed" })
	assert.ok(Array.isArray(ancientEvals) && ancientEvals.length > 0, "Evaluation from 30 days ago should be preserved")
	assert.equal(ancientEvals[0].new_score, 0.35)

	// Final score started from baseline 0.35 + 0.1 (2d) + 0.2 (1h) = 0.65
	const finalState = db.topicState.get("ACI", "")
	assert.ok(finalState)
	assert.ok(Math.abs(finalState.score - 0.65) < 0.001, `Final score should be 0.65, got ${finalState.score}`)

	engine.stop()
	db.close()
	rmSync(dbPath, { force: true })
})

test("db.logs.getStateAt recovers score, confidence, thesis, and drivers at historical cutoff timestamp", function() {
	const dbPath = "tmp/test_get_state_at.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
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
	const cleanState = db.logs.getStateAt("ACI", "", t0)
	assert.equal(cleanState.score, 0.0)
	assert.equal(cleanState.confidence, 0.0)
	assert.equal(cleanState.thesis, "")
	assert.deepEqual(cleanState.top_drivers, [])
	assert.equal(cleanState.factor_attribution, null)
	// 2. Check state at t0 + 3000 (after first analysis + synthesis, before second)
	const midState = db.logs.getStateAt("ACI", "", t0 + 3000)
	assert.equal(midState.score, -0.5)
	assert.equal(midState.confidence, 0.85)
	assert.equal(midState.score_at_last_synthesis, -0.5)
	assert.equal(midState.thesis, "Early thesis on margin contraction")
	assert.deepEqual(midState.top_drivers, ["Inflationary supply chain", "Labor wage hikes"])
	assert.deepEqual(midState.factor_attribution, { inflation: -0.5 })
	assert.equal(midState.last_article_id, "art_early_1")
	// 3. Check state at t0 + 10000 (after both syntheses)
	const lateState = db.logs.getStateAt("ACI", "", t0 + 10000)
	assert.equal(lateState.score, -0.9)
	assert.equal(lateState.confidence, 0.95)
	assert.equal(lateState.thesis, "Late thesis on severe DOJ intervention")
	assert.deepEqual(lateState.top_drivers, ["DOJ antitrust lawsuit", "Store divestiture blocks"])
	db.close()
	rmSync(dbPath, { force: true })
})

test("Engine.backfillTopic rewinds full thesis, top_drivers, and score before replaying candidate articles", async function() {
	const dbPath = "tmp/test_full_state_rewind.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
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
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=ACI",
		published_at: now - (2 * 86400000)
	}
	db.articles.insert(artDiscovered)
	const { Engine } = await import("../index.js")
	const engine = new Engine({ dbPath: dbPath })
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
	rmSync(dbPath, { force: true })
})

test("Scorer records article published_at in logs.created_at and backfillUnevaluatedArticles expands subscribed theme topics", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.topics.upsert({
		id: "fed_rates",
		owner_id: "",
		name: "Fed Rates",
		extends: "theme",
		sources: ["https://finnhub.io/api/v1/news?category=general"]
	})
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		extends: "equity",
		meta: { tickers: ["NVDA"] },
		themes: ["fed_rates"]
	})
	const pastTime = Date.now() - (2 * 86400000)
	db.articles.insert({
		id: "art_macro_fed_1",
		url: "https://example.com/macro-fed-1",
		title: "Federal Reserve Signals Rate Cut Supporting Tech Valuations",
		content: "Fed Chair Jerome Powell indicated lower interest rates ahead, boosting semiconductor and AI infrastructure investment.",
		source: "finnhub_general",
		source_template: "https://finnhub.io/api/v1/news?category=general",
		source_instance: "https://finnhub.io/api/v1/news?category=general",
		published_at: pastTime
	})
	const { Engine } = await import("../index.js")
	const engine = new Engine({ db: db })
	engine.scorer.provider = {
		name: "MockThemeScorer",
		evaluateArticleMultiTopic: async function(article, topicsContextList) {
			const out = new Map()
			for (const item of topicsContextList) {
				if (item.qualifiedTopic === "fed_rates") {
					out.set("fed_rates", { match: true, confidence: 0.9, reason: "Fed rate cut signal" })
				} else if (item.qualifiedTopic === "NVDA") {
					out.set("NVDA", { match: true, score_delta: 0.4, confidence: 0.85, reason: "Lower rates boost AI capex" })
				}
			}
			return out
		}
	}
	const res = await engine.backfillUnevaluatedArticles(["NVDA"], { lookbackMs: 3 * 86400000 })
	assert.equal(res.evaluated, 1)
	const nvdaLogs = db.logs.getLogs({ topicId: "NVDA", ownerId: "", event: "analyzed" })
	assert.equal(nvdaLogs.length, 1)
	assert.equal(nvdaLogs[0].created_at, pastTime, "logs.created_at should match article.published_at")
	const fedLogs = db.logs.getLogs({ topicId: "fed_rates", ownerId: "", event: "analyzed" })
	assert.equal(fedLogs.length, 1)
	assert.equal(fedLogs[0].created_at, pastTime)
	engine.stop()
})


