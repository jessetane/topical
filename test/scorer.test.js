import test from "node:test"
import assert from "node:assert/strict"
import { evaluateFormula, MAX_SCORE_MAG, scoreToLatent, decayScore, applyScoreDelta, applyConfidenceUpdate, applyLeafShift, computeDynamicHalfLifeMs, SILENCE_HALF_LIFE_MS, MAX_HALF_LIFE_MS } from "../topic.js"
import { Engine } from "../index.js"
import { Scorer, createDefaultScorerProvider } from "../scorer.js"
import { Synthesizer } from "../synthesizer.js"
import { BaseScorer, normalizeEntities, buildResponseJsonSchema } from "../scorers/base.js"
import { JevScorer, mapJevScoreToDelta } from "../scorers/jev.js"
import { GeminiScorer } from "../scorers/gemini.js"
import { createDb } from "../db/index.js"
import { list, get } from "../api/topics.js"
import { MockScorer } from "../scorers/mock.js"

test("BaseScorer validates analysis output against boolean match, float confidence, and bounded score_delta", function() {
	const scorer = new BaseScorer("TestScorer")
	const baseValid = {
		match: true,
		confidence: 0.7,
		summary: "Valid thesis",
		score_delta: 0.1,
		reason: "Valid reason"
	}
	assert.equal(scorer.validateAnalysisOutput(baseValid), true)
	assert.equal(baseValid.score_delta, 0.1)
	assert.equal(baseValid.match, true)

	const nonMatch = {
		match: false,
		reason: "Irrelevant news"
	}
	assert.equal(scorer.validateAnalysisOutput(nonMatch), true)
	assert.equal(nonMatch.match, false)
	assert.equal(nonMatch.score_delta, 0.0)

	assert.throws(function() {
		scorer.validateAnalysisOutput({ match: "invalid_bool", reason: "test" })
	}, /'match' field must be a boolean/)

	assert.throws(function() {
		scorer.validateAnalysisOutput({ match: true, confidence: 1.5, reason: "test" })
	}, /'confidence' must be a number between 0.0 and 1.0/)
})

test("Provider concurrency defaults: Jev uses 10, Gemini uses 3, with override support", function() {
	const jevScorer = new JevScorer(null, null, { engineConfig: { scorer: {} } })
	assert.equal(jevScorer.concurrency, 10)

	const geminiScorer = new GeminiScorer("dummy-key", null, { engineConfig: { scorer: {} } })
	assert.equal(geminiScorer.concurrency, 3)

	const customJev = new JevScorer(null, null, { concurrency: 2, engineConfig: { scorer: {} } })
	assert.equal(customJev.concurrency, 2)

	const nativeSynth = new Synthesizer({ provider: "native" })
	assert.equal(nativeSynth.concurrency, 1)

	const geminiSynth = new Synthesizer({ provider: "gemini" })
	assert.equal(geminiSynth.concurrency, 3)

	const customSynth = new Synthesizer({ provider: "native", concurrency: 4 })
	assert.equal(customSynth.concurrency, 4)
})

test("GeminiScorer ignores scorer.model when engineConfig targets another provider", function() {
	const prev = process.env.SCORER_MODEL
	delete process.env.SCORER_MODEL
	try {
		const fallbackDefault = new GeminiScorer("dummy-key", null, { engineConfig: { scorer: { provider: "jev", model: "jev-latest" } } })
		assert.equal(fallbackDefault.model, "gemini-2.5-flash")
		const fallbackGeminiCfg = new GeminiScorer("dummy-key", null, { engineConfig: { scorer: { provider: "jev", model: "jev-latest" }, gemini: { model: "gemini-2.5-pro" } } })
		assert.equal(fallbackGeminiCfg.model, "gemini-2.5-pro")
		const explicitGeminiScorer = new GeminiScorer("dummy-key", null, { engineConfig: { scorer: { provider: "gemini", model: "gemini-2.5-flash-lite" } } })
		assert.equal(explicitGeminiScorer.model, "gemini-2.5-flash-lite")
	} finally {
		if (prev !== undefined) process.env.SCORER_MODEL = prev
	}
})

test("Scorer applies temporal elasticity / decay and symmetric additive score deltas based on article published_at", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "TEST_DECAY_LEAF",
		owner_id: "",
		match: "Test match",
		score: "Score delta"
	})
	const t0 = 1700000000000
	db.topicState.upsert({
		topic_id: "TEST_DECAY_LEAF",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		thesis: "Initial bullish thesis",
		updated_at: t0
	})
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, { match: true, score_delta: 0.10, summary: "New event" })
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider, { dedup: false })
	const t1 = t0 + (14 * 86400000)
	const art1 = {
		id: "art_1",
		title: "14 Days Later Article",
		content: "Positive progress",
		published_at: t1
	}
	const res1 = await scorer.evaluateArticle(db, "TEST_DECAY_LEAF", art1)
	assert.equal(res1.state.score, 0.4805)
	assert.equal(res1.score_delta, 0.0805)
	assert.equal(res1.analyzed.old_score, 0.40)
	assert.equal(res1.analyzed.new_score, 0.4805)
	const logs1 = db.logs.getRecentForTopic("TEST_DECAY_LEAF", "", 10)
	assert.equal(logs1.length, 1)
	assert.equal(logs1[0].old_score, 0.40)
	assert.equal(logs1[0].new_score, 0.4805)
	assert.equal(logs1[0].score_delta, 0.0805)
	const t2 = t1 + (28 * 86400000)
	const art2 = {
		id: "art_2",
		title: "28 Days Later Article",
		content: "Another catalyst",
		published_at: t2
	}
	const res2 = await scorer.evaluateArticle(db, "TEST_DECAY_LEAF", art2)
	assert.equal(res2.state.score, 0.2172)
	const t3 = t2 + 86400000
	const art3 = {
		id: "art_3_rail",
		title: "Asymptotic Rail Compression Article",
		content: "Compress smoothly toward +1.0 without hard rail pinning",
		published_at: t3
	}
	db.topicState.upsert({
		topic_id: "TEST_DECAY_LEAF",
		owner_id: "",
		score: 0.95,
		confidence: 0.9,
		thesis: "Near saturation",
		updated_at: t3
	})
	const res3 = await scorer.evaluateArticle(db, "TEST_DECAY_LEAF", art3)
	assert.equal(res3.state.score, 0.9589)
	assert.equal(res3.score_delta, 0.0089)
	const logs3 = db.logs.getRecentForTopic("TEST_DECAY_LEAF", "", 10)
	const railLog = logs3.find(function(l) { return l.article_id === "art_3_rail" })
	assert.ok(railLog)
	assert.equal(railLog.old_score, 0.95)
	assert.equal(railLog.new_score, 0.9589)
	assert.equal(railLog.score_delta, 0.0089, "logs.score_delta must record compressed appliedDelta so old_score + score_delta === new_score")
	db.close()
})

