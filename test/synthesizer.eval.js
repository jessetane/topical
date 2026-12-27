import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { calculateTier1Rollup } from "../composite.js"
import { createDefaultSynthesizer } from "../synthesizer.js"
import { STANDARD_TOPICS, resolveEffectiveTopic } from "../topic.js"

const cases = JSON.parse(readFileSync(new URL("./synthesizer.eval.json", import.meta.url), "utf8"))
const topicById = new Map(STANDARD_TOPICS.map(function (t) {
	return [t.id, resolveEffectiveTopic(t)]
}))
const synthesizer = createDefaultSynthesizer()
const financeJargonRe = /\b(?:bullish|bearish|stocks|stock[\s-]+(?:market|prices?|exchanges?|valuations?|buybacks?|splits?|futures|options|sell-?offs?)|equities|earnings|valuations?|tickers?|dividends?|Wall Street|S&P|P\/E|sell-?offs?|investors?|market caps?|share prices?|shareholders?|bond yields?|price targets?|short squeezes?|market[- ]moving|market participants)\b/i
const metricNoun = "(?:scores?|weights?|(?<!risk-)weighted|weighting|contrib(?:utions?|uting|uted)?|net impact)"
const metricVal = "(?:\\d+(?:\\.\\d+)?\\s*(?:%|percent|pct\\b)|\\d+\\.\\d+)"
const metricEnd = "(?=$|[\\s)\\],;:!?\"“”'‘’—–/]|\\.(?!\\d))"
const embeddedMetricPatterns = [
	new RegExp(`(?:^|[\\s([,;:"“”'‘’—–/:])[+\\-−]\\d+(?:\\.\\d+%?|%)${metricEnd}(?!\\s*(?:degrees?|°))`, "i"),
	/[([](?:[+\-−]?(?:0\.\d+|1\.0+|\d+(?:\.\d+)?\s*(?:%|percent|pct\b))|[+\-−]1)[)\]]/i,
	new RegExp(`\\b${metricNoun}\\s*[:=~]\\s*["“”'‘’]?[+\\-−]?(?:${metricVal}|100|[1-9]?\\d)${metricEnd}`, "i"),
	new RegExp(`\\b(?:${metricNoun}\\s+(?:(?:of|at|is|was)\\s+)?["“”'‘’~]?[+\\-−]?${metricVal}|(?:score|weight)\\s+(?:(?:of|at|is|was)\\s+)?["“”'‘’~]?[+\\-−]?(?:100|[1-9]?\\d))${metricEnd}(?!\\s*(?:thousand|million|billion|trillion|years?|months?)\\b)`, "i"),
	new RegExp(`(?:^|[\\s([,;:"“”'‘’—–/])[+\\-−]?${metricVal}\\s+(?:of\\s+(?:the\\s+)?(?:\\w+\\s+)?)?${metricNoun}\\b`, "i")
]

function hasEmbeddedMetric (text) {
	return embeddedMetricPatterns.some(function (re) { return re.test(text) })
}

function resolveTopic (c) {
	if (c.topicDef) return c.topicDef
	const topic = topicById.get(c.topic)
	assert.ok(topic, `Unknown topic: ${c.topic}`)
	return topic
}

