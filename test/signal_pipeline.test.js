import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { createDb } from "../db/index.js"
import { Scorer } from "../scorer.js"
import { BaseScorer } from "../scorers/base.js"
import { Engine } from "../index.js"

test("Analysis Pipeline: evaluates topic, extracts entities, skips topic_state when no score/formula, emits engine analyzed event", async function() {
	const dbPath = "tmp/test_analysis_pipeline.db"
	rmSync(dbPath, { force: true })
	const db = createDb(dbPath)
	const analysisTopic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		sources: ["https://www.brownstoner.com/feed/"],
		match: "Match articles reporting NYC new construction or conversions reaching topping out.",
		extract: {
			project_name: "Name of building",
			address: "Street address",
			developer: "Name of developer"
		}
	}
	db.topics.upsert(analysisTopic)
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
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, mockExtraction)
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider)
	const article = {
		id: "rss_7a1b3c",
		title: "Workstead-Designed Interiors Revealed at Gowanus Conversion",
		url: "https://www.brownstoner.com/development/450-union-gowanus-interiors",
		source: "RSS News",
		source_template: "https://www.brownstoner.com/feed/",
		source_instance: "https://www.brownstoner.com/feed/",
		published_at: 1757423950000,
		content: "Two Trees Management announced topping out of The Mill Building at 450 Union St in Gowanus."
	}

	// 1. Process article directly through Scorer
	const res = await scorer.evaluateArticle(db, "alex/nyc_commercial_leads", article)
	assert.ok(res.analyzed, "Expected positive analyzed result returned")
	assert.equal(res.analyzed.match, true)
	assert.deepEqual(res.analyzed.entities, mockExtraction.entities)
	assert.equal(res.topicId, "nyc_commercial_leads")
	assert.equal(res.ownerId, "alex")
	assert.equal(res.qualifiedId, "alex/nyc_commercial_leads")

	// Verify shifts query has NO records (since unscored topics have null score_delta)
	const shifts = db.logs.getShifts("nyc_commercial_leads", "alex")
	assert.equal(shifts.length, 0, "Extraction-only topics should not generate score shifts")

	// Verify logs contains the analyzed log with entities and null score fields
	const logs = db.logs.getLogs({ articleId: "rss_7a1b3c", ownerId: "alex" })
	assert.equal(logs.length, 1)
	const log = logs[0]
	assert.equal(log.event, "analyzed")
	assert.equal(log.topic_id, "nyc_commercial_leads")
	assert.equal(log.owner_id, "alex")
	assert.equal(log.score_delta, null)
	assert.equal(log.reason, mockExtraction.reason)
	assert.deepEqual(log.entities, mockExtraction.entities)

	// 2. Engine event dispatch
	const engine = new Engine({
		dbPath: dbPath,
		scorer: scorer,
		topics: ["alex/nyc_commercial_leads"]
	})
	const receivedSignalPromise = new Promise(function(resolve) {
		engine.addEventListener("analyzed", function(ev) {
			resolve(ev.detail || ev)
		})
	})

	// Score through engine (routeArticles)
	const newArticle = {
		id: "rss_new_lead_99",
		title: "450 Union Gowanus Reaches Topping Out",
		url: "https://www.brownstoner.com/development/450-union-gowanus-topping-out",
		source: "RSS News",
		source_template: "https://www.brownstoner.com/feed/",
		source_instance: "https://www.brownstoner.com/feed/",
		published_at: 1757424000000,
		content: "The Mill Building has topped out."
	}
	engine.db.articles.insert(newArticle)
	await engine.routeArticles([newArticle])
	const signalMsg = await receivedSignalPromise
	assert.equal(signalMsg.topic, "alex/nyc_commercial_leads")
	assert.ok(signalMsg.entities || signalMsg.result?.entities)
	assert.ok(signalMsg.article)
	assert.equal(signalMsg.article.id, "rss_new_lead_99")

	// Score a non-matching article through engine
	const nonMatchArticle = {
		id: "rss_non_match_100",
		title: "Unrelated Brooklyn Street Fair",
		url: "https://www.brownstoner.com/news/street-fair",
		source: "RSS News",
		source_template: "https://www.brownstoner.com/feed/",
		source_instance: "https://www.brownstoner.com/feed/",
		published_at: 1757425000000,
		content: "Annual street fair happens this weekend."
	}
	mockExtraction.match = false
	mockExtraction.confidence = 0.99
	mockExtraction.reason = "Unrelated news"
	mockExtraction.entities = null
	engine.db.articles.insert(nonMatchArticle)
	try {
		const evalRes = await engine._evaluateArticlesAgainstSubscriptionIndex([nonMatchArticle], [db.topics.get("nyc_commercial_leads", "alex")], engine.subscriptionIndex)
		assert.equal(evalRes.modifiedLeaves.size, 0, "Non-matching analysis topics must NOT dirty modifiedLeaves")
	} finally {
		engine.stop()
		db.close()
		rmSync(dbPath, { force: true })
	}
})

