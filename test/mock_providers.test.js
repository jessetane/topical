import test from "node:test"
import assert from "node:assert/strict"
import { MockRouter } from "../routers/mock.js"
import { MockScorer } from "../scorers/mock.js"
import { Synthesizer } from "../synthesizer.js"
import { createDefaultRouterProvider } from "../router.js"
import { createDefaultScorerProvider } from "../scorer.js"
import { createDefaultSynthesizer } from "../synthesizer.js"

test("MockRouter: routes articles deterministically without hitting external LLMs", async function() {
	const router = new MockRouter()
	const articles = [
		{ id: "art1", title: "Apple announces new device", content: "Details on AAPL hardware" },
		{ id: "art2", title: "Tesla expands factory", content: "Elon Musk speaks about TSLA" },
		{ id: "art3", title: "General market overview", content: "Macro economic factors" }
	]
	const candidateTopics = ["AAPL", "TSLA", "MSFT"]
	const results = await router.routeArticlesBatch(articles, candidateTopics)
	assert.ok(results.has("art1"))
	assert.deepEqual(results.get("art1"), ["AAPL"])
	assert.ok(results.has("art2"))
	assert.deepEqual(results.get("art2"), ["TSLA"])
	assert.ok(results.has("art3"))
	assert.ok(results.get("art3").length > 0)
})

test("MockScorer: evaluates sentiment and signal offline without token usage", async function() {
	const scorer = new MockScorer({ scoreDelta: 0.08, confidence: 0.95 })
	const currentThesis = { score: 0.2, confidence: 0.8, thesis_summary: "Initial thesis", top_drivers: ["Driver 1"] }
	const article = { id: "art1", title: "Strong quarterly earnings", content: "Revenue up 20%", source: "RSS", published_at: Date.now() }
	const res = await scorer.evaluateThesis("NVDA", currentThesis, article, {
		topic: { id: "NVDA", name: "Nvidia", eval_mode: "sentiment" }
	})
	assert.equal(res.score_delta, 0.08)
	assert.equal(res.score, 0.28)
	assert.equal(res.confidence, 0.95)
	assert.equal(res.significance, "MODERATE")

	const signalRes = await scorer.evaluateThesis("NVDA", null, article, {
		topic: { id: "NVDA", eval_mode: "signal" }
	})
	assert.equal(signalRes.match, false)
	assert.equal(signalRes.confidence, 0.95)
})

test("MockSynthesizer: produces valid synthesis payload in mock mode with 0 external tokens", async function() {
	const synth = new Synthesizer({ provider: "mock" })
	assert.equal(synth.provider, "mock")
	const result = await synth._executeInference("dummy prompt", "SPX")
	assert.ok(result.thesis_summary)
	assert.ok(Array.isArray(result.top_drivers))
	assert.ok(result.top_drivers.length > 0)
})

test("Default factory providers resolve to mock providers under NODE_ENV=test", function() {
	const defaultRouter = createDefaultRouterProvider()
	assert.equal(defaultRouter.name, "MockRouter")

	const defaultScorer = createDefaultScorerProvider()
	assert.equal(defaultScorer.name, "MockScorer")

	const defaultSynth = createDefaultSynthesizer()
	assert.equal(defaultSynth.provider, "mock")
})
