import test from "node:test"
import assert from "node:assert/strict"
import { decayScore, applyScoreDelta } from "../topic.js"
import { Scorer } from "../scorer.js"
import { Store } from "../store.js"

test("Scorer applies temporal elasticity / decay and asymmetric headroom damping based on article published_at", async function() {
	const store = new Store(":memory:")
	store.upsertTopic({
		id: "TEST_DECAY_LEAF",
		owner_id: "",
		analysis: {
			match: "Test match",
			score_delta: "Score delta"
		}
	})
	const t0 = 1700000000000
	store.upsertTopicState({
		topic_id: "TEST_DECAY_LEAF",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		thesis: "Initial bullish thesis",
		updated_at: t0
	})
	const mockProvider = {
		evaluateAnalysisBatch: async function(topicRef, currentState, candidateArticles) {
			return candidateArticles.map(function() {
				return { match: true, score_delta: 0.10, summary: "New event" }
			})
		}
	}
	const scorer = new Scorer(mockProvider, null)
	// Article 1: 14 days later (1 dynamic half-life at k=0 matched articles). Old score 0.80 decays to 0.40, + 0.10 * (1 - 0.40) = 0.46
	const t1 = t0 + (14 * 86400000)
	const art1 = {
		id: "art_1",
		title: "14 Days Later Article",
		content: "Positive progress",
		published_at: t1
	}
	const res1 = await scorer.processArticle(store, "TEST_DECAY_LEAF", art1)
	assert.equal(res1.state.score, 0.46)
	assert.equal(res1.score_delta, 0.06)
	assert.equal(res1.analyzed.old_score, 0.40)
	assert.equal(res1.analyzed.new_score, 0.46)
	const logs1 = store.getRecentLogsForTopic("TEST_DECAY_LEAF", "", 10)
	assert.equal(logs1.length, 1)
	assert.equal(logs1[0].old_score, 0.40)
	assert.equal(logs1[0].new_score, 0.46)
	assert.equal(logs1[0].score_delta, 0.10)
	// Article 2: 28 days after t1 (2 dynamic half-lives at k=0 in last 7d). Old score 0.46 decays by 75% to 0.115, + 0.10 * (1 - 0.115) = 0.2035
	const t2 = t1 + (28 * 86400000)
	const art2 = {
		id: "art_2",
		title: "28 Days Later Article",
		content: "Another catalyst",
		published_at: t2
	}
	const res2 = await scorer.processArticle(store, "TEST_DECAY_LEAF", art2)
	assert.equal(res2.state.score, 0.2035)
	store.close()
})