test("Dynamic frequency decay, on-demand read decay, and symmetric asymptotic tanh/atanh score deltas", async function() {
	assert.equal(MAX_SCORE_MAG, 0.9999)
	assert.equal(scoreToLatent(0), 0.0)
	assert.ok(Number.isFinite(scoreToLatent(1.0)), "scoreToLatent must clamp legacy ±1.0 states to finite latent bounds")
	assert.ok(Number.isFinite(scoreToLatent(-1.0)), "scoreToLatent must clamp legacy ±1.0 states to finite latent bounds")
	assert.equal(applyScoreDelta(0, 0.40), 0.3799)
	assert.equal(applyScoreDelta(0.50, 0.20), 0.6347)
	assert.equal(applyScoreDelta(0.90, 0.50), 0.962)
	assert.equal(applyScoreDelta(-0.90, -0.50), -0.962)
	assert.equal(applyScoreDelta(-0.95, -0.50), -0.9813, "Incremental bearish shock at -0.95 retains smooth headroom instead of crushing to -1.0")
	assert.equal(applyScoreDelta(0.95, 0.50), 0.9813)
	assert.equal(applyScoreDelta(applyScoreDelta(0.95, 0.50), -0.50), 0.95, "Latent tanh/atanh accumulation preserves exact +d / -d reversibility near the rail")
	assert.equal(applyScoreDelta(applyScoreDelta(-0.85, -0.40), 0.40), -0.85)
	assert.equal(applyScoreDelta(0.80, -0.30), 0.6633)
	assert.equal(applyScoreDelta(0.30, -0.50), -0.1882)
	assert.equal(decayScore(0.80, 7 * 86400000, 7 * 86400000), 0.40)
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "TEST_DYNAMIC_DECAY",
		owner_id: "",
		match: "Test match",
		score: "Score delta"
	})
	const t0 = 1700000000000
	db.topicState.upsert({
		topic_id: "TEST_DYNAMIC_DECAY",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const onDemand14d = db.topicState.get("TEST_DYNAMIC_DECAY", "", { now: t0 + 14 * 86400000 })
	assert.equal(onDemand14d.score, 0.40)
	const rawState = db.topicState.get("TEST_DYNAMIC_DECAY", "", { raw: true })
	assert.equal(rawState.score, 0.80)
	const tRef = t0 + 7 * 86400000
	for (let i = 0; i < 10; i++) {
		db.logs.insert({
			event: "analyzed",
			article_id: `art_freq_${i}`,
			topic_id: "TEST_DYNAMIC_DECAY",
			owner_id: "",
			score_delta: 0.1,
			created_at: tRef - (i * 3600000)
		})
	}
	for (let i = 0; i < 20; i++) {
		db.logs.insert({
			event: "analyzed",
			article_id: `art_neutral_${i}`,
			topic_id: "TEST_DYNAMIC_DECAY",
			owner_id: "",
			score_delta: 0,
			created_at: tRef - (i * 1800000)
		})
	}
	assert.equal(db.logs.countMatchedArticlesInWindow("TEST_DYNAMIC_DECAY", "", tRef - 7 * 86400000, tRef), 10, "Neutral score_delta=0 matches must not count toward shift frequency")
	const onDemand7d = db.topicState.get("TEST_DYNAMIC_DECAY", "", { now: tRef })
	assert.equal(onDemand7d.score, 0.40)
	const listStates = db.topicState.list({ now: tRef })
	const listed = listStates.find(function(s) { return s.topic_id === "TEST_DYNAMIC_DECAY" })
	assert.equal(listed.score, 0.40)
	assert.equal(SILENCE_HALF_LIFE_MS, 24 * 3600000)
	assert.equal(computeDynamicHalfLifeMs(20, 0), 3.5 * 86400000)
	assert.equal(computeDynamicHalfLifeMs(20, 24 * 3600000), 7 * 86400000)
	assert.equal(computeDynamicHalfLifeMs(20, 48 * 3600000), 14 * 86400000)
	assert.equal(db.topicState.resolveHalfLifeMs({ id: "TEST_DYNAMIC_DECAY", owner_id: "" }, tRef), 7 * 86400000)
	assert.equal(db.topicState.resolveHalfLifeMs({ id: "TEST_DYNAMIC_DECAY", owner_id: "" }, tRef + 24 * 3600000), 14 * 86400000)
	db.topics.upsert({
		id: "TEST_HIST_PUB",
		owner_id: "",
		match: "Test match",
		score: "Score delta"
	})
	const tHistRef = 1650000000000
	for (let i = 0; i < 10; i++) {
		db.articles.insert({
			id: `art_hist_${i}`,
			title: `Hist Article ${i}`,
			content: "Historical content",
			source: "sec",
			published_at: tHistRef - (i * 3600000)
		})
		db.logs.insert({
			event: "analyzed",
			article_id: `art_hist_${i}`,
			topic_id: "TEST_HIST_PUB",
			owner_id: "",
			score_delta: 0.1,
			created_at: Date.now()
		})
	}
	assert.equal(db.topicState.resolveHalfLifeMs({ id: "TEST_HIST_PUB", owner_id: "" }, tHistRef), 7 * 86400000)
	assert.equal(db.topicState.resolveHalfLifeMs({ id: "TEST_HIST_PUB", owner_id: "" }, tHistRef + 24 * 3600000), 14 * 86400000)
	db.topics.upsert({
		id: "COMP_DECAY_PARENT",
		owner_id: "",
		dependencies: { TEST_DYNAMIC_DECAY: 1.0 }
	})
	db.topicState.upsert({
		topic_id: "COMP_DECAY_PARENT",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const compDecayed = db.topicState.get("COMP_DECAY_PARENT", "", { now: tRef })
	assert.equal(compDecayed.score, 0.40)
	assert.equal(compDecayed.factor_attribution.TEST_DYNAMIC_DECAY.score, 0.40)
	const listedWithComp = db.topicState.list({ now: tRef })
	const listedComp = listedWithComp.find(function(s) { return s.topic_id === "COMP_DECAY_PARENT" })
	assert.equal(listedComp.score, 0.40)
	assert.equal(listedComp.factor_attribution.TEST_DYNAMIC_DECAY.score, 0.40)
	db.close()
})

test("Negative scores decay toward 0 (neutral) and apply symmetric additive delta", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "TEST_BEARISH_DECAY",
		owner_id: "",
		match: "Test match",
		score: "Score delta"
	})
	const t0 = 1700000000000
	db.topicState.upsert({
		topic_id: "TEST_BEARISH_DECAY",
		owner_id: "",
		score: -0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, { match: true, score_delta: -0.10, summary: "Negative event" })
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider, { dedup: false })
	const t1 = t0 + (14 * 86400000)
	const art1 = {
		id: "art_bearish_1",
		title: "14 Days Later Bearish Event",
		content: "Bad news",
		published_at: t1
	}
	const res1 = await scorer.evaluateArticle(db, "TEST_BEARISH_DECAY", art1)
	assert.equal(res1.state.score, -0.4805)
	db.close()
})

