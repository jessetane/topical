import test from "node:test"
import assert from "node:assert/strict"
import { MockScorer } from "../scorers/mock.js"
import { Synthesizer, createDefaultSynthesizer } from "../synthesizer.js"
import { createDefaultScorerProvider } from "../scorer.js"

test("MockScorer: evaluates analysis and multi-topic routing offline without token usage", async function() {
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
	assert.equal(analysisRes.thesis, undefined)
	assert.equal(analysisRes.top_drivers, undefined)
	const multiRes = await scorer.evaluateArticleMultiTopic(article, [
		{
			topicRef: "NVDA",
			qualifiedTopic: "NVDA",
			currentState: currentThesis,
			analysisConfig: { score: "score earnings" },
			topic: { id: "NVDA", name: "Nvidia", score: "score earnings" }
		}
	])
	assert.equal(multiRes.size, 1)
	assert.equal(multiRes.get("NVDA").match, true)
	assert.equal(multiRes.get("NVDA").score_delta, 0.08)
})

test("MockSynthesizer: produces valid synthesis payload in mock mode with 0 external tokens", async function() {
	const synth = new Synthesizer({ provider: "mock" })
	assert.equal(synth.provider, "mock")
	const result = await synth._executeInference("dummy prompt", "SPX")
	assert.ok(result.thesis)
	assert.ok(Array.isArray(result.top_drivers))
	assert.ok(result.top_drivers.length > 0)
})

test("Default factory providers resolve to mock providers under NODE_ENV=test", function() {
	const prevEnv = process.env.NODE_ENV
	process.env.NODE_ENV = "test"
	try {
		const defaultScorer = createDefaultScorerProvider()
		assert.equal(defaultScorer.name, "MockScorer")
		const defaultSynth = createDefaultSynthesizer()
		assert.equal(defaultSynth.provider, "mock")
	} finally {
		process.env.NODE_ENV = prevEnv
	}
})
