import test from "node:test"
import assert from "node:assert/strict"
import { BaseScorer } from "../scorers/base.js"
import { Scorer } from "../scorer.js"

test("BaseScorer: buildProcessingPrompt formats criteria and dynamic extract schema accurately", function() {
	const scorer = new BaseScorer("TestScorer")
	const topic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		processing: {
			rules: "Match articles reporting NYC new construction reaching topping out.",
			extract: {
				project_name: "Name of the building",
				address: "Street address",
				developer: "Name of the developer"
			}
		}
	}
	const article = {
		id: "art_1",
		title: "450 Union Tops Out in Gowanus",
		source: "Brownstoner",
		published_at: 1757423950000,
		content: "The Mill Building at 450 Union St has officially topped out in Gowanus with Two Trees developing."
	}
	const { prompt, qualifiedTopic } = scorer.buildProcessingPrompt("alex/nyc_commercial_leads", article, { topic })
	assert.equal(qualifiedTopic, "alex/nyc_commercial_leads")
	assert.ok(prompt.includes("Topic: alex/nyc_commercial_leads (NYC Commercial Interiors Leads)"))
	assert.ok(prompt.includes("Match articles reporting NYC new construction reaching topping out."))
	assert.ok(prompt.includes("If match is true, extract the requested entity fields based on the text."))
	assert.ok(prompt.includes('"project_name": "Name of the building"'))
	assert.ok(prompt.includes('"address": "Street address"'))
	assert.ok(prompt.includes('"developer": "Name of the developer"'))
	assert.ok(prompt.includes("Source: Brownstoner"))
	assert.ok(prompt.includes("450 Union Tops Out in Gowanus"))
})

test("BaseScorer: buildProcessingPrompt without extract omits extraction instructions and schema", function() {
	const scorer = new BaseScorer("TestScorer")
	const topic = {
		id: "mna_alerts",
		name: "M&A Alerts",
		processing: {
			rules: "Detect all confirmed acquisitions over $1B."
		}
	}
	const article = {
		id: "art_2",
		title: "Mega Corp acquires Small Co for $2B",
		source: "Reuters",
		published_at: 1757423950000,
		content: "Mega Corp today completed the acquisition of Small Co for $2B in cash."
	}
	const { prompt } = scorer.buildProcessingPrompt("mna_alerts", article, { topic })
	assert.ok(prompt.includes("Detect all confirmed acquisitions over $1B."))
	assert.ok(!prompt.includes("If match is true, extract the requested entity fields"))
	assert.ok(!prompt.includes('"entities"'))
})

test("BaseScorer: validateProcessingOutput validates match, confidence, reason, and normalizes entities", function() {
	const scorer = new BaseScorer("TestScorer")
	const validMatch = {
		match: true,
		confidence: 0.95,
		reason: "Article announces topping out of commercial development.",
		entities: ["The Mill Building", "450 Union St", "Two Trees"]
	}
	assert.equal(scorer.validateProcessingOutput(validMatch), true)
	const validNonMatch = {
		match: false,
		confidence: 0.99,
		reason: "Article is about general residential sales trends, not topping out.",
		entities: null
	}
	assert.equal(scorer.validateProcessingOutput(validNonMatch), true)
	assert.deepEqual(validNonMatch.entities, [])
	assert.throws(function() {
		scorer.validateProcessingOutput({ match: "yes", confidence: 0.9, reason: "foo" })
	}, /'match' field must be a boolean/)
	assert.throws(function() {
		scorer.validateProcessingOutput({ match: true, confidence: 1.5, reason: "foo" })
	}, /'confidence' must be a number between 0.0 and 1.0/)
	assert.throws(function() {
		scorer.validateProcessingOutput({ match: true, confidence: 0.8 })
	}, /'reason' must be a string/)
})

test("Scorer: processArticle aborts Stage 3 analysis when Stage 2 processing match is false", async function() {
	let analysisCalled = false
	const mockProvider = {
		evaluateProcessing: async function() {
			return {
				match: false,
				confidence: 0.9,
				reason: "Irrelevant product release",
				entities: []
			}
		},
		evaluateAnalysis: async function() {
			analysisCalled = true
			return { score: 0.5, score_delta: 0.5, significance: "MAJOR", reason: "Should not run" }
		}
	}
	const mockStore = {
		getTopic() {
			return {
				id: "NVDA",
				processing: { rules: "Focus on major AI chips" },
				analysis: { rules: "Score price pressure" }
			}
		},
		getThesis() { return { score: 0.2, confidence: 0.8 } },
		hasEvaluationLog() { return false },
		insertEvaluationLog() {}
	}
	const scorer = new Scorer(mockProvider, null)
	const res = await scorer.processArticle(mockStore, "NVDA", { id: "art_gate_test", title: "Smart Toothbrush" })
	assert.equal(res.match, false)
	assert.equal(res.isShift, false)
	assert.equal(res.analyzed, null)
	assert.equal(analysisCalled, false, "Stage 3 analysis must not be evaluated when Stage 2 gate returns match=false")
})

test("SentinelEngine: executeCascadeRollupAndSynthesis bypasses synthesis when synthesis stage is omitted", async function() {
	let synthesized = false
	const mockStore = {
		db: { topics: { get() { return null } } },
		getTopic() {
			return { id: "sig1", owner_id: null, processing: { rules: "detect leads" } }
		},
		getThesis() {
			return { score: 0, score_at_last_synthesis: null, updated_at: 0 }
		},
		listTopics() { return [] }
	}
	const mockSynthesizer = {
		async synthesizeLeafTopic() {
			synthesized = true
			return { thesis_summary: "summary", top_drivers: [] }
		}
	}
	const mockDagResolver = {
		async getAncestorComposites() { return [] }
	}
	const engine = {
		store: mockStore,
		synthesizer: mockSynthesizer,
		dagResolver: mockDagResolver,
		engineConfig: {},
		executeCascadeRollupAndSynthesis: (await import("../index.js")).SentinelEngine.prototype.executeCascadeRollupAndSynthesis
	}
	await engine.executeCascadeRollupAndSynthesis(["sig1"])
	assert.equal(synthesized, false)
})