test("BaseScorer: evaluateAnalysisBatch, buildAnalysisPrompt, and evaluateFormula math functions", async function() {
	let calls = 0
	class CustomScorer extends BaseScorer {
		constructor() {
			super("CustomScorer")
		}
		async evaluateAnalysis(topicRef, currentThesis, article) {
			calls++
			return {
				match: true,
				confidence: 0.9,
				reason: `Evaluated ${article.id}`,
				score_delta: 0.1,
				entities: ["Entity1"]
			}
		}
	}
	const scorer = new CustomScorer()
	const articles = [
		{ id: "art1", title: "Article 1" },
		{ id: "art2", title: "Article 2" },
		{ id: "art3", title: "Article 3" }
	]
	const results = await scorer.evaluateAnalysisBatch("TECH", null, articles, { match: "match tech" })
	assert.equal(results.length, 3)
	assert.equal(calls, 3)
	assert.equal(results[0].match, true)
	assert.equal(results[0].reason, "Evaluated art1")
	const { prompt, qualifiedTopic } = scorer.buildAnalysisPrompt("NVDA", null, [
		{ id: "art1", title: "First Article", source: "Reuters", content: "AI breakthroughs announced." },
		{ id: "art2", title: "Second Article", source: "Bloomberg", content: "Oil prices steady." }
	], {
		topic: { id: "NVDA", match: "Match GPU and AI hardware", score: "Score GPU revenue", extract: { product: "Product name" } }
	})
	assert.equal(qualifiedTopic, "NVDA")
	assert.ok(prompt.includes("[ARTICLE 0]"))
	assert.ok(prompt.includes("First Article"))
	assert.ok(prompt.includes("[ARTICLE 1]"))
	assert.ok(prompt.includes("Match GPU and AI hardware"))
	assert.equal(evaluateFormula("min(a, max(b, -0.5))", { a: 0.8, b: 0.3 }), 0.3)
	assert.equal(evaluateFormula("avg(a, b) + abs(c)", { a: 0.2, b: 0.4, c: -0.1 }), 0.4)
	assert.equal(evaluateFormula("-clamp(a, 0, 1)", { a: null }), null)
	assert.equal(evaluateFormula("clamp(a / 10, 0, 1)", {}), null)
	assert.equal(evaluateFormula("clamp(a / 10, 0, 1)", { a: "not-a-number" }), null)
	assert.equal(evaluateFormula("clamp(a / 10, 0, 1)", { a: 0 }), 0)
	assert.equal(Object.is(evaluateFormula("-clamp(a, 0, 1)", { a: 0 }), 0), true)
	assert.throws(function() {
		evaluateFormula("a + ;", { a: null })
	}, /Invalid score_formula syntax/)
})

test("Scorer skips state update and logs null score_delta when score_formula variable is missing", async function() {
	const db = createDb(":memory:")
	try {
		db.topics.upsert({
			id: "INCIDENT_TRACKER",
			owner_id: "",
			name: "Incident Tracker",
			match: "Confirmed incidents",
			extract: { org: "string", severity: "number" },
			score_formula: "clamp(severity / 10, 0, 1)"
		})
		const now = Date.now()
		db.topicState.upsert({
			topic_id: "INCIDENT_TRACKER",
			owner_id: "",
			score: 0.4,
			confidence: 0.8,
			updated_at: now - 3600000
		})
		const mock = new MockScorer({
			evaluator: async function() {
				return { match: true, confidence: 0.9, reason: "Matched without severity", entities: { org: "Acme" } }
			}
		})
		const scorer = new Scorer(mock, { dedup: false })
		const article = { id: "art_null_formula", title: "Incident reported at Acme", content: "Details pending.", published_at: now }
		db.articles.insert(article)
		const res = await scorer.evaluateArticle(db, "INCIDENT_TRACKER", article)
		assert.equal(res.score_delta, null)
		assert.equal(res.isShift, false)
		assert.equal(res.applied, undefined)
		const stateAfter = db.topicState.get("INCIDENT_TRACKER", "", { raw: true })
		assert.equal(stateAfter.score, 0.4)
		const logs = db.logs.list({ articleId: "art_null_formula", event: "analyzed" })
		assert.equal(logs.length, 1)
		assert.equal(logs[0].score_delta, null)
		assert.equal(logs[0].old_score, null)
		assert.equal(logs[0].new_score, null)
		assert.deepEqual(logs[0].entities, { org: "Acme" })
	} finally {
		db.close()
	}
})

test("Scorer.evaluateArticleAcrossTopics and Engine.routeArticles batch evaluation", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA Corp",
		match: "Match AI datacenter news",
		score: "Score revenue growth"
	})
	let multiTopicCalls = 0
	const mockProvider = {
		name: "MockBatchScorer",
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			multiTopicCalls++
			const map = new Map()
			for (const entry of topicEntries) {
				if (article.id === "irrelevant_art") {
					map.set(entry.qualifiedTopic, {
						match: false,
						confidence: 0.95,
						reason: "Irrelevant article",
						score_delta: 0.0
					})
				} else {
					map.set(entry.qualifiedTopic, {
						match: true,
						confidence: 0.95,
						reason: "AI datacenter expansion",
						score_delta: 0.1,
						entities: ["NVIDIA", "Blackwell"]
					})
				}
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider, { dedup: false })
	const now = Date.now()
	const articles = [
		{ id: "art_1", title: "NVIDIA expands datacenter clusters", content: "New cluster announced", published_at: now - 3000 },
		{ id: "irrelevant_art", title: "Local park opens in Austin", content: "Green space updated", published_at: now - 2000 },
		{ id: "art_2", title: "Hyperscalers order more chips", content: "Capex increased", published_at: now - 1000 }
	]
	for (const art of articles) {
		db.articles.insert(art)
	}
	const topic = db.topics.get("NVDA", "")
	const results = []
	for (const art of articles) {
		const list = await scorer.evaluateArticleAcrossTopics(db, art, [topic])
		results.push(list[0])
	}
	assert.equal(multiTopicCalls, 3)
	assert.equal(results[0].match, true)
	assert.equal(results[0].state.score, 0.0997)
	assert.equal(results[1].match, false)
	assert.equal(results[1].state.score, 0.0997)
	assert.equal(results[2].match, true)
	assert.equal(results[2].state.score, 0.1699)
	const logs = db.logs.getRecentForTopic("NVDA", "", 10)
	assert.equal(logs.length, 2)
	db.close()
})

