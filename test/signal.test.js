import test from "node:test"
import assert from "node:assert/strict"
import { BaseScorer } from "../scorers/base.js"
import { Scorer } from "../scorer.js"

test("BaseScorer: buildAnalysisPrompt formats criteria and dynamic extract schema accurately", function() {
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
	assert.ok(prompt.includes('"address": "Street address"'))
	assert.ok(prompt.includes('"developer": "Name of the developer"'))
	assert.ok(prompt.includes("Source: Brownstoner"))
	assert.ok(prompt.includes("450 Union Tops Out in Gowanus"))
})

test("BaseScorer: buildAnalysisPrompt without extract omits extraction instructions and schema", function() {
	const scorer = new BaseScorer("TestScorer")
	const topic = {
		id: "mna_alerts",
		name: "M&A Alerts",
		match: "Detect all confirmed acquisitions over $1B."
	}
	const article = {
		id: "art_2",
		title: "Mega Corp acquires Small Co for $2B",
		source: "Reuters",
		published_at: 1757423950000,
		content: "Mega Corp today completed the acquisition of Small Co for $2B in cash."
	}
	const { prompt } = scorer.buildAnalysisPrompt("mna_alerts", null, article, { topic })
	assert.ok(prompt.includes("Detect all confirmed acquisitions over $1B."))
	assert.ok(!prompt.includes("Extract the requested entity fields"))
	assert.ok(!prompt.includes('"entities"'))
})

test("BaseScorer: validateAnalysisOutput validates match, confidence, reason, and normalizes entities", function() {
	const scorer = new BaseScorer("TestScorer")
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
	assert.equal(validNonMatch.entities, null)
	assert.equal(validNonMatch.score_delta, 0.0)
	assert.throws(function() {
		scorer.validateAnalysisOutput({ match: "yes", confidence: 0.9, reason: "foo" })
	}, /'match' field must be a boolean/)
	assert.throws(function() {
		scorer.validateAnalysisOutput({ match: true, confidence: 1.5, reason: "foo" })
	}, /'confidence' must be a number between 0.0 and 1.0/)
	assert.throws(function() {
		scorer.validateAnalysisOutput({ match: true, confidence: 0.8 })
	}, /'reason' must be a string/)
})

test("Scorer: processArticle short-circuits score delta when analysis match is false", async function() {
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, {
					match: false,
					confidence: 0.9,
					score_delta: 0.0,
					reason: "Irrelevant product release",
					entities: []
				})
			}
			return map
		}
	}
	const mockDb = {
		topics: {
			get() {
				return {
					id: "NVDA",
					owner_id: "",
					match: "Focus on major AI chips",
					score: "Score price pressure"
				}
			}
		},
		topicState: {
			get() { return { score: 0.2, confidence: 0.8 } },
			upsert() {}
		},
		logs: {
			hasLog() { return false },
			insert() {}
		}
	}
	const scorer = new Scorer(mockProvider, null)
	const res = await scorer.processArticle(mockDb, "NVDA", { id: "art_gate_test", title: "Smart Toothbrush" })
	assert.equal(res.match, false)
	assert.equal(res.isShift, false)
	assert.equal(res.score_delta, 0.0)
})

test("Engine: executeCascadeRollupAndSynthesis bypasses synthesis when synthesize field is omitted", async function() {
	let synthesized = false
	const mockDb = {
		topics: {
			get() {
				return { id: "sig1", owner_id: "", match: "detect leads" }
			},
			list() { return [] }
		},
		topicState: {
			get() {
				return { score: 0, score_at_last_synthesis: null, updated_at: 0 }
			}
		}
	}
	const mockSynthesizer = {
		async synthesizeLeafTopic() {
			synthesized = true
			return { thesis: "summary", top_drivers: [] }
		}
	}
	const mockDagResolver = {
		async getAncestorComposites() { return [] }
	}
	const engine = {
		db: mockDb,
		synthesizer: mockSynthesizer,
		dagResolver: mockDagResolver,
		engineConfig: {},
		executeCascadeRollupAndSynthesis: (await import("../index.js")).Engine.prototype.executeCascadeRollupAndSynthesis
	}
	await engine.executeCascadeRollupAndSynthesis(["sig1"])
	assert.equal(synthesized, false)
})
