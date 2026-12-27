import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createDefaultScorerProvider } from "../scorer.js"

const fixture = JSON.parse(readFileSync(new URL("./dedup.eval.json", import.meta.url), "utf8"))
const provider = createDefaultScorerProvider()

function getArticle (id) {
	const article = fixture.articles[id]
	assert.ok(article, `Unknown article id: ${id}`)
	return { ...article }
}

function formatOutcome (c, candidateIds, verdicts) {
	const details = candidateIds.map(function (id) {
		return `${id}=${verdicts.get(id)}(exp:${c.expect[id]})`
	}).join(" ")
	return `${c.id.padEnd(36)} topic=${c.topic.padEnd(13)} ${details}`
}

for (const c of fixture.cases) {
	test(`eval: ${c.id} (${c.topic})`, { todo: c.todo || false }, async function () {
		const incoming = getArticle(c.incoming)
		const candidateIds = Object.keys(c.expect)
		assert.ok(candidateIds.length > 0, `Case ${c.id} must define at least one expected candidate verdict`)
		const candidates = candidateIds.map(getArticle)
		const verdicts = await provider.verifyDuplicateCandidates(incoming, candidates)
		assert.ok(verdicts instanceof Map, "Expected verifyDuplicateCandidates to return a Map")
		assert.equal(verdicts.size, candidates.length, `Expected ${candidates.length} verdicts, got ${verdicts.size}`)
		console.log(formatOutcome(c, candidateIds, verdicts))
		for (const id of candidateIds) {
			assert.equal(verdicts.get(id), c.expect[id], `${c.note} (${id}): expected ${c.expect[id]}, got ${verdicts.get(id)}`)
		}
	})
}
