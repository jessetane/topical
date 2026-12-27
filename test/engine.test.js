import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { RssSource } from "../sources/rss.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"
import { MockScorer } from "../scorers/mock.js"
import { createMcpHandler } from "../mcp.js"
import { computeBurstDampedDelta, BURST_HALF_LIFE_MS } from "../topic.js"
import { JevScorer, mapJevScoreToDelta } from "../scorers/jev.js"
import { Synthesizer } from "../synthesizer.js"
import { get as getTopic } from "../api/topics.js"

test("Engine.backfillTopic forwards lookbackMs and caps scored articles at maxArticles", async function() {
	const engine = new Engine({ dbPath: ":memory:" })

	engine.db.topics.upsert({
		id: "TSLA",
		owner_id: "",
		name: "Tesla Inc",
		extends: "equity",
		meta: { tickers: ["TSLA"] }
	})

	const remoteArticles = []
	const distinctKeywords = [
		"Cybercab autonomy fleet", "Megapack grid storage", "Optimus humanoid robotics", "Supercharger network expansion",
		"Gigafactory Berlin output", "Model Y refresh deliveries", "Dojo supercomputer cluster", "4680 battery cell yield",
		"FSD V13 neural network", "Solar Roof residential installs", "Semi electric freight", "Powerwall virtual power plant",
		"Mexico factory permits", "Lithium refinery Texas", "Insurance telematics underwriting"
	]
	for (let i = 1; i <= 15; i++) {
		remoteArticles.push({
			id: `art_remote_tsla_${i}`,
			url: `https://example.com/remote-tsla-${i}`,
			title: `Tesla ${distinctKeywords[i - 1]} ${i}`,
			content: `Announcement regarding ${distinctKeywords[i - 1]} milestone ${i}.`,
			source: "Yahoo Finance RSS",
			source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
			source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=TSLA&region=US&lang=en-US",
			published_at: Date.now() - (15 - i) * 60000
		})
	}

	let capturedLookbackMs = null
	engine.sources = [{
		name: "MockFeed",
		sourceId: "RSS",
		allowDomainMatch: true,
		matchesUrl: RssSource.matchesUrl,
		fetchArticles: async function(opts) {
			capturedLookbackMs = opts.lookbackMs
			return remoteArticles
		}
	}]

	const scoredArticles = []
	engine.scorer = new Scorer(new MockScorer({
		evaluator: async function(topicRef, currentState, article) {
			scoredArticles.push(article.id)
			return { match: true, score_delta: 0.5, confidence: 0.9, reason: "Test" }
		}
	}))

	// Backfill topic should trigger network history fetch and evaluation backfill
	await engine.backfillTopic("TSLA", { lookbackMs: 5 * 24 * 3600000, maxArticles: 10 })

	assert.equal(capturedLookbackMs, 5 * 24 * 3600000)
	assert.equal(scoredArticles.length, 10, "Should only score the latest 10 historical articles")
	assert.ok(scoredArticles.includes("art_remote_tsla_15"), "Should include latest article")
	assert.ok(!scoredArticles.includes("art_remote_tsla_1"), "Should exclude oldest overflow article")

	engine.stop()
})

test("Engine.ingestArticles ingests and normalizes CloudEvents, JSON Feed, and standard articles", async function() {
	const engine = new Engine({ dbPath: ":memory:" })

	const cloudEvent = {
		specversion: "1.0",
		type: "com.example.article.created",
		source: "https://example.com/feed",
		id: "ce-1001",
		time: "2026-08-16T12:00:00Z",
		datacontenttype: "application/json",
		data: {
			title: "CloudEvent Ingested Article",
			content: "Payload content from CloudEvent data wrapper.",
			url: "https://example.com/ce-1001",
			source: "CloudEventSource"
		}
	}

	const jsonFeedItem = {
		id: "jf-2001",
		url: "https://example.com/jf-2001",
		title: "JSON Feed Ingested Article",
		content_text: "Text version of JSON Feed item content.",
		date_published: "2026-08-16T12:05:00Z"
	}

	const standardArticle = {
		id: "std-3001",
		url: "https://example.com/std-3001",
		title: "Standard Ingested Article",
		content: "Regular article format content.",
		source: "RSS",
		published_at: Date.now()
	}

	const result = await engine.ingestArticles([cloudEvent, jsonFeedItem, standardArticle])
	assert.equal(result.ingested, 3)

	const artCE = engine.db.articles.get("ce-1001")
	assert.ok(artCE)
	assert.equal(artCE.title, "CloudEvent Ingested Article")
	const artJF = engine.db.articles.get("jf-2001")
	assert.ok(artJF)
	assert.equal(artJF.title, "JSON Feed Ingested Article")
	const artStd = engine.db.articles.get("std-3001")
	assert.ok(artStd)
	assert.equal(artStd.title, "Standard Ingested Article")
	engine.stop()
})

test("Engine progressive funnel: unscored match topic and scored topic both emit analyzed and write analyzed log", async function() {
	const engine = new Engine({ dbPath: ":memory:" })
	engine.db.topics.upsert({
		id: "ROUTING_ONLY",
		owner_id: "",
		name: "Routing Only Topic",
		sources: ["mock"],
		match: "Match test"
	})
	engine.db.topics.upsert({
		id: "SCORING_TOPIC",
		owner_id: "",
		sources: ["mock"],
		match: "Match test",
		score: "Score impact"
	})
	engine.addWatchedTopic("ROUTING_ONLY")
	engine.addWatchedTopic("SCORING_TOPIC")
	engine.scorer = new Scorer(new MockScorer({
		evaluator: async function(topicRef) {
			if (topicRef === "ROUTING_ONLY") {
				return { match: true, confidence: 0.9, reason: "Matched unscored" }
			}
			return { match: true, score_delta: 0.1, confidence: 0.9, reason: "Scored" }
		}
	}))
	const analyzedEvents = []
	engine.addEventListener("analyzed", function(event) {
		analyzedEvents.push(event.detail)
	})
	const testArt = {
		id: "art_funnel_1",
		url: "https://example.com/funnel1",
		title: "Progressive Funnel Test",
		content: "Testing funnel progression",
		source: "mock",
		published_at: Date.now()
	}
	await engine.ingestArticles([testArt])
	assert.equal(analyzedEvents.length, 2)
	const unscoredEvent = analyzedEvents.find(function(e) { return e.topic === "ROUTING_ONLY" })
	const scoredEvent = analyzedEvents.find(function(e) { return e.topic === "SCORING_TOPIC" })
	assert.ok(unscoredEvent)
	assert.equal(unscoredEvent.article.id, "art_funnel_1")
	assert.ok(scoredEvent)
	assert.equal(scoredEvent.article.id, "art_funnel_1")
	engine.stop()
})

