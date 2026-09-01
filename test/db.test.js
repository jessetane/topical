import test from "node:test"
import assert from "node:assert/strict"
import { openDb, users, sessions, topics, theses, articles, evaluations, shifts, routing, cache, kv } from "../db/index.js"

test("db/users and db/sessions - user creation and magic link session flow", function () {
	const user = users.findOrCreateByEmail("trader@example.com")
	assert.ok(user.id)
	assert.equal(user.email, "trader@example.com")
	assert.deepEqual(user.capabilities, [])

	const updatedUser = users.grantCapability(user.id, "admin")
	assert.deepEqual(updatedUser.capabilities, ["admin"])

	const session = sessions.create({
		identifier: user.email,
		channel: "email",
		ip: "127.0.0.1",
		ua: "test-agent"
	})
	assert.ok(session.id)
	assert.ok(session.token)
	assert.equal(session.verified, null)

	const fetchedBefore = sessions.getByToken(session.token)
	assert.equal(fetchedBefore.identifier, "trader@example.com")
	assert.equal(fetchedBefore.userId, null)
	assert.deepEqual(fetchedBefore.capabilities, [])

	const verified = sessions.verify({ id: session.id, userId: user.id })
	assert.ok(verified.verified)

	const fetchedAfter = sessions.getByToken(session.token)
	assert.equal(fetchedAfter.userId, user.id)
	assert.equal(fetchedAfter.email, "trader@example.com")
	assert.deepEqual(fetchedAfter.capabilities, ["admin"])

	const activeSessions = sessions.listVerifiedByUserId(user.id)
	assert.equal(activeSessions.length, 1)

	const revokedUser = users.revokeCapability(user.id, "admin")
	assert.deepEqual(revokedUser.capabilities, [])

	sessions.deleteByToken(session.token)
	assert.equal(sessions.getByToken(session.token), undefined)
})

test("db/topics and db/theses - topic lifecycle & thesis tracking", function () {
	const topic = topics.upsert({
		id: "BRAND_ACME",
		owner_id: "global",
		name: "Acme Corp Brand Sentiment",
		type: "BRAND",
		queries_json: { keywords: ["Acme Corp", "Acme"] }
	})
	assert.equal(topic.id, "BRAND_ACME")
	assert.equal(topic.name, "Acme Corp Brand Sentiment")

	theses.upsert({
		topic_id: "BRAND_ACME",
		owner_id: "global",
		score: 0.75,
		confidence: 0.90,
		thesis_summary: "Strong brand momentum following product launch.",
		top_drivers: ["Viral social launch", "Strong review reception"]
	})

	const thesis = theses.get("BRAND_ACME", "global")
	assert.equal(thesis.score, 0.75)
	assert.equal(thesis.confidence, 0.90)
	assert.equal(thesis.top_drivers.length, 2)
})
