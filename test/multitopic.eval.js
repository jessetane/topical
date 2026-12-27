import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createDefaultScorerProvider } from "../scorer.js"
import { STANDARD_TOPICS, resolveEffectiveTopic } from "../topic.js"

const cases = JSON.parse(readFileSync(new URL("./multitopic.eval.json", import.meta.url), "utf8"))
const scorerCases = JSON.parse(readFileSync(new URL("./scorer.eval.json", import.meta.url), "utf8"))
const dedupFixture = JSON.parse(readFileSync(new URL("./dedup.eval.json", import.meta.url), "utf8"))
const scorerById = new Map(scorerCases.map(function (c) { return [c.id, c.article] }))
const topicById = new Map(STANDARD_TOPICS.map(function (t) { return [t.id, resolveEffectiveTopic(t)] }))
const provider = createDefaultScorerProvider()
const realFetch = provider.fetchImpl
let requestCount = 0
provider.fetchImpl = async function (url, opts) {
	requestCount++
	return realFetch(url, opts)
}
if ("articleFetchImpl" in provider) provider.articleFetchImpl = null

function loadArticle (ref) {
	const [source, id] = ref.split(":")
	const base = source === "scorer" ? scorerById.get(id) : dedupFixture.articles[id]
	assert.ok(base, `Unknown article ref: ${ref}`)
	return { ...base }
}

function resolveTopicEntry (entry) {
	if (typeof entry === "string") {
		const topic = topicById.get(entry)
		assert.ok(topic, `Unknown topic: ${entry}`)
		return { topicRef: entry, topic }
	}
	return { topicRef: entry.id, topic: entry }
}

function makeStubHtml (text) {
	const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
	const paragraphs = escaped.split(/\n+/).filter(Boolean).map(function (p) { return `<p>${p}</p>` }).join("")
	return `<!doctype html><html><body><article>${paragraphs}</article></body></html>`
}

function formatSummary (c, resMap, calls) {
	const parts = Array.from(resMap.entries()).map(function ([id, r]) {
		const d = typeof r.score_delta === "number" ? `${r.score_delta >= 0 ? "+" : ""}${r.score_delta.toFixed(3)}` : "-"
		return `${id}:${r.match ? "M" : "-"}(${d})`
	})
	return `${c.id.padEnd(28)} req=${calls} | ${parts.join(" ")}`
}

for (const c of cases) {
	test(`eval: ${c.id}`, { todo: c.todo || false }, async function () {
		const article = loadArticle(c.article)
		let hydratedFetched = false
		const prevArticleFetch = provider.articleFetchImpl
		if (c.truncateTo) {
			const fullText = article.content
			article.content = fullText.slice(0, c.truncateTo).trimEnd() + "..."
			article.url = `https://example.com/${c.id}`
			provider.articleFetchImpl = async function () {
				hydratedFetched = true
				if (c.hydrateStatus === 404) {
					return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } })
				}
				return new Response(makeStubHtml(fullText), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })
			}
		}
		const topicsContext = c.topics.map(resolveTopicEntry)
		const suppressSet = new Set(c.suppress || [])
		const filterCalls = []
		const before = requestCount
		let results
		try {
			results = await provider.evaluateArticleMultiTopic(article, topicsContext, {
				filterMatchedTopics: async function (ids) {
					filterCalls.push(ids)
					return new Set(ids.filter(function (id) { return suppressSet.has(id) }))
				}
			})
		} finally {
			provider.articleFetchImpl = prevArticleFetch
		}
		const calls = requestCount - before
		console.log(formatSummary(c, results, calls))
		if (c.expectRequests !== undefined) {
			assert.equal(calls, c.expectRequests, `${c.note}: expected ${c.expectRequests} request(s), got ${calls}`)
		}
		if (c.minRequests !== undefined) {
			assert.ok(calls >= c.minRequests, `${c.note}: expected >= ${c.minRequests} request(s), got ${calls}`)
		}
		if (c.expectHydrated !== undefined) {
			assert.equal(hydratedFetched, c.expectHydrated, `${c.note}: expected hydratedFetched=${c.expectHydrated}, got ${hydratedFetched}`)
		}
		for (const suppressedId of c.suppress || []) {
			assert.equal(results.has(suppressedId), false, `${c.note}: suppressed topic ${suppressedId} must be omitted from results`)
			assert.ok(filterCalls.flat().includes(suppressedId), `${c.note}: expected filterMatchedTopics to observe ${suppressedId}`)
		}
		for (const [topicId, rule] of Object.entries(c.expect || {})) {
			const res = results.get(topicId)
			assert.ok(res, `${c.note}: missing result for topic ${topicId}`)
			if (rule.match !== undefined) {
				assert.equal(res.match, rule.match, `${c.note} (${topicId}): expected match=${rule.match}, got ${res.match}`)
			}
			if (rule.minDelta !== undefined) {
				assert.ok(res.score_delta >= rule.minDelta, `${c.note} (${topicId}): expected score_delta >= ${rule.minDelta}, got ${res.score_delta}`)
			}
			if (rule.maxDelta !== undefined) {
				assert.ok(res.score_delta <= rule.maxDelta, `${c.note} (${topicId}): expected score_delta <= ${rule.maxDelta}, got ${res.score_delta}`)
			}
			if (rule.exactDelta !== undefined) {
				assert.equal(res.score_delta, rule.exactDelta, `${c.note} (${topicId}): expected score_delta === ${rule.exactDelta}, got ${res.score_delta}`)
			}
		}
	})
}
