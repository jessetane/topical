import test from "node:test"
import assert from "node:assert/strict"
import { parseDecayDurationMs, validateTopicDefinition } from "../topic.js"
import { resolveEffectiveTopic } from "../resolver.js"
import { Scorer } from "../scorer.js"
import { Store } from "../store.js"

test("parseDecayDurationMs correctly parses various duration formats", function() {
	assert.equal(parseDecayDurationMs("14d"), 14 * 86400000)
	assert.equal(parseDecayDurationMs("7d"), 7 * 86400000)
	assert.equal(parseDecayDurationMs("48h"), 48 * 3600000)
	assert.equal(parseDecayDurationMs("30m"), 30 * 60000)
	assert.equal(parseDecayDurationMs("60s"), 60 * 1000)
	assert.equal(parseDecayDurationMs("500ms"), 500)
	assert.equal(parseDecayDurationMs("2w"), 14 * 86400000)
	assert.equal(parseDecayDurationMs("1y"), 365 * 86400000)
	assert.equal(parseDecayDurationMs(86400000), 86400000)
	assert.equal(parseDecayDurationMs(null), null)
	assert.equal(parseDecayDurationMs(undefined), null)
	assert.equal(parseDecayDurationMs(""), null)
	assert.equal(parseDecayDurationMs(0), null)
	assert.equal(parseDecayDurationMs(-100), null)
	assert.equal(parseDecayDurationMs("invalid"), null)
})

test("validateTopicDefinition validates analysis.decay correctly", function() {
	assert.doesNotThrow(function() {
		validateTopicDefinition({
			id: "TEST_DECAY",
			sources: ["sec"],
			analysis: { match: "Test", score_delta: "Score", decay: "14d" }
		})
	})
	assert.doesNotThrow(function() {
		validateTopicDefinition({
			id: "TEST_DECAY_NUM",
			sources: ["sec"],
			analysis: { match: "Test", score_delta: "Score", decay: 86400000 }
		})
	})
	assert.doesNotThrow(function() {
		validateTopicDefinition({
			id: "TEST_DECAY_NULL",
			sources: ["sec"],
			analysis: { match: "Test", score_delta: "Score", decay: null }
		})
	})
	assert.throws(function() {
		validateTopicDefinition({
			id: "TEST_DECAY_INVALID",
			sources: ["sec"],
			analysis: { match: "Test", score_delta: "Score", decay: "invalid_time" }
		})
	}, /Topic 'analysis.decay' value "invalid_time" is not a valid positive duration/)
	assert.throws(function() {
		validateTopicDefinition({
			id: "TEST_DECAY_TYPE",
			sources: ["sec"],
			analysis: { match: "Test", score_delta: "Score", decay: true }
		})
	}, /Topic 'analysis.decay' must be a duration string/)
})

test("resolveEffectiveTopic inherits and overrides analysis.decay", function() {
	const db = {
		topics: {
			get: function(id) {
				if (id === "PARENT") {
					return {
						id: "PARENT",
						owner_id: "",
						is_template: true,
						analysis: { match: "Parent match", score_delta: "Parent delta", decay: "14d" }
					}
				}
				return null
			}
		}
	}
	const childInherited = resolveEffectiveTopic({
		id: "CHILD1",
		owner_id: "",
		extends: "PARENT"
	}, db)
	assert.equal(childInherited.analysis.decay, "14d")
	const childOverridden = resolveEffectiveTopic({
		id: "CHILD2",
		owner_id: "",
		extends: "PARENT",
		analysis: { decay: "3d" }
	}, db)
	assert.equal(childOverridden.analysis.decay, "3d")
})

test("Scorer applies temporal elasticity / decay based on article published_at", async function() {
	const store = new Store(":memory:")
	store.upsertTopic({
		id: "TEST_DECAY_LEAF",
		owner_id: "",
		analysis: {
			match: "Test match",
			score_delta: "Score delta",
			decay: "10d"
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
			return candidateArticles.map(function(art) {
				return { match: true, score_delta: 0.10, summary: "New event" }
			})
		}
	}
	const scorer = new Scorer(mockProvider, null)
	// Article 1: 10 days later (exactly 1 half-life). Old score 0.80 decays to 0.40, + 0.10 delta = 0.50
	const t1 = t0 + (10 * 86400000)
	const art1 = {
		id: "art_1",
		title: "10 Days Later Article",
		content: "Positive progress",
		published_at: t1
	}
	const res1 = await scorer.processArticle(store, "TEST_DECAY_LEAF", art1)
	assert.equal(res1.state.score, 0.50)
	assert.equal(res1.score_delta, -0.30) // effective delta from pre-decay 0.80 to new 0.50
	const logs1 = store.getRecentLogsForTopic("TEST_DECAY_LEAF", "", 10)
	assert.equal(logs1.length, 1)
	assert.equal(logs1[0].old_score, 0.40) // decayed base score
	assert.equal(logs1[0].new_score, 0.50)
	assert.equal(logs1[0].score_delta, 0.10)
	// Article 2: 20 days after t1 (2 half-lives). Old score 0.50 decays by 75% to 0.125, + 0.10 delta = 0.225
	const t2 = t1 + (20 * 86400000)
	const art2 = {
		id: "art_2",
		title: "20 Days Later Article",
		content: "Another catalyst",
		published_at: t2
	}
	const res2 = await scorer.processArticle(store, "TEST_DECAY_LEAF", art2)
	assert.equal(res2.state.score, 0.225)
	store.close()
})

test("Scorer without decay maintains standard cumulative delta behavior", async function() {
	const store = new Store(":memory:")
	store.upsertTopic({
		id: "TEST_NO_DECAY",
		owner_id: "",
		analysis: {
			match: "Test match",
			score_delta: "Score delta"
		}
	})
	const t0 = 1700000000000
	store.upsertTopicState({
		topic_id: "TEST_NO_DECAY",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		updated_at: t0
	})
	const mockProvider = {
		evaluateAnalysisBatch: async function(topicRef, currentState, candidateArticles) {
			return candidateArticles.map(function(art) {
				return { match: true, score_delta: 0.10, summary: "New event" }
			})
		}
	}
	const scorer = new Scorer(mockProvider, null)
	// Article 100 days later: no decay configured, 0.80 + 0.10 = 0.90
	const t1 = t0 + (100 * 86400000)
	const art1 = {
		id: "art_nodecay_1",
		title: "100 Days Later",
		content: "Positive event",
		published_at: t1
	}
	const res1 = await scorer.processArticle(store, "TEST_NO_DECAY", art1)
	assert.equal(res1.state.score, 0.90)
	store.close()
})

test("Negative scores decay toward 0 (neutral)", async function() {
	const store = new Store(":memory:")
	store.upsertTopic({
		id: "TEST_BEARISH_DECAY",
		owner_id: "",
		analysis: {
			match: "Test match",
			score_delta: "Score delta",
			decay: "10d"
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
			return candidateArticles.map(function(art) {
				return { match: true, score_delta: -0.10, summary: "Negative event" }
			})
		}
	}
	const scorer = new Scorer(mockProvider, null)
	// 10 days later: -0.80 decays to -0.40, - 0.10 delta = -0.50
	const t1 = t0 + (10 * 86400000)
	const art1 = {
		id: "art_bearish_1",
		title: "10 Days Later Bearish Event",
		content: "Bad news",
		published_at: t1
	}
	const res1 = await scorer.processArticle(store, "TEST_BEARISH_DECAY", art1)
	assert.equal(res1.state.score, -0.50)
	store.close()
})