test("Analysis Pipeline: evaluates topic, extracts entities, skips topic_state when unscored, and emits analyzed event", async function () {
	const db = createDb(":memory:")
	const analysisTopic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		sources: ["https://www.brownstoner.com/feed/"],
		match: "Match articles reporting NYC new construction or conversions reaching topping out.",
		extract: {
			project_name: "Name of building",
			address: "Street address",
			developer: "Name of developer"
		}
	}
	db.topics.upsert(analysisTopic)
	const mockExtraction = {
		match: true,
		confidence: 0.98,
		reason: "Brownstoner announced topping out for Gowanus warehouse conversion.",
		score_delta: 0.0,
		entities: {
			project_name: "The Mill Building",
			address: "450 Union St, Gowanus, Brooklyn",
			developer: "Two Trees Management"
		}
	}
	const mockProvider = {
		name: "MockAnalysisProvider",
		evaluateArticleMultiTopic: async function (article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, mockExtraction)
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider)
	const article = {
		id: "rss_7a1b3c",
		title: "Workstead-Designed Interiors Revealed at Gowanus Conversion",
		url: "https://www.brownstoner.com/development/450-union-gowanus-interiors",
		source: "RSS News",
		source_template: "https://www.brownstoner.com/feed/",
		source_instance: "https://www.brownstoner.com/feed/",
		published_at: 1757423950000,
		content: "Two Trees Management announced topping out of The Mill Building at 450 Union St in Gowanus."
	}
	const res = await scorer.evaluateArticle(db, "alex/nyc_commercial_leads", article)
	assert.ok(res.analyzed)
	assert.equal(res.analyzed.match, true)
	assert.deepEqual(res.analyzed.entities, mockExtraction.entities)
	assert.equal(db.logs.getShifts("nyc_commercial_leads", "alex").length, 0)
	const logs = db.logs.list({ articleId: "rss_7a1b3c", ownerId: "alex" })
	assert.equal(logs.length, 1)
	assert.equal(logs[0].score_delta, null)
	assert.deepEqual(logs[0].entities, mockExtraction.entities)
	const engine = new Engine({ db, scorer, topics: ["alex/nyc_commercial_leads"] })
	const receivedSignalPromise = new Promise(function (resolve) {
		engine.addEventListener("analyzed", function (ev) { resolve(ev.detail || ev) })
	})
	const newArticle = {
		id: "rss_new_lead_99",
		title: "450 Union Gowanus Reaches Topping Out",
		url: "https://www.brownstoner.com/development/450-union-gowanus-topping-out",
		source: "RSS News",
		source_template: "https://www.brownstoner.com/feed/",
		source_instance: "https://www.brownstoner.com/feed/",
		published_at: 1757424000000,
		content: "The Mill Building has topped out."
	}
	db.articles.insert(newArticle)
	await engine.routeArticles([newArticle])
	const signalMsg = await receivedSignalPromise
	assert.equal(signalMsg.topic, "alex/nyc_commercial_leads")
	assert.equal(signalMsg.article.id, "rss_new_lead_99")
	engine.stop()
})

test("Watermark clamping & Poison Pill Quarantine: persistent evaluation errors log event ERROR and prevent infinite loops", async function () {
	const db = createDb(":memory:")
	let processAttempts = 0
	const mockScorer = {
		init: async function () {},
		shutdown: function () {},
		evaluateArticleAcrossTopics: async function (dbArg, article, candidateTopics) {
			processAttempts++
			if (article.id === "poison_art") {
				throw new Error("LLM context window exceeded / unparseable response")
			}
			const results = []
			for (const t of candidateTopics) {
				const qId = t.owner_id ? `${t.owner_id}/${t.id}` : t.id
				results.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: qId,
					state: { topic_id: t.id, owner_id: t.owner_id || "", score: 0.5, confidence: 0.8 },
					analyzed: { score: 0.5, reason: "Normal article" },
					isShift: false,
					score_delta: 0,
					match: true
				})
			}
			return results
		}
	}
	const engine = new Engine({
		db,
		scorer: mockScorer,
		maxEvaluationRetries: 3,
		backfillRetryCooldownMs: 0
	})
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity" })
	db.articles.insert({
		id: "poison_art",
		title: "Corrupted Article Payload",
		content: "Giant text...",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: Date.now() - 1000
	})
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 1)
	assert.equal(engine.failedEvaluations.get("AAPL:poison_art")?.attempts, 1)
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 2)
	let errorEventEmitted = false
	engine.addEventListener("evaluation_error", function (evt) {
		const detail = evt.detail || evt
		if (detail.article_id === "poison_art" && detail.quarantined) {
			errorEventEmitted = true
		}
	})
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 3)
	assert.equal(errorEventEmitted, true)
	assert.equal(engine.failedEvaluations.has("AAPL:poison_art"), false)
	const evalLogs = db.logs.list({ topicId: "AAPL", event: "error" })
	assert.equal(evalLogs.length, 1)
	assert.equal(evalLogs[0].article_id, "poison_art")
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }).length, 0)
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 3)
	const mcp = createMcpHandler({ db, engine, adminKey: "admin-secret-key" })
	const listRes = await mcp({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "http_api", arguments: { url: "/api/logs?topics=AAPL&event=error" } }
	}, "admin-secret-key")
	assert.equal(listRes.result.isError, false)
	assert.equal(JSON.parse(listRes.result.content[0].text).length, 1)
	engine.stop()
})

test("Watermark safety: target_topic_ids and per-topic maxArticles caps never skip unevaluated articles", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity", meta: { tickers: ["AAPL"] } })
	db.topics.upsert({ id: "MSFT", owner_id: "", name: "Microsoft", extends: "equity", meta: { tickers: ["MSFT"] } })
	const now = Date.now()
	// Insert 3 shared CNBC RSS articles in ascending seq order (seq 1, 2, 3), even if published_at is out of order
	db.articles.insert({
		id: "art_seq_1",
		title: "Shared News 1",
		content: "Catalyst 1",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 3000
	})
	db.articles.insert({
		id: "art_seq_2",
		title: "Shared News 2",
		content: "Catalyst 2",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 1000
	})
	db.articles.insert({
		id: "art_seq_3",
		title: "Shared News 3",
		content: "Catalyst 3",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 2000
	})
	const engine = new Engine({
		db,
		scorer: new Scorer({
			name: "MockScorer",
			evaluateArticleMultiTopic: async function (article, topicEntries) {
				const map = new Map()
				for (const entry of topicEntries) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: 0.1, confidence: 0.9, reason: "Matched" })
				}
				return map
			}
		})
	})
	engine.addWatchedTopic("AAPL")
	engine.addWatchedTopic("MSFT")
	// 1. Route art_seq_3 targeted ONLY at AAPL -> MSFT's last_routed_seq must NOT advance to 3!
	const art3 = db.articles.get("art_seq_3")
	await engine.routeArticles([{ ...art3, target_topic_ids: ["AAPL"] }])
	const msftState1 = db.topicState.get("MSFT", "")
	assert.equal(msftState1 ? msftState1.last_routed_seq : 0, 0, "Targeted article for AAPL must not advance MSFT watermark")
	// 2. backfillUnevaluatedArticles for MSFT with maxArticles: 2 must process seq 1 and seq 2 first, leaving seq 3 unevaluated
	await engine.backfillUnevaluatedArticles(["MSFT"], { maxArticles: 2, lookbackMs: 86400000 })
	const msftState2 = db.topicState.get("MSFT", "")
	assert.equal(msftState2.last_routed_seq, 2, "Capped backfill (maxArticles: 2) must advance watermark monotonically to seq 2")
	const remainingMsft = db.logs.getIncompleteArticlesForTopic({ id: "MSFT", owner_id: "" })
	assert.equal(remainingMsft.length, 1, "Seq 3 must remain eligible for the next backfill pass")
	assert.equal(remainingMsft[0].id, "art_seq_3")
	engine.stop()
	db.close()
})

