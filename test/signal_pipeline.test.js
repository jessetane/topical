import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import http from "node:http"
import { WebSocket } from "ws"
import { Store } from "../store.js"
import { Scorer } from "../scorer.js"
import { SentinelEngine } from "../index.js"
import { createWsServer } from "../ws.js"
import { TopicType } from "../types.js"

test("Signal Pipeline: evaluates signal topic, extracts entities, skips theses/shifts, emits WebSocket signal event", async function() {
	const dbPath = "tmp/test_sentinel_signal_pipeline.db"
	rmSync(dbPath, { force: true })

	const store = new Store(dbPath)

	const signalTopic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		type: TopicType.CUSTOM,
		eval_mode: "signal",
		prompts_json: {
			evaluation_rules: "Match articles reporting NYC new construction or conversions reaching topping out.",
			extract: {
				project_name: "Name of building",
				address: "Street address",
				developer: "Name of developer"
			}
		}
	}

	store.upsertTopic(signalTopic)

	const mockExtraction = {
		match: true,
		confidence: 0.98,
		reason: "Brownstoner announced topping out for Gowanus warehouse conversion.",
		entities: {
			project_name: "The Mill Building",
			address: "450 Union St, Gowanus, Brooklyn",
			developer: "Two Trees Management"
		}
	}

	const mockProvider = {
		name: "MockSignalProvider",
		evaluateThesis: async function(topicRef, currentThesis, article, context) {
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

	assert.ok(res.signalEvent, "Expected positive signalEvent returned")
	assert.equal(res.signalEvent.match, true)
	assert.deepEqual(res.signalEvent.entities, mockExtraction.entities)
	assert.equal(res.topicId, "nyc_commercial_leads")
	assert.equal(res.ownerId, "alex")
	assert.equal(res.qualifiedId, "alex/nyc_commercial_leads")

	// Verify theses table was NOT updated
	const thesis = store.getThesis("nyc_commercial_leads", "alex")
	assert.equal(thesis, null, "Signal topics should not create or update records in theses table")

	// Verify shift_events table has NO records
	const shifts = store.getRecentShiftEvents("nyc_commercial_leads", "alex")
	assert.equal(shifts.length, 0, "Signal topics should not insert records into shift_events table")

	// Verify evaluation_logs contains the log with metadata_json
	const evalLogs = store.getEvaluationLogsForArticle("rss_7a1b3c")
	assert.equal(evalLogs.length, 1)
	const log = evalLogs[0]
	assert.equal(log.topic_id, "nyc_commercial_leads")
	assert.equal(log.owner_id, "alex")
	assert.equal(log.score_delta, 0)
	assert.equal(log.significance, "MODERATE")
	assert.equal(log.reason, mockExtraction.reason)

	let parsedMeta = null
	if (typeof log.metadata_json === "string") {
		parsedMeta = JSON.parse(log.metadata_json)
	} else {
		parsedMeta = log.metadata_json
	}
	assert.ok(parsedMeta)
	assert.equal(parsedMeta.match, true)
	assert.deepEqual(parsedMeta.entities, mockExtraction.entities)

	// 2. Engine and WebSocket end-to-end event broadcast
	const engine = new SentinelEngine({
		dbPath: dbPath,
		scorer: scorer
	})

	const httpServer = http.createServer()
	const wsServer = createWsServer({ db: engine.store.bundle, appName: "Sentinel" })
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

	// Listen for signal event
	const receivedSignalPromise = new Promise(function(resolve) {
		clientWs.on("message", function(data) {
			const parsed = JSON.parse(data.toString())
			if (parsed.event === "signal") {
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
	assert.equal(signalMsg.event, "signal")
	assert.equal(signalMsg.topic, "alex/nyc_commercial_leads")
	assert.equal(signalMsg.confidence, 0.98)
	assert.equal(signalMsg.reason, mockExtraction.reason)
	assert.deepEqual(signalMsg.entities, mockExtraction.entities)
	assert.ok(signalMsg.article)
	assert.equal(signalMsg.article.id, "rss_new_lead_99")
	assert.equal(signalMsg.article.title, "450 Union Gowanus Reaches Topping Out")
	assert.equal(signalMsg.article.url, "https://www.brownstoner.com/development/450-union-gowanus-topping-out")
	assert.equal(signalMsg.article.source, "RSS News")
	assert.equal(signalMsg.article.published_at, 1757424000000)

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
	assert.equal(modifiedLeaves.size, 0, "Non-matching signal topics must NOT dirty modifiedLeaves")

	clientWs.close()
	httpServer.close()
	engine.stop()
	store.close()
	rmSync(dbPath, { force: true })
})
