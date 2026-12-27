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
const requests = []
provider.fetchImpl = async function (url, opts) {
	const payload = JSON.parse(opts.body)
	requests.push({ state: payload.state, questionKeys: Object.keys(payload.questions) })
	return realFetch(url, opts)
}
if ("articleFetchImpl" in provider) provider.articleFetchImpl = null

function loadArticle (ref) {
	if (ref && typeof ref === "object") return { ...ref }
	const [source, id] = ref.split(":")
	let base
	if (source === "scorer") base = scorerById.get(id)
	else if (source === "dedup") base = dedupFixture.articles[id]
	else assert.fail(`Unknown article source in ref: ${ref}`)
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
		if (c.truncateTo || c.hydrateContent) {
			const fullText = c.hydrateContent || article.content
			if (c.truncateTo) {
				article.content = article.content.slice(0, c.truncateTo).trimEnd() + "..."
			}
			article.url = `https://example.com/${c.id}`
			const status = c.hydrateStatus ?? 200
			provider.articleFetchImpl = async function () {
				hydratedFetched = true
				if (status !== 200) {
					return new Response(`HTTP ${status}`, { status, headers: { "content-type": "text/plain" } })
				}
				return new Response(makeStubHtml(fullText), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })
			}
		}
		const topicsContext = c.topics.map(resolveTopicEntry)
		const topicIndex = new Map(topicsContext.map(function (entry, i) { return [entry.topicRef, i] }))
		const exactSuppressSet = new Set(c.exactSuppress || [])
		const suppressSet = new Set(c.suppress || [])
		const filterCalls = []
		requests.length = 0
		let results
		try {
			results = await provider.evaluateArticleMultiTopic(article, topicsContext, {
				filterMatchedTopics: async function (ids, filterOpts) {
					const exactOnly = Boolean(filterOpts?.exactOnly)
					filterCalls.push({ ids, exactOnly, afterRequests: requests.length })
					const activeSuppress = exactOnly ? exactSuppressSet : suppressSet
					return new Set(ids.filter(function (id) { return activeSuppress.has(id) }))
				}
			})
		} finally {
			provider.articleFetchImpl = prevArticleFetch
		}
		const calls = requests.length
		console.log(formatSummary(c, results, calls))
		if (c.expectRequests !== undefined) {
			assert.equal(calls, c.expectRequests, `${c.note}: expected ${c.expectRequests} request(s), got ${calls}`)
		}
		if (c.expectHydrated !== undefined) {
			assert.equal(hydratedFetched, c.expectHydrated, `${c.note}: expected hydratedFetched=${c.expectHydrated}, got ${hydratedFetched}`)
		}
		if (c.expectFilterPhases !== undefined) {
			assert.deepEqual(
				filterCalls.map(function (f) { return f.exactOnly }),
				c.expectFilterPhases,
				`${c.note}: unexpected filterMatchedTopics exactOnly phases`
			)
		}
		if (c.expectPass2Contains !== undefined) {
			assert.ok(requests.length >= 2, `${c.note}: expected >= 2 requests to inspect Pass 2 state`)
			assert.ok(
				requests[1].state.includes(c.expectPass2Contains),
				`${c.note}: expected Pass 2 state to include ${JSON.stringify(c.expectPass2Contains)}`
			)
		}
		for (const suppressedId of c.suppress || []) {
			const idx = topicIndex.get(suppressedId)
			assert.notEqual(idx, undefined, `${c.note}: suppressed topic ${suppressedId} not in topics`)
			assert.equal(results.has(suppressedId), false, `${c.note}: suppressed topic ${suppressedId} must be omitted from results`)
			const matchedPhase = filterCalls.find(function (f) { return !f.exactOnly && f.ids.includes(suppressedId) })
			assert.ok(matchedPhase, `${c.note}: expected non-exactOnly filterMatchedTopics call to observe ${suppressedId}`)
			assert.equal(matchedPhase.afterRequests, 1, `${c.note}: expected ${suppressedId} to be filtered right after Pass 1`)
			const scoreKey = `t_${idx}_score`
			const askedScore = requests.some(function (r) { return r.questionKeys.includes(scoreKey) })
			assert.equal(askedScore, false, `${c.note}: suppressed topic ${suppressedId} must not send ${scoreKey}`)
		}
		for (const [topicId, rule] of Object.entries(c.expect || {})) {
			const idx = topicIndex.get(topicId)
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
			if (rule.reasonContains !== undefined) {
				assert.ok(
					String(res.reason || "").includes(rule.reasonContains),
					`${c.note} (${topicId}): expected reason to include ${JSON.stringify(rule.reasonContains)}, got ${JSON.stringify(res.reason)}`
				)
			}
			if (rule.scoreAsked !== undefined) {
				const scoreKey = `t_${idx}_score`
				const askedScore = requests.some(function (r) { return r.questionKeys.includes(scoreKey) })
				assert.equal(askedScore, rule.scoreAsked, `${c.note} (${topicId}): expected scoreAsked=${rule.scoreAsked}, got ${askedScore}`)
			}
			if (rule.rematched !== undefined) {
				const matchKey = `t_${idx}_match`
				const rematched = requests.slice(1).some(function (r) { return r.questionKeys.includes(matchKey) })
				assert.equal(rematched, rule.rematched, `${c.note} (${topicId}): expected rematched=${rule.rematched}, got ${rematched}`)
			}
		}
	})
}