test("Engine pipeline serialization: concurrent backfillTopic, ingestArticles, and runPollCycle execute sequentially without interleaving", async function () {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity", meta: { tickers: ["AAPL"] } })
	const now = Date.now()
	db.articles.insert({
		id: "art_hist_1",
		title: "Apple Historical Catalyst",
		content: "Historical news",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 3600000
	})
	const executionOrder = []
	let activeScorerCalls = 0
	let maxConcurrentScorerCalls = 0
	let releaseFirstScore
	const firstScoreGate = new Promise(function (r) { releaseFirstScore = r })
	const engine = new Engine({
		db,
		sources: [{
			name: "MockPollSource",
			sourceId: "RSS",
			allowDomainMatch: true,
			matchesUrl: RssSource.matchesUrl,
			fetchArticles: async function () {
				executionOrder.push("poll:fetch")
				releaseFirstScore()
				return [{
					id: "art_poll_3",
					title: "Apple Poll Catalyst",
					content: "Polled news",
					source: "RSS (CNBC)",
					source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
					source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
					published_at: now - 500
				}]
			}
		}],
		scorer: new Scorer({
			name: "SlowMockScorer",
			evaluateArticleMultiTopic: async function (article, topicEntries) {
				activeScorerCalls++
				if (activeScorerCalls > maxConcurrentScorerCalls) {
					maxConcurrentScorerCalls = activeScorerCalls
				}
				executionOrder.push(`score:start:${article.id}`)
				if (article.id === "art_hist_1") {
					await firstScoreGate
				} else {
					await Promise.resolve()
				}
				executionOrder.push(`score:end:${article.id}`)
				activeScorerCalls--
				const map = new Map()
				for (const entry of topicEntries) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: 0.2, confidence: 0.9, reason: `Scored ${article.id}` })
				}
				return map
			}
		})
	})
	engine.addWatchedTopic("AAPL")
	engine.running = true
	const pBackfill = engine.backfillTopic("AAPL", { fetchFeeds: false, duration: "3d" })
	const pIngest = engine.ingestArticles([{
		id: "art_live_2",
		title: "Apple Live Ingest Catalyst",
		content: "Live news",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 1000
	}])
	const pPoll = engine.runPollCycle()
	await Promise.all([pBackfill, pIngest, pPoll])
	assert.equal(maxConcurrentScorerCalls, 1, "Pipeline operations must never interleave scorer evaluations concurrently")
	assert.deepEqual(
		executionOrder.filter(function (entry) { return entry.startsWith("score:") }),
		[
			"score:start:art_hist_1",
			"score:end:art_hist_1",
			"score:start:art_live_2",
			"score:end:art_live_2",
			"score:start:art_poll_3",
			"score:end:art_poll_3"
		],
		"backfillTopic, ingestArticles, and polled article scoring must execute strictly sequentially"
	)
	assert.ok(
		executionOrder.indexOf("poll:fetch") < executionOrder.indexOf("score:end:art_hist_1"),
		"runPollCycle network fetch must not wait behind active pipeline scoring"
	)
	const logs = db.logs.list({ topicId: "AAPL", event: "analyzed" })
	assert.equal(logs.length, 3, "All 3 articles must be preserved in analyzed logs without backfill wiping live ingested logs")
	engine.stop()
})

test("Sparse analyzed logs & lazy on-read synthesis in Engine", async function() {
	let synthCalls = 0
	const engine = new Engine({
		dbPath: ":memory:",
		engineConfig: {
			lazy_synthesis: true,
			synthesizer: { drift_threshold: 0.05, ttl_ms: 86400000 }
		},
		scorer: new Scorer({
			name: "MockScorer",
			evaluateArticleMultiTopic: async function(article, topicEntries) {
				const map = new Map()
				for (const entry of topicEntries) {
					if (entry.qualifiedTopic === "AAPL") {
						map.set("AAPL", { match: true, score_delta: 0.5, confidence: 0.9, reason: "Catalyst" })
					} else {
						map.set(entry.qualifiedTopic, { match: false, score_delta: 0, confidence: 0.9, reason: "Unmatched" })
					}
				}
				return map
			}
		}),
		synthesizer: {
			synthesizeLeafTopic: async function() {
				synthCalls++
				return { thesis: "Synthesized lazily on read", top_drivers: ["iPhone cycle"] }
			}
		}
	})
	const user = engine.db.users.findOrCreateByEmail("reader@example.com", { capabilities: ["admin", "paid"] })
	engine.db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple", extends: "equity", meta: { tickers: ["AAPL"] } })
	engine.db.topics.upsert({ id: "MSFT", owner_id: "", name: "Microsoft", extends: "equity", meta: { tickers: ["MSFT"] } })
	engine.addWatchedTopic("AAPL")
	engine.addWatchedTopic("MSFT")
	await engine.ingestArticles([{
		id: "art_sparse_1",
		url: "https://example.com/sparse1",
		title: "Apple record services revenue",
		content: "App Store revenue grew 14%",
		source: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: Date.now()
	}])
	const analyzedLogs = engine.db.logs.list({ event: "analyzed", isAdmin: true })
	assert.equal(analyzedLogs.length, 1, "Only matched articles should be logged in logs; non-matches are never written")
	assert.equal(analyzedLogs[0].topic_id, "AAPL")
	const msftState = engine.db.topicState.get("MSFT", "")
	assert.ok(msftState.last_routed_seq >= 1, "Unmatched candidate topic must still advance its last_routed_seq cursor")
	assert.equal(engine.db.logs.getIncompleteArticlesForTopic({ id: "MSFT", owner_id: "" }).length, 0, "Cursor prevents re-evaluating already evaluated articles")
	assert.equal(synthCalls, 0, "With lazy_synthesis=true, synthesis is deferred during ingestion")
	const readTopic = await getTopic({ db: engine.db, engine: engine, actor: user, topic: "AAPL", include: "state" })
	const readState = readTopic.state
	assert.equal(synthCalls, 1, "Reading topic state triggers on-demand synthesis when dirty")
	assert.equal(readState.thesis, "Synthesized lazily on read")
	engine.stop()
})

