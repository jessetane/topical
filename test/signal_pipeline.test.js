import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import http from "node:http"
import { WebSocket } from "ws"
import { Store } from "../store.js"
import { Scorer } from "../scorer.js"
import { BaseScorer } from "../scorers/base.js"
import { Engine } from "../index.js"
import { createWsServer } from "../ws.js"

test("Analysis Pipeline: evaluates topic, extracts entities, skips topic_state when no score_delta/formula, emits WebSocket event", async function() {
	const dbPath = "tmp/test_analysis_pipeline.db"
	rmSync(dbPath, { force: true })
	const store = new Store(dbPath)
	const analysisTopic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		analysis: {
			match: "Match articles reporting NYC new construction or conversions reaching topping out.",
			extract: {
				project_name: "Name of building",
				address: "Street address",
				developer: "Name of developer"
			}
		}
	}
	store.upsertTopic(analysisTopic)
	const mockExtraction = {
		match: true,
		confidence: 0.98,
		reason: "Brownstoner announced topping out for Gowanus warehouse conversion.",
		score_delta: 0.0,
		entities: {
			project_name: "The Mill Building",
			address: "450 Union St, Gowanus, Brooklyn",
			developer: "Two Trees Management"
		}
	}
	const mockProvider = {
		name: "MockAnalysisProvider",
		evaluateAnalysis: async function() {
			return mockExtraction
		}
	}
	const scorer = new Scorer(mockProvider)
	const article = {
		id: "rss_7a1b3c",
		title: "Workstead-Designed Interiors Revealed at Gowanus Conversion",
		url: "https://www.brownstoner.com/development/450-union-gowanus-interiors",
		source: "RSS News",
		published_at: 1757423950000,
		content: "Two Trees Management announced topping out of The Mill Building at 450 Union St in Gowanus."
	}

	// 1. Process article directly through Scorer
	const res = await scorer.processArticle(store, "alex/nyc_commercial_leads", article)
	assert.ok(res.analyzed, "Expected positive analyzed result returned")
	assert.equal(res.analyzed.match, true)
	assert.deepEqual(res.analyzed.entities, mockExtraction.entities)
	assert.equal(res.topicId, "nyc_commercial_leads")
	assert.equal(res.ownerId, "alex")
	assert.equal(res.qualifiedId, "alex/nyc_commercial_leads")

	// Verify topic_state reflects 0.0 score for extraction-only topic
	const topicState = store.getTopicState("nyc_commercial_leads", "alex")
	assert.ok(topicState)
	assert.equal(topicState.score, 0.0, "Extraction-only topics should maintain 0.0 score")
	assert.equal(topicState.confidence, 0.98)

	// Verify shifts query has NO records (since delta is 0)
	const shifts = store.getShifts("nyc_commercial_leads", "alex")
	assert.equal(shifts.length, 0, "Extraction-only topics should not generate score shifts")

	// Verify logs contains the log with entities
	const logs = store.getLogs({ articleId: "rss_7a1b3c", ownerId: "alex" })
	assert.equal(logs.length, 1)
	const log = logs[0]
	assert.equal(log.topic_id, "nyc_commercial_leads")
	assert.equal(log.owner_id, "alex")
	assert.equal(log.score_delta, 0)
	assert.equal(log.reason, mockExtraction.reason)
	assert.deepEqual(log.entities, mockExtraction.entities)

	// 2. Engine and WebSocket event broadcast
	const engine = new Engine({
		dbPath: dbPath,
		scorer: scorer
	})
	const httpServer = http.createServer()
	const wsServer = createWsServer({ db: engine.store.bundle })
	httpServer.on("upgrade", function(req, socket, head) {
		wsServer.handleUpgrade(req, socket, head)
	})
	wsServer.attachToEngine(engine)
	await new Promise(function(resolve) {
		httpServer.listen(0, "127.0.0.1", resolve)
	})
	const port = httpServer.address().port

	// Connect WebSocket client
	const clientWs = new WebSocket(`ws://127.0.0.1:${port}/ws`)
	await new Promise(function(resolve) {
		clientWs.on("open", resolve)
	})

	// Subscribe to topic
	clientWs.send(JSON.stringify({
		action: "subscribe",
		topics: ["alex/nyc_commercial_leads"]
	}))
	await new Promise(function(resolve) {
		clientWs.on("message", function(data) {
			const parsed = JSON.parse(data.toString())
			if (parsed.event === "subscribed") resolve()
		})
	})

	// Listen for analyzed event
	const receivedSignalPromise = new Promise(function(resolve) {
		clientWs.on("message", function(data) {
			const parsed = JSON.parse(data.toString())
			if (parsed.event === "analyzed") {
				resolve(parsed)
			}
		})
	})

	// Score through engine (enqueueTopicScoring)
	const newArticle = {
		id: "rss_new_lead_99",
		title: "450 Union Gowanus Reaches Topping Out",
		url: "https://www.brownstoner.com/development/450-union-gowanus-topping-out",
		source: "RSS News",
		published_at: 1757424000000,
		content: "The Mill Building has topped out."
	}
	await engine.enqueueTopicScoring("alex/nyc_commercial_leads", [newArticle])
	const signalMsg = await receivedSignalPromise
	assert.equal(signalMsg.topic, "alex/nyc_commercial_leads")
	assert.ok(signalMsg.entities || signalMsg.result?.entities)
	assert.ok(signalMsg.article)
	assert.equal(signalMsg.article.id, "rss_new_lead_99")

	// Score a non-matching article through engine with modifiedLeavesSet
	const nonMatchArticle = {
		id: "rss_non_match_100",
		title: "Unrelated Brooklyn Street Fair",
		url: "https://www.brownstoner.com/news/street-fair",
		source: "RSS News",
		published_at: 1757425000000,
		content: "Annual street fair happens this weekend."
	}
	mockExtraction.match = false
	mockExtraction.confidence = 0.99
	mockExtraction.reason = "Unrelated news"
	mockExtraction.entities = null
	const modifiedLeaves = new Set()
	await engine.enqueueTopicScoring("alex/nyc_commercial_leads", [nonMatchArticle], modifiedLeaves)
	assert.equal(modifiedLeaves.size, 0, "Non-matching analysis topics must NOT dirty modifiedLeaves")

	clientWs.close()
	await wsServer.close()
	httpServer.close()
	engine.stop()
	store.close()
	rmSync(dbPath, { force: true })
})