test("applyConfidenceUpdate reinforces same-sign authority, erodes on contradiction, and decays stale conviction", async function() {
	assert.equal(applyConfidenceUpdate(0.0, 0.0, -0.80, 0.95), 0.95)
	assert.equal(applyConfidenceUpdate(-0.92, 0.81, -0.02, 0.22), 0.81, "Same-sign low-conviction commentary must not dilute existing high conviction")
	assert.equal(applyConfidenceUpdate(-0.50, 0.45, -0.30, 0.85), 0.85, "Confirming higher-authority same-sign catalyst lifts conviction")
	assert.equal(applyConfidenceUpdate(-0.76, 0.95, 0.02, 0.35), 0.9433, "Minor opposing signal only slightly erodes conviction")
	assert.equal(applyConfidenceUpdate(-0.76, 0.95, 0.50, 0.85), 0.5447, "Substantial opposing shift erodes conviction proportionally in latent space")
	assert.equal(applyConfidenceUpdate(-0.76, 0.95, scoreToLatent(0.76), 0.85), 0.0, "Exact latent cancellation to 0.0 score resets directional conviction to 0.0")
	assert.equal(applyConfidenceUpdate(-0.95, 0.90, 1.00, 0.80), Math.round((0.90 * (1 - (1.00 / Math.abs(scoreToLatent(-0.95))) * 0.80)) * 10000) / 10000, "Opposing +1.00 delta at -0.95 (z=-1.83 -> -0.83) erodes conviction without falsely triggering zero-crossing")
	assert.equal(applyConfidenceUpdate(-0.20, 0.90, 0.60, 0.80), 0.5297, "Zero-crossing reversal scales new conviction by post-crossing latent residual")
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "CONF_TEST",
		owner_id: "",
		match: "Match news",
		score: "Score news"
	})
	const responses = [
		{ match: true, confidence: 0.81, score_delta: -0.80, summary: "Major SEC 8-K shock" },
		{ match: true, confidence: 0.22, score_delta: -0.02, summary: "Pundit recap commentary" },
		{ match: true, confidence: 0.35, score_delta: 0.02, summary: "Minor borderline commentary" }
	]
	let idx = 0
	const mockProvider = {
		evaluateArticleMultiTopic: async function(_art, entries) {
			const map = new Map()
			const r = responses[idx++]
			for (const e of entries) map.set(e.qualifiedTopic, r)
			return map
		}
	}
	const scorer = new Scorer(mockProvider)
	const now = Date.now()
	const art1 = { id: "c_art_1", title: "Major 8-K", content: "CEO resigns", published_at: now - 2000 }
	const art2 = { id: "c_art_2", title: "Pundit recap", content: "Recap commentary", published_at: now - 1000 }
	const art3 = { id: "c_art_3", title: "Minor note", content: "Analyst note", published_at: now }
	db.articles.insert(art1)
	db.articles.insert(art2)
	db.articles.insert(art3)
	await scorer.evaluateArticle(db, "CONF_TEST", art1)
	assert.equal(db.topicState.get("CONF_TEST", "", { raw: true }).confidence, 0.81)
	await scorer.evaluateArticle(db, "CONF_TEST", art2)
	assert.equal(db.topicState.get("CONF_TEST", "", { raw: true }).confidence, 0.81, "Same-sign pundit recap must not dilute 0.81 conviction")
	await scorer.evaluateArticle(db, "CONF_TEST", art3)
	const stateAfterMinor = db.topicState.get("CONF_TEST", "", { raw: true })
	assert.ok(stateAfterMinor.confidence > 0.79, "Minor +0.02 opposing delta with 0.35 confidence must not tank -0.82 topic conviction")
	const decayedAfter14d = db.topicState.get("CONF_TEST", "", { now: now + MAX_HALF_LIFE_MS })
	assert.equal(decayedAfter14d.confidence, Math.round(stateAfterMinor.confidence * 0.5 * 10000) / 10000, "Stale topic confidence must decay over MAX_HALF_LIFE_MS")
	const logs = db.logs.list({ topicId: "CONF_TEST", event: "analyzed", isAdmin: true })
	const minorLog = logs.find(function(l) { return l.article_id === "c_art_3" })
	assert.equal(minorLog.confidence, 0.35, "Per-article log must still preserve the individual article confidence")
	db.close()
})

test("applyLeafShift attenuates out-of-order late arrivals and preserves exact Scorer === Engine.recompute() parity", async function() {
	const { Engine } = await import("../index.js")
	const { mapJevScoreToDelta } = await import("../scorers/jev.js")
	const hl = 24 * 3600000
	const tAnchor = 1795000000000
	const step1hl = applyLeafShift({
		oldScore: 0.60,
		oldConfidence: 0.85,
		lastUpdatedMs: tAnchor,
		hasPriorState: true,
		rawDelta: 0.20,
		articleConfidence: 0.80,
		eventTimeMs: tAnchor - hl,
		resolveHalfLifeMs: function() { return hl }
	})
	assert.equal(step1hl.anchorMs, tAnchor)
	assert.equal(step1hl.ageFactor, 0.5)
	assert.equal(step1hl.effectiveDelta, 0.10, "1 half-life late arrival must halve effectiveDelta")
	assert.equal(step1hl.newScore, applyScoreDelta(0.60, 0.10))
	const step3hl = applyLeafShift({
		oldScore: 0.60,
		oldConfidence: 0.85,
		lastUpdatedMs: tAnchor,
		hasPriorState: true,
		rawDelta: 0.20,
		articleConfidence: 0.80,
		eventTimeMs: tAnchor - 3 * hl,
		resolveHalfLifeMs: function() { return hl }
	})
	assert.equal(step3hl.ageFactor, 0.125)
	assert.equal(step3hl.effectiveDelta, 0.025, "3 half-lives late arrival must attenuate effectiveDelta to 1/8th")
	const rawScores = {
		live_fresh: 3.40,
		late_18h: 3.25,
		live_followup: 2.85
	}
	const mockProvider = {
		evaluateArticleMultiTopic: async function(art, entries) {
			const rs = rawScores[art.id]
			const d = mapJevScoreToDelta(rs)
			const out = new Map()
			for (const e of entries) {
				out.set(e.qualifiedTopic, {
					match: true,
					score_delta: d,
					confidence: 0.82,
					metadata_json: {
						jev: {
							noul: 0.90,
							raw_score: rs,
							score: { score: rs, confidence: 0.82 }
						}
					}
				})
			}
			return out
		}
	}
	const engine = new Engine({
		dbPath: ":memory:",
		scorer: new Scorer(mockProvider, { dedup: false }),
		engineConfig: { lazy_synthesis: true }
	})
	engine.db.topics.seedStandardTopics()
	const now = Date.now()
	const seq = [
		{ id: "live_fresh", title: "Fresh Fed hawkish speech", content: "Rates higher", published_at: now - 30 * 60000 },
		{ id: "late_18h", title: "Stale 18h recap arriving late", content: "Prior day recap", published_at: now - 18 * 3600000 },
		{ id: "live_followup", title: "Fresh follow-up print", content: "Yields climb", published_at: now - 5 * 60000 }
	]
	for (const art of seq) {
		engine.db.articles.insert(art)
		await engine.scorer.evaluateArticle(engine.db, "monetary_policy", art)
	}
	const liveState = engine.db.topicState.get("monetary_policy", "", { raw: true })
	const liveLogs = engine.db.logs.list({ topicId: "monetary_policy", event: "analyzed", isAdmin: true })
	const lateLog = liveLogs.find(function(l) { return l.article_id === "late_18h" })
	assert.ok(lateLog.metadata_json.age_factor < 1.0, "Late out-of-order log must record age_factor < 1.0")
	assert.ok(lateLog.score_delta < mapJevScoreToDelta(rawScores.late_18h), "Late out-of-order applied score_delta must be attenuated")
	engine.db.sqlite.prepare("UPDATE logs SET score_delta = 0.99, new_score = 0.99 WHERE topic_id = 'monetary_policy'").run()
	engine.db.topicState.upsert({ topic_id: "monetary_policy", owner_id: "", score: 0.99, confidence: 0.5, updated_at: now })
	await engine.recompute({ topics: ["monetary_policy"], synthesize: false })
	const recomputedState = engine.db.topicState.get("monetary_policy", "", { raw: true })
	assert.equal(recomputedState.score, liveState.score, "Engine.recompute() must match live Scorer score to 4 decimal places on out-of-order arrivals")
	assert.equal(recomputedState.confidence, liveState.confidence, "Engine.recompute() must match live Scorer confidence to 4 decimal places")
	const recomputedLateLog = engine.db.logs.list({ topicId: "monetary_policy", event: "analyzed", isAdmin: true }).find(function(l) { return l.article_id === "late_18h" })
	assert.equal(recomputedLateLog.score_delta, lateLog.score_delta)
	assert.equal(recomputedLateLog.metadata_json.age_factor, lateLog.metadata_json.age_factor)
	engine.stop()
})