test("Engine 2-stage routing: AMZN feed post matches logistics theme in Stage 1 and cross-pollinates to FDX in Stage 2 while isolating niche topics", async function() {
	const evaluatedCalls = []
	const mockScorerProvider = {
		name: "Mock2StageProvider",
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				const topicRef = entry.qualifiedTopic
				evaluatedCalls.push({ topicRef, articleId: article.id })
				if (topicRef === "AMZN") {
					map.set("AMZN", { match: true, score_delta: 0.25, confidence: 0.9, reason: "Amazon expands air cargo hubs" })
				} else if (topicRef === "logistics") {
					map.set("logistics", { match: true, score_delta: -0.15, confidence: 0.88, reason: "E-commerce internalizing parcel freight" })
				} else if (topicRef === "FDX") {
					map.set("FDX", { match: true, score_delta: -0.30, confidence: 0.92, reason: "Amazon logistics expansion threatens FedEx parcel volume" })
				} else {
					map.set(topicRef, { match: false, score_delta: 0, confidence: 0.9, reason: "Unrelated" })
				}
			}
			return map
		}
	}
	const engine = new Engine({
		dbPath: ":memory:",
		engineConfig: { lazy_synthesis: true },
		scorer: new Scorer(mockScorerProvider)
	})
	engine.db.topics.upsert({ id: "AMZN", owner_id: "", name: "Amazon", extends: "equity", meta: { tickers: ["AMZN"] }, themes: ["logistics"] })
	engine.db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple", extends: "equity", meta: { tickers: ["AAPL"] } })
	engine.db.topics.upsert({ id: "logistics", owner_id: "", name: "Global Logistics", extends: "theme", meta: { keywords: ["freight", "cargo"] } })
	engine.db.topics.upsert({ id: "healthcare", owner_id: "", name: "Healthcare", extends: "theme", meta: { keywords: ["pharma"] } })
	engine.db.topics.upsert({ id: "LLY", owner_id: "", name: "Eli Lilly", extends: "equity", meta: { tickers: ["LLY"] }, themes: ["healthcare"] })
	engine.db.topics.upsert({ id: "FDX", owner_id: "", name: "FedEx", extends: "equity", meta: { tickers: ["FDX"] }, themes: ["logistics"] })
	engine.db.topics.upsert({
		id: "NICHE_DESIGN",
		owner_id: "",
		name: "NYC Interior Design",
		sources: ["https://newyorkyimby.com/feed"],
		match: "Match interior design leads"
	})
	// Watch FDX (which pulls in logistics via themes), AMZN, AAPL, and NICHE_DESIGN
	engine.addWatchedTopic("AMZN")
	engine.addWatchedTopic("AAPL")
	engine.addWatchedTopic("FDX")
	engine.addWatchedTopic("LLY")
	engine.addWatchedTopic("NICHE_DESIGN")
	await engine.ingestArticles([{
		id: "art_amzn_cargo",
		url: "https://example.com/amzn-cargo",
		title: "Amazon launches 20 new air cargo sorting hubs across US",
		content: "Amazon logistics division is insourcing 100% of third-party parcel delivery volume.",
		source: "RSS (Yahoo! Finance: AMZN News)",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AMZN&region=US&lang=en-US",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		sources: ["feeds.finance.yahoo.com"],
		published_at: Date.now()
	}])
	const evaluatedTopics = evaluatedCalls.map(function(c) { return c.topicRef })
	assert.ok(evaluatedTopics.includes("AMZN"), "Direct source subscriber AMZN must be evaluated in Stage 1")
	assert.ok(evaluatedTopics.includes("logistics"), "Active theme 'logistics' must be evaluated in Stage 1")
	assert.ok(evaluatedTopics.includes("FDX"), "Theme subscriber FDX must be evaluated in Stage 2 after 'logistics' matched")
	assert.ok(!evaluatedTopics.includes("AAPL"), "Unrelated equity AAPL must NOT be evaluated on AMZN RSS feed")
	assert.ok(!evaluatedTopics.includes("healthcare"), "Active theme not subscribed to by AMZN must NOT be evaluated on AMZN RSS feed")
	assert.ok(!evaluatedTopics.includes("NICHE_DESIGN"), "Niche topic with no themes must NOT be evaluated on unrelated feed")
	assert.equal(engine.db.topicState.get("FDX", "").score, -0.2913)
	engine.stop()
})

test("Global routing dedup and Stage 2 cross-pollination gating skip redundant JEV calls", async function() {
	const jevBatches = []
	const mockFetch = async function(url, opts) {
		const body = JSON.parse(opts.body)
		const qKeys = Object.keys(body.questions)
		jevBatches.push(body.questions)
		const answers = {}
		for (const k of qKeys) {
			const q = body.questions[k]
			if (q.type === "noul") {
				if (q.instructions.startsWith("AMZN")) answers[k] = { noul: 0.91 }
				else if (q.instructions.startsWith("logistics") && body.state.includes("marginal")) answers[k] = { noul: 0.54 }
				else if (q.instructions.startsWith("logistics") && body.state.includes("structural")) answers[k] = { noul: 0.82 }
				else if (q.instructions.startsWith("FDX")) answers[k] = { noul: 0.57 }
				else if (q.instructions.startsWith("UPS")) answers[k] = { noul: 0.74 }
				else answers[k] = { noul: 0.08 }
			} else if (q.type === "score") {
				if (q.instructions.startsWith("AMZN")) answers[k] = { score: 3.2, confidence: 0.9 }
				else if (q.instructions.startsWith("logistics") && body.state.includes("marginal")) answers[k] = { score: 2.0, confidence: 0.9 }
				else if (q.instructions.startsWith("logistics") && body.state.includes("structural")) answers[k] = { score: 1.2, confidence: 0.9 }
				else if (q.instructions.startsWith("UPS")) answers[k] = { score: 1.4, confidence: 0.88 }
				else answers[k] = { score: 2.0, confidence: 0.8 }
			}
		}
		return { ok: true, json: async function() { return { answers } } }
	}
	const engine = new Engine({
		dbPath: ":memory:",
		engineConfig: { lazy_synthesis: true },
		scorer: new Scorer(new JevScorer("test-key", "jev-latest", { fetch: mockFetch, articleFetch: null, geminiScorer: { apiKey: "" } }))
	})
	engine.db.topics.upsert({ id: "AMZN", owner_id: "", name: "Amazon", extends: "equity", meta: { tickers: ["AMZN"] }, themes: ["logistics", "energy", "finance"] })
	engine.db.topics.upsert({ id: "logistics", owner_id: "", name: "Global Logistics", extends: "theme", meta: { keywords: ["freight"] } })
	engine.db.topics.upsert({ id: "energy", owner_id: "", name: "Global Energy", extends: "theme", meta: { keywords: ["oil"] } })
	engine.db.topics.upsert({ id: "finance", owner_id: "", name: "Banking & Credit", extends: "theme", meta: { keywords: ["credit"] } })
	engine.db.topics.upsert({ id: "FDX", owner_id: "", name: "FedEx", extends: "equity", meta: { tickers: ["FDX"] }, themes: ["logistics"] })
	engine.db.topics.upsert({ id: "UPS", owner_id: "", name: "UPS", extends: "equity", meta: { tickers: ["UPS"] }, themes: ["logistics"] })
	engine.db.topics.upsert({ id: "XOM", owner_id: "", name: "Exxon", extends: "equity", meta: { tickers: ["XOM"] }, themes: ["energy"] })
	engine.db.topics.upsert({ id: "JPM", owner_id: "", name: "JPMorgan", extends: "equity", meta: { tickers: ["JPM"] }, themes: ["finance"] })
	engine.addWatchedTopic("AMZN")
	engine.addWatchedTopic("FDX")
	engine.addWatchedTopic("UPS")
	engine.addWatchedTopic("XOM")
	engine.addWatchedTopic("JPM")
	const now = Date.now()
	await engine.ingestArticles([
		{
			id: "wire_1",
			url: "https://example.com/wire1",
			title: "Amazon opens regional fulfillment center in Ohio",
			content: "Amazon opened a regional fulfillment warehouse in Ohio with marginal local hiring.",
			source: "RSS (Yahoo! Finance: AMZN News)",
			source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AMZN&region=US&lang=en-US",
			source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
			published_at: now - 5000
		},
		{
			id: "wire_1_dup_batch",
			url: "https://example.com/wire1-reuters",
			title: "Amazon opens regional fulfillment center in Ohio - Reuters",
			content: "Amazon opened a regional fulfillment warehouse in Ohio with marginal local hiring.",
			source: "RSS (Yahoo! Finance: AMZN News)",
			source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AMZN&region=US&lang=en-US",
			source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
			published_at: now - 4000
		}
	])
	assert.equal(jevBatches.length, 2, "wire_1 runs 2 passes (noul + score), while wire_1_dup_batch must skip JEV completely and marginal logistics (noul=0.54, delta=0) must NOT fan out to Stage 2")
	await engine.ingestArticles([{
		id: "wire_1_dup_later",
		url: "https://example.com/wire1-ap",
		title: "UPDATE: Amazon opens regional fulfillment center in Ohio",
		content: "Amazon opened a regional fulfillment warehouse in Ohio with marginal local hiring.",
		source: "RSS (Yahoo! Finance: AMZN News)",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AMZN&region=US&lang=en-US",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		published_at: now - 3000
	}])
	assert.equal(jevBatches.length, 2, "Subsequent poll syndicated copy must also skip JEV across non-matching active themes via DB watermark")
	await engine.ingestArticles([{
		id: "wire_2_structural",
		url: "https://example.com/wire2",
		title: "Amazon insources 100% of US air freight network",
		content: "Amazon terminates third-party carrier contracts nationwide in a structural parcel freight shift.",
		source: "RSS (Yahoo! Finance: AMZN News)",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AMZN&region=US&lang=en-US",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		published_at: now - 1000
	}])
	assert.equal(engine.db.logs.has("wire_2_structural", "FDX", "", "analyzed"), false, "Stage 2 threshold (0.60) must reject weak indirect match (FDX noul=0.57)")
	assert.equal(engine.db.logs.has("wire_2_structural", "UPS", "", "analyzed"), true, "Stage 2 threshold (0.60) must accept strong cross-pollination match (UPS noul=0.74)")
	engine.stop()
})