test("BaseScorer: builds System 2 extraction prompt and tracks scoreFormula", function() {
	const scorer = new BaseScorer()
	const article = { title: "Test Article", content: "Content details here." }
	const thesis = { score: 0.2, confidence: 0.8, thesis: "Test summary", top_drivers: [] }
	const p1 = scorer.buildAnalysisPrompt("TOPIC_A", thesis, article, {
		topic: {
			id: "TOPIC_A",
			match: "Relevant news",
			extract: { project_name: "string" }
		}
	})
	assert.equal(p1.hasScoring, false)
	assert.ok(!p1.prompt.includes("score_delta"))
	assert.ok(p1.prompt.includes("project_name"))
	const p2 = scorer.buildAnalysisPrompt("TOPIC_B", thesis, article, {
		topic: {
			id: "TOPIC_B",
			match: "Relevant news",
			score_formula: "units > 100 ? 0.5 : 0.1",
			extract: { units: "number" }
		}
	})
	assert.equal(p2.hasScoring, true)
	assert.equal(p2.scoreFormula, "units > 100 ? 0.5 : 0.1")
})

test("Watermark clamping: failed article evaluation does not advance last_routed_seq past the failure", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		sources: ["https://example.com/feed.xml"],
		match: "Match NVDA",
		score: "Score NVDA"
	})
	let shouldFailFirst = true
	const mockProvider = {
		evaluateArticleMultiTopic: async function(article, topicEntries) {
			if (article.id === "art_fail_seq1" && shouldFailFirst) {
				throw new Error("Simulated transient LLM failure")
			}
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, {
					match: true,
					score: 0.4,
					confidence: 0.9,
					score_delta: 0.4,
					reason: "Matched"
				})
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider)
	const engine = new Engine({ db, scorer, topics: ["NVDA"] })
	const art1 = {
		id: "art_fail_seq1",
		title: "NVDA Q1 earnings preview",
		url: "https://example.com/1",
		source: "RSS News",
		source_template: "https://example.com/feed.xml",
		source_instance: "https://example.com/feed.xml",
		published_at: Date.now() - 2000,
		content: "Earnings preview"
	}
	const art2 = {
		id: "art_ok_seq2",
		title: "NVDA Q1 server shipment update",
		url: "https://example.com/2",
		source: "RSS News",
		source_template: "https://example.com/feed.xml",
		source_instance: "https://example.com/feed.xml",
		published_at: Date.now() - 1000,
		content: "Server shipment update"
	}
	db.articles.insert(art1)
	db.articles.insert(art2)
	const candidates = db.logs.getIncompleteArticlesForTopic(db.topics.get("NVDA", ""), "all")
	assert.equal(candidates.length, 2)
	await engine._evaluateArticlesAgainstSubscriptionIndex(candidates, [db.topics.get("NVDA", "")], engine.subscriptionIndex)
	const stateAfterFailure = db.topicState.get("NVDA", "")
	assert.equal(stateAfterFailure?.last_routed_seq || 0, 0, "last_routed_seq must not advance past failed article seq 1")
	shouldFailFirst = false
	const retryCandidates = db.logs.getIncompleteArticlesForTopic(db.topics.get("NVDA", ""), "all")
	assert.equal(retryCandidates.length, 1, "Failed article must remain eligible while already-analyzed article is skipped")
	assert.equal(retryCandidates[0].id, "art_fail_seq1")
	await engine._evaluateArticlesAgainstSubscriptionIndex(retryCandidates, [db.topics.get("NVDA", "")], engine.subscriptionIndex)
	const stateAfterRecovery = db.topicState.get("NVDA", "")
	assert.equal(stateAfterRecovery.last_routed_seq, retryCandidates[0].seq, "last_routed_seq advances once failed article succeeds")
	engine.stop()
})
