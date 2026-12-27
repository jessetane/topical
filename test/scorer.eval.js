import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createDefaultScorerProvider } from "../scorer.js"
import { STANDARD_TOPICS, resolveEffectiveTopic } from "../topic.js"

const cases = JSON.parse(readFileSync(new URL("./scorer.eval.json", import.meta.url), "utf8"))
const topicById = new Map(STANDARD_TOPICS.map(function (t) {
	return [t.id, resolveEffectiveTopic(t)]
}))
const provider = createDefaultScorerProvider()
if ("articleFetchImpl" in provider) provider.articleFetchImpl = null

function formatOutcome (c, res) {
	const meta = res.metadata_json?.jev
	const noul = typeof meta?.noul === "number" ? meta.noul.toFixed(2) : "-"
	const raw = typeof meta?.raw_score === "number" ? meta.raw_score.toFixed(2) : "-"
	const delta = typeof res.score_delta === "number" ? `${res.score_delta >= 0 ? "+" : ""}${res.score_delta.toFixed(4)}` : "-"
	const conf = typeof res.confidence === "number" ? res.confidence.toFixed(2) : "-"
	return `${c.id.padEnd(22)} topic=${c.topic.padEnd(13)} match=${String(res.match).padEnd(5)} noul=${noul.padStart(4)} raw=${raw.padStart(4)} d=${delta.padStart(7)} c=${conf.padStart(4)}`
}

for (const c of cases) {
	test(`eval: ${c.id} (${c.topic})`, { todo: c.todo || false }, async function () {
		const topic = topicById.get(c.topic)
		assert.ok(topic, `Unknown topic: ${c.topic}`)
		const res = await provider.evaluateAnalysis(c.topic, null, { ...c.article }, topic, { topic })
		console.log(formatOutcome(c, res))
		if (c.expect.match !== undefined) {
			assert.equal(res.match, c.expect.match, `${c.note}: expected match=${c.expect.match}, got ${res.match}`)
		}
		if (c.expect.minDelta !== undefined) {
			assert.ok(res.score_delta >= c.expect.minDelta, `${c.note}: expected score_delta >= ${c.expect.minDelta}, got ${res.score_delta}`)
		}
		if (c.expect.maxDelta !== undefined) {
			assert.ok(res.score_delta <= c.expect.maxDelta, `${c.note}: expected score_delta <= ${c.expect.maxDelta}, got ${res.score_delta}`)
		}
		if (c.expect.maxAbsDelta !== undefined) {
			assert.ok(Math.abs(res.score_delta) <= c.expect.maxAbsDelta, `${c.note}: expected |score_delta| <= ${c.expect.maxAbsDelta}, got ${res.score_delta}`)
		}
	})
}
