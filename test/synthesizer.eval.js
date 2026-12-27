import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { GoogleGenAI } from "@google/genai"
import { calculateTier1Rollup } from "../composite.js"
import { createDefaultSynthesizer } from "../synthesizer.js"
import { STANDARD_TOPICS, resolveEffectiveTopic } from "../topic.js"

const cases = JSON.parse(readFileSync(new URL("./synthesizer.eval.json", import.meta.url), "utf8"))
const topicById = new Map(STANDARD_TOPICS.map(function (t) {
	return [t.id, resolveEffectiveTopic(t)]
}))
const synthesizer = createDefaultSynthesizer()
const judgeModel = process.env.EVAL_JUDGE_MODEL || "gemini-3.7-flash"
const judgeAi = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
const sharedChecks = {
	concise: "The thesis is a concise 2-3 sentence summary.",
	domain_neutral: "The thesis and top_drivers avoid stock-market or trading jargon (such as bullish, bearish, stocks, share price, valuations, earnings, tickers, sell-offs, market participants, or market-moving). Plain domain terms like financial data exposure, health equity, licensing deals, or rolling stock are allowed.",
	no_driver_metrics: "Every top_drivers bullet avoids embedded model scores, portfolio weights, or contribution numbers (normal domain facts like 100% renewable or 25% tariff are allowed)."
}

function resolveTopic (c) {
	if (c.topicDef) return c.topicDef
	const topic = topicById.get(c.topic)
	assert.ok(topic, `Unknown topic: ${c.topic}`)
	return topic
}

function checkCompositeFixture (c) {
	const entries = Object.entries(c.state.factor_attribution || {})
	const absWeightSum = entries.reduce(function (sum, [, attr]) { return sum + Math.abs(attr.norm_weight) }, 0)
	assert.ok(Math.abs(absWeightSum - 1) <= 0.002, `${c.note}: sum(|norm_weight|) must be ~1.0, got ${absWeightSum.toFixed(4)}`)
	const dependencies = Object.fromEntries(entries.map(function ([id, attr]) { return [id, attr.norm_weight] }))
	const rollup = calculateTier1Rollup({ id: c.topic || c.topicDef.id, owner_id: "", dependencies }, new Map(entries.filter(function ([, attr]) { return attr.evaluated !== false })))
	assert.ok(Math.abs(rollup.score - c.state.score) <= 0.002, `${c.note}: rollup score (${rollup.score.toFixed(4)}) must match state.score (${c.state.score})`)
	assert.ok(Math.abs(rollup.confidence - c.state.confidence) <= 0.002, `${c.note}: rollup confidence (${rollup.confidence.toFixed(4)}) must match state.confidence (${c.state.confidence})`)
	for (const key of Object.keys(c.baselineScores || {})) {
		assert.ok(Object.hasOwn(c.state.factor_attribution, key), `${c.note}: orphan baselineScores key "${key}"`)
	}
}

function formatInputContext (c, topic) {
	if (c.kind === "leaf") {
		const events = (c.logs || []).length === 0
			? "(No verified events in the lookback window)"
			: c.logs.map(function (l) {
				const snippet = (l.article_content || "").replace(/\s+/g, " ").trim().slice(0, 320)
				return `- (${l.score_delta >= 0 ? "+" : ""}${Number(l.score_delta).toFixed(2)}) "${l.article_title}": ${snippet}`
			}).join("\n")
		return `TOPIC: ${topic.name || topic.id}\nDESCRIPTION: ${topic.description || ""}\nSCORE: ${c.state.score}\nCONFIDENCE: ${c.state.confidence}\nEVENTS:\n${events}`
	}
	const rows = Object.entries(c.state.factor_attribution).map(function ([id, attr]) {
		const base = c.baselineScores?.[id] ?? attr.score
		const summary = (attr.thesis || "").length > 100 ? attr.thesis.slice(0, 97) + "..." : (attr.thesis || "")
		return `- ${id} (weight ${(attr.norm_weight * 100).toFixed(1)}%, score ${attr.score}, baseline ${base}, contrib ${attr.contribution}): ${summary}`
	}).join("\n")
	return `COMPOSITE: ${topic.name || topic.id}\nDESCRIPTION: ${topic.description || ""}\nSCORE: ${c.state.score}\nCONFIDENCE: ${c.state.confidence}\nCONSTITUENTS:\n${rows}`
}