test("Live routeArticles attenuates late-arriving articles against commitNow even on quiet/cold topics without double-decay or breaking backfill order invariance", async function() {
	const { Engine } = await import("../index.js")
	const { mapJevScoreToDelta } = await import("../scorers/jev.js")
	const rawScore = 3.40
	const rawDelta = mapJevScoreToDelta(rawScore)
	const mockProvider = {
		evaluateArticleMultiTopic: async function(_art, entries) {
			const out = new Map()
			for (const e of entries) {
				out.set(e.qualifiedTopic, {
					match: true,
					score_delta: rawDelta,
					confidence: 0.85,
					metadata_json: {
						jev: { noul: 0.92, raw_score: rawScore, score: { score: rawScore, confidence: 0.85 } }
					}
				})
			}
			return out
		}
	}
	const engine = new Engine({
		dbPath: ":memory:",
		scorer: new Scorer(mockProvider, { dedup: false }),
		engineConfig: { lazy_synthesis: true }
	})
	engine.db.topics.seedStandardTopics()
	engine.addWatchedTopic("monetary_policy")
	engine.addWatchedTopic("inflation")
	const now = Date.now()
	const yesterday1425 = Math.round(now - 11.6 * 3600000)
	const yesterday1441 = Math.round(now - 11.3 * 3600000)
	const priorShiftArt = {
		id: "mp_prior_shift",
		title: "Yesterday 14:25 Fed statement",
		content: "FOMC statement",
		published_at: yesterday1425
	}
	engine.db.articles.insert(priorShiftArt)
	await engine.scorer.evaluateArticle(engine.db, "monetary_policy", priorShiftArt)
	const preHalfLife = engine.db.topicState.resolveHalfLifeMs(engine.db.topics.get("monetary_policy", ""), now)
	await engine.ingestArticles([
		{
			id: "live_late_quiet",
			title: "11.3h-old speech ingested after quiet topic window",
			content: "Hawkish remarks from yesterday afternoon",
			source: "RSS (WSJ)",
			source_instance: "https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness",
			source_template: "https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness",
			published_at: yesterday1441
		}
	])
	const mpLogs = engine.db.logs.list({ topicId: "monetary_policy", event: "analyzed", isAdmin: true })
	const quietLateLog = mpLogs.find(function(l) { return l.article_id === "live_late_quiet" })
	const mpRaw = engine.db.topicState.get("monetary_policy", "", { raw: true })
	const expectedAgeFactor = Math.round(Math.pow(0.5, (mpRaw.updated_at - yesterday1441) / preHalfLife) * 10000) / 10000
	assert.ok(quietLateLog.metadata_json.age_factor < 1.0, "11.3h-old live arrival on quiet topic must attenuate age_factor < 1.0 against commitNow")
	assert.equal(quietLateLog.metadata_json.age_factor, expectedAgeFactor, "age_factor must equal 0.5^((commitNow - published_at) / halfLifeMs)")
	const mpLive = engine.db.topicState.get("monetary_policy", "", { now: mpRaw.updated_at })
	const mpHistAtNow = engine.db.topicState.getStateAt("monetary_policy", "", mpRaw.updated_at)
	assert.equal(mpLive.score, mpRaw.score, "Live commit-anchored shift must not decay a second time on immediate read")
	assert.equal(mpHistAtNow.score, mpRaw.score, "getStateAt at commitNow must match live score without double-decaying")
	const infLogs = engine.db.logs.list({ topicId: "inflation", event: "analyzed", isAdmin: true })
	assert.ok(infLogs[0].metadata_json.age_factor < 1.0, "Cold topic receiving 11.3h-old live article must also attenuate age_factor < 1.0")
	const infBeforeRecompute = engine.db.topicState.get("inflation", "", { raw: true })
	engine.db.sqlite.prepare("UPDATE logs SET score_delta = 0.99, new_score = 0.99 WHERE article_id = 'live_late_quiet'").run()
	await engine.recompute({ topics: ["monetary_policy", "inflation"], synthesize: false })
	assert.equal(engine.db.topicState.get("monetary_policy", "", { raw: true }).score, mpRaw.score, "Engine.recompute() must preserve exact parity on commitNow-anchored quiet topic")
	assert.equal(engine.db.topicState.get("inflation", "", { raw: true }).score, infBeforeRecompute.score, "Engine.recompute() must preserve exact parity on commitNow-anchored cold topic")
	engine.db.topics.upsert({ id: "BF_ORDER_A", owner_id: "", name: "BF A", sources: ["https://example.com/bf.xml"], match: "m", score: "s" })
	engine.db.topics.upsert({ id: "BF_ORDER_B", owner_id: "", name: "BF B", sources: ["https://example.com/bf.xml"], match: "m", score: "s" })
	const bfOld = { id: "bf_old", title: "2d ago catalyst", content: "Old", source_instance: "https://example.com/bf.xml", source_template: "https://example.com/bf.xml", published_at: now - 2 * 86400000 }
	const bfMid = { id: "bf_mid", title: "1d ago catalyst", content: "Mid", source_instance: "https://example.com/bf.xml", source_template: "https://example.com/bf.xml", published_at: now - 86400000 }
	engine.db.articles.insert({ ...bfOld, id: "bf_a_1" })
	engine.db.articles.insert({ ...bfMid, id: "bf_a_2" })
	await engine.backfillTopic("BF_ORDER_A", { fetchFeeds: false, duration: "3d" })
	engine.db.articles.insert({ ...bfMid, id: "bf_b_2" })
	engine.db.articles.insert({ ...bfOld, id: "bf_b_1" })
	await engine.backfillTopic("BF_ORDER_B", { fetchFeeds: false, duration: "3d" })
	const stateA = engine.db.topicState.get("BF_ORDER_A", "", { raw: true })
	const stateB = engine.db.topicState.get("BF_ORDER_B", "", { raw: true })
	assert.equal(stateA.score, stateB.score, "Backfill chronological replay must remain order-invariant")
	assert.equal(stateA.updated_at, bfMid.published_at, "Backfill must continue anchoring updated_at to historical published_at")
	engine.db.topics.upsert({ id: "SUB60_LAG", owner_id: "", name: "Sub 60s Lag", sources: ["https://example.com/sub60.xml"], match: "m", score: "s" })
	engine.addWatchedTopic("SUB60_LAG")
	await engine.ingestArticles([{
		id: "sub60_art",
		title: "30s publisher lag catalyst",
		content: "Fast wire",
		source_instance: "https://example.com/sub60.xml",
		source_template: "https://example.com/sub60.xml",
		published_at: Date.now() - 30000
	}])
	const sub60RawBefore = engine.db.topicState.get("SUB60_LAG", "", { raw: true })
	await engine.recompute({ topics: ["SUB60_LAG"], synthesize: false })
	const sub60RawAfter = engine.db.topicState.get("SUB60_LAG", "", { raw: true })
	assert.equal(sub60RawAfter.updated_at, sub60RawBefore.updated_at, "Sub-60s live shift updated_at must preserve exact Scorer === Engine.recompute() parity")
	assert.equal(sub60RawAfter.score, sub60RawBefore.score)
	engine.db.topics.upsert({ id: "INTERLEAVE_TEST", owner_id: "", name: "Interleaved Anchor Test", sources: ["https://example.com/inter.xml"], match: "m", score: "s" })
	engine.addWatchedTopic("INTERLEAVE_TEST")
	const baseNow = Date.now()
	await engine.ingestArticles([{
		id: "inter_live_1",
		title: "2h-old live arrival",
		content: "Stale live catalyst",
		source_instance: "https://example.com/inter.xml",
		source_template: "https://example.com/inter.xml",
		published_at: baseNow - 2 * 3600000
	}])
	const afterLive1 = engine.db.topicState.get("INTERLEAVE_TEST", "", { raw: true })
	assert.ok(afterLive1.score > 0)
	engine.db.articles.insert({
		id: "inter_bf_2",
		title: "1h-old backfilled arrival",
		content: "Backfilled mid catalyst",
		source_instance: "https://example.com/inter.xml",
		source_template: "https://example.com/inter.xml",
		published_at: baseNow - 3600000
	})
	await engine.backfillTopic("INTERLEAVE_TEST", { fetchFeeds: false, duration: "90m" })
	const afterBf = engine.db.topicState.get("INTERLEAVE_TEST", "", { raw: true })
	assert.ok(afterBf.score > afterLive1.score, "backfillTopic after a live commit-anchored shift must preserve the earlier live shift rather than zeroing baseline")
	const checkTime = Date.now() + 1000
	const liveCheck = engine.db.topicState.get("INTERLEAVE_TEST", "", { now: checkTime })
	const stateAtCheck = engine.db.topicState.getStateAt("INTERLEAVE_TEST", "", checkTime)
	const statesAtCheck = engine.db.topicState.getStatesAt(checkTime).get("INTERLEAVE_TEST")
	assert.equal(stateAtCheck.score, liveCheck.score, "getStateAt must select cumulative post-live shift rather than reverting to earlier anchor_at shift")
	assert.equal(statesAtCheck.score, liveCheck.score, "getStatesAt must match topicState.get() on interleaved live + backfill shifts")
	await engine.recompute({ topics: ["INTERLEAVE_TEST"], synthesize: false })
	const afterRecompute = engine.db.topicState.get("INTERLEAVE_TEST", "", { raw: true })
	assert.equal(afterRecompute.score, afterBf.score, "Engine.recompute() must match backfillTopic on interleaved live + backfill shifts")
	assert.equal(afterRecompute.updated_at, afterBf.updated_at)
	engine.stop()
})

