import test from "node:test"
import assert from "node:assert/strict"
import { Store } from "../store.js"
import { tools as sentinelTools } from "../mcp.js"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("Reset topic evaluations and MCP tool", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-reset-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	store.seedStandardTopics()

	t.after(function() {
		store.close()
		rmSync(tempDir, { recursive: true, force: true })
	})

	const art1 = { id: "art1", title: "HTGC Deal Closed", content: "Hercules closes deal", published_at: Date.now() - 100000, source: "RSS" }
	const art2 = { id: "art2", title: "NVDA Earnings", content: "Nvidia reports record quarter", published_at: Date.now() - 100000, source: "RSS" }
	store.insertArticle(art1)
	store.insertArticle(art2)

	store.stmts.insertRoutingLog.run("art1", "HTGC", "global", 1, "{}", Date.now())
	store.stmts.insertRoutingLog.run("art2", "NVDA", "global", 1, "{}", Date.now())

	store.insertEvaluationLog({ article_id: "art1", topic_id: "HTGC", owner_id: "global", old_score: 0, new_score: 0.2, score_delta: 0.2, significance: "LOW", reason: "Good deal" })
	store.insertEvaluationLog({ article_id: "art2", topic_id: "NVDA", owner_id: "global", old_score: 0, new_score: 0.5, score_delta: 0.5, significance: "MEDIUM", reason: "Earnings" })

	store.insertShiftEvent({ topic_id: "HTGC", owner_id: "global", old_score: 0, new_score: 0.2, score_delta: 0.2, significance: "LOW", summary: "HTGC score shift" })

	store.upsertThesis({ topic_id: "HTGC", owner_id: "global", score: 0.2, confidence: 0.8, thesis_summary: "HTGC Thesis summary" })

	await t.test("Store.resetTopicEvaluations removes scoring data and retains raw articles", function() {
		assert.equal(store.hasEvaluationLog("art1", "HTGC", "global"), true)
		assert.ok(store.getThesis("HTGC", "global"))

		const result = store.resetTopicEvaluations("HTGC", "global")
		assert.equal(result.topic_id, "HTGC")
		assert.equal(result.owner_id, "global")
		assert.equal(result.evaluations_deleted, 1)
		assert.equal(result.shifts_deleted, 1)
		assert.equal(result.theses_deleted, 1)
		assert.equal(result.routing_logs_deleted, 1)

		assert.equal(store.hasEvaluationLog("art1", "HTGC", "global"), false)
		assert.equal(store.getThesis("HTGC", "global"), null)
		assert.equal(store.getRecentShiftEvents("HTGC", "global", 10).length, 0)

		// Check that other topic (NVDA) is untouched
		assert.equal(store.hasEvaluationLog("art2", "NVDA", "global"), true)

		// Check that raw articles are retained
		assert.ok(store.stmts.findArticleById.get("art1"))
		assert.ok(store.stmts.findArticleById.get("art2"))
	})

	await t.test("MCP tool sentinel_reset_topic resets topic data correctly", async function() {
		const resetTool = sentinelTools.find(function(tool) { return tool.name === "sentinel_reset_topic" })
		assert.ok(resetTool)

		const res = await resetTool.handler({ topic: "NVDA" }, { dbPath: dbPath })
		assert.equal(res.success, true)
		assert.equal(res.evaluations_deleted, 1)
		assert.equal(store.hasEvaluationLog("art2", "NVDA", "global"), false)
		assert.ok(store.stmts.findArticleById.get("art2"))
	})
})
