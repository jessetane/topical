import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { SubscriptionIndex } from "../resolver.js"
import { resolveEffectiveTopic, computeBurstDampedDelta, BURST_HALF_LIFE_MS } from "../topic.js"
import { JevScorer, mapJevScoreToDelta } from "../scorers/jev.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"
import { Synthesizer } from "../synthesizer.js"
import { RssSource, SecSource, partitionTopicSources, syncFeedSchedules } from "../sources/index.js"
import { get as getTopic } from "../api/topics.js"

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

test("Flattened Topic Schema: top-level match, score, score_formula, extract, synthesize resolve cleanly", function() {
	const db = createDb(":memory:")
	const created = db.topics.upsert({
		id: "FLAT_TOPIC",
		owner_id: "",
		name: "Flat Ergonomic Topic",
		sources: ["https://example.com/rss"],
		match: "Match flat topic catalysts",
		score: "Score flat topic impact from -1 to +1",
		extract: { company: "string" },
		synthesize: "Synthesize flat topic narrative"
	})
	assert.equal(created.match, "Match flat topic catalysts")
	assert.equal(created.score, "Score flat topic impact from -1 to +1")
	assert.deepEqual(created.extract, { company: "string" })
	assert.equal(created.synthesize, "Synthesize flat topic narrative")
	const effective = resolveEffectiveTopic(created, db)
	assert.equal(effective.match, "Match flat topic catalysts")
	assert.equal(effective.score, "Score flat topic impact from -1 to +1")
	assert.equal(effective.synthesize, "Synthesize flat topic narrative")
	db.close()
})