test("Scorer passes topic context and applies symmetric additive score_delta", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	db.topicState.upsert({
		topic_id: "AAPL",
		owner_id: "",
		score: 0.3,
		confidence: 0.8,
		thesis: "Initial bullish setup",
		top_drivers: ["Strong iPhone demand"],
		last_article_id: "art_1",
		updated_at: now - 1000
	})
	db.articles.insert({
		id: "art_1",
		url: "https://example.com/art1",
		title: "Apple Reports Strong Services Revenue",
		content: "Services revenue grew 12%",
		source: "Bloomberg",
		published_at: now - 1000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_1",
		topic_id: "AAPL",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.3,
		score_delta: 0.3,
		reason: "Services growth confirmed",
		created_at: now - 1000
	})
	const recentLogs = db.logs.getRecentForTopic("AAPL", "", 3)
	assert.equal(recentLogs.length, 1)
	assert.equal(recentLogs[0].article_title, "Apple Reports Strong Services Revenue")
	assert.equal(recentLogs[0].article_source, "Bloomberg")
	assert.equal(recentLogs[0].reason, "Services growth confirmed")
	let capturedContext = null
	const mockProvider = new MockScorer({
		evaluator: async function(topicRef, currentState, article, context) {
			capturedContext = context
			return {
				match: true,
				score_delta: 0.2,
				confidence: 0.85,
				thesis: "Upgraded thesis with supply chain data",
				top_drivers: ["Strong iPhone demand", "Supply chain ramp"],
				reason: "Supplier ramp confirms product momentum"
			}
		}
	})
	const scorer = new Scorer(mockProvider)
	const newArticle = {
		id: "art_2",
		url: "https://example.com/art2",
		title: "Apple Supplier Foxconn Boosts Output",
		content: "Foxconn announced overtime shifts",
		source: "Reuters",
		published_at: now
	}
	const result = await scorer.evaluateArticle(db, "AAPL", newArticle)
	assert.ok(result.state)
	assert.equal(result.state.score, 0.3803)
	assert.ok(capturedContext)
	assert.equal(capturedContext.topic.name, "Apple Inc.")
	assert.equal(capturedContext.recentLogs, undefined)
	const logsAfter = db.logs.getRecentForTopic("AAPL", "", 3)
	assert.equal(logsAfter.length, 2)
	assert.equal(logsAfter[0].article_id, "art_2")
	db.close()
})

test("Scorer skips state mutation and decay but persists analyzed log on zero-delta matched articles for scored topics", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "ABNB",
		owner_id: "",
		name: "Airbnb",
		extends: "equity",
		meta: { tickers: ["ABNB"] }
	})
	const initialUpdatedAt = Date.now() - 86400000 * 3
	db.topicState.upsert({
		topic_id: "ABNB",
		owner_id: "",
		score: 0.15,
		confidence: 0.85,
		thesis: "Airbnb maintains high gross margins and booking expansion despite localized municipal zoning regulations.",
		top_drivers: ["International booking growth", "EU compliance framework"],
		last_article_id: "art_genuine_1",
		updated_at: initialUpdatedAt
	})
	const pubAt = Date.now()
	db.articles.insert({
		id: "art_noise_airtag",
		title: "Airbnb Minor Local Regulatory Commentary",
		content: "City council discussed short-term rental rules without action.",
		source: "RSS",
		published_at: pubAt
	})
	const mockProvider = new MockScorer({
		evaluator: async function() {
			return {
				match: true,
				score_delta: 0.0,
				confidence: 0.85,
				reason: "Immaterial municipal commentary with no net-new impact."
			}
		}
	})
	const scorer = new Scorer(mockProvider, { dedup: false })
	const res = await scorer.evaluateArticle(db, "ABNB", {
		id: "art_noise_airtag",
		title: "Airbnb Minor Local Regulatory Commentary",
		content: "City council discussed short-term rental rules without action.",
		published_at: pubAt
	})
	assert.equal(res.isShift, false)
	assert.equal(res.applied, false)
	assert.ok(res.analyzed, "Zero-delta matched article must return analyzed result")
	assert.equal(res.analyzed.reason, "Immaterial municipal commentary with no net-new impact.")
	assert.equal(res.score_delta, 0)
	assert.equal(res.match, true)
	const stateAfter = db.topicState.get("ABNB", "", { raw: true })
	assert.equal(stateAfter.score, 0.15, "Zero-delta article must not bake decay into topic_state.score")
	assert.equal(stateAfter.updated_at, initialUpdatedAt, "Zero-delta article must not overwrite topic_state.updated_at")
	assert.equal(stateAfter.confidence, 0.85)
	assert.equal(stateAfter.thesis, "Airbnb maintains high gross margins and booking expansion despite localized municipal zoning regulations.")
	assert.deepEqual(stateAfter.top_drivers, ["International booking growth", "EU compliance framework"])
	assert.equal(stateAfter.last_article_id, "art_genuine_1")
	const logs = db.logs.list({ topicId: "ABNB", ownerId: "", event: "analyzed" })
	assert.equal(logs.length, 1, "Zero-delta matched article on scored topic must persist analyzed log")
	assert.equal(logs[0].article_id, "art_noise_airtag")
	assert.equal(logs[0].score_delta, 0)
	db.close()
})

