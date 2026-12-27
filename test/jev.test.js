import test from "node:test"
import assert from "node:assert/strict"
import { JevScorer, JEV_MIN_DELTA, mapJevScoreToDelta } from "../scorers/jev.js"
import { createDb } from "../db/index.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"

test("JevScorer maps Jev System 1 score rubric via quadratic curve, directional bucket confidence, and JEV_MIN_DELTA floor", async function() {
	const scorer = new JevScorer("test-key", "jev-latest", {
		articleFetch: null,
		fetch: async function() {
			return {
				ok: true,
				json: async function() {
					return {
						answers: {
							t_0_match: { noul: 0.92 },
							t_0_score: { score: 3.5, confidence: 0.88 }
						}
					}
				}
			}
		}
	})
	assert.equal(JEV_MIN_DELTA, 0.01)
	const res = await scorer.evaluateAnalysis("AAPL", null, { id: "a1", title: "Apple beats Q3 earnings", content: "Revenue up 15%" }, { match: "Match AAPL", score: "Score earnings" })
	assert.equal(res.match, true)
	assert.equal(res.score_delta, 0.5625)
	assert.equal(res.confidence, 0.88)
	assert.deepEqual(res.metadata_json, {
		jev: {
			noul: 0.92,
			match: { noul: 0.92 },
			raw_score: 3.5,
			score: { score: 3.5, confidence: 0.88 }
		}
	})
	assert.equal(mapJevScoreToDelta(2.0), 0.0)
	assert.equal(mapJevScoreToDelta(2.19), 0.0)
	assert.equal(mapJevScoreToDelta(1.81), 0.0)
	assert.equal(mapJevScoreToDelta(2.2), 0.01)
	assert.equal(mapJevScoreToDelta(1.8), -0.01)
	assert.equal(mapJevScoreToDelta(2.3), 0.0225)
	assert.equal(mapJevScoreToDelta(1.7), -0.0225)
	assert.equal(mapJevScoreToDelta(3.0), 0.25)
	assert.equal(mapJevScoreToDelta(1.0), -0.25)
	assert.equal(mapJevScoreToDelta(4.0), 1.0)
	assert.equal(mapJevScoreToDelta(0.0), -1.0)
	const splitBucketScorer = new JevScorer("test-key", "jev-latest", {
		articleFetch: null,
		fetch: async function() {
			return {
				ok: true,
				json: async function() {
					return {
						answers: {
							t_0_match: { noul: 0.99 },
							t_0_score: {
								score: 0.84,
								confidence: 0.29,
								probabilities: { "0": 0.40, "1": 0.39, "2": 0.18, "3": 0.02, "4": 0.01 }
							}
						}
					}
				}
			}
		}
	})
	const splitRes = await splitBucketScorer.evaluateAnalysis("NVDA", null, { id: "a2", title: "NVIDIA Announces CEO Transition", content: "Jensen Huang steps down as CEO." }, { match: "Match NVDA", score: "Score NVDA" })
	assert.equal(splitRes.score_delta, -0.3364, "Split -1.0/-0.5 probability mass must NOT be crushed by low single-bucket confidence")
	assert.equal(splitRes.confidence, 0.79, "Confidence must reflect directional negative mass (0.40 + 0.39)")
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
		assert.equal(resReject.score_delta, 0, "Stage-2 rejection must normalize score_delta to 0")
		assert.equal(resReject.confidence, 0.95, "Stage-2 rejection must preserve valid stage-2 confidence")
		assert.equal(resReject.entities, null, "Entities must be null on rejection")
		assert.equal(resReject.reason, "False positive: no insider transaction occurred")
		const resNull = resultsMap.get("extract_null")
		assert.ok(resNull, "Should record result for extract_null")
		assert.equal(resNull.match, false, "Stage-2 null result must reject topic match")
		assert.equal(resNull.score_delta, 0, "Stage-2 null rejection must normalize score_delta to 0")
		assert.equal(resNull.confidence, 0.1, "Stage-2 null rejection must fall back to 1 - noul confidence")
		assert.equal(resNull.entities, null, "Entities must be null on null Stage-2 result")
	} finally {
		db.close()
	}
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
