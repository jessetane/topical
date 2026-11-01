import test from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { Engine } from "../index.js"
import { createMcpHandler } from "../mcp.js"

test("Poison Pill Quarantine: persistent evaluation errors log event ERROR and prevent infinite loops", async function() {
	const dbPath = "tmp/test_poison_pill.db"
	rmSync(dbPath, { force: true })
	rmSync(`${dbPath}-wal`, { force: true })
	rmSync(`${dbPath}-shm`, { force: true })
	let processAttempts = 0
	const mockScorer = {
		init: async function() {},
		shutdown: function() {},
		evaluateArticleAcrossTopics: async function(db, article, candidateTopics) {
			processAttempts++
			if (article.id === "poison_art") {
				throw new Error("LLM context window exceeded / unparseable response")
			}
			const results = []
			for (const t of candidateTopics) {
				const qId = t.owner_id ? `${t.owner_id}/${t.id}` : t.id
				results.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: qId,
					state: { topic_id: t.id, owner_id: t.owner_id || "", score: 0.5, confidence: 0.8 },
					analyzed: { score: 0.5, reason: "Normal article" },
					isShift: false,
					score_delta: 0,
					match: true
				})
			}
			return results
		}
	}
	const engine = new Engine({
		dbPath: dbPath,
		scorer: mockScorer,
		maxEvaluationRetries: 3,
		backfillRetryCooldownMs: 0
	})
	engine.db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity"
	})
	const poisonArt = {
		id: "poison_art",
		title: "Corrupted Article Payload",
		content: "Giant text...",
		source: "Finnhub News",
		source_template: "finnhub_general",
		source_instance: "finnhub_general",
		published_at: Date.now() - 1000
	}
	engine.db.articles.insert(poisonArt)
	// 1. Initial backfill attempt 1
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 1)
	assert.equal(engine.failedEvaluations.get("AAPL:poison_art")?.attempts, 1)
	let incomplete = engine.db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" })
	assert.equal(incomplete.length, 1, "Still incomplete before max retries")
	// 2. Attempt 2
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 2)
	assert.equal(engine.failedEvaluations.get("AAPL:poison_art")?.attempts, 2)
	// 3. Attempt 3 (hits maxEvaluationRetries = 3)
	let errorEventEmitted = false
	engine.addEventListener("evaluation_error", function(evt) {
		const detail = evt.detail || evt
		if (detail.article_id === "poison_art" && detail.quarantined) {
			errorEventEmitted = true
		}
	})
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 3)
	assert.equal(errorEventEmitted, true)
	assert.equal(engine.failedEvaluations.has("AAPL:poison_art"), false, "Cleared from transient failures")
	// Verify error log was written with event error
	const evalLogs = engine.db.logs.getLogs({ topicId: "AAPL", event: "error" })
	assert.equal(evalLogs.length, 1)
	assert.equal(evalLogs[0].event, "error")
	assert.equal(evalLogs[0].article_id, "poison_art")
	assert.match(evalLogs[0].reason, /Analysis failed after 3 attempts/)
	assert.ok(evalLogs[0].metadata_json)
	assert.equal(evalLogs[0].metadata_json.attempts, 3)
	// 4. Subsequent backfills MUST ignore the quarantined poison pill (no further LLM calls!)
	incomplete = engine.db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" })
	assert.equal(incomplete.length, 0, "Quarantined article is no longer pending evaluation")
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 3, "No extra LLM calls should occur")
	// Test MCP Tools: get_logs error query
	const mcp = createMcpHandler({
		db: engine.db,
		engine: engine,
		adminKey: "admin-secret-key"
	})
	// Query via MCP logs tool bag
	const listRes = await mcp.handleRpcMessage({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: {
			name: "logs",
			arguments: {
				action: "list",
				topic: "AAPL",
				event: "error"
			}
		}
	}, "admin-secret-key")
	assert.equal(listRes.result.isError, false)
	const parsedLogs = JSON.parse(listRes.result.content[0].text)
	assert.equal(parsedLogs.length, 1)
	assert.equal(parsedLogs[0].article_id, "poison_art")
	engine.stop()
	rmSync(dbPath, { force: true })
	rmSync(`${dbPath}-wal`, { force: true })
	rmSync(`${dbPath}-shm`, { force: true })
})

test("Poll Cycle & On-Demand Backfill: runPollCycle skips backlog, on-demand backfill evaluates pending articles", async function() {
	const dbPath = "tmp/test_poll_cycle_backfill.db"
	rmSync(dbPath, { force: true })
	rmSync(`${dbPath}-wal`, { force: true })
	rmSync(`${dbPath}-shm`, { force: true })
	const processedArticles = []
	const mockScorer = {
		init: async function() {},
		shutdown: function() {},
		evaluateArticleAcrossTopics: async function(db, article, candidateTopics) {
			const results = []
			for (const t of candidateTopics) {
				const topicRef = t.owner_id ? `${t.owner_id}/${t.id}` : t.id
				processedArticles.push({ topicRef, articleId: article.id })
				db.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: 0.5,
					new_score: 0.7,
					score_delta: 0.2,
					reason: "Good earnings",
					created_at: Date.now()
				})
				results.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: topicRef,
					state: { topic_id: t.id, owner_id: t.owner_id || "", score: 0.7, confidence: 0.9 },
					analyzed: { score: 0.7, reason: "Good earnings" },
					isShift: true,
					score_delta: 0.2,
					match: true
				})
			}
			return results
		}
	}
	const engine = new Engine({
		dbPath: dbPath,
		scorer: mockScorer,
		sources: [],
		topics: ["MSFT"]
	})
	engine.db.topics.upsert({
		id: "MSFT",
		owner_id: "",
		name: "Microsoft",
		extends: "equity"
	})
	// Pre-insert an article that is routed to MSFT but not yet evaluated
	const unScoredArt = {
		id: "unscored_art_1",
		title: "Microsoft Announces Cloud Breakthrough",
		content: "Azure expands AI features...",
		source: "Finnhub News",
		source_template: "finnhub_general",
		source_instance: "finnhub_general",
		published_at: Date.now() - 5000
	}
	engine.db.articles.insert(unScoredArt)
	// Run routine poll cycle while running: should NOT automatically backfill historical backlog
	engine.running = true
	await engine.runPollCycle()
	assert.equal(processedArticles.length, 0, "runPollCycle should not automatically backfill historical backlog")
	// Trigger on-demand backfill: should evaluate pending articles
	await engine.backfillTopic("MSFT", { fetchFeeds: false, duration: "24h" })
	assert.equal(processedArticles.length, 1)
	assert.equal(processedArticles[0].articleId, "unscored_art_1")
	assert.equal(processedArticles[0].topicRef, "MSFT")
	const evalLogs = engine.db.logs.getLogs({ topicId: "MSFT", event: "analyzed" })
	assert.equal(evalLogs.length, 1)
	assert.equal(evalLogs[0].article_id, "unscored_art_1")
	engine.stop()
	rmSync(dbPath, { force: true })
	rmSync(`${dbPath}-wal`, { force: true })
	rmSync(`${dbPath}-shm`, { force: true })
})