test("Scorer enforces monotonic topic_state.updated_at and attenuates out-of-order older deltas without rewinding state", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		extends: "equity",
		meta: { tickers: ["NVDA"] }
	})
	const now = Date.now()
	const tNewer = now - 3600000
	const tOlder = now - 24 * 3600000
	const tNewest = now
	const mockProvider = new MockScorer({
		evaluator: async function(topicRef, currentState, article) {
			if (article.id === "art_newer") return { match: true, score_delta: 0.5, confidence: 0.9, reason: "Newer catalyst" }
			if (article.id === "art_older_ooo") return { match: true, score_delta: 0.2, confidence: 0.85, reason: "Out-of-order older catalyst" }
			return { match: true, score_delta: 0.2, confidence: 0.9, reason: "Newest catalyst" }
		}
	})
	const scorer = new Scorer(mockProvider, { dedup: false })
	await scorer.evaluateArticle(db, "NVDA", { id: "art_newer", title: "Newer", content: "C1", published_at: tNewer })
	const state1 = db.topicState.get("NVDA", "", { raw: true })
	assert.equal(state1.score, 0.4621)
	assert.equal(state1.updated_at, tNewer)
	await scorer.evaluateArticle(db, "NVDA", { id: "art_older_ooo", title: "Older OOO", content: "C2", published_at: tOlder })
	const state2 = db.topicState.get("NVDA", "", { raw: true })
	const oooLog = db.logs.list({ topicId: "NVDA", event: "analyzed", isAdmin: true }).find(function(l) { return l.article_id === "art_older_ooo" })
	assert.ok(oooLog.metadata_json.age_factor < 1.0 && oooLog.metadata_json.age_factor > 0.9, `Expected 23h out-of-order age_factor ~0.9537, got ${oooLog.metadata_json.age_factor}`)
	assert.ok(state2.score > state1.score && state2.score < 0.6044, `Out-of-order 23h-older article must apply age-attenuated delta (< 0.6044 undecayed), got ${state2.score}`)
	assert.equal(state2.updated_at, tNewer, "topic_state.updated_at must remain at tNewer and never rewind to tOlder")
	await scorer.evaluateArticle(db, "NVDA", { id: "art_newest", title: "Newest", content: "C3", published_at: tNewest })
	const state3 = db.topicState.get("NVDA", "", { raw: true })
	assert.equal(state3.updated_at, tNewest)
	assert.ok(state3.score > 0.55, `Subsequent article 1h later must only decay by 1h (not 24h), got ${state3.score}`)
	db.close()
})

test("createDefaultScorerProvider instantiates JevScorer and GeminiScorer when configured", function() {
	const jevCfg = { scorer: { provider: "jev", endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest" } }
	const provider = createDefaultScorerProvider(jevCfg)
	assert.equal(provider.name, "JevScorer")
	assert.equal(provider.endpoint, "https://api.typesafe.ai/v1/systemone")
	assert.equal(provider.model, "jev-latest")

	const geminiCfg = { scorer: { provider: "gemini" }, default_model: "gemini-3.1-flash-lite" }
	const gemProvider = createDefaultScorerProvider(geminiCfg)
	assert.equal(gemProvider.name, "GeminiScorer")
})

test("Scorer sets isShift false when topic score is already at asymptotic rail boundary and delta does not move rounded score", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "CVX",
		owner_id: "",
		name: "Chevron",
		extends: "equity"
	})
	db.topicState.upsert({
		topic_id: "CVX",
		owner_id: "",
		score: -0.9999,
		confidence: 0.9,
		thesis: "Maximum bearish outlook.",
		top_drivers: ["Refining margin collapse"],
		last_article_id: "art_prev",
		updated_at: Date.now()
	})
	const mockProvider = new MockScorer({
		evaluator: async function() {
			return {
				match: true,
				score_delta: -0.3,
				confidence: 0.95,
				reason: "Further oil spill liabilities announced."
			}
		}
	})
	const scorer = new Scorer(mockProvider, { dedup: false })
	const art = {
		id: "art_cvx_neg",
		title: "Chevron Faces Additional Liabilities",
		content: "New regulatory fines announced.",
		source: "Bloomberg",
		published_at: Date.now()
	}
	const res = await scorer.evaluateArticle(db, "CVX", art)
	assert.equal(res.state.score, -0.9999)
	assert.strictEqual(res.isShift, false)
	assert.strictEqual(res.score_delta, 0)
	db.close()
})

test("MockScorer and MockSynthesizer: evaluate offline without token usage", async function () {
	const scorer = new MockScorer({ scoreDelta: 0.08, confidence: 0.95, match: true, entities: ["Nvidia AI"] })
	const currentThesis = { score: 0.2, confidence: 0.8, thesis: "Initial thesis", top_drivers: ["Driver 1"] }
	const article = { id: "art1", title: "Strong quarterly earnings", content: "Revenue up 20%", source: "RSS", published_at: Date.now() }
	const analysisRes = await scorer.evaluateAnalysis("NVDA", currentThesis, article, { score: "score earnings" }, {
		topic: { id: "NVDA", name: "Nvidia", score: "score earnings" }
	})
	assert.equal(analysisRes.match, true)
	assert.equal(analysisRes.score_delta, 0.08)
	assert.equal(analysisRes.score, 0.28)
	assert.equal(analysisRes.confidence, 0.95)
	assert.deepEqual(analysisRes.entities, ["Nvidia AI"])
	const multiRes = await scorer.evaluateArticleMultiTopic(article, [
		{
			topicRef: "NVDA",
			qualifiedTopic: "NVDA",
			currentState: currentThesis,
			topic: { id: "NVDA", name: "Nvidia", score: "score earnings" }
		}
	])
	assert.equal(multiRes.size, 1)
	assert.equal(multiRes.get("NVDA").match, true)
	const synth = new Synthesizer({ provider: "mock" })
	assert.equal(synth.provider, "mock")
	const result = await synth._executeInference("dummy prompt", "SPX")
	assert.ok(result.thesis)
	assert.ok(Array.isArray(result.top_drivers))
})