function countSentences (text) {
	const cleaned = text.trim()
		.replace(/\b(U\.S|U\.K|E\.U|U\.N|Dr|Mr|Ms)\./g, "$1")
		.replace(/(\d)\.(\d)/g, "$1_$2")
	return cleaned.split(/[.!?]+["”’')]*\s+(?=[A-Z"“‘'(])/).filter(function (s) { return s.trim().length > 0 }).length
}

function formatOutcome (c, res) {
	const sents = countSentences(res.thesis)
	const preview = res.thesis.replace(/\s+/g, " ").trim().slice(0, 96)
	return `${c.id.padEnd(32)} kind=${c.kind.padEnd(9)} sents=${sents} drivers=${res.top_drivers.length} | ${preview}`
}

function checkCompositeFixture (c) {
	const entries = Object.entries(c.state.factor_attribution || {})
	const absWeightSum = entries.reduce(function (sum, [, attr]) { return sum + Math.abs(attr.norm_weight) }, 0)
	assert.ok(Math.abs(absWeightSum - 1) <= 0.002, `${c.note}: sum(|norm_weight|) must be ~1.0, got ${absWeightSum.toFixed(4)}`)
	for (const key of Object.keys(c.baselineScores || {})) {
		assert.ok(Object.hasOwn(c.state.factor_attribution || {}, key), `${c.note}: orphan baselineScores key "${key}"`)
	}
	const dependencies = Object.fromEntries(entries.map(function ([id, attr]) { return [id, attr.norm_weight] }))
	const evaluatedMap = new Map(entries.filter(function ([, attr]) { return attr.evaluated !== false }))
	const rollup = calculateTier1Rollup({ id: c.topic || c.topicDef.id, owner_id: "", dependencies }, evaluatedMap)
	assert.ok(Math.abs(rollup.score - c.state.score) <= 0.002, `${c.note}: rollup score (${rollup.score.toFixed(4)}) must match state.score (${c.state.score})`)
	assert.ok(Math.abs(rollup.confidence - c.state.confidence) <= 0.002, `${c.note}: rollup confidence (${rollup.confidence.toFixed(4)}) must match state.confidence (${c.state.confidence})`)
	for (const [id, attr] of entries) {
		const rolled = rollup.factor_attribution[id]
		assert.ok(rolled, `${c.note}: missing rollup attribution for ${id}`)
		assert.ok(Math.abs(rolled.norm_weight - attr.norm_weight) <= 0.002, `${c.note}: ${id} norm_weight (${rolled.norm_weight}) must match fixture (${attr.norm_weight})`)
		assert.ok(Math.abs(rolled.contribution - attr.contribution) <= 0.002, `${c.note}: ${id} contribution (${rolled.contribution}) must match fixture (${attr.contribution})`)
	}
}

function checkRequiredGroups (note, scopeLabel, text, groups, minGroups) {
	const needed = minGroups !== undefined ? minGroups : groups.length
	const hits = groups.filter(function (pattern) {
		return new RegExp(pattern, "i").test(text)
	})
	assert.ok(hits.length >= needed, `${note}: expected >= ${needed}/${groups.length} ${scopeLabel}pattern groups to match, got ${hits.length} in "${text}"`)
}

function checkTextExpectations (c, expect, res) {
	const thesis = res.thesis.trim()
	const driversText = res.top_drivers.join(" | ")
	const allText = `${thesis} | ${driversText}`
	const sentences = countSentences(thesis)
	if (expect.minSentences !== undefined) {
		assert.ok(sentences >= expect.minSentences, `${c.note}: expected >= ${expect.minSentences} sentences, got ${sentences}: "${thesis}"`)
	}
	if (expect.maxSentences !== undefined) {
		assert.ok(sentences <= expect.maxSentences, `${c.note}: expected <= ${expect.maxSentences} sentences, got ${sentences}: "${thesis}"`)
	}
	if (expect.minDrivers !== undefined) {
		assert.ok(res.top_drivers.length >= expect.minDrivers, `${c.note}: expected >= ${expect.minDrivers} top_drivers, got ${res.top_drivers.length}`)
	}
	if (expect.maxDrivers !== undefined) {
		assert.ok(res.top_drivers.length <= expect.maxDrivers, `${c.note}: expected <= ${expect.maxDrivers} top_drivers, got ${res.top_drivers.length}`)
	}
	for (const d of res.top_drivers) {
		assert.equal(typeof d, "string", `${c.note}: top_drivers entry must be a string`)
		assert.ok(d.trim().length > 0, `${c.note}: top_drivers entry must be non-empty`)
		if (expect.noEmbeddedMetrics) {
			assert.ok(!hasEmbeddedMetric(d), `${c.note}: top_drivers must not embed numeric metrics, got "${d}"`)
		}
	}
	if (expect.requireGroups) {
		checkRequiredGroups(c.note, "", allText, expect.requireGroups, expect.minGroups)
	}
	if (expect.requireThesisGroups) {
		checkRequiredGroups(c.note, "thesis ", thesis, expect.requireThesisGroups, expect.minThesisGroups)
	}
	if (expect.forbid) {
		for (const pattern of expect.forbid) {
			const match = allText.match(new RegExp(pattern, "i"))
			assert.equal(match, null, `${c.note}: forbidden pattern /${pattern}/i matched "${match?.[0]}" in "${allText}"`)
		}
	}
	return allText
}

for (const c of cases) {
	test(`eval: ${c.id} (${c.kind})`, async function (t) {
		const expect = c.expect || {}
		if (c.todo) assert.ok(expect.forbidFinance, `${c.id}: todo requires forbidFinance: true`)
		const topic = resolveTopic(c)
		let res
		if (c.kind === "leaf") {
			res = await synthesizer.synthesizeLeafTopic(topic, c.state, c.logs || [], c.lookbackDays ?? 14)
		} else if (c.kind === "composite") {
			checkCompositeFixture(c)
			const baselines = new Map(Object.entries(c.baselineScores || {}))
			res = await synthesizer.synthesizeComposite(topic, c.state, baselines, null)
		} else {
			assert.fail(`Unknown eval kind: ${c.kind}`)
		}
		assert.equal(res.failed, false, `${c.note}: synthesis returned failed=true`)
		assert.equal(typeof res.thesis, "string", `${c.note}: thesis must be a string`)
		assert.ok(res.thesis.trim().length > 0, `${c.note}: thesis must be non-empty`)
		assert.ok(Array.isArray(res.top_drivers), `${c.note}: top_drivers must be an array`)
		console.log(formatOutcome(c, res))
		const allText = checkTextExpectations(c, expect, res)
		if (expect.forbidFinance) {
			await t.test("domain neutrality", { todo: c.todo || false }, function () {
				const match = allText.match(financeJargonRe)
				assert.equal(match, null, `${c.note}: financial jargon matched "${match?.[0]}" in "${allText}"`)
			})
		}
	})
}
