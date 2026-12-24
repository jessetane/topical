import test from "node:test"
import assert from "node:assert/strict"
import { JevScorer, JEV_MIN_DELTA, mapJevScoreToDelta } from "../scorers/jev.js"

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