test("BaseScorer: buildAnalysisPrompt and validateAnalysisOutput", async function () {
	const scorer = new BaseScorer("TestScorer")
	const topic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		match: "Match articles reporting NYC new construction reaching topping out.",
		extract: {
			project_name: "Name of the building",
			address: "Street address",
			developer: "Name of the developer"
		}
	}
	const article = {
		id: "art_1",
		title: "450 Union Tops Out in Gowanus",
		source: "Brownstoner",
		published_at: 1757423950000,
		content: "The Mill Building at 450 Union St has officially topped out in Gowanus with Two Trees developing."
	}
	const { prompt, qualifiedTopic } = scorer.buildAnalysisPrompt("alex/nyc_commercial_leads", null, article, { topic })
	assert.equal(qualifiedTopic, "alex/nyc_commercial_leads")
	assert.ok(prompt.includes("Topic: alex/nyc_commercial_leads (NYC Commercial Interiors Leads)"))
	assert.ok(prompt.includes("Match articles reporting NYC new construction reaching topping out."))
	assert.ok(prompt.includes("Extract the requested entity fields based on the text."))
	assert.ok(prompt.includes('"project_name": "Name of the building"'))
	assert.ok(prompt.includes("Source: Brownstoner"))
	const pNoExtract = scorer.buildAnalysisPrompt("mna_alerts", null, article, {
		topic: { id: "mna_alerts", name: "M&A Alerts", match: "Detect all confirmed acquisitions over $1B." }
	})
	assert.ok(!pNoExtract.prompt.includes("Extract the requested entity fields"))
	assert.equal(pNoExtract.hasScoring, false)
	const pFormula = scorer.buildAnalysisPrompt("TOPIC_B", null, article, {
		topic: { id: "TOPIC_B", match: "Relevant news", score_formula: "units > 100 ? 0.5 : 0.1", extract: { units: "number" } }
	})
	assert.equal(pFormula.hasScoring, true)
	assert.equal(pFormula.scoreFormula, "units > 100 ? 0.5 : 0.1")
	const validMatch = {
		match: true,
		confidence: 0.95,
		score_delta: 0.2,
		reason: "Article announces topping out of commercial development.",
		entities: ["The Mill Building", "450 Union St", "Two Trees"]
	}
	assert.equal(scorer.validateAnalysisOutput(validMatch), true)
	const validNonMatch = {
		match: false,
		confidence: 0.99,
		reason: "Article is about general residential sales trends, not topping out.",
		entities: null
	}
	assert.equal(scorer.validateAnalysisOutput(validNonMatch), true)
	assert.equal(validNonMatch.score_delta, 0.0)
	assert.throws(function () {
		scorer.validateAnalysisOutput({ match: "yes", confidence: 0.9, reason: "foo" })
	}, /'match' field must be a boolean/)
	assert.throws(function () {
		scorer.validateAnalysisOutput({ match: true, confidence: 1.5, reason: "foo" })
	}, /'confidence' must be a number between 0.0 and 1.0/)
	assert.throws(function () {
		scorer.validateAnalysisOutput({ match: true, confidence: 0.8 })
	}, /'reason' must be a string/)
	const withNullStrings = {
		match: true,
		confidence: 1.0,
		summary: "Revealed 21-story development at 740 East 13th Street.",
		entities: {
			address: "740 East 13th Street, Alphabet City, Manhattan",
			architect: " SLCE Architects ",
			art_procurement_window: "null",
			common_areas: "NULL",
			construction_firm: null,
			interior_designer: "undefined",
			start_date: "   "
		}
	}
	assert.equal(scorer.validateAnalysisOutput(withNullStrings), true)
	assert.deepEqual(withNullStrings.entities, {
		address: "740 East 13th Street, Alphabet City, Manhattan",
		architect: "SLCE Architects"
	})
	const allNullEntities = {
		match: true,
		confidence: 0.9,
		summary: "Matched with no populated entity values.",
		entities: { a: null, b: "null", c: "" }
	}
	scorer.validateAnalysisOutput(allNullEntities)
	assert.equal(allNullEntities.entities, null)
	assert.equal(normalizeEntities({ a: "null", b: undefined }), null)
	const jsonSchema = buildResponseJsonSchema({
		address: "string (Street address, neighborhood, and NYC borough)",
		units: "number (Residential unit count)",
		is_condo: "boolean: Whether units are condominiums",
		notes: "General project notes"
	})
	const entProps = jsonSchema.properties.results.items.properties.entities.properties
	assert.deepEqual(entProps.address, { type: ["string", "null"], description: "Street address, neighborhood, and NYC borough" })
	assert.deepEqual(entProps.units, { type: ["number", "null"], description: "Residential unit count" })
	assert.deepEqual(entProps.is_condo, { type: ["boolean", "null"], description: "Whether units are condominiums" })
	assert.deepEqual(entProps.notes, { type: ["string", "null"], description: "General project notes" })
	let capturedGeminiConfig = null
	const gemScorer = new GeminiScorer("dummy-key", "gemini-3.1-flash-lite")
	gemScorer.ai = {
		models: {
			generateContent: async function (params) {
				capturedGeminiConfig = params.config
				return {
					text: JSON.stringify({
						results: [{
							article_index: 0,
							match: true,
							summary: "740 East 13th Street revealed.",
							confidence: 1.0,
							entities: {
								project_name: "740 East 13th Street",
								address: "740 East 13th Street",
								developer: "null"
							}
						}]
					}),
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 }
				}
			}
		}
	}
	const gemOut = await gemScorer.evaluateAnalysis("alex/nyc_commercial_leads", null, article, topic, { topic })
	assert.equal(capturedGeminiConfig.responseMimeType, "application/json")
	assert.ok(capturedGeminiConfig.responseJsonSchema, "GeminiScorer must pass responseJsonSchema")
	assert.deepEqual(capturedGeminiConfig.responseJsonSchema.properties.results.items.properties.entities.properties.developer, {
		type: ["string", "null"],
		description: "Name of the developer"
	})
	assert.deepEqual(gemOut.entities, {
		project_name: "740 East 13th Street",
		address: "740 East 13th Street"
	})
})

test("BaseScorer safeParseJson handles markdown fences, preamble, and raw JSON", async function() {
	const { BaseScorer } = await import("../scorers/base.js")
	const scorer = new BaseScorer("TestScorer")

	const raw = '{"score": 0.5, "confidence": 0.8}'
	assert.deepEqual(scorer.safeParseJson(raw), { score: 0.5, confidence: 0.8 })

	const fenced = '```json\n{"score": -0.2, "confidence": 0.9}\n```'
	assert.deepEqual(scorer.safeParseJson(fenced), { score: -0.2, confidence: 0.9 })

	const withPreamble = 'Here is the JSON evaluation you requested:\n{"score": 0.0, "confidence": 0.6}\nHope this helps!'
	assert.deepEqual(scorer.safeParseJson(withPreamble), { score: 0.0, confidence: 0.6 })
})
