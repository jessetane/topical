import test from "node:test"
import assert from "node:assert/strict"
import { Store } from "../store.js"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("Reset topic evaluations and MCP tool", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "reset-test-"))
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

	store.insertLog({ event: "routing", article_id: "art1", topic_id: "HTGC", owner_id: "", matched: 1, created_at: Date.now() })
	store.insertLog({ event: "routing", article_id: "art2", topic_id: "NVDA", owner_id: "", matched: 1, created_at: Date.now() })

	store.insertLog({ event: "analysis", article_id: "art1", topic_id: "HTGC", owner_id: "", old_score: 0, new_score: 0.2, score_delta: 0.2, reason: "Good deal" })
	store.insertLog({ event: "analysis", article_id: "art2", topic_id: "NVDA", owner_id: "", old_score: 0, new_score: 0.5, score_delta: 0.5, reason: "Earnings" })

	store.upsertTopicState({ topic_id: "HTGC", owner_id: "", score: 0.2, confidence: 0.8, thesis_summary: "HTGC Thesis summary" })

	await t.test("Store.resetTopic removes logs and topic state while retaining raw articles", function() {
		assert.equal(store.hasLog("art1", "HTGC", "", "analysis"), true)
		assert.ok(store.getTopicState("HTGC", ""))

		const result = store.resetTopic("HTGC", "")
		assert.equal(result.topic_id, "HTGC")
		assert.equal(result.owner_id, "")
		assert.equal(result.logs_deleted, 2)
		assert.equal(result.state_deleted, 1)

		assert.equal(store.hasLog("art1", "HTGC", "", "analysis"), false)
		assert.equal(store.getTopicState("HTGC", ""), null)
		assert.equal(store.getShifts("HTGC", "", 10).length, 0)

		// Check that other topic (NVDA) is untouched
		assert.equal(store.hasLog("art2", "NVDA", "", "analysis"), true)

		// Check that raw articles are retained
		assert.ok(store.stmts.findArticleById.get("art1"))
		assert.ok(store.stmts.findArticleById.get("art2"))

		// Reset NVDA as well
		const resultNvda = store.resetTopic("NVDA", "")
		assert.equal(resultNvda.logs_deleted, 2)
		assert.equal(store.hasLog("art2", "NVDA", "", "analysis"), false)
		assert.ok(store.stmts.findArticleById.get("art2"))
	})
})
