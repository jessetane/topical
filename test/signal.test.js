import test from "node:test"
import assert from "node:assert/strict"
import { BaseScorer } from "../scorers/base.js"

test("BaseScorer: buildSignalPrompt formats criteria and dynamic extract schema accurately", function() {
	const scorer = new BaseScorer("TestScorer")

	const topic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		type: "CUSTOM",
		eval_mode: "signal",
		prompts_json: {
			evaluation_rules: "Match articles reporting NYC new construction reaching topping out.",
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

	const { prompt, qualifiedTopic } = scorer.buildSignalPrompt("alex/nyc_commercial_leads", article, { topic })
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

test("BaseScorer: buildSignalPrompt without extract omits extraction instructions and schema", function() {
	const scorer = new BaseScorer("TestScorer")

	const topic = {
		id: "mna_alerts",
		name: "M&A Alerts",
		type: "CUSTOM",
		eval_mode: "signal",
		prompts_json: {
			evaluation_rules: "Detect all confirmed acquisitions over $1B."
		}
	}

	const article = {
		id: "art_2",
		title: "Mega Corp acquires Small Co for $2B",
		source: "Reuters",
		published_at: 1757423950000,
		content: "Mega Corp today completed the acquisition of Small Co for $2B in cash."
	}

	const { prompt } = scorer.buildSignalPrompt("mna_alerts", article, { topic })
	assert.ok(prompt.includes("Detect all confirmed acquisitions over $1B."))
	assert.ok(!prompt.includes("If match is true, extract the requested entity fields"))
	assert.ok(!prompt.includes('"entities"'))
})

test("BaseScorer: validateSignalOutput validates match, confidence, reason, and entities", function() {
	const scorer = new BaseScorer("TestScorer")

	// Valid positive match with entities
	const validMatch = {
		match: true,
		confidence: 0.95,
		reason: "Article announces topping out of commercial development.",
		entities: {
			project_name: "The Mill Building",
			address: "450 Union St",
			developer: "Two Trees"
		}
	}
	assert.equal(scorer.validateSignalOutput(validMatch), true)

	// Valid negative match with null entities
	const validNonMatch = {
		match: false,
		confidence: 0.99,
		reason: "Article is about general residential sales trends, not topping out.",
		entities: null
	}
	assert.equal(scorer.validateSignalOutput(validNonMatch), true)

	// Invalid cases
	assert.throws(function() {
		scorer.validateSignalOutput({ match: "yes", confidence: 0.9, reason: "foo" })
	}, /'match' field must be a boolean/)

	assert.throws(function() {
		scorer.validateSignalOutput({ match: true, confidence: 1.5, reason: "foo" })
	}, /'confidence' must be a number between 0.0 and 1.0/)

	assert.throws(function() {
		scorer.validateSignalOutput({ match: true, confidence: 0.8 })
	}, /'reason' must be a string/)

	assert.throws(function() {
		scorer.validateSignalOutput({ match: true, confidence: 0.8, reason: "ok", entities: "invalid" })
	}, /'entities' must be an object or null/)
})

test("SentinelEngine: executeCascadeRollupAndSynthesis bypasses synthesis for signal topics", async function() {
	let synthesized = false
	const mockStore = {
		getTopic(id, ownerId) {
			return { id: "sig1", owner_id: null, type: "CUSTOM", eval_mode: "signal" }
		},
		getThesis(id, ownerId) {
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