test("Engine recompute: replays stored JEV metadata offline, rolls up composites, enriches stub articles, and feeds content snippets to leaf synthesis", async function() {
	const synthPrompts = []
	const synth = new Synthesizer({ provider: "mock" })
	synth._executeInference = async function(prompt, qualifiedKey) {
		synthPrompts.push({ qualifiedKey, prompt })
		return {
			thesis: `Updated narrative for ${qualifiedKey}: CEO resigned immediately.`,
			top_drivers: ["Immediate CEO resignation", "Interim CFO appointment"]
		}
	}
	const engine = new Engine({
		dbPath: ":memory:",
		engineConfig: { lazy_synthesis: false, synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } },
		synthesizer: synth
	})
	engine.db.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA Corporation", extends: "equity", meta: { tickers: ["NVDA"] } })
	engine.db.topics.upsert({ id: "ORPHAN_CLEAN", owner_id: "", name: "Orphan Clean", extends: "equity", meta: { tickers: ["ORPH"] } })
	engine.db.topics.upsert({ id: "SEMI_INDEX", owner_id: "", name: "Semiconductor Index", dependencies: { NVDA: 1.0 }, synthesize: "Synthesize index" })
	engine.addWatchedTopic("NVDA")
	engine.addWatchedTopic("SEMI_INDEX")
	const now = Date.now()
	engine.db.articles.insert({
		id: "art_8k_stub",
		url: "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000099-index.htm",
		title: "[SEC: NVDA] 8-K - Current report",
		content: "Filed: 2026-11-12 Item 5.02 Departure of Directors or Certain Officers",
		source: "SEC",
		published_at: now - 1000
	})
	const dupUpgrade = engine.db.articles.insert({
		id: "art_8k_stub",
		url: "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000099-index.htm",
		title: "Mutated Title Should Be Ignored",
		content: "Filed: 2026-11-12 Item 5.02 Departure of Directors or Certain Officers. Exhibit 99.1: SANTA CLARA, Calif. -- NVIDIA today announced that Jensen Huang has resigned as President and Chief Executive Officer effective immediately, with CFO Colette Kress appointed Interim CEO by the Board of Directors.",
		source: "SEC",
		published_at: now - 1000
	})
	assert.equal(dupUpgrade.inserted, false)
	const upgradedArt = engine.db.articles.get("art_8k_stub")
	assert.equal(upgradedArt.title, "[SEC: NVDA] 8-K - Current report", "Stub upgrade must preserve immutable original title")
	assert.ok(upgradedArt.content.includes("Colette Kress appointed Interim CEO"), "Stub article content must be upgraded when re-ingested with full exhibit text")
	engine.db.articles.insert({
		id: "art_ceo_pr",
		url: "https://globenewswire.com/nvda-ceo-transition",
		title: "NVIDIA Announces CEO Transition",
		content: "SANTA CLARA, Calif. -- NVIDIA today announced that Jensen Huang has stepped down as CEO effective immediately. Colette Kress has been appointed Interim CEO.",
		source: "GlobeNewswire",
		published_at: now - 2000
	})
	// Seed stale pre-fix log (-0.0283) and topic_state
	engine.db.logs.insert({
		event: "analyzed",
		article_id: "art_ceo_pr",
		topic_id: "NVDA",
		owner_id: "",
		old_score: -0.70,
		new_score: -0.7283,
		score_delta: -0.0283,
		confidence: 0.29,
		reason: "Moderate negative signal for NVDA (NVIDIA Corporation): NVIDIA Announces CEO Transition",
		metadata_json: {
			jev: {
				noul: 0.99,
				raw_score: 0.84,
				score: {
					score: 0.84,
					confidence: 0.29,
					probabilities: { "0": 0.40, "1": 0.39, "2": 0.18, "3": 0.02, "4": 0.01 }
				}
			}
		},
		created_at: now - 2000
	})
	engine.db.topicState.upsert({
		topic_id: "NVDA",
		owner_id: "",
		score: -0.7283,
		confidence: 0.29,
		score_at_last_synthesis: -0.72,
		synthesized_at: now - 3000,
		thesis: "Stale pre-resignation thesis",
		top_drivers: ["Board deliberating"],
		last_routed_seq: 5,
		updated_at: now - 2000
	})
	engine.db.topicState.upsert({
		topic_id: "ORPHAN_CLEAN",
		owner_id: "",
		score: -0.45,
		confidence: 0.8,
		last_routed_seq: 5,
		updated_at: now - 2000
	})
	const dryRes = await engine.recompute({ dryRun: true })
	assert.equal(dryRes.dry_run, true)
	assert.equal(dryRes.topics_changed, 2)
	assert.equal(engine.db.topicState.get("NVDA", "", { raw: true }).score, -0.7283, "dryRun must not mutate SQLite")
	const liveRes = await engine.recompute({ synthesize: true })
	assert.equal(liveRes.topics_changed, 2)
	assert.equal(liveRes.logs_updated, 1)
	const fixedNvda = engine.db.topicState.get("NVDA", "", { raw: true })
	assert.equal(fixedNvda.score, -0.3243, "Recompute must replace stale state and crushed delta with recomputed -0.3243 trajectory")
	assert.equal(fixedNvda.confidence, 0.79, "Recompute must update directional confidence to 0.79")
	assert.equal(fixedNvda.last_routed_seq, 5, "Recompute must preserve last_routed_seq watermark")
	assert.ok(fixedNvda.thesis.includes("CEO resigned immediately"), "Materiality crossing (>=0.05) must invalidate stale thesis even when score was near prior synthesis score")
	const orphanState = engine.db.topicState.get("ORPHAN_CLEAN", "", { raw: true })
	assert.equal(orphanState.score, 0.0, "Topic with zero remaining analyzed logs must reset stranded score to 0.0")
	const compState = engine.db.topicState.get("SEMI_INDEX", "", { raw: true })
	assert.ok(Math.abs(compState.score - (-0.3243)) < 0.002, "Ancestor composite must roll up recomputed leaf score")
	const leafPromptObj = synthPrompts.find(function(p) { return p.qualifiedKey === "NVDA" })
	assert.ok(leafPromptObj, "Leaf synthesizer must be invoked for NVDA")
	assert.ok(leafPromptObj.prompt.includes("Summary: SANTA CLARA, Calif. -- NVIDIA today announced that Jensen Huang has stepped down"), "Leaf synthesis prompt must include article content snippet")
	engine.stop()
})