test("Dynamic frequency decay, on-demand read decay, and asymmetric headroom damping", async function() {
	assert.equal(applyScoreDelta(0, 0.40), 0.40)
	assert.equal(applyScoreDelta(0.50, 0.20), 0.60)
	assert.equal(applyScoreDelta(0.90, 0.50), 0.95)
	assert.equal(applyScoreDelta(0.80, -0.30), 0.50)
	assert.equal(applyScoreDelta(0.30, -0.50), -0.20)
	assert.equal(decayScore(0.80, 7 * 86400000, 7 * 86400000), 0.40)
	const store = new Store(":memory:")
	store.upsertTopic({
		id: "TEST_DYNAMIC_DECAY",
		owner_id: "",
		analysis: {
			match: "Test match",
			score_delta: "Score delta"
		}
	})
	const t0 = 1700000000000
	store.upsertTopicState({
		topic_id: "TEST_DYNAMIC_DECAY",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		updated_at: t0
	})
	// With k=0 matched articles in the past 7d, dynamic half-life defaults to MAX_HALF_LIFE_MS = 14d.
	// Reading on-demand at t0 + 14d (1 half-life) returns 0.40.
	const onDemand14d = store.getTopicState("TEST_DYNAMIC_DECAY", "", { now: t0 + 14 * 86400000 })
	assert.equal(onDemand14d.score, 0.40)
	// Raw state remains 0.80 at t0
	const rawState = store.getTopicState("TEST_DYNAMIC_DECAY", "", { raw: true })
	assert.equal(rawState.score, 0.80)
	// Seed k=10 matched articles within [tRef - 7d, tRef] -> half-life becomes (10 / 10) * 7d = 7d
	const tRef = t0 + 7 * 86400000
	for (let i = 0; i < 10; i++) {
		store.insertLog({
			event: "routing",
			article_id: `art_freq_${i}`,
			topic_id: "TEST_DYNAMIC_DECAY",
			owner_id: "",
			matched: 1,
			created_at: tRef - (i * 3600000)
		})
	}
	const onDemand7d = store.getTopicState("TEST_DYNAMIC_DECAY", "", { now: tRef })
	assert.equal(onDemand7d.score, 0.40)
	const listStates = store.listTopicStates({ now: tRef })
	const listed = listStates.find(function(s) { return s.topic_id === "TEST_DYNAMIC_DECAY" })
	assert.equal(listed.score, 0.40)
	// Verify historical article.published_at anchoring when logs.created_at is Date.now()
	store.upsertTopic({
		id: "TEST_HIST_PUB",
		owner_id: "",
		analysis: { match: "Test match", score_delta: "Score delta" }
	})
	const tHistRef = 1650000000000
	for (let i = 0; i < 10; i++) {
		store.insertArticle({
			id: `art_hist_${i}`,
			title: `Hist Article ${i}`,
			content: "Historical content",
			source: "sec",
			published_at: tHistRef - (i * 3600000)
		})
		store.insertLog({
			event: "analysis",
			article_id: `art_hist_${i}`,
			topic_id: "TEST_HIST_PUB",
			owner_id: "",
			matched: 1,
			created_at: Date.now()
		})
	}
	assert.equal(store.resolveTopicHalfLifeMs({ id: "TEST_HIST_PUB", owner_id: "" }, tHistRef), 7 * 86400000)
	// Verify on-demand composite decay propagation from leaf constituents
	store.upsertTopic({
		id: "COMP_DECAY_PARENT",
		owner_id: "",
		dependencies: { TEST_DYNAMIC_DECAY: 1.0 }
	})
	store.upsertTopicState({
		topic_id: "COMP_DECAY_PARENT",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const compDecayed = store.getTopicState("COMP_DECAY_PARENT", "", { now: tRef })
	assert.equal(compDecayed.score, 0.40)
	assert.equal(compDecayed.factor_attribution.TEST_DYNAMIC_DECAY.score, 0.40)
	store.close()
})

test("Negative scores decay toward 0 (neutral) and apply headroom damping", async function() {
	const store = new Store(":memory:")
	store.upsertTopic({
		id: "TEST_BEARISH_DECAY",
		owner_id: "",
		analysis: {
			match: "Test match",
			score_delta: "Score delta"
		}
	})
	const t0 = 1700000000000
	store.upsertTopicState({
		topic_id: "TEST_BEARISH_DECAY",
		owner_id: "",
		score: -0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const mockProvider = {
		evaluateAnalysisBatch: async function(topicRef, currentState, candidateArticles) {
			return candidateArticles.map(function() {
				return { match: true, score_delta: -0.10, summary: "Negative event" }
			})
		}
	}
	const scorer = new Scorer(mockProvider, null)
	// 14 days later (1 dynamic half-life at k=0): -0.80 decays to -0.40, - 0.10 * (1 - 0.40) = -0.46
	const t1 = t0 + (14 * 86400000)
	const art1 = {
		id: "art_bearish_1",
		title: "14 Days Later Bearish Event",
		content: "Bad news",
		published_at: t1
	}
	const res1 = await scorer.processArticle(store, "TEST_BEARISH_DECAY", art1)
	assert.equal(res1.state.score, -0.46)
	store.close()
})
