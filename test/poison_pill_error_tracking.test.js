import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { SentinelEngine as Engine } from "../index.js"
import { createMcpHandler } from "../mcp.js"

test("Poison Pill Quarantine: persistent evaluation errors log significance ERROR and prevent infinite loops", async function() {
	const dbPath = "tmp/test_poison_pill.db"
	rmSync(dbPath, { force: true })

	let processAttempts = 0
	const mockScorer = {
		init: async function() {},
		shutdown: function() {},
		processArticle: async function(store, topicRef, article) {
			processAttempts++
			if (article.id === "poison_art") {
				throw new Error("LLM context window exceeded / unparseable response")
			}
			return {
				topicId: "AAPL",
				ownerId: "",
				qualifiedId: "AAPL",
				thesis: { topic_id: "AAPL", owner_id: "", score: 0.5, confidence: 0.8 },
				analyzed: { score: 0.5, reason: "Normal article" },
				isShift: false,
				score_delta: 0
			}
		}
	}

	const engine = new Engine({
		dbPath: dbPath,
		scorer: mockScorer,
		maxEvaluationRetries: 3,
		backfillRetryCooldownMs: 0
	})

	engine.store.upsertTopic({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "EQUITY"
	})

	const poisonArt = {
		id: "poison_art",
		title: "Corrupted Article Payload",
		content: "Giant text...",
		published_at: Date.now() - 1000
	}

	engine.store.insertArticle(poisonArt)
	engine.store.insertRoutingLog({
		article_id: "poison_art",
		topic_id: "AAPL",
		owner_id: "",
		matched: 1
	})

	// 1. Initial backfill attempt 1
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 1)
	assert.equal(engine.failedEvaluations.get("AAPL:poison_art")?.attempts, 1)
	let incomplete = engine.store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "evaluation")
	assert.equal(incomplete.length, 1, "Still incomplete before max retries")

	// 2. Attempt 2
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 2)
	assert.equal(engine.failedEvaluations.get("AAPL:poison_art")?.attempts, 2)

	// 3. Attempt 3 (hits maxEvaluationRetries = 3)
	let errorEventEmitted = false
	engine.on("evaluation_error", function(evt) {
		if (evt.article_id === "poison_art" && evt.quarantined) {
			errorEventEmitted = true
		}
	})

	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 3)
	assert.equal(errorEventEmitted, true)
	assert.equal(engine.failedEvaluations.has("AAPL:poison_art"), false, "Cleared from transient failures")

	// Verify error log was written with significance ERROR
	const evalLogs = engine.store.evaluations.getLogs({ topicId: "AAPL", significance: "ERROR" })
	assert.equal(evalLogs.length, 1)
	assert.equal(evalLogs[0].significance, "ERROR")
	assert.equal(evalLogs[0].article_id, "poison_art")
	assert.match(evalLogs[0].reason, /Evaluation failed after 3 attempts/)
	assert.ok(evalLogs[0].metadata_json)
	assert.equal(evalLogs[0].metadata_json.attempts, 3)

	// 4. Subsequent backfills MUST ignore the quarantined poison pill (no further LLM calls!)
	incomplete = engine.store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "evaluation")
	assert.equal(incomplete.length, 0, "Quarantined article is no longer pending evaluation")

	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 3, "No extra LLM processArticle calls should occur")

	// Test MCP Tools: get_execution_errors and retry_execution_errors
	const mcp = createMcpHandler({
		db: engine.store,
		engine: engine,
		adminKey: "admin-secret-key"
	})

	// Query via MCP
	const listRes = await mcp.executeTool("get_execution_errors", {
		token: "admin-secret-key",
		topic: "AAPL",
		stage: "analysis"
	})
	assert.equal(listRes.isError, undefined)
	const parsedLogs = JSON.parse(listRes.content[0].text)
	assert.equal(parsedLogs.length, 1)
	assert.equal(parsedLogs[0].article_id, "poison_art")

	// Retry via MCP
	const retryRes = await mcp.executeTool("retry_execution_errors", {
		token: "admin-secret-key",
		topic: "AAPL",
		article_id: "poison_art"
	})
	assert.equal(retryRes.isError, undefined)
	const retryBody = JSON.parse(retryRes.content[0].text)
	assert.equal(retryBody.ok, true)
	assert.equal(retryBody.retried, 1)

	// After retry, error log is removed, article is once again eligible for backfill
	incomplete = engine.store.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }, "evaluation")
	assert.equal(incomplete.length, 1, "Article is back in queue after retry")

	engine.stop()
})

test("Poll Cycle & On-Demand Backfill: runPollCycle skips backlog, on-demand backfill evaluates pending articles", async function() {
	const dbPath = "tmp/test_poll_cycle_backfill.db"
	rmSync(dbPath, { force: true })

	const processedArticles = []
	const mockScorer = {
		init: async function() {},
		shutdown: function() {},
		processArticle: async function(store, topicRef, article) {
			processedArticles.push({ topicRef, articleId: article.id })
			store.insertEvaluationLog({
				article_id: article.id,
				topic_id: "MSFT",
				owner_id: "",
				old_score: 0.5,
				new_score: 0.7,
				score_delta: 0.2,
				significance: "MODERATE",
				reason: "Good earnings",
				created_at: Date.now()
			})
			return {
				topicId: "MSFT",
				ownerId: "",
				qualifiedId: "MSFT",
				thesis: { topic_id: "MSFT", owner_id: "", score: 0.7, confidence: 0.9 },
				analyzed: { score: 0.7, reason: "Good earnings" },
				isShift: true,
				score_delta: 0.2
			}
		}
	}

	const engine = new Engine({
		dbPath: dbPath,
		scorer: mockScorer,
		topics: ["MSFT"]
	})

	engine.store.upsertTopic({
		id: "MSFT",
		owner_id: "",
		name: "Microsoft",
		extends: "EQUITY"
	})

	// Pre-insert an article that is routed to MSFT but not yet evaluated
	const unScoredArt = {
		id: "unscored_art_1",
		title: "Microsoft Announces Cloud Breakthrough",
		content: "Azure expands AI features...",
		published_at: Date.now() - 5000
	}
	engine.store.insertArticle(unScoredArt)
	engine.store.insertRoutingLog({
		article_id: "unscored_art_1",
		topic_id: "MSFT",
		owner_id: "",
		matched: 1
	})

	// Run routine poll cycle: should NOT automatically backfill historical articles
	await engine.runPollCycle()
	assert.equal(processedArticles.length, 0, "runPollCycle should not automatically backfill historical backlog")

	// Trigger on-demand backfill: should evaluate pending articles
	await engine.backfillTopic("MSFT", { fetchFeeds: false, duration: "24h" })

	assert.equal(processedArticles.length, 1)
	assert.equal(processedArticles[0].articleId, "unscored_art_1")
	assert.equal(processedArticles[0].topicRef, "MSFT")

	const evalLogs = engine.store.evaluations.getLogs({ topicId: "MSFT" })
	assert.equal(evalLogs.length, 1)
	assert.equal(evalLogs[0].article_id, "unscored_art_1")

	engine.stop()
})
