import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { RssSource } from "../sources/rss.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"
import { MockScorer } from "../scorers/mock.js"
import { createMcpHandler } from "../mcp.js"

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
	const engine = new Engine({
		db,
		sources: [{
			name: "MockPollSource",
			sourceId: "RSS",
			allowDomainMatch: true,
			matchesUrl: RssSource.matchesUrl,
			fetchArticles: async function () {
				executionOrder.push("poll:fetch")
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
				await new Promise(function (r) { setTimeout(r, 15) })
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
	assert.deepEqual(executionOrder, [
		"score:start:art_hist_1",
		"score:end:art_hist_1",
		"score:start:art_live_2",
		"score:end:art_live_2",
		"poll:fetch",
		"score:start:art_poll_3",
		"score:end:art_poll_3"
	], "backfillTopic, ingestArticles, and runPollCycle must execute strictly sequentially in queue order")
	const logs = db.logs.list({ topicId: "AAPL", event: "analyzed" })
	assert.equal(logs.length, 3, "All 3 articles must be preserved in analyzed logs without backfill wiping live ingested logs")
	engine.stop()
})