test("Refractory burst dampening: prevents same-event multi-outlet spin whipsawing and matches recompute() exactly", async function() {
	const t0 = 1794576600000
	const first = computeBurstDampedDelta(0.40, t0, [])
	assert.equal(first.factor, 1.0)
	assert.equal(first.effectiveDelta, 0.40)
	const secondSpin = computeBurstDampedDelta(-0.20, t0 + 120000, [
		{ created_at: t0, effective_delta: first.effectiveDelta }
	])
	assert.ok(secondSpin.factor < 0.45 && secondSpin.factor > 0.35, `Expected burst factor ~0.40 two minutes after +0.40 print, got ${secondSpin.factor}`)
	assert.ok(Math.abs(secondSpin.effectiveDelta) < 0.085, `Expected opposing -0.20 spin to be damped below 0.085, got ${secondSpin.effectiveDelta}`)
	const recovered = computeBurstDampedDelta(-0.35, t0 + 3 * BURST_HALF_LIFE_MS, [
		{ created_at: t0, effective_delta: first.effectiveDelta }
	])
	assert.ok(recovered.factor > 0.82, `Expected >0.82 sensitivity recovery after 3 half-lives (45m), got ${recovered.factor}`)
	const deltasByArt = {
		cpi_1: { raw_score: 3.18 },
		cpi_2: { raw_score: 1.41 },
		cpi_3: { raw_score: 3.30 },
		cpi_4: { raw_score: 1.20 }
	}
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, entries) {
			const spec = deltasByArt[article.id]
			const delta = mapJevScoreToDelta(spec.raw_score)
			const map = new Map()
			for (const entry of entries) {
				map.set(entry.qualifiedTopic, {
					match: true,
					score_delta: delta,
					confidence: 0.85,
					reason: article.title,
					metadata_json: {
						jev: {
							noul: 0.92,
							raw_score: spec.raw_score,
							score: {
								score: spec.raw_score,
								confidence: 0.85,
								probabilities: { "0": 0.05, "1": 0.15, "2": 0.10, "3": 0.40, "4": 0.30 }
							}
						}
					}
				})
			}
			return map
		}
	}
	const engine = new Engine({
		dbPath: ":memory:",
		scorer: new Scorer(mockProvider, { dedup: false }),
		engineConfig: { lazy_synthesis: true }
	})
	const now = Date.now()
	const articles = [
		{ id: "cpi_1", title: "BLS: CPI rises 0.4% in October; Core +0.3%", content: "Official BLS release", published_at: now - 6 * 60000 },
		{ id: "cpi_2", title: "Inflation slows from summer peak as gas drops", content: "Secondary spin", published_at: now - 5 * 60000 },
		{ id: "cpi_3", title: "Consumer prices hotter than forecast in October", content: "Wire recap", published_at: now - 4 * 60000 },
		{ id: "cpi_4", title: "Cooling shelter offset by sticky services in CPI", content: "Commentary", published_at: now - 3 * 60000 }
	]
	for (const art of articles) {
		engine.db.articles.insert(art)
		await engine.scorer.evaluateArticle(engine.db, "inflation", art)
	}
	const liveState = engine.db.topicState.get("inflation", "", { raw: true })
	const liveLogs = engine.db.logs.list({ topicId: "inflation", event: "analyzed", isAdmin: true })
	assert.equal(liveLogs.length, 4)
	const firstLog = liveLogs.find(function(l) { return l.article_id === "cpi_1" })
	const spinLog = liveLogs.find(function(l) { return l.article_id === "cpi_2" })
	assert.equal(firstLog.metadata_json.burst_factor, undefined, "First breaking print in quiet window must apply at 1.0x without burst dampening")
	assert.ok(spinLog.metadata_json.burst_factor < 0.45, "Immediate opposing spin must record burst_factor < 0.45")
	assert.ok(Math.abs(spinLog.score_delta) < 0.04, `Opposing -0.087 spin must be damped below 0.04, got ${spinLog.score_delta}`)
	// Corrupt stored scores and verify engine.recompute() reconstructs the exact same burst-damped trajectory
	engine.db.sqlite.prepare("UPDATE logs SET score_delta = 0.99, new_score = 0.99 WHERE topic_id = 'inflation'").run()
	engine.db.topicState.upsert({ topic_id: "inflation", owner_id: "", score: 0.99, confidence: 0.5, updated_at: now })
	await engine.recompute({ topics: ["inflation"], synthesize: false })
	const recomputedState = engine.db.topicState.get("inflation", "", { raw: true })
	assert.equal(recomputedState.score, liveState.score, "recompute() must match live burst-damped score to 4 decimal places")
	const recomputedSpinLog = engine.db.logs.list({ topicId: "inflation", event: "analyzed", isAdmin: true }).find(function(l) { return l.article_id === "cpi_2" })
	assert.equal(recomputedSpinLog.score_delta, spinLog.score_delta, "recompute() must reproduce identical damped score_delta")
	assert.equal(recomputedSpinLog.metadata_json.burst_factor, spinLog.metadata_json.burst_factor)
	// Verify multi-day historical backfill evaluated in one tight batch does not falsely burst-damp multi-day catalysts
	const bfArts = [
		{ id: "bf_day1", title: "Fed signals restrictive stance", content: "Day 1 catalyst", published_at: now - 4 * 86400000 },
		{ id: "bf_day3", title: "ECB holds rates higher for longer", content: "Day 3 catalyst", published_at: now - 2 * 86400000 },
		{ id: "bf_day3_spin", title: "Bond traders react to ECB rate hold", content: "Day 3 spin 5m later", published_at: now - 2 * 86400000 + 5 * 60000 }
	]
	deltasByArt.bf_day1 = { raw_score: 3.4 }
	deltasByArt.bf_day3 = { raw_score: 3.4 }
	deltasByArt.bf_day3_spin = { raw_score: 1.3 }
	for (const art of bfArts) {
		engine.db.articles.insert(art)
		await engine.scorer.evaluateArticle(engine.db, "monetary_policy", art)
	}
	const mpLogs = engine.db.logs.list({ topicId: "monetary_policy", event: "analyzed", isAdmin: true })
	const day1Log = mpLogs.find(function(l) { return l.article_id === "bf_day1" })
	const day3Log = mpLogs.find(function(l) { return l.article_id === "bf_day3" })
	const day3SpinLog = mpLogs.find(function(l) { return l.article_id === "bf_day3_spin" })
	assert.equal(day1Log.metadata_json.burst_factor, undefined)
	assert.equal(day3Log.metadata_json.burst_factor, undefined, "Backfilled catalyst 48h after prior catalyst must apply at full 1.0x weight even when evaluated in the same batch")
	assert.ok(day3SpinLog.metadata_json.burst_factor < 0.5, "Same-hour spin within a historical backfill batch must still be burst-damped")
	engine.stop()
})