async function judgeSynthesis (context, res, checks) {
	const checkList = Object.entries(checks).map(function ([key, criterion]) {
		return `- ${key}: ${criterion}`
	}).join("\n")
	const drivers = res.top_drivers.map(function (d) { return `- ${d}` }).join("\n")
	const prompt = `Evaluate whether each criterion holds for the synthesized output below.\n\nINPUT CONTEXT:\n${context}\n\nOUTPUT:\nTHESIS: ${res.thesis}\nTOP_DRIVERS:\n${drivers}\n\nCRITERIA:\n${checkList}\n\nRespond ONLY with JSON mapping every criterion key to {"pass": boolean, "reason": string}.`
	const response = await judgeAi.models.generateContent({
		model: judgeModel,
		contents: prompt,
		config: { responseMimeType: "application/json" }
	})
	const verdicts = JSON.parse(response.text)
	for (const key of Object.keys(checks)) {
		assert.ok(verdicts && typeof verdicts[key] === "object" && typeof verdicts[key].pass === "boolean", `Judge omitted boolean verdict for "${key}"`)
	}
	return verdicts
}

for (const c of cases) {
	test(`eval: ${c.id} (${c.kind})`, async function (t) {
		const topic = resolveTopic(c)
		const expect = c.expect || {}
		let res
		if (c.kind === "leaf") {
			res = await synthesizer.synthesizeLeafTopic(topic, c.state, c.logs || [], c.lookbackDays ?? 14)
		} else if (c.kind === "composite") {
			checkCompositeFixture(c)
			res = await synthesizer.synthesizeComposite(topic, c.state, new Map(Object.entries(c.baselineScores || {})), null)
		} else {
			assert.fail(`Unknown eval kind: ${c.kind}`)
		}
		assert.equal(res.failed, false, `${c.note}: synthesis returned failed=true`)
		assert.equal(typeof res.thesis, "string", `${c.note}: thesis must be a string`)
		assert.ok(res.thesis.trim().length > 0, `${c.note}: thesis must be non-empty`)
		assert.ok(Array.isArray(res.top_drivers), `${c.note}: top_drivers must be an array`)
		for (const d of res.top_drivers) {
			assert.equal(typeof d, "string", `${c.note}: top_drivers entry must be a string`)
			assert.ok(d.trim().length > 0, `${c.note}: top_drivers entry must be non-empty`)
		}
		if (expect.minDrivers !== undefined) {
			assert.ok(res.top_drivers.length >= expect.minDrivers, `${c.note}: expected >= ${expect.minDrivers} top_drivers, got ${res.top_drivers.length}`)
		}
		if (expect.maxDrivers !== undefined) {
			assert.ok(res.top_drivers.length <= expect.maxDrivers, `${c.note}: expected <= ${expect.maxDrivers} top_drivers, got ${res.top_drivers.length}`)
		}
		const checks = { concise: sharedChecks.concise, ...(expect.checks || {}) }
		if (expect.domainNeutral) checks.domain_neutral = sharedChecks.domain_neutral
		if (expect.noDriverMetrics) checks.no_driver_metrics = sharedChecks.no_driver_metrics
		for (const todoKey of Object.keys(expect.todo || {})) {
			assert.ok(Object.hasOwn(checks, todoKey), `${c.note}: todo references unknown check "${todoKey}"`)
		}
		const verdicts = await judgeSynthesis(formatInputContext(c, topic), res, checks)
		const preview = res.thesis.replace(/\s+/g, " ").trim().slice(0, 88)
		console.log(`${c.id.padEnd(32)} kind=${c.kind.padEnd(9)} drivers=${res.top_drivers.length} | ${preview}`)
		for (const key of Object.keys(checks)) {
			const v = verdicts[key]
			await t.test(key, { todo: expect.todo?.[key] || false }, function () {
				assert.equal(v.pass, true, `${key}: ${v.reason}`)
			})
		}
	})
}
