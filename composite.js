import { parseTopicId, toQualifiedTopicId } from "./topic.js"

export function normalizeWeights(dependencies) {
	if (!dependencies || typeof dependencies !== "object") return {}
	let totalAbsWeight = 0
	for (const weight of Object.values(dependencies)) {
		const num = Number(weight) || 0
		totalAbsWeight += Math.abs(num)
	}
	if (totalAbsWeight === 0) return {}
	const normalized = {}
	for (const [depKey, weight] of Object.entries(dependencies)) {
		const qualifiedKey = toQualifiedTopicId(depKey)
		const num = Number(weight) || 0
		normalized[qualifiedKey] = num / totalAbsWeight
	}
	return normalized
}

export function calculateTier1Rollup(topic, constituentThesesMap = new Map(), options = {}) {
	let rawDeps = topic.dependencies_json
	if (typeof rawDeps === "string") {
		try {
			rawDeps = JSON.parse(rawDeps)
		} catch (err) {
			rawDeps = {}
		}
	}
	rawDeps = rawDeps || {}
	const depEntries = Object.entries(rawDeps)
	if (depEntries.length === 0) {
		return {
			score: 0.0,
			confidence: 0.0,
			coverage_ratio: 0.0,
			factor_attribution: {}
		}
	}
	let totalAbsWeight = 0
	let evaluatedAbsWeight = 0
	for (const [_, rawWeight] of depEntries) {
		totalAbsWeight += Math.abs(Number(rawWeight) || 0)
	}
	if (totalAbsWeight === 0) {
		return {
			score: 0.0,
			confidence: 0.0,
			coverage_ratio: 0.0,
			factor_attribution: {}
		}
	}
	const articleCounts = new Map()
	for (const [depRef, _] of depEntries) {
		const qualified = toQualifiedTopicId(depRef)
		const thesis = constituentThesesMap.get(qualified)
		if (thesis && thesis.last_article_id) {
			const artId = String(thesis.last_article_id).trim()
			if (artId) {
				articleCounts.set(artId, (articleCounts.get(artId) || 0) + 1)
			}
		}
	}
	function getArticleTouchCount(artId) {
		if (!artId) return 1
		if (options.articleCounts) {
			const val = options.articleCounts instanceof Map ? options.articleCounts.get(artId) : options.articleCounts[artId]
			if (typeof val === "number" && val >= 1) return val
		}
		if (options.articleConstituentCounts) {
			const val = options.articleConstituentCounts instanceof Map ? options.articleConstituentCounts.get(artId) : options.articleConstituentCounts[artId]
			if (typeof val === "number" && val >= 1) return val
		}
		return articleCounts.get(artId) || 1
	}
	let compositeScore = 0.0
	let rawConfidence = 0.0
	const attribution = {}
	for (const [depRef, rawWeight] of depEntries) {
		const qualified = toQualifiedTopicId(depRef)
		const weightNum = Number(rawWeight) || 0
		const normWeight = weightNum / totalAbsWeight
		const thesis = constituentThesesMap.get(qualified)
		const evaluated = thesis !== undefined && thesis !== null
		const constituentScore = evaluated ? Math.max(-1.0, Math.min(1.0, Number(thesis.score) || 0.0)) : 0.0
		const constituentConfidence = evaluated ? Math.max(0.0, Math.min(1.0, Number(thesis.confidence) || 0.0)) : 0.0
		if (evaluated) {
			evaluatedAbsWeight += Math.abs(weightNum)
		}
		const articleId = (evaluated && thesis && thesis.last_article_id) ? String(thesis.last_article_id).trim() : null
		const touchCount = articleId ? getArticleTouchCount(articleId) : 1
		const dampingFactor = touchCount > 1 ? Number((1 / touchCount).toFixed(4)) : 1.0
		const contribution = normWeight * constituentScore * dampingFactor
		compositeScore += contribution
		rawConfidence += Math.abs(normWeight) * constituentConfidence
		attribution[qualified] = {
			raw_weight: weightNum,
			norm_weight: Number(normWeight.toFixed(4)),
			score: Number(constituentScore.toFixed(4)),
			confidence: Number(constituentConfidence.toFixed(4)),
			damping_factor: dampingFactor,
			multi_constituent_count: touchCount,
			last_article_id: articleId,
			contribution: Number(contribution.toFixed(4)),
			evaluated: evaluated,
			thesis_summary: thesis ? thesis.thesis_summary : null
		}
	}
	const coverageRatio = totalAbsWeight > 0 ? evaluatedAbsWeight / totalAbsWeight : 0.0
	const finalScore = Math.max(-1.0, Math.min(1.0, compositeScore))
	const finalConfidence = Math.max(0.0, Math.min(1.0, rawConfidence * coverageRatio))
	return {
		score: Number(finalScore.toFixed(4)),
		confidence: Number(finalConfidence.toFixed(4)),
		coverage_ratio: Number(coverageRatio.toFixed(4)),
		factor_attribution: attribution
	}
}

export function calculateNetImpact(factorAttribution = {}, baselineScoresMap = new Map()) {
	const movers = []
	for (const [constituentId, attr] of Object.entries(factorAttribution)) {
		const currentScore = attr.score || 0.0
		const baselineScore = baselineScoresMap.has(constituentId) ? baselineScoresMap.get(constituentId) : currentScore
		const deltaScore = currentScore - baselineScore
		const normWeight = attr.norm_weight || 0.0
		const dampingFactor = attr.damping_factor !== undefined ? attr.damping_factor : 1.0
		const netImpact = normWeight * deltaScore * dampingFactor
		movers.push({
			constituent: constituentId,
			norm_weight: normWeight,
			damping_factor: dampingFactor,
			current_score: currentScore,
			baseline_score: baselineScore,
			delta_score: Number(deltaScore.toFixed(4)),
			net_impact: Number(netImpact.toFixed(4)),
			tag: null
		})
	}
	movers.sort(function(a, b) {
		return b.net_impact - a.net_impact
	})
	if (movers.length === 1) {
		movers[0].tag = movers[0].net_impact >= 0 ? "MOST BULLISH" : "MOST BEARISH"
	} else if (movers.length > 1) {
		movers[0].tag = "MOST BULLISH"
		movers[movers.length - 1].tag = "MOST BEARISH"
	}
	return movers
}