test("Engine reactive push: synthesis does not block ingest, bursty pushes coalesce, and streaming source lifecycle works", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "GRID_A",
		owner_id: "",
		name: "Grid A",
		sources: ["stream://events.example.org/grid-a"],
		match: "Match grid A",
		score: "Score grid A",
		synthesize: "Synthesize grid A"
	})
	db.topics.upsert({
		id: "GRID_B",
		owner_id: "",
		name: "Grid B",
		sources: ["stream://events.example.org/grid-b"],
		match: "Match grid B",
		score: "Score grid B"
	})
	let releaseSynth
	const synthGate = new Promise(function(resolve) { releaseSynth = resolve })
	let markSynthStarted
	const synthStarted = new Promise(function(resolve) { markSynthStarted = resolve })
	let markPollDone
	const pollDone = new Promise(function(resolve) { markPollDone = resolve })
	let markUpdatedSpecs
	const specsUpdated = new Promise(function(resolve) { markUpdatedSpecs = resolve })
	const startedPayloads = []
	const updatedSpecs = []
	let pollFetchCalls = 0
	let stopped = false
	let streamEmit = null
	const streamSource = {
		name: "MockStreamSource",
		sourceId: "MOCK_STREAM",
		scheduled: false,
		allowDomainMatch: false,
		matchesUrl: function(url) { return typeof url === "string" && url.startsWith("stream://") },
		fetchArticles: async function() {
			pollFetchCalls++
			return []
		},
		start: function(ctx) {
			startedPayloads.push(ctx.specs.map(function(s) { return s.url }))
			streamEmit = ctx.emit
		},
		updateSpecs: function(specs) {
			const urls = specs.map(function(s) { return s.url }).sort()
			updatedSpecs.push(urls)
			if (urls.includes("stream://events.example.org/grid-b")) markUpdatedSpecs()
		},
		stop: function() {
			stopped = true
		}
	}
	const engine = new Engine({
		db,
		sources: [streamSource],
		pollIntervalMs: 60000,
		engineConfig: { lazy_synthesis: false, synthesizer: { drift_threshold: 0.05, ttl_ms: 86400000 } },
		scorer: new Scorer({
			name: "FastMockScorer",
			evaluateArticleMultiTopic: async function(art, list) {
				const map = new Map()
				for (const entry of list) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: 0.25, confidence: 0.9, reason: `Scored ${art.id}` })
				}
				return map
			}
		}, { dedup: false }),
		synthesizer: {
			synthesizeLeafTopic: async function() {
				markSynthStarted()
				await synthGate
				return { thesis: "Fresh leaf thesis", top_drivers: ["Grid catalyst"] }
			}
		}
	})
	engine.addWatchedTopic("GRID_A")
	let rebuildCount = 0
	const origRebuild = engine.subscriptionIndex.rebuild.bind(engine.subscriptionIndex)
	engine.subscriptionIndex.rebuild = function(...args) {
		rebuildCount++
		return origRebuild(...args)
	}
	const emittedSynthesized = []
	engine.addEventListener("synthesized", function(ev) { emittedSynthesized.push(ev.detail) })
	engine.addEventListener("poll_cycle_completed", function() { markPollDone() }, { once: true })
	await engine.start()
	await pollDone
	assert.deepEqual(startedPayloads, [["stream://events.example.org/grid-a"]])
	assert.equal(pollFetchCalls, 0, "runPollCycle must skip non-scheduled streaming sources")
	assert.equal(db.feeds.get("stream://events.example.org/grid-a"), null)
	const now = Date.now()
	const rebuildsBeforePush = rebuildCount
	const batchSizes = []
	const origIngestBatch = engine._ingestBatch.bind(engine)
	engine._ingestBatch = function(entries) {
		batchSizes.push(entries.length)
		return origIngestBatch(entries)
	}
	const p1 = engine.ingestArticles({
		id: "push_1",
		title: "Grid A breaker trip",
		source: "MockStream",
		source_instance: "stream://events.example.org/grid-a",
		published_at: now - 200
	})
	const p2 = streamEmit({
		id: "push_2",
		title: "Grid A substation restored",
		source: "MockStream",
		source_instance: "stream://events.example.org/grid-a",
		published_at: now - 100
	})
	const [r1, r2] = await Promise.all([p1, p2])
	assert.equal(r1.ingested, 1)
	assert.equal(r2.ingested, 1)
	assert.deepEqual(batchSizes, [2], "Simultaneous push calls must coalesce into a single batch")
	assert.equal(rebuildCount, rebuildsBeforePush, "Cached SubscriptionIndex must not rebuild on live push ingest")
	await synthStarted
	const p3 = await engine.ingestArticles({
		id: "push_3",
		title: "Grid A voltage stabilized",
		source: "MockStream",
		source_instance: "stream://events.example.org/grid-a",
		published_at: now
	})
	assert.equal(p3.ingested, 1, "Live ingest must complete immediately without blocking on in-flight synthesis")
	assert.equal(emittedSynthesized.length, 0)
	releaseSynth()
	await engine.flush()
	assert.ok(emittedSynthesized.length >= 1, "Detached synthesis must emit synthesized event once released")
	engine.addWatchedTopic("GRID_B")
	await specsUpdated
	const latestSpecs = updatedSpecs[updatedSpecs.length - 1]
	assert.deepEqual(latestSpecs, ["stream://events.example.org/grid-a", "stream://events.example.org/grid-b"])
	engine.stop()
	assert.equal(stopped, true, "engine.stop() must stop streaming sources")
})