test("BaseScorer: determines scoring purely based on presence of score_delta or score_formula", function() {
	const scorer = new BaseScorer()
	const article = { title: "Test Article", content: "Content details here." }
	const thesis = { score: 0.2, confidence: 0.8, thesis: "Test summary", top_drivers: [] }
	const p1 = scorer.buildAnalysisPrompt("TOPIC_A", thesis, article, {
		analysisConfig: {
			match: "Relevant news",
			score_delta: "Score price pressure"
		}
	})
	assert.equal(p1.hasScoring, true)
	assert.ok(p1.prompt.includes("score_delta"))

	const p2 = scorer.buildAnalysisPrompt("TOPIC_B", thesis, article, {
		analysisConfig: {
			match: "Relevant news",
			extract: { project_name: "string" }
		}
	})
	assert.equal(p2.hasScoring, false)
	assert.ok(!p2.prompt.includes("score_delta"))
	assert.ok(p2.prompt.includes("project_name"))

	const p3 = scorer.buildAnalysisPrompt("TOPIC_C", thesis, article, {
		analysisConfig: {
			match: "Relevant news",
			score_formula: "units > 100 ? 0.5 : 0.1",
			extract: { units: "number" }
		}
	})
	assert.equal(p3.hasScoring, true)
	assert.equal(p3.scoreFormula, "units > 100 ? 0.5 : 0.1")

	const p4 = scorer.buildAnalysisPrompt("TOPIC_D", thesis, article, {
		analysisConfig: {
			match: "Relevant news",
			score_delta: null,
			extract: { project_name: "string" }
		}
	})
	assert.equal(p4.hasScoring, false)
})
