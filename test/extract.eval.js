import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createDefaultScorerProvider } from "../scorer.js"
import { GeminiScorer } from "../scorers/gemini.js"

const cases = JSON.parse(readFileSync(new URL("./extract.eval.json", import.meta.url), "utf8"))
const scorerCases = JSON.parse(readFileSync(new URL("./scorer.eval.json", import.meta.url), "utf8"))
const dedupFixture = JSON.parse(readFileSync(new URL("./dedup.eval.json", import.meta.url), "utf8"))
const scorerById = new Map(scorerCases.map(function (c) { return [c.id, c.article] }))
const extractModel = process.env.EVAL_EXTRACT_MODEL || "gemini-3.1-flash-lite"
const extractScorer = new GeminiScorer(null, extractModel)
const stage1Provider = createDefaultScorerProvider()
if ("articleFetchImpl" in stage1Provider) stage1Provider.articleFetchImpl = null

function loadArticle (ref) {
	const [source, id] = ref.split(":")
	let base
	if (source === "scorer") base = scorerById.get(id)
	else if (source === "dedup") base = dedupFixture.articles[id]
	else assert.fail(`Unknown article source in ref: ${ref}`)
	assert.ok(base, `Unknown article ref: ${ref}`)
	return { ...base }
}

function assertExpectation (label, res, exp) {
	assert.equal(res.match, exp.match, `${label}: expected match=${exp.match}, got ${res.match}`)
	if (exp.entities === null) {
		assert.equal(res.entities, null, `${label}: expected entities=null, got ${JSON.stringify(res.entities)}`)
	}
	if (exp.contains) {
		for (const [k, substr] of Object.entries(exp.contains)) {
			const val = res.entities?.[k]
			assert.equal(typeof val, "string", `${label}: expected string entities.${k}, got ${typeof val}`)
			assert.ok(val.toLowerCase().includes(substr.toLowerCase()), `${label}: expected entities.${k} ("${val}") to include "${substr}"`)
		}
	}
	if (exp.equals) {
		for (const [k, expectedVal] of Object.entries(exp.equals)) {
			assert.equal(res.entities?.[k], expectedVal, `${label}: expected entities.${k} === ${JSON.stringify(expectedVal)}, got ${JSON.stringify(res.entities?.[k])}`)
		}
	}
	if (exp.approx) {
		for (const [k, spec] of Object.entries(exp.approx)) {
			const val = res.entities?.[k]
			assert.equal(typeof val, "number", `${label}: expected numeric entities.${k}, got ${JSON.stringify(val)}`)
			assert.ok(Math.abs(val - spec.value) <= spec.tol, `${label}: expected entities.${k} ≈ ${spec.value} (±${spec.tol}), got ${val}`)
		}
	}
	if (exp.absent) {
		for (const k of exp.absent) {
			assert.equal(res.entities?.[k], undefined, `${label}: expected absent/null entities.${k}, got ${JSON.stringify(res.entities?.[k])}`)
		}
	}
	if (exp.deltaApprox) {
		assert.ok(Math.abs(res.score_delta - exp.deltaApprox.value) <= exp.deltaApprox.tol, `${label}: expected score_delta ≈ ${exp.deltaApprox.value} (±${exp.deltaApprox.tol}), got ${res.score_delta}`)
	}
	if (exp.exactDelta !== undefined) {
		assert.equal(res.score_delta, exp.exactDelta, `${label}: expected score_delta === ${exp.exactDelta}, got ${res.score_delta}`)
	}
	if (exp.exactConfidence !== undefined) {
		assert.equal(res.confidence, exp.exactConfidence, `${label}: expected confidence === ${exp.exactConfidence}, got ${res.confidence}`)
	}
	if (exp.minDelta !== undefined) {
		assert.ok(res.score_delta >= exp.minDelta, `${label}: expected score_delta >= ${exp.minDelta}, got ${res.score_delta}`)
	}
	if (exp.maxDelta !== undefined) {
		assert.ok(res.score_delta <= exp.maxDelta, `${label}: expected score_delta <= ${exp.maxDelta}, got ${res.score_delta}`)
	}
}

for (const c of cases) {
	test(`eval: ${c.id} (${c.mode})`, { todo: c.todo || false }, async function () {
		if (c.mode === "single") {
			const article = loadArticle(c.article)
			const res = await extractScorer.evaluateAnalysis(c.topic.id, null, article, c.topic, { topic: c.topic })
			console.log(`${c.id.padEnd(32)} match=${res.match} d=${res.score_delta} entities=${JSON.stringify(res.entities)}`)
			assertExpectation(c.note, res, c.expect)
			return
		}
		if (c.mode === "batch") {
			const articles = c.articles.map(loadArticle)
			const results = await extractScorer.evaluateAnalysisBatch(c.topic.id, null, articles, c.topic, { topic: c.topic })
			assert.equal(results.length, c.expectBatch.length, `${c.note}: expected ${c.expectBatch.length} results, got ${results.length}`)
			for (let i = 0; i < results.length; i++) {
				console.log(`${c.id}[${i}]`.padEnd(32) + ` match=${results[i].match} d=${results[i].score_delta} entities=${JSON.stringify(results[i].entities)}`)
				assertExpectation(`${c.note} [${i}]`, results[i], c.expectBatch[i])
			}
			return
		}
		if (c.mode === "stage2") {
			const article = loadArticle(c.article)
			const origStage2 = stage1Provider.geminiScorer
			let stage2Calls = 0
			if (origStage2) {
				stage1Provider.geminiScorer = {
					evaluateAnalysis: async function (...args) {
						stage2Calls++
						return extractScorer.evaluateAnalysis(...args)
					}
				}
			}
			let resMap
			try {
				resMap = await stage1Provider.evaluateArticleMultiTopic(article, [{ topicRef: c.topic.id, topic: c.topic }])
			} finally {
				stage1Provider.geminiScorer = origStage2
			}
			const res = resMap.get(c.topic.id)
			assert.ok(res, `${c.note}: missing result for ${c.topic.id}`)
			console.log(`${c.id.padEnd(32)} s2=${stage2Calls} match=${res.match} d=${res.score_delta} entities=${JSON.stringify(res.entities)}`)
			if (c.expectStage2Calls !== undefined) {
				assert.equal(stage2Calls, c.expectStage2Calls, `${c.note}: expected ${c.expectStage2Calls} stage2 call(s), got ${stage2Calls}`)
			}
			assertExpectation(c.note, res, c.expect)
			return
		}
		assert.fail(`Unknown extract eval mode: ${c.mode}`)
	})
}
