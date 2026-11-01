import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("Reset topic evaluations and MCP tool", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "reset-test-"))
	const dbPath = join(tempDir, "test.db")
	const db = createDb(dbPath)
	db.topics.seedStandardTopics()

	t.after(function() {
		db.close()
		rmSync(tempDir, { recursive: true, force: true })
	})

	const art1 = { id: "art1", title: "HTGC Deal Closed", content: "Hercules closes deal", published_at: Date.now() - 100000, source: "RSS" }
	const art2 = { id: "art2", title: "NVDA Earnings", content: "Nvidia reports record quarter", published_at: Date.now() - 100000, source: "RSS" }
	db.articles.insert(art1)
	db.articles.insert(art2)

	db.logs.insert({ event: "analyzed", article_id: "art1", topic_id: "HTGC", owner_id: "", old_score: 0, new_score: 0.2, score_delta: 0.2, reason: "Good deal" })
	db.logs.insert({ event: "analyzed", article_id: "art2", topic_id: "NVDA", owner_id: "", old_score: 0, new_score: 0.5, score_delta: 0.5, reason: "Earnings" })
	db.logs.insert({ event: "synthesized", topic_id: "HTGC", owner_id: "", old_score: 0, new_score: 0.2, score_delta: 0.2, reason: "HTGC Thesis summary" })
	db.logs.insert({ event: "synthesized", topic_id: "NVDA", owner_id: "", old_score: 0, new_score: 0.5, score_delta: 0.5, reason: "NVDA Thesis summary" })

	db.topicState.upsert({ topic_id: "HTGC", owner_id: "", score: 0.2, confidence: 0.8, thesis: "HTGC Thesis summary" })

	await t.test("db.resetTopic removes logs and topic state while retaining raw articles", function() {
		assert.equal(db.logs.hasLog("art1", "HTGC", "", "analyzed"), true)
		assert.ok(db.topicState.get("HTGC", ""))

		const result = db.resetTopic("HTGC", "")
		assert.equal(result.topic_id, "HTGC")
		assert.equal(result.owner_id, "")
		assert.equal(result.logs_deleted, 2)
		assert.equal(result.state_deleted, 1)

		assert.equal(db.logs.hasLog("art1", "HTGC", "", "analyzed"), false)
		assert.equal(db.topicState.get("HTGC", ""), null)
		assert.equal(db.logs.getRecentForTopic("HTGC", 10, "").length, 0)

		// Check that other topic (NVDA) is untouched
		assert.equal(db.logs.hasLog("art2", "NVDA", "", "analyzed"), true)

		// Check that raw articles are retained
		assert.ok(db.articles.getById("art1"))
		assert.ok(db.articles.getById("art2"))

		// Reset NVDA as well
		const resultNvda = db.resetTopic("NVDA", "")
		assert.equal(resultNvda.logs_deleted, 2)
		assert.equal(db.logs.hasLog("art2", "NVDA", "", "analyzed"), false)
		assert.ok(db.articles.getById("art2"))
	})
})