test("JevScorer: 1 Article : K Topics single-request System 1 evaluation + System 2 conditional extraction", async function() {
	let systemOneCalls = 0
	let geminiCalls = 0
	const mockFetch = async function(url, opts) {
		systemOneCalls++
		const body = JSON.parse(opts.body)
		const answers = {}
		for (const [k, q] of Object.entries(body.questions)) {
			if (q.type === "noul") {
				answers[k] = { noul: k.includes("0") ? 0.91 : 0.12, question: q.question }
			} else if (q.type === "score") {
				answers[k] = { score: 3.6, confidence: 0.89, legend: { "0": "verbose legend that must be stripped" }, instructions: q.instructions }
			}
		}
		return {
			ok: true,
			json: async function() { return { answers } }
		}
	}
	const mockGeminiScorer = {
		apiKey: "mock-gemini-key",
		evaluateAnalysis: async function() {
			geminiCalls++
			return {
				match: true,
				summary: "Microsoft signed a 20-year PPA with Constellation Energy for 2GW.",
				entities: { partner: "Constellation Energy", capacity_mw: 2000 }
			}
		}
	}
	const scorer = new JevScorer("test-key", "jev-latest", {
		fetch: mockFetch,
		articleFetch: null,
		geminiScorer: mockGeminiScorer
	})
	const multiRes = await scorer.evaluateArticleMultiTopic(
		{ id: "art_jev_1", title: "Microsoft signs 2GW nuclear deal", content: "Constellation Energy to power Azure data centers." },
		[
			{
				topicRef: "MSFT",
				topic: {
					id: "MSFT",
					name: "Microsoft",
					match: "Microsoft cloud news",
					score: "Score AI infrastructure deals",
					extract: { partner: "string", capacity_mw: "number" }
				}
			},
			{
				topicRef: "UNRELATED",
				topic: {
					id: "UNRELATED",
					name: "Unrelated",
					match: "Apparel news",
					score: "Score retail sales"
				}
			}
		]
	)
	assert.equal(systemOneCalls, 1, "Multi-topic evaluation must execute in 1 single System 1 request for both topics")
	assert.equal(geminiCalls, 1, "Gemini System 2 extraction must only be invoked for matched topic with extract schema")
	const msftEval = multiRes.get("MSFT")
	const unrelEval = multiRes.get("UNRELATED")
	assert.equal(msftEval.match, true)
	assert.equal(msftEval.score_delta, 0.64)
	assert.deepEqual(msftEval.entities, { partner: "Constellation Energy", capacity_mw: 2000 })
	assert.deepEqual(msftEval.metadata_json, {
		jev: {
			noul: 0.91,
			match: { noul: 0.91 },
			raw_score: 3.6,
			score: { score: 3.6, confidence: 0.89 }
		}
	})
	assert.equal(unrelEval.match, false)
	assert.equal(unrelEval.score_delta, 0.0)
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

test("Engine Unified 1 Article : K Topics Jev pass: evaluates routing and scoring in 1 single System 1 call", async function() {
	let systemOneCalls = 0
	const mockFetch = async function(url, opts) {
		systemOneCalls++
		const body = JSON.parse(opts.body)
		const answers = {}
		for (const [k, q] of Object.entries(body.questions)) {
			if (q.type === "noul") {
				answers[k] = { noul: q.instructions.includes("NVDA") ? 0.92 : 0.15 }
			} else if (q.type === "score") {
				answers[k] = { score: 3.4, confidence: 0.91 }
			}
		}
		return {
			ok: true,
			json: async function() { return { answers } }
		}
	}
	const engine = new Engine({
		dbPath: ":memory:",
		engineConfig: { lazy_synthesis: true },
		scorer: new Scorer(new JevScorer("test-key", "jev-latest", { fetch: mockFetch, articleFetch: null, geminiScorer: { apiKey: "" } }))
	})
	engine.db.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA", extends: "equity", meta: { tickers: ["NVDA"] } })
	engine.db.topics.upsert({ id: "AMD", owner_id: "", name: "AMD", extends: "equity", meta: { tickers: ["AMD"] } })
	engine.addWatchedTopic("NVDA")
	engine.addWatchedTopic("AMD")
	await engine.ingestArticles([{
		id: "art_unified_1",
		url: "https://example.com/unified1",
		title: "NVIDIA Blackwell shipments accelerate",
		content: "Hyperscaler deployments of Blackwell racks beat expectations.",
		source: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: Date.now()
	}])
	assert.equal(systemOneCalls, 1, "Unified Jev path must make exactly 1 HTTP request for both routing and scoring across all K candidate topics")
	const nvdaState = engine.db.topicState.get("NVDA", "")
	const amdState = engine.db.topicState.get("AMD", "")
	assert.equal(nvdaState.score, 0.4542)
	assert.equal(nvdaState.last_routed_seq, 1)
	assert.equal(amdState.last_routed_seq, 1)
	const aLogs = engine.db.logs.list({ event: "analyzed", isAdmin: true })
	assert.equal(aLogs.length, 1)
	assert.equal(aLogs[0].topic_id, "NVDA")
	assert.deepEqual(aLogs[0].metadata_json, {
		jev: {
			noul: 0.92,
			match: { noul: 0.92 },
			raw_score: 3.4,
			score: { score: 3.4, confidence: 0.91 }
		}
	})
	engine.stop()
})

test("JevScorer: engine-level threshold, >50 topics two-pass batch chunking, and fail-loud when Gemini key is absent on extract schema", async function() {
	let fetchCalls = 0
	const askedKeys = []
	const mockFetch = async function(url, opts) {
		fetchCalls++
		const body = JSON.parse(opts.body)
		const answers = {}
		for (const [k, q] of Object.entries(body.questions)) {
			askedKeys.push(k)
			if (q.type === "noul") {
				answers[k] = { noul: k === "t_0_match" ? 0.55 : 0.65 }
			} else if (q.type === "score") {
				answers[k] = { score: 3.0, confidence: 0.85 }
			}
		}
		return {
			ok: true,
			json: async function() { return { answers } }
		}
	}
	const scorer = new JevScorer("test-key", "jev-latest", {
		fetch: mockFetch,
		articleFetch: null,
		threshold: 0.6,
		maxTopicsPerCall: 50
	})
	const topicsList = []
	for (let i = 0; i < 65; i++) {
		topicsList.push({
			topicRef: `TOPIC_${i}`,
			topic: {
				id: `TOPIC_${i}`,
				name: `Topic ${i}`,
				score: "Score catalyst"
			}
		})
	}
	const resMap = await scorer.evaluateArticleMultiTopic(
		{ id: "art_chunk_1", title: "Market update", content: "Broad catalyst across sectors" },
		topicsList
	)
	assert.equal(fetchCalls, 4, "65 rubric topics with maxTopicsPerCall=50 must run 2 noul chunks + 2 matched score chunks")
	assert.ok(!askedKeys.includes("t_0_score"), "Two-pass JevScorer must omit score question for non-matching TOPIC_0")
	assert.ok(askedKeys.includes("t_1_score"), "Two-pass JevScorer must send score question for matched TOPIC_1")
	assert.equal(resMap.get("TOPIC_0").match, false, "Engine threshold 0.6 must reject noul=0.55")
	assert.equal(resMap.get("TOPIC_1").match, true, "Engine threshold 0.6 must accept noul=0.65")
	assert.equal(resMap.get("TOPIC_1").score_delta, 0.25)
	assert.equal(resMap.get("TOPIC_64").match, true)
	const prevGemKey = process.env.GEMINI_API_KEY
	const prevScorerKey = process.env.SCORER_API_KEY
	delete process.env.GEMINI_API_KEY
	delete process.env.SCORER_API_KEY
	try {
		const failLoudScorer = new JevScorer("test-key", "jev-latest", {
			fetch: mockFetch,
			articleFetch: null,
			threshold: 0.5,
			engineConfig: { scorer: { api_key: "" }, gemini: { api_key: "" } }
		})
		await assert.rejects(
			async function() {
				await failLoudScorer.evaluateArticleMultiTopic(
					{ id: "art_extract_no_key", title: "Deal news", content: "Acquisition announced" },
					[{
						topicRef: "EXTRACT_TOPIC",
						topic: {
							id: "EXTRACT_TOPIC",
							name: "Extract Topic",
							score_formula: "val * 0.5",
							extract: { val: "number" }
						}
					}]
				)
			},
			/\[GeminiScorer\] No API key available/,
			"JevScorer must fail loud when Stage-2 extract schema is required and Gemini API key is missing"
		)
	} finally {
		if (prevGemKey !== undefined) process.env.GEMINI_API_KEY = prevGemKey
		if (prevScorerKey !== undefined) process.env.SCORER_API_KEY = prevScorerKey
	}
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

test("JevScorer stateless scoring: omits prior state/catalysts, passes full content, and includes Author & Source credibility rubric", async function() {
	let capturedBody = null
	const mockFetch = async function(url, opts) {
		capturedBody = JSON.parse(opts.body)
		return {
			ok: true,
			json: async function() {
				return {
					answers: {
						t_0_match: { noul: 0.94 },
						t_0_score: { score: 2.0, confidence: 0.99 }
					}
				}
			}
		}
	}
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		description: "Semiconductor designer of data center GPUs and AI accelerators.",
		extends: "equity",
		meta: { tickers: ["NVDA"] }
	})
	db.topicState.upsert({
		topic_id: "NVDA",
		owner_id: "",
		score: 0.72,
		confidence: 0.91,
		thesis: "Hyperscaler demand for Blackwell GPUs is accelerating.",
		top_drivers: ["Microsoft 100k Blackwell GPU order", "CoWoS capacity expansion"],
		updated_at: Date.now() - 3600000
	})
	const longParagraph = Array.from({ length: 800 }, function(_, i) { return `word${i + 1}` }).join(" ")
	const scorer = new Scorer(new JevScorer("test-key", "jev-latest", {
		fetch: mockFetch,
		articleFetch: null,
		geminiScorer: {
			apiKey: "",
			evaluateAnalysis: async function() {
				return { match: true, confidence: 0.91, entities: { gallery_name: "Chelsea Space" }, summary: "Gallery listing matched" }
			}
		}
	}))
	const evalRes = await scorer.evaluateArticleAcrossTopics(
		db,
		{
			id: "art_stateless_1",
			url: "https://example.com/stateless1",
			title: "Wall Street equities rally as cloud capex outlook improves",
			content: `Wall Street investment banks issued notes reacting to cloud infrastructure commitments. ${longParagraph}`,
			source: "StockTwits (via Benzinga)",
			author: "@chartmaster (14200 followers)",
			published_at: Date.now()
		},
		["NVDA"]
	)
	assert.ok(capturedBody, "Jev request body should be captured")
	assert.ok(capturedBody.state.includes("Source: StockTwits (via Benzinga)"), "stateText must include Source")
	assert.ok(capturedBody.state.includes("Author: @chartmaster (14200 followers)"), "stateText must include Author when present")
	assert.ok(capturedBody.state.includes("word800"), "stateText must include full untruncated article content")
	const matchQ = capturedBody.questions.t_0_match
	const scoreQ = capturedBody.questions.t_0_score
	assert.ok(matchQ.instructions.includes("Semiconductor designer"), "Match instructions must include topic description alongside template match rules")
	assert.ok(scoreQ, "Score question must be generated for NVDA")
	assert.ok(scoreQ.instructions.includes("Semiconductor designer"), "Score instructions must include topic description alongside template score rules")
	assert.ok(!scoreQ.instructions.includes("Prior State:"), "Stateless score instructions must NOT include Prior State")
	assert.ok(!scoreQ.instructions.includes("Recent Catalysts:"), "Stateless score instructions must NOT include Recent Catalysts")
	assert.ok(Array.isArray(scoreQ.criteria) && scoreQ.criteria.length === 5, "Score question must provide 5-bucket criteria")
	assert.equal(evalRes.length, 1)
	assert.equal(evalRes[0].score_delta, 0.0, "Score 2.0 maps to 0.0 delta")
	assert.equal(evalRes[0].applied, false, "Score 2.0 zero-delta does not mutate topic_state")
	assert.ok(evalRes[0].analyzed, "Score 2.0 zero-delta matched article still returns analyzed object and persists analyzed log")
	const logs = db.logs.list({ topicId: "NVDA", event: "analyzed", isAdmin: true })
	assert.equal(logs.length, 1, "Zero-delta matched article must persist analyzed log")
	assert.equal(logs[0].score_delta, 0)
	assert.deepEqual(logs[0].metadata_json, {
		jev: {
			noul: 0.94,
			match: { noul: 0.94 },
			raw_score: 2.0,
			score: { score: 2.0, confidence: 0.99 }
		}
	})
	await scorer.evaluateArticleAcrossTopics(
		db,
		{
			id: "art_stateless_theme_1",
			url: "https://example.com/stateless-theme1",
			title: "FOMC minutes show hawkish rate consensus",
			content: "Federal Reserve officials signaled rates will remain restrictive.",
			source: "Reuters",
			published_at: Date.now()
		},
		["monetary_policy"]
	)
	const themeScoreQ = capturedBody.questions.t_0_score
	assert.ok(themeScoreQ, "Score question must be generated for monetary_policy")
	assert.ok(themeScoreQ.instructions.includes("central bank monetary policy"), "Child theme directional score rules must be included")
	assert.ok(themeScoreQ.instructions.includes("Scale score_delta by source and author credibility"), "Child theme overriding score must still enforce source and author credibility guidance")
	await scorer.evaluateArticleAcrossTopics(
		db,
		{
			id: "art_stateless_unscored_extract",
			url: "https://example.com/gallery-week",
			title: "This Week in Chelsea Galleries: 5 Figurative Painting Shows Opening Thursday",
			content: "Five solo exhibitions of figurative oil paintings open this Thursday across Chelsea.",
			source: "Hyperallergic",
			published_at: Date.now()
		},
		[{
			id: "NYC_GALLERY_SHOWS",
			owner_id: "usr_1",
			name: "NYC Gallery Shows",
			match: "Match announcements, reviews, and weekly event listings for NYC gallery openings.",
			extract: { gallery_name: "string" }
		}]
	)
	assert.equal(capturedBody.questions.t_0_score, undefined, "Unscored extraction topic must not generate a score question")
	db.close()
})

test("JevScorer Stage-2 extraction rejection: returns match false when geminiScorer rejects or returns null", async function() {
	const db = createDb(":memory:")
	try {
		const jev = new JevScorer("test-key", "jev-latest", {
			articleFetch: null,
			fetch: async function() {
				return {
					ok: true,
					status: 200,
					json: async function() {
						return {
							answers: {
								t_0_match: { noul: 0.85 },
								t_1_match: { noul: 0.90 }
							}
						}
					}
				}
			},
			engineConfig: { gemini: { api_key: "dummy-gemini-key" } }
		})
		jev.geminiScorer.evaluateAnalysis = async function(topicRef) {
			if (topicRef === "extract_reject") {
				return { match: false, reason: "False positive: no insider transaction occurred", confidence: 0.95 }
			}
			return null
		}
		const article = {
			id: "art_stage2_reject",
			title: "Company mentions executive compensation policy",
			content: "Annual proxy routine disclosure.",
			published_at: Date.now()
		}
		const resultsMap = await jev.evaluateArticleMultiTopic(article, [
			{
				topicRef: "extract_reject",
				topic: { id: "extract_reject", name: "Insider Buy", match: "Form 4 insider buy", extract: { insider: "string" } },
				db
			},
			{
				topicRef: "extract_null",
				topic: { id: "extract_null", name: "M&A Deal", match: "Definitive merger agreement", extract: { acquirer: "string" } },
				db
			}
		])
		const resReject = resultsMap.get("extract_reject")
		assert.ok(resReject, "Should record result for extract_reject")
		assert.equal(resReject.match, false, "Stage-2 match: false must reject topic match")
		assert.equal(resReject.entities, null, "Entities must be null on rejection")
		assert.equal(resReject.reason, "False positive: no insider transaction occurred")
		const resNull = resultsMap.get("extract_null")
		assert.ok(resNull, "Should record result for extract_null")
		assert.equal(resNull.match, false, "Stage-2 null result must reject topic match")
		assert.equal(resNull.entities, null, "Entities must be null on null Stage-2 result")
	} finally {
		db.close()
	}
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

test("JevScorer two-pass optimization: skips Pass 2 entirely when zero topics match noul", async function() {
	const batches = []
	const mockFetch = async function(url, opts) {
		assert.ok(opts.signal instanceof AbortSignal, "JevScorer must attach an AbortSignal timeout")
		const body = JSON.parse(opts.body)
		batches.push(Object.keys(body.questions))
		const answers = {}
		for (const [k, q] of Object.entries(body.questions)) {
			if (q.type === "noul") answers[k] = { noul: 0.12 }
			else answers[k] = { score: 3.0, confidence: 0.9 }
		}
		return { ok: true, json: async function() { return { answers } } }
	}
	const scorer = new JevScorer("test-key", "jev-latest", { fetch: mockFetch, articleFetch: null, threshold: 0.5 })
	const topicsList = Array.from({ length: 6 }, function(_, i) {
		return { topicRef: `THEME_${i}`, topic: { id: `THEME_${i}`, name: `Theme ${i}`, score: "Score directional shift" } }
	})
	const resMap = await scorer.evaluateArticleMultiTopic(
		{ id: "art_nomatch_1", title: "Local bakery wins pastry award", content: "Neighborhood competition results." },
		topicsList
	)
	assert.equal(batches.length, 1, "Zero-match batch of >=4 rubric topics must make only 1 HTTP call (Pass 1 noul only)")
	assert.ok(batches[0].every(function(k) { return k.endsWith("_match") }), "Pass 1 must send only lightweight noul questions")
	assert.equal(resMap.get("THEME_0").match, false)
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

test("JevScorer Stage-2 lazy full-article hydration fetches once only for matched extraction topics with short content", async function() {
	let htmlFetchCalls = 0
	const extractedPayloads = []
	const mockJevFetch = async function(url, opts) {
		const body = JSON.parse(opts.body)
		const answers = {}
		for (const [k, q] of Object.entries(body.questions)) {
			if (q.type === "noul") {
				answers[k] = { noul: k.startsWith("t_2_") ? 0.1 : 0.92 }
			}
		}
		return {
			ok: true,
			status: 200,
			json: async function() { return { answers } }
		}
	}
	const mockArticleFetch = async function(url) {
		htmlFetchCalls++
		return {
			ok: true,
			status: 200,
			headers: { get: function() { return "text/html; charset=utf-8" } },
			text: async function() {
				return `<html><body><article><p>A major solo painting exhibition by Elena Vance opens November 29 at Mercer Space, 142 Mercer Street in SoHo. The twelve large-scale oil portraits examine urban facades, with an opening reception from 6:00 PM to 8:00 PM curated by Jonas Reed.</p></article></body></html>`
			}
		}
	}
	const mockGemini = {
		apiKey: "mock-key",
		evaluateAnalysis: async function(topicRef, _state, article) {
			extractedPayloads.push({ topicRef, content: article.content })
			return {
				match: true,
				confidence: 0.94,
				summary: "Solo painting show at Mercer Space.",
				entities: { gallery_name: "Mercer Space", address: "142 Mercer Street" }
			}
		}
	}
	const jev = new JevScorer("test-key", "jev-latest", {
		fetch: mockJevFetch,
		articleFetch: mockArticleFetch,
		geminiScorer: mockGemini
	})
	const shortArt = {
		id: "art_lazy_1",
		url: "https://artblog.example.com/elena-vance-show",
		title: "Elena Vance at Mercer Space",
		content: "Short teaser preview.",
		published_at: Date.now()
	}
	const resMap = await jev.evaluateArticleMultiTopic(shortArt, [
		{ topicRef: "u1/ART_A", topic: { id: "ART_A", owner_id: "u1", match: "Art show", extract: { gallery_name: "string" } } },
		{ topicRef: "u1/ART_B", topic: { id: "ART_B", owner_id: "u1", match: "Oil painting", extract: { address: "string" } } },
		{ topicRef: "u1/REJECTED_EXTRACT", topic: { id: "REJECTED_EXTRACT", owner_id: "u1", match: "Biotech", extract: { trial: "string" } } }
	])
	assert.equal(htmlFetchCalls, 1, "Multiple matched extraction topics must share one single lazy HTML fetch")
	assert.equal(extractedPayloads.length, 2)
	assert.ok(extractedPayloads[0].content.includes("142 Mercer Street"), "Stage-2 extraction must receive hydrated full text")
	assert.equal(resMap.get("u1/ART_A").entities.gallery_name, "Mercer Space")
	assert.equal(resMap.get("u1/REJECTED_EXTRACT").match, false)
	htmlFetchCalls = 0
	extractedPayloads.length = 0
	await jev.evaluateArticleMultiTopic(shortArt, [
		{ topicRef: "u1/NO_EXTRACT", topic: { id: "NO_EXTRACT", owner_id: "u1", match: "Art show" } }
	])
	assert.equal(htmlFetchCalls, 0, "Topics without extract schema must never trigger HTML hydration")
	const fullArt = {
		id: "art_lazy_full",
		url: "https://artblog.example.com/already-full",
		title: "Long content:encoded item",
		content: "Full exhibition review details already delivered via RSS feed body. ".repeat(30),
		published_at: Date.now()
	}
	await jev.evaluateArticleMultiTopic(fullArt, [
		{ topicRef: "u1/ART_A", topic: { id: "ART_A", owner_id: "u1", match: "Art show", extract: { gallery_name: "string" } } }
	])
	assert.equal(htmlFetchCalls, 0, "Articles already containing >= 1500 chars must skip redundant HTTP hydration")
})

test("JevScorer pre-score hydration: short/truncated RSS snippets hydrate consistently, re-verify match + dedup on full text, and reject unhydratable chopped stubs", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "INFRA", owner_id: "", name: "Grid Infrastructure", match: "Power grid equipment announcements", score: "Score grid expansion" })
	let htmlFetches = 0
	const jevBodies = []
	let nextHtml = ""
	const mockJevFetch = async function(_url, opts) {
		const body = JSON.parse(opts.body)
		jevBodies.push(body)
		const answers = {}
		for (const [k, q] of Object.entries(body.questions)) {
			if (q.type === "noul") {
				if (k.startsWith("dup_")) {
					const hasSharedHydrated = body.state.includes("eighteen regional substations") && body.state.indexOf("eighteen regional substations") !== body.state.lastIndexOf("eighteen regional substations")
					answers[k] = { noul: hasSharedHydrated ? 0.94 : 0.05 }
				} else if (body.state.includes("Local bake sale")) {
					answers[k] = { noul: 0.08 }
				} else if (body.state.includes("Pure retrospective opinion column")) {
					answers[k] = { noul: 0.14 }
				} else {
					answers[k] = { noul: 0.91 }
				}
			} else if (q.type === "score") {
				answers[k] = {
					score: body.state.includes("eighteen regional substations") ? 3.5 : 3.0,
					confidence: 0.9
				}
			}
		}
		return { ok: true, status: 200, json: async function() { return { answers } } }
	}
	const mockArticleFetch = async function() {
		htmlFetches++
		return {
			ok: true,
			status: 200,
			headers: { get: function() { return "text/html; charset=utf-8" } },
			text: async function() { return nextHtml }
		}
	}
	const isolatedJev = new JevScorer("test-key", "jev-latest", { fetch: mockJevFetch, articleFetch: null })
	assert.equal(isolatedJev.articleFetchImpl, null, "Explicit articleFetch: null disables article hydration fetches")
	const customFetchJev = new JevScorer("test-key", "jev-latest", { fetch: mockJevFetch })
	assert.equal(customFetchJev.articleFetchImpl, globalThis.fetch, "Injecting custom options.fetch leaves articleFetchImpl wired to globalThis.fetch")
	const defaultJev = new JevScorer("test-key", "jev-latest")
	assert.equal(defaultJev.articleFetchImpl, globalThis.fetch, "Default JevScorer must wire globalThis.fetch for live article hydration")
	const scorer = new Scorer(new JevScorer("test-key", "jev-latest", {
		fetch: mockJevFetch,
		articleFetch: mockArticleFetch,
		geminiScorer: { apiKey: "" }
	}))
	const unmatchedTruncated = {
		id: "art_trunc_unmatched",
		url: "https://publisher.example.com/bake-sale",
		title: "Local bake sale raises funds",
		content: "Organizers reported strong turnout across the neighborh",
		published_at: Date.now()
	}
	db.articles.insert(unmatchedTruncated)
	await scorer.evaluateArticleAcrossTopics(db, unmatchedTruncated, ["INFRA"])
	assert.equal(htmlFetches, 0, "Articles rejected in Pass-1 match must never trigger HTML hydration")
	nextHtml = `<html><body><article><p>Paywall teaser stub. Subscribe to continue reading this exclusive report.</p></article></body></html>`
	const paywalledChopped = {
		id: "art_chopped_paywall",
		url: "https://publisher.example.com/paywall-chop",
		title: "GridCo Announces Major Corridor Project",
		content: "GridCo (NYSE: GRD) and regional partner",
		published_at: Date.now()
	}
	db.articles.insert(paywalledChopped)
	jevBodies.length = 0
	const choppedRes = await scorer.evaluateArticleAcrossTopics(db, paywalledChopped, ["INFRA"])
	assert.equal(htmlFetches, 1, "Matched chopped stub attempts hydration once")
	assert.equal(jevBodies.length, 1, "Unhydratable chopped stub must skip Pass-2 blind scoring completely")
	assert.equal(choppedRes[0].match, false, "Unhydratable mid-sentence stub must be rejected rather than scored blind")
	assert.equal(choppedRes[0].score_delta, 0)
	htmlFetches = 0
	jevBodies.length = 0
	const completeWireDispatch = {
		id: "art_complete_wire",
		url: "https://publisher.example.com/wire-brief",
		title: "GridCo commissions 500 MW substation",
		content: "GridCo energized its 500 MW northern substation on Tuesday morning ahead of schedule.",
		published_at: Date.now()
	}
	db.articles.insert(completeWireDispatch)
	const wireRes = await scorer.evaluateArticleAcrossTopics(db, completeWireDispatch, ["INFRA"])
	assert.equal(htmlFetches, 1, "Short 1-sentence RSS item hydrates consistently even on 1 topic")
	assert.equal(wireRes[0].score_delta, 0.2449, "Complete sentence-terminated wire dispatch still scores cleanly when page offers no longer body")
	htmlFetches = 0
	jevBodies.length = 0
	nextHtml = `<html><body><article><p>Pure retrospective opinion column arguing why power utilities deserve higher multiples after last year's rallies without introducing any new project, filing, or data release across the sector.</p></article></body></html>`
	const baitAndSwitch = {
		id: "art_bait_switch",
		url: "https://publisher.example.com/opinion-trap",
		title: "GridCo Faces $4B Transmission Reckoning",
		content: "Analysts weigh in on GridCo's regional transmission corridor plans.",
		published_at: Date.now()
	}
	db.articles.insert(baitAndSwitch)
	const baitRes = await scorer.evaluateArticleAcrossTopics(db, baitAndSwitch, ["INFRA"])
	assert.equal(htmlFetches, 1)
	assert.equal(baitRes[0].match, false, "Pass-2 match re-verification on hydrated text must catch bait-and-switch opinion pieces")
	assert.equal(baitRes[0].score_delta, 0)
	htmlFetches = 0
	jevBodies.length = 0
	nextHtml = `<html><body><article><p>GridCo announced a $1.8 billion transmission upgrade covering eighteen regional substations and high-voltage transformers scheduled for commissioning in Q3, expanding regional transfer capacity by 3.2 gigawatts across the corridor.</p></article></body></html>`
	const truncatedMatch = {
		id: "art_trunc_match",
		url: "https://publisher.example.com/grid-release",
		title: "GridCo Announces $1.8 Billion Transmission Upgrade",
		content: "GridCo today announced a $1.8 billion transmission upgrade covering eighteen regional sub",
		published_at: Date.now()
	}
	db.articles.insert(truncatedMatch)
	const res = await scorer.evaluateArticleAcrossTopics(db, truncatedMatch, ["INFRA"])
	assert.equal(htmlFetches, 1, "Matched truncated RSS snippet must hydrate full HTML once before Pass-2 scoring")
	assert.ok(Object.keys(jevBodies[jevBodies.length - 1].questions).includes("t_0_match"), "Pass-2 after hydration upgrade must re-verify match alongside score")
	assert.ok(jevBodies[jevBodies.length - 1].state.includes("eighteen regional substations"), "Pass-2 must evaluate hydrated full article text")
	assert.equal(res[0].analyzed.score_delta, 0.5625, "Hydrated Pass-2 raw score 3.5 maps to +0.5625")
	assert.ok(res[0].score_delta > 0.15 && res[0].isShift === true, "Hydrated article shifts topic state positively")
	assert.ok(db.articles.get("art_trunc_match").content.includes("3.2 gigawatts"), "Hydrated full text must be persisted back to SQLite articles.content")
	htmlFetches = 0
	const vagueStandfirstRewrite = {
		id: "art_vague_standfirst_dup",
		url: "https://syndicator.example.com/power-corridor-news",
		title: "Major Northeast Power Corridor Set for Multi-Gigawatt Expansion",
		content: "Regional utility executives outlined capital plans on Tuesday.",
		published_at: Date.now()
	}
	db.articles.insert(vagueStandfirstRewrite)
	const dupRes = await scorer.evaluateArticleAcrossTopics(db, vagueStandfirstRewrite, ["INFRA"])
	assert.equal(htmlFetches, 1, "Vague standfirst rewrite that misses short-text FTS recall hydrates full text")
	assert.equal(dupRes[0].duplicate, true, "Post-hydration dedup re-check must catch syndicated rewrite once full body is hydrated")
	const selfContainedArt = {
		id: "art_long_rss",
		url: "https://publisher.example.com/full-rss-entry",
		title: "GridCo files Q4 interconnection queue update",
		content: "GridCo filed its quarterly interconnection report covering regional substations and turbine hookups. ".repeat(10),
		published_at: Date.now()
	}
	db.articles.insert(selfContainedArt)
	htmlFetches = 0
	await scorer.evaluateArticleAcrossTopics(db, selfContainedArt, ["INFRA"])
	assert.equal(htmlFetches, 0, "RSS entries already >= 800 chars with clean sentence termination skip pre-score HTTP fetch")
	db.close()
})