test("Engine stop guards queued pipeline work, serializes synthesis with ensureTopicSynthesized, and prevents post-stop stream leaks", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "SOLAR_A",
		owner_id: "",
		name: "Solar Grid A",
		sources: ["stream://events.example.org/solar-a"],
		match: "Solar grid updates",
		score: "Score solar grid stability",
		synthesize: "Summarize solar grid"
	})
	db.topics.upsert({
		id: "SOLAR_B",
		owner_id: "",
		name: "Solar Grid B",
		sources: ["stream://events.example.org/solar-b"],
		match: "Solar grid updates",
		score: "Score solar grid stability",
		synthesize: "Summarize solar grid"
	})
	let releaseStartA
	let markStartAEntered
	const startAEntered = new Promise(function(r) { markStartAEntered = r })
	const startAGate = new Promise(function(r) { releaseStartA = r })
	let stopACount = 0
	let startBCalled = false
	const unhandled = []
	function onUnhandled(err) { unhandled.push(err) }
	process.on("unhandledRejection", onUnhandled)
	try {
		const engineA = new Engine({
			db,
			sources: [
				{
					name: "SlowStreamA",
					sourceId: "SLOW_A",
					scheduled: false,
					allowDomainMatch: false,
					matchesUrl: function(url) { return typeof url === "string" && url.startsWith("stream://") },
					start: async function() {
						markStartAEntered()
						await startAGate
					},
					stop: async function() {
						stopACount++
						throw new Error("expected async stop error")
					}
				},
				{
					name: "StreamB",
					sourceId: "SLOW_B",
					scheduled: false,
					allowDomainMatch: false,
					matchesUrl: function() { return false },
					start: async function() {
						startBCalled = true
					}
				}
			],
			scorer: new Scorer({
				name: "MockScorer",
				evaluateArticleMultiTopic: async function(_art, list) {
					const map = new Map()
					for (const entry of list) {
						map.set(entry.qualifiedTopic, { match: true, score_delta: 0.3, confidence: 0.9, reason: "ok" })
					}
					return map
				}
			}, { dedup: false })
		})
		engineA.addWatchedTopic("SOLAR_A")
		const startPromise = engineA.start()
		await startAEntered
		engineA.stop()
		assert.equal(stopACount, 1)
		releaseStartA()
		await startPromise
		await Promise.resolve()
		assert.equal(stopACount, 2, "engine.start() must re-stop a source whose start() resolved after stop()")
		assert.equal(startBCalled, false, "engine.start() must not start later sources after stop()")
		assert.equal(unhandled.length, 0, "Async source.stop() rejection must not become unhandled")
	} finally {
		process.off("unhandledRejection", onUnhandled)
	}
	const db2 = createDb(":memory:")
	db2.topics.upsert({
		id: "WIND_A",
		owner_id: "",
		name: "Wind Grid A",
		sources: ["stream://events.example.org/wind-a"],
		match: "Wind grid updates",
		score: "Score wind grid stability",
		synthesize: "Summarize wind grid"
	})
	db2.topics.upsert({
		id: "WIND_B",
		owner_id: "",
		name: "Wind Grid B",
		sources: ["stream://events.example.org/wind-b"],
		match: "Wind grid updates",
		score: "Score wind grid stability",
		synthesize: "Summarize wind grid"
	})
	let releaseScore
	let markScoreStarted
	const scoreStarted = new Promise(function(r) { markScoreStarted = r })
	const scoreGate = new Promise(function(r) { releaseScore = r })
	let releaseSynth
	let markSynthStarted
	const synthStarted = new Promise(function(r) { markSynthStarted = r })
	const synthGate = new Promise(function(r) { releaseSynth = r })
	let activeSynths = 0
	let maxConcurrentSynths = 0
	let totalSynths = 0
	const updateCalls = []
	let releaseFirstUpdate
	let markFirstUpdateStarted
	const firstUpdateStarted = new Promise(function(r) { markFirstUpdateStarted = r })
	const firstUpdateGate = new Promise(function(r) { releaseFirstUpdate = r })
	let activeUpdates = 0
	let maxConcurrentUpdates = 0
	const engine2 = new Engine({
		db: db2,
		pollIntervalMs: 60000,
		engineConfig: { lazy_synthesis: false, synthesizer: { drift_threshold: 0.05, ttl_ms: 86400000 } },
		sources: [{
			name: "AsyncStream",
			sourceId: "ASYNC_STREAM",
			scheduled: false,
			allowDomainMatch: false,
			matchesUrl: function(url) { return typeof url === "string" && url.startsWith("stream://") },
			start: async function() {},
			updateSpecs: async function(specs) {
				activeUpdates++
				if (activeUpdates > maxConcurrentUpdates) maxConcurrentUpdates = activeUpdates
				const urls = specs.map(function(s) { return s.url }).sort()
				updateCalls.push(urls)
				if (updateCalls.length === 1) {
					markFirstUpdateStarted()
					await firstUpdateGate
				}
				activeUpdates--
			}
		}],
		scorer: new Scorer({
			name: "GatedScorer",
			evaluateArticleMultiTopic: async function(art, list) {
				if (art.id === "w1") {
					markScoreStarted()
					await scoreGate
				}
				const map = new Map()
				for (const entry of list) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: 0.3, confidence: 0.9, reason: art.id })
				}
				return map
			}
		}, { dedup: false }),
		synthesizer: {
			synthesizeLeafTopic: async function() {
				activeSynths++
				if (activeSynths > maxConcurrentSynths) maxConcurrentSynths = activeSynths
				totalSynths++
				markSynthStarted()
				await synthGate
				activeSynths--
				return { thesis: "Unified thesis", top_drivers: ["Wind catalyst"] }
			}
		}
	})
	engine2.addWatchedTopic("WIND_A")
	await engine2.start()
	engine2.invalidateSubscriptions()
	await firstUpdateStarted
	engine2.addWatchedTopic("WIND_B")
	await Promise.resolve()
	await Promise.resolve()
	releaseFirstUpdate()
	await engine2._streamLock
	assert.equal(maxConcurrentUpdates, 1, "Async updateSpecs calls must execute strictly sequentially")
	assert.deepEqual(updateCalls[updateCalls.length - 1], ["stream://events.example.org/wind-a", "stream://events.example.org/wind-b"])
	const pW1 = engine2.ingestArticles({ id: "w1", title: "Wind first", source: "AsyncStream", source_instance: "stream://events.example.org/wind-a", published_at: Date.now() - 200 })
	await scoreStarted
	const pEnsure = (async function() {
		releaseScore()
		await pW1
		await synthStarted
		return engine2.ensureTopicSynthesized("WIND_A")
	})()
	await synthStarted
	const lazyCheck = engine2.ensureTopicSynthesized("WIND_A")
	await Promise.resolve()
	assert.equal(maxConcurrentSynths, 1, "ensureTopicSynthesized must serialize with detached synthesis on _synthesisLock")
	releaseSynth()
	const [ensured1, ensured2] = await Promise.all([pEnsure, lazyCheck])
	await engine2.flush()
	assert.equal(totalSynths, 1, "ensureTopicSynthesized must skip redundant LLM work once detached synthesis satisfied threshold")
	assert.equal(ensured1.thesis, "Unified thesis")
	assert.equal(ensured2.thesis, "Unified thesis")
	let releaseBlock
	let markBlockStarted
	const blockStarted = new Promise(function(r) { markBlockStarted = r })
	const blockGate = new Promise(function(r) { releaseBlock = r })
	const pBlock = engine2._enqueuePipeline(async function() {
		markBlockStarted()
		await blockGate
	})
	await blockStarted
	const pQueuedIngest = engine2.ingestArticles({ id: "w2", title: "Queued before stop", source: "AsyncStream", source_instance: "stream://events.example.org/wind-a", published_at: Date.now() })
	const pQueuedBackfill = engine2.backfillUnevaluatedArticles(["WIND_A"])
	const pQueuedRecompute = engine2.recompute({ topics: ["WIND_A"] })
	engine2.stop()
	releaseBlock()
	const [qIngest, qBackfill, qRecompute] = await Promise.all([pQueuedIngest, pQueuedBackfill, pQueuedRecompute, pBlock])
	assert.deepEqual(qIngest, { ingested: 0, articles: [] })
	assert.deepEqual(qBackfill, { evaluated: 0 })
	assert.equal(qRecompute, null)
})

test("Engine starts initial poll cycle without waiting on streaming source startup", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "RIVER_A",
		owner_id: "",
		name: "River Monitoring A",
		sources: ["stream://events.example.org/river-a", "https://feeds.example.org/river-a.xml"],
		match: "River level and flow updates",
		score: "Score hydrological significance",
		synthesize: "Summarize river conditions"
	})
	let releaseStreamStart
	let markStreamStartEntered
	let streamStartResolved = false
	let pollFetchCount = 0
	let markPollDone
	const streamStartEntered = new Promise(function(r) { markStreamStartEntered = r })
	const streamStartGate = new Promise(function(r) { releaseStreamStart = r })
	const pollDone = new Promise(function(r) { markPollDone = r })
	const engine = new Engine({
		db,
		pollIntervalMs: 60000,
		sources: [
			{
				name: "SlowStream",
				sourceId: "SLOW_STREAM",
				scheduled: false,
				allowDomainMatch: false,
				matchesUrl: function(url) { return typeof url === "string" && url.startsWith("stream://") },
				start: async function() {
					markStreamStartEntered()
					await streamStartGate
					streamStartResolved = true
				},
				updateSpecs: async function() {}
			},
			{
				name: "MockFeed",
				sourceId: "MOCK_FEED",
				scheduled: true,
				matchesUrl: function(url) { return typeof url === "string" && url.startsWith("https://feeds.example.org/") },
				fetchArticles: async function() {
					pollFetchCount++
					return []
				}
			}
		],
		scorer: new Scorer({
			name: "MockScorer",
			evaluateArticleMultiTopic: async function() { return new Map() }
		}, { dedup: false })
	})
	engine.addWatchedTopic("RIVER_A")
	engine.addEventListener("poll_cycle_completed", function() { markPollDone() }, { once: true })
	const startPromise = engine.start()
	await streamStartEntered
	await pollDone
	assert.equal(pollFetchCount, 1, "Scheduled poll must run while streaming source start() is still pending")
	assert.equal(streamStartResolved, false)
	releaseStreamStart()
	await startPromise
	assert.equal(streamStartResolved, true)
	engine.stop()
})
