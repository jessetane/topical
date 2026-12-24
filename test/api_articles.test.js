import test from "node:test"
import assert from "node:assert/strict"
import { startTestServer } from "./helpers.js"
import { createDb } from "../db/index.js"

test("HTTP Article Search (GET /api/articles), OpenAPI spec, boundary validation & topic ACLs", async function (t) {
	const { db: testDb, baseUrl } = await startTestServer(t, {
		appName: "Topical",
		appUrl: "http://127.0.0.1:9199"
	})
	const alice = testDb.users.create({ id: "art_alice", email: "alice@art.test", capabilities: ["paid"] })
	const bob = testDb.users.create({ id: "art_bob", email: "bob@art.test" })
	const admin = testDb.users.create({ id: "art_admin", email: "admin@art.test", capabilities: ["admin", "paid"] })
	const aliceToken = testDb.sessions.create(alice.id, { type: "bearer" }).token
	const bobToken = testDb.sessions.create(bob.id, { type: "bearer" }).token
	const adminToken = testDb.sessions.create(admin.id, { type: "bearer" }).token
	testDb.topics.upsert({ id: "ALICE_PRIVATE", owner_id: alice.id, name: "Alice Private", is_public: 0 })
	testDb.topics.upsert({ id: "ALICE_PUBLIC", owner_id: alice.id, name: "Alice Public", is_public: 1 })
	const baseTs = 1700000000000
	testDb.articles.insert({
		id: "http_art_1",
		title: "TSMC Arizona Fab Reaches Volume Production",
		content: "Advanced 4nm wafer manufacturing ramps ahead of schedule.",
		source: "Reuters",
		author: "Staff Writer",
		published_at: baseTs + 1000
	})
	testDb.articles.insert({
		id: "http_art_2",
		title: "Biotech COVID-19 Antiviral Trial Results",
		content: "Phase 3 endpoint met with strong safety profile; protocol node:sqlite telemetry.",
		source: "SEC EDGAR",
		published_at: baseTs + 2000
	})
	testDb.articles.insert({
		id: "http_art_3",
		title: "TSMC Packaging Expansion in Kyushu",
		content: "CoWoS capacity doubles for AI accelerators.",
		source: "Nikkei",
		published_at: baseTs + 3000
	})
	testDb.logs.insert({ event: "analyzed", article_id: "http_art_1", topic_id: "ALICE_PRIVATE", owner_id: alice.id, score_delta: 0.2, created_at: baseTs + 1500 })
	testDb.logs.insert({ event: "analyzed", article_id: "http_art_3", topic_id: "ALICE_PUBLIC", owner_id: alice.id, score_delta: 0.3, created_at: baseTs + 3500 })
	await t.test("Unauthenticated GET /api/articles returns 401 and OpenAPI documents search params", async function () {
		const unauth = await fetch(`${baseUrl}/api/articles?q=TSMC`)
		assert.equal(unauth.status, 401)
		const specRes = await fetch(`${baseUrl}/api/openapi.json`)
		assert.equal(specRes.status, 200)
		const spec = await specRes.json()
		const paramNames = spec.paths["/api/articles"].get.parameters.map(function (p) { return p.name })
		for (const expected of ["q", "topics", "source", "since", "until", "sort", "fields", "limit", "offset"]) {
			assert.ok(paramNames.includes(expected), `OpenAPI /api/articles must document ${expected}`)
		}
	})
	await t.test("Authenticated users can search shared articles corpus with filters, pagination, and safe boundary handling", async function () {
		const res = await fetch(`${baseUrl}/api/articles?q=TSMC&source=reuters&since=${baseTs}&until=${baseTs + 2500}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(res.status, 200)
		const hits = await res.json()
		assert.equal(hits.length, 1)
		assert.equal(hits[0].id, "http_art_1")
		assert.equal(hits[0].content, "Advanced 4nm wafer manufacturing ramps ahead of schedule.")
		assert.equal(hits[0].raw, undefined, "REST response must never leak internal raw blob")
		assert.equal(hits[0].url_hash, undefined)
		assert.equal(hits[0].fingerprint, undefined)
		assert.equal(hits[0].seq, undefined)
		const recentSparseRes = await fetch(`${baseUrl}/api/articles?q=TSMC&sort=recent&fields=id,title,published_at&since=${encodeURIComponent(new Date(baseTs).toISOString())}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(recentSparseRes.status, 200)
		const recentSparseHits = await recentSparseRes.json()
		assert.equal(recentSparseHits.length, 2)
		assert.equal(recentSparseHits[0].id, "http_art_3", "sort=recent must return newest TSMC article first")
		assert.deepEqual(Object.keys(recentSparseHits[0]).sort(), ["id", "published_at", "title"], "fields=id,title,published_at must omit content and other unselected fields")
		const recentDurRes = await fetch(`${baseUrl}/api/articles?q=TSMC&since=24h`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(recentDurRes.status, 200)
		assert.equal((await recentDurRes.json()).length, 0)
		const badSortRes = await fetch(`${baseUrl}/api/articles?sort=bogus`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(badSortRes.status, 400)
		const badIncludeRes = await fetch(`${baseUrl}/api/articles?include=raw`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(badIncludeRes.status, 400, "include=raw on /api/articles must be rejected with 400")
		const pagedRes = await fetch(`${baseUrl}/api/articles?q=TSMC&limit=1&offset=1`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(pagedRes.status, 200)
		const paged = await pagedRes.json()
		assert.equal(paged.length, 1)
		for (const tricky of ["COVID-19", "node:sqlite", "\"unclosed", "TSMC\"Kyushu", "TSMC\u0000", "---", "   "]) {
			const trickyRes = await fetch(`${baseUrl}/api/articles?q=${encodeURIComponent(tricky)}`, {
				headers: { authorization: `Bearer ${bobToken}` }
			})
			assert.equal(trickyRes.status, 200, `Query ${tricky} must not error`)
			const body = await trickyRes.json()
			assert.ok(Array.isArray(body))
		}
		const limitZeroRes = await fetch(`${baseUrl}/api/articles?limit=0`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(limitZeroRes.status, 200)
		assert.equal((await limitZeroRes.json()).length, 1, "limit=0 must clamp to 1")
		const wsParamsRes = await fetch(`${baseUrl}/api/articles?limit=${encodeURIComponent("   ")}&since=${encodeURIComponent("  ")}&until=${encodeURIComponent("  ")}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(wsParamsRes.status, 200)
		assert.equal((await wsParamsRes.json()).length, 3, "Whitespace limit/since/until must be treated as omitted")
		const badSince = await fetch(`${baseUrl}/api/articles?since=not-a-timestamp`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(badSince.status, 400)
		const badLimit = await fetch(`${baseUrl}/api/articles?limit=abc`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(badLimit.status, 400)
		const floatLimit = await fetch(`${baseUrl}/api/articles?limit=1.5`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(floatLimit.status, 400)
		const boolRes = await fetch(`${baseUrl}/api/articles?since=true`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(boolRes.status, 400)
		const unsafeOffsetRes = await fetch(`${baseUrl}/api/articles?offset=1e20`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(unsafeOffsetRes.status, 400)
		const unsafeLimitRes = await fetch(`${baseUrl}/api/articles?limit=1e30`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(unsafeLimitRes.status, 400)
		for (const invalidTopic of ["~", "~/"]) {
			const badTopicRes = await fetch(`${baseUrl}/api/articles?topics=${encodeURIComponent(invalidTopic)}`, {
				headers: { authorization: `Bearer ${bobToken}` }
			})
			assert.equal(badTopicRes.status, 400, `Invalid topic '${invalidTopic}' must return 400, not 500`)
		}
	})
	await t.test("Topic filter enforces visibility ACLs (403 for private foreign topic, 200 for owner/public/admin)", async function () {
		const bobPrivate = await fetch(`${baseUrl}/api/articles?q=TSMC&topics=${encodeURIComponent(`${alice.username}/ALICE_PRIVATE`)}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(bobPrivate.status, 403)
		const aliceOwn = await fetch(`${baseUrl}/api/articles?q=TSMC&topics=${encodeURIComponent("~/ALICE_PRIVATE")}`, {
			headers: { authorization: `Bearer ${aliceToken}` }
		})
		assert.equal(aliceOwn.status, 200)
		const aliceOwnData = await aliceOwn.json()
		assert.equal(aliceOwnData.length, 1)
		assert.equal(aliceOwnData[0].id, "http_art_1")
		const bobPublic = await fetch(`${baseUrl}/api/articles?q=TSMC&topics=${encodeURIComponent(`${alice.username}/ALICE_PUBLIC`)}`, {
			headers: { authorization: `Bearer ${bobToken}` }
		})
		assert.equal(bobPublic.status, 200)
		const bobPublicData = await bobPublic.json()
		assert.equal(bobPublicData.length, 1)
		assert.equal(bobPublicData[0].id, "http_art_3")
		const adminPrivate = await fetch(`${baseUrl}/api/articles?q=TSMC&topics=${encodeURIComponent(`${alice.username}/ALICE_PRIVATE`)}`, {
			headers: { authorization: `Bearer ${adminToken}` }
		})
		assert.equal(adminPrivate.status, 200)
		assert.equal((await adminPrivate.json()).length, 1)
		const multiTopicsRes = await fetch(`${baseUrl}/api/articles?topics=${encodeURIComponent(`~/ALICE_PRIVATE,${alice.username}/ALICE_PUBLIC`)}`, {
			headers: { authorization: `Bearer ${aliceToken}` }
		})
		assert.equal(multiTopicsRes.status, 200)
		assert.equal((await multiTopicsRes.json()).length, 2, "GET /api/articles?topics=A,B must support multi-topic filtering")
	})
})

test("api.articles.create: enforces admin capability and required source", async function() {
	const db = createDb(":memory:")
	const alice = db.users.create({ email: "alice@test.com", capabilities: ["paid"] })
	const admin = db.users.create({ email: "admin@test.com", capabilities: ["admin", "paid"] })
	const { create } = await import("../api/articles.js")
	await assert.rejects(
		async function() {
			await create({
				db,
				actor: null,
				article: { title: "Anonymous", source: "wire_a" }
			})
		},
		function(err) {
			assert.equal(err.status, 401)
			return true
		}
	)
	await assert.rejects(
		async function() {
			await create({
				db,
				actor: alice,
				article: { title: "Non-Admin Push", source: "wire_a" }
			})
		},
		function(err) {
			assert.equal(err.status, 403)
			assert.ok(err.message.includes("admin capability required"))
			return true
		}
	)
	await assert.rejects(
		async function() {
			await create({
				db,
				actor: admin,
				article: { title: "Missing Source" }
			})
		},
		function(err) {
			assert.equal(err.status, 400)
			assert.ok(err.message.includes("source is required"))
			return true
		}
	)
	const adminSuccess = await create({
		db,
		actor: admin,
		article: { title: "Admin Post", source: "wire_a", content: "Admin content" }
	})
	assert.equal(adminSuccess.ok, true)
	assert.equal(adminSuccess.count, 1)
	const stored = db.articles.list({ source: "wire_a", limit: 1 })
	assert.equal(stored.length, 1)
	assert.equal(stored[0].source_instance, "wire_a")
	assert.equal(stored[0].source_template, "wire_a")
	db.close()
})
