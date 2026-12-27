import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { GoogleGenAI } from "@google/genai"
import { calculateNetImpact, calculateTier1Rollup } from "../composite.js"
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
	const customPrompt = typeof topic?.synthesize === "string" ? topic.synthesize.trim() : ""
	if (c.kind === "leaf") {
		const lookbackDays = c.lookbackDays ?? 14
		const logs = c.logs || []
		const events = logs.length === 0
			? "  (No verified shift events recorded in the lookback window)"
			: logs.map(function (l) {
				const ts = l.created_at ? new Date(l.created_at) : null
				const dateStr = (ts && !isNaN(ts.getTime())) ? `${ts.toISOString().slice(0, 16).replace("T", " ")}Z` : "Recent"
				const deltaStr = l.score_delta > 0 ? `+${Number(l.score_delta).toFixed(2)}` : Number(l.score_delta).toFixed(2)
				const sigStr = l.significance ? ` [${l.significance}]` : ""
				const srcStr = l.article_source ? ` (${l.article_source})` : ""
				const titleStr = l.article_title || "News Event"
				const cleanContent = typeof l.article_content === "string" ? l.article_content.replace(/\s+/g, " ").trim() : ""
				const hasDistinctContent = cleanContent && cleanContent.toLowerCase() !== titleStr.toLowerCase()
				const snippetStr = hasDistinctContent ? `\n    Summary: ${cleanContent.length > 320 ? cleanContent.slice(0, 320) + "..." : cleanContent}` : ""
				const reasonStr = l.reason ? `\n    Impact: ${l.reason}` : ""
				return `  - [${dateStr}] (${deltaStr})${sigStr} "${titleStr}"${srcStr}${snippetStr}${reasonStr}`
			}).join("\n")
		const customSection = customPrompt ? `\nCUSTOM TOPIC DIRECTIVES:\n${customPrompt}` : ""
		return `TOPIC: ${topic.name || topic.id}\nDESCRIPTION: ${topic.description || ""}\nLOOKBACK_DAYS: ${lookbackDays}\nSCORE: ${c.state.score > 0 ? "+" : ""}${c.state.score.toFixed(2)}\nCONFIDENCE: ${(c.state.confidence * 100).toFixed(0)}%\nEVENTS:\n${events}${customSection}`
	}
	const attribution = c.state.factor_attribution || {}
	const moverRows = calculateNetImpact(attribution, new Map(Object.entries(c.baselineScores || {})), { sortByMagnitude: true }).slice(0, 8)
	const moverLines = moverRows.map(function (m) {
		const tagStr = m.tag ? ` [${m.tag}]` : ""
		return `  * ${m.constituent}: weight ${(m.norm_weight * 100).toFixed(1)}%, score ${m.current_score > 0 ? "+" : ""}${m.current_score.toFixed(2)}, net impact ${m.net_impact > 0 ? "+" : ""}${m.net_impact.toFixed(3)}${tagStr}`
	})
	const entries = Object.entries(attribution).sort(function (a, b) { return Math.abs(b[1].norm_weight || 0) - Math.abs(a[1].norm_weight || 0) })
	const detailLines = entries.slice(0, 12).map(function ([id, attr]) {
		const depThesis = attr.thesis || ""
		const sumStr = depThesis ? ` -> "${depThesis.length > 100 ? depThesis.slice(0, 97) + "..." : depThesis}"` : ""
		return `  - ${id} (Weight: ${(attr.norm_weight * 100).toFixed(1)}%, Score: ${attr.score > 0 ? "+" : ""}${attr.score.toFixed(2)}, Contrib: ${attr.contribution > 0 ? "+" : ""}${attr.contribution.toFixed(3)}):${sumStr}`
	})
	if (entries.length > 12) {
		detailLines.push(`  ... and ${entries.length - 12} other smaller constituent topic(s)`)
	}
	const customSection = customPrompt ? `\nCUSTOM STRATEGY DIRECTIVES:\n${customPrompt}` : ""
	return `COMPOSITE: ${topic.name || topic.id}\nDESCRIPTION: ${topic.description || ""}\nSCORE: ${c.state.score > 0 ? "+" : ""}${c.state.score.toFixed(2)}\nCONFIDENCE: ${(c.state.confidence * 100).toFixed(0)}%\nCONSTITUENTS:\n${detailLines.join("\n")}\nMOVERS:\n${moverLines.join("\n") || "  (No mover data)"}${customSection}`
}

async function judgeSynthesis (context, res, checks) {
	const keys = Object.keys(checks)
	const checkList = Object.entries(checks).map(function ([key, criterion]) {
		return `- ${key}: ${criterion}`
	}).join("\n")
	const drivers = res.top_drivers.map(function (d) { return `- ${d}` }).join("\n")
	const prompt = `Evaluate whether each criterion holds for the synthesized output below.\n\nINPUT CONTEXT:\n${context}\n\nOUTPUT:\nTHESIS: ${res.thesis}\nTOP_DRIVERS:\n${drivers}\n\nCRITERIA:\n${checkList}\n\nRespond ONLY with JSON mapping every criterion key to {"pass": boolean, "reason": string}.`
	const properties = Object.fromEntries(keys.map(function (key) {
		return [key, {
			type: "object",
			properties: {
				pass: { type: "boolean" },
				reason: { type: "string" }
			},
			required: ["pass", "reason"]
		}]
	}))
	const response = await judgeAi.models.generateContent({
		model: judgeModel,
		contents: prompt,
		config: {
			temperature: 0,
			responseMimeType: "application/json",
			responseJsonSchema: { type: "object", properties, required: keys }
		}
	})
	const verdicts = JSON.parse(response.text)
	for (const key of keys) {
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
