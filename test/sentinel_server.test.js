import test from "node:test"
import assert from "node:assert/strict"
import { SentinelHttpServer } from "../server.js"
import { Store } from "../store.js"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("SentinelHttpServer API endpoints and authentication", async function(t) {
	const tempDir = mkdtempSync(join(tmpdir(), "sentinel-server-test-"))
	const dbPath = join(tempDir, "test.db")
	const store = new Store(dbPath)
	store.seedStandardTopics()
	store.upsertThesis({
		topic_id: "SPX",
		owner_id: "global",
		score: 0.35,
		confidence: 0.88,
		thesis_summary: "Bullish composite momentum",
		top_drivers: ["Tech earnings strength"],
		factor_attribution: {
			"global/NVDA": { weight: 0.6, score: 0.5, contribution: 0.3 },
			"global/FED_RATES": { weight: 0.4, score: 0.1, contribution: 0.04 }
		}
	})
	store.close()

	const server = new SentinelHttpServer({
		port: 0,
		apiKey: "test-secret-token",
		dbPath: dbPath
	})
	const addr = await server.start()
	const baseUrl = `http://127.0.0.1:${addr.port}`

	t.after(function() {
		server.stop()
		rmSync(tempDir, { recursive: true, force: true })
	})

	await t.test("GET /health works without auth", async function() {
		const res = await fetch(`${baseUrl}/health`)
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.equal(data.status, "ok")
		assert.equal(typeof data.uptime, "number")
	})

	await t.test("GET /openapi.json works without auth", async function() {
		const res = await fetch(`${baseUrl}/openapi.json`)
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.equal(data.openapi, "3.1.0")
		assert.ok(data.paths["/api/topics"])
		assert.ok(data.paths["/api/topic/{id}"])
	})

	await t.test("GET /mcp returns 501 stubbed", async function() {
		const res = await fetch(`${baseUrl}/mcp`)
		assert.equal(res.status, 501)
		const data = await res.json()
		assert.equal(data.status, "stubbed")
	})

	await t.test("Rejects mutations with 405 Method Not Allowed", async function() {
		const res = await fetch(`${baseUrl}/api/topics`, {
			method: "POST",
			headers: {
				"Authorization": "Bearer test-secret-token",
				"Content-Type": "application/json"
			},
			body: JSON.stringify({ id: "TEST" })
		})
		assert.equal(res.status, 405)
	})

	await t.test("Rejects requests without valid Bearer or X-API-Key", async function() {
		const resNoAuth = await fetch(`${baseUrl}/api/topics`)
		assert.equal(resNoAuth.status, 401)

		const resBadAuth = await fetch(`${baseUrl}/api/topics`, {
			headers: { "Authorization": "Bearer wrong-key" }
		})
		assert.equal(resBadAuth.status, 401)
	})

	await t.test("GET /api/topics returns topics array with Bearer token", async function() {
		const res = await fetch(`${baseUrl}/api/topics`, {
			headers: { "Authorization": "Bearer test-secret-token" }
		})
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.ok(data.count > 0)
		assert.ok(Array.isArray(data.topics))
		const spx = data.topics.find(function(t) { return t.id === "SPX" })
		assert.ok(spx)
		assert.equal(spx.score, 0.35)
	})

	await t.test("GET /api/topic/:id returns topic thesis & attribution with X-API-Key", async function() {
		const res = await fetch(`${baseUrl}/api/topic/SPX`, {
			headers: { "X-API-Key": "test-secret-token" }
		})
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.ok(data.topic)
		assert.equal(data.topic.id, "SPX")
		assert.ok(data.thesis)
		assert.equal(data.thesis.score, 0.35)
		assert.equal(data.thesis.thesis_summary, "Bullish composite momentum")
		assert.ok(data.factor_attribution)
		assert.ok(Array.isArray(data.movers))
	})

	await t.test("GET /api/shifts and /api/articles work with auth", async function() {
		const resShifts = await fetch(`${baseUrl}/api/shifts?limit=5`, {
			headers: { "Authorization": "Bearer test-secret-token" }
		})
		assert.equal(resShifts.status, 200)
		const shiftsData = await resShifts.json()
		assert.ok(Array.isArray(shiftsData.shifts))

		const resArticles = await fetch(`${baseUrl}/api/articles?limit=5`, {
			headers: { "Authorization": "Bearer test-secret-token" }
		})
		assert.equal(resArticles.status, 200)
		const articlesData = await resArticles.json()
		assert.ok(Array.isArray(articlesData.articles))
	})
})
