import { parseTopicId, toQualifiedTopicId, parseDependencies, decayLeafState, isCompositeTopic } from "./topic.js"
import { resolveTopicRef } from "./resolver.js"
import Queue from "queue"

export function buildConstituentStateMap(compTopic, stateSource, db = null, options = {}) {
	const rawDeps = parseDependencies(compTopic)
	const constituentStateMap = new Map()
	const isMapSource = stateSource instanceof Map
	const ownerCtx = { id: compTopic.owner_id }
	for (const depRef of Object.keys(rawDeps)) {
		const depParsed = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
		const depQualified = toQualifiedTopicId(depParsed)
		let depState = null
		if (isMapSource) {
			const memState = stateSource.get(depQualified) || stateSource.get(depRef)
			if (memState && memState.evaluated !== false) {
				depState = memState
			} else if (db && typeof db.topicState?.get === "function") {
				depState = db.topicState.get(depParsed.id, depParsed.owner_id, options)
			}
		} else if (stateSource && typeof stateSource.topicState?.get === "function") {
			depState = stateSource.topicState.get(depParsed.id, depParsed.owner_id, options)
		}
		if (depState) {
			const mappedState = {
				score: depState.score,
				confidence: depState.confidence,
				updated_at: depState.updated_at
			}
			constituentStateMap.set(depQualified, mappedState)
			constituentStateMap.set(depRef, mappedState)
		}
	}
	return constituentStateMap
}

export function computeCompositeBaselineScores(db, compTopic, cutoffMs) {
	const rawDeps = parseDependencies(compTopic)
	const baselineScoresMap = new Map()
	const ownerCtx = { id: compTopic.owner_id }
	for (const depRef of Object.keys(rawDeps)) {
		const depParsed = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
		const baseScore = db.logs.getBaselineScore(depParsed.id, depParsed.owner_id, cutoffMs)
		if (baseScore !== null) {
			baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
			if (compTopic.owner_id && !depParsed.owner_id) {
				baselineScoresMap.set(toQualifiedTopicId({ id: depParsed.id, owner_id: compTopic.owner_id }), baseScore)
			}
			baselineScoresMap.set(depRef, baseScore)
		}
	}
	return baselineScoresMap
}

export function formatFactorAttribution(factorAttribution) {
	if (!factorAttribution || typeof factorAttribution !== "object") return undefined
	const compact = {}
	for (const [k, v] of Object.entries(factorAttribution)) {
		if (!v || typeof v !== "object") continue
		compact[k] = {
			score: Number(v.score || 0),
			confidence: v.confidence !== undefined ? Number(v.confidence) : undefined,
			norm_weight: v.norm_weight !== undefined ? Number(v.norm_weight) : undefined,
			contribution: v.contribution !== undefined ? Number(v.contribution) : undefined,
			evaluated: v.evaluated !== undefined ? Boolean(v.evaluated) : undefined
		}
	}
	return compact
}

export function computeAttributionShift(nextAttr, baseAttr) {
	if (!nextAttr || !baseAttr || typeof nextAttr !== "object" || typeof baseAttr !== "object") return 0.0
	let shift = 0.0
	const keys = new Set([...Object.keys(nextAttr), ...Object.keys(baseAttr)])
	for (const k of keys) {
		const nextContrib = Number(nextAttr[k]?.contribution || 0)
		const baseContrib = Number(baseAttr[k]?.contribution || 0)
		shift += Math.abs(nextContrib - baseContrib)
	}
	return Math.round(shift * 10000) / 10000
}

export function deriveRegimeMetricsFromAttribution(factorAttribution, netScore = null) {
	if (!factorAttribution || typeof factorAttribution !== "object") return null
	const entries = Object.values(factorAttribution)
	if (entries.length === 0) return { gross_score: 0.0, conflict: 0.0, dispersion: 0.0 }
	let hasStructuredEntry = false
	let sumContrib = 0.0
	let grossScore = 0.0
	for (const attr of entries) {
		if (!attr || typeof attr !== "object") continue
		if (attr.norm_weight !== undefined || attr.contribution !== undefined || attr.evaluated !== undefined) {
			hasStructuredEntry = true
		}
		const normWeight = Number(attr.norm_weight) || 0.0
		const score = Number(attr.score) || 0.0
		const contrib = (attr.norm_weight !== undefined && attr.score !== undefined)
			? (normWeight * score)
			: (Number(attr.contribution) || 0.0)
		sumContrib += contrib
		grossScore += Math.abs(contrib)
	}
	if (!hasStructuredEntry) return null
	const effectiveNet = typeof netScore === "number" && !isNaN(netScore) ? Math.max(-1.0, Math.min(1.0, netScore)) : Math.max(-1.0, Math.min(1.0, sumContrib))
	const clampedGross = Math.max(0.0, Math.min(1.0, grossScore))
	const conflict = Math.max(0.0, Math.min(1.0, clampedGross - Math.abs(effectiveNet)))
	let variance = 0.0
	for (const attr of entries) {
		if (!attr || typeof attr !== "object" || attr.evaluated === false) continue
		const normWeight = Number(attr.norm_weight) || 0.0
		const absW = Math.abs(normWeight)
		if (absW === 0) continue
		const score = Number(attr.score) || 0.0
		const alignedScore = (normWeight >= 0 ? 1 : -1) * score
		const diff = alignedScore - effectiveNet
		variance += absW * diff * diff
	}
	const dispersion = Math.max(0.0, Math.min(1.0, Math.sqrt(variance)))
	return {
		gross_score: Number(clampedGross.toFixed(4)),
		conflict: Number(conflict.toFixed(4)),
		dispersion: Number(dispersion.toFixed(4))
	}
}

export function computeConcentrationScale(factorAttribution) {
	if (!factorAttribution || typeof factorAttribution !== "object") return 1.0
	let sumAbs = 0.0
	let sumSq = 0.0
	for (const entry of Object.values(factorAttribution)) {
		if (!entry || typeof entry !== "object") continue
		const w = Math.abs(Number(entry.norm_weight) || 0.0)
		if (w <= 0) continue
		sumAbs += w
		sumSq += w * w
	}
	if (sumAbs <= 0 || sumSq <= 0) return 1.0
	const hhi = sumSq / (sumAbs * sumAbs)
	return Math.max(0.0, Math.min(1.0, Math.sqrt(hhi)))
}

export const LEAF_MATERIAL_SHIFT_MIN = 0.05
export const LEAF_TURNOVER_MULTIPLIER = 1.5
export const LEAF_MIN_MATERIAL_SHIFTS = 2

export function resolveScaledThreshold(effectiveConfig = {}, factorAttribution = null) {
	const baseThresh = effectiveConfig.synthesizer?.drift_threshold ?? effectiveConfig.llm_drift_threshold ?? 0.10
	if (baseThresh <= 0) return 0.0
	const scale = factorAttribution ? computeConcentrationScale(factorAttribution) : 1.0
	return Math.max(0.01, Math.round(baseThresh * scale * 10000) / 10000)
}

export function resolveLeafSynthesisOptions(db, topicRef, state) {
	if (!db?.logs?.getShiftTurnoverSinceSynthesis || !state) return {}
	if (state.score_at_last_synthesis === null || state.score_at_last_synthesis === undefined) return {}
	const parsed = parseTopicId(topicRef)
	const cutoff = state.synthesized_at !== undefined && state.synthesized_at !== null ? state.synthesized_at : (state.updated_at || null)
	const stats = db.logs.getShiftTurnoverSinceSynthesis(parsed.id, parsed.owner_id, cutoff, LEAF_MATERIAL_SHIFT_MIN)
	return {
		shiftTurnover: stats.turnover,
		materialShiftCount: stats.materialCount
	}
}

export function resolveCompositeSynthesisOptions(db, topicRef, state, overrides = {}) {
	const parsed = parseTopicId(topicRef)
	const factorAttribution = overrides.factorAttribution !== undefined ? overrides.factorAttribution : (state?.factor_attribution || null)
	const baselineAttribution = db?.logs?.getLatestSynthesized(parsed.id, parsed.owner_id)?.metadata_json?.factor_attribution || state?.factor_attribution || null
	return {
		...overrides,
		factorAttribution,
		baselineAttribution
	}
}

export function needsSynthesis(state, effectiveConfig = {}, options = {}) {
	if (!state) return true
	const scoreToCheck = options.score !== undefined ? options.score : state.score
	const lastSynthScore = state.score_at_last_synthesis !== null && state.score_at_last_synthesis !== undefined ? state.score_at_last_synthesis : scoreToCheck
	const isFirst = state.score_at_last_synthesis === null || state.score_at_last_synthesis === undefined || (options.requireThesis && !state.thesis)
	const drift = Math.abs(scoreToCheck - lastSynthScore)
	const ttlMs = effectiveConfig.synthesizer?.ttl_ms || effectiveConfig.synthesis_ttl_ms || 86400000
	const synthAt = state.synthesized_at !== undefined && state.synthesized_at !== null ? state.synthesized_at : (isFirst ? 0 : (state.updated_at || 0))
	const isStale = (Date.now() - synthAt) > ttlMs
	const nextAttr = options.factorAttribution || null
	const baseAttr = options.baselineAttribution || state.factor_attribution || null
	const attrForScale = nextAttr || state.factor_attribution || null
	const driftThresh = resolveScaledThreshold(effectiveConfig, attrForScale)
	const rotationThresh = Math.round(driftThresh * 2 * 10000) / 10000
	const attributionShift = computeAttributionShift(nextAttr, baseAttr)
	const leafTurnoverThresh = Math.round(driftThresh * LEAF_TURNOVER_MULTIPLIER * 10000) / 10000
	const leafTurnover = Math.round(Number(options.shiftTurnover || 0) * 10000) / 10000
	const materialCount = Number(options.materialShiftCount || 0)
	const crossedLeafTurnover = leafTurnoverThresh > 0 && leafTurnover >= leafTurnoverThresh && materialCount >= LEAF_MIN_MATERIAL_SHIFTS
	return isFirst || drift >= driftThresh || (rotationThresh > 0 && attributionShift >= rotationThresh) || crossedLeafTurnover || isStale
}

export async function synthesizeAndPersistLeaf(db, synthesizer, leafTopic, leafState, reason = "Leaf narrative synthesis", options = {}) {
	if (!synthesizer || !leafState || typeof synthesizer.synthesizeLeafTopic !== "function") return null
	const parsed = parseTopicId(leafTopic)
	const materialLogs = db.logs.getMaterialForTopic(parsed.id, parsed.owner_id, 14 * 86400000, 15, LEAF_MATERIAL_SHIFT_MIN)
	const synthRes = await synthesizer.synthesizeLeafTopic(leafTopic, leafState, materialLogs)
	if (options.isClosed && options.isClosed()) return null
	if (synthRes && !synthRes.failed) {
		const synthNow = Date.now()
		const updateRes = db.topicState.updateSynthesis(parsed.id, parsed.owner_id, {
			thesis: synthRes.thesis,
			top_drivers: synthRes.top_drivers,
			score_at_last_synthesis: leafState.score,
			synthesized_at: synthNow
		})
		if (!updateRes || updateRes.changes === 0) return null
		leafState.thesis = synthRes.thesis
		leafState.top_drivers = synthRes.top_drivers
		leafState.score_at_last_synthesis = leafState.score
		leafState.synthesized_at = synthNow
		db.logs.insert({
			event: "synthesized",
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			old_score: leafState.score,
			new_score: leafState.score,
			score_delta: 0,
			confidence: leafState.confidence,
			reason: reason,
			metadata_json: {
				thesis: synthRes.thesis,
				top_drivers: synthRes.top_drivers,
				factor_attribution: leafState.factor_attribution
			},
			created_at: synthNow
		})
	}
	return synthRes
}

export async function synthesizeAndPersistComposite(db, synthesizer, compTopic, compState, baselineCutoffMs, reason = "Composite wave narrative synthesis", options = {}) {
	if (!synthesizer || !compState || typeof synthesizer.synthesizeComposite !== "function") return null
	const baselineScoresMap = computeCompositeBaselineScores(db, compTopic, baselineCutoffMs)
	const synthResult = await synthesizer.synthesizeComposite(compTopic, compState, baselineScoresMap, db)
	if (options.isClosed && options.isClosed()) return null
	if (synthResult && !synthResult.failed) {
		const synthNow = Date.now()
		const regime = deriveRegimeMetricsFromAttribution(compState.factor_attribution, compState.score)
		const updateRes = db.topicState.updateSynthesis(compTopic.id, compTopic.owner_id, {
			thesis: synthResult.thesis,
			top_drivers: synthResult.top_drivers,
			score_at_last_synthesis: compState.score,
			synthesized_at: synthNow
		})
		if (!updateRes || updateRes.changes === 0) return null
		compState.thesis = synthResult.thesis
		compState.top_drivers = synthResult.top_drivers
		compState.score_at_last_synthesis = compState.score
		compState.synthesized_at = synthNow
		compState.updated_at = compState.updated_at || synthNow
		if (regime) {
			compState.gross_score = regime.gross_score
			compState.conflict = regime.conflict
			compState.dispersion = regime.dispersion
		}
		db.logs.insert({
			event: "synthesized",
			topic_id: compTopic.id,
			owner_id: compTopic.owner_id,
			old_score: compState.score,
			new_score: compState.score,
			score_delta: 0,
			confidence: compState.confidence,
			reason: reason,
			metadata_json: {
				thesis: synthResult.thesis,
				top_drivers: synthResult.top_drivers,
				...(regime || {}),
				factor_attribution: compState.factor_attribution
			},
			created_at: synthNow
		})
	}
	return synthResult
}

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

export function calculateTier1Rollup(topic, constituentStateMap = new Map()) {
	const rawDeps = parseDependencies(topic)
	const depEntries = Object.entries(rawDeps)
	let totalAbsWeight = 0.0
	for (const [, rawWeight] of depEntries) {
		const num = Number(rawWeight) || 0
		totalAbsWeight += Math.abs(num)
	}
	if (totalAbsWeight === 0.0) {
		return {
			score: 0.0,
			confidence: 0.0,
			gross_score: 0.0,
			conflict: 0.0,
			dispersion: 0.0,
			coverage_ratio: 0.0,
			factor_attribution: {}
		}
	}
	let evaluatedAbsWeight = 0.0
	let compositeScore = 0.0
	let grossScore = 0.0
	let rawConfidence = 0.0
	const attribution = {}
	for (const [depRef, rawWeight] of depEntries) {
		const qualified = toQualifiedTopicId(depRef)
		const weightNum = Number(rawWeight) || 0
		const normWeight = weightNum / totalAbsWeight
		let state = constituentStateMap.get(qualified) || constituentStateMap.get(depRef)
		if (!state && topic && topic.owner_id && !String(depRef).includes("/")) {
			state = constituentStateMap.get(`${topic.owner_id}/${depRef}`)
		}
		const evaluated = state !== undefined && state !== null
		const constituentScore = evaluated ? Math.max(-1.0, Math.min(1.0, Number(state.score) || 0.0)) : 0.0
		const constituentConfidence = evaluated ? Math.max(0.0, Math.min(1.0, Number(state.confidence) || 0.0)) : 0.0
		if (evaluated) {
			evaluatedAbsWeight += Math.abs(weightNum)
		}
		const contribution = normWeight * constituentScore
		compositeScore += contribution
		grossScore += Math.abs(contribution)
		rawConfidence += Math.abs(normWeight) * constituentConfidence
		attribution[qualified] = {
			norm_weight: Number(normWeight.toFixed(4)),
			score: Number(constituentScore.toFixed(4)),
			confidence: Number(constituentConfidence.toFixed(4)),
			contribution: Number(contribution.toFixed(4)),
			evaluated: evaluated
		}
	}
	const coverageRatio = totalAbsWeight > 0 ? evaluatedAbsWeight / totalAbsWeight : 0.0
	const finalScore = Math.max(-1.0, Math.min(1.0, compositeScore))
	const clampedGross = Math.max(0.0, Math.min(1.0, grossScore))
	const conflict = Math.max(0.0, Math.min(1.0, clampedGross - Math.abs(finalScore)))
	let variance = 0.0
	for (const attr of Object.values(attribution)) {
		if (!attr.evaluated) continue
		const absW = Math.abs(attr.norm_weight)
		if (absW === 0) continue
		const alignedScore = (attr.norm_weight >= 0 ? 1 : -1) * attr.score
		const diff = alignedScore - finalScore
		variance += absW * diff * diff
	}
	const dispersion = Math.max(0.0, Math.min(1.0, Math.sqrt(variance)))
	const finalConfidence = Math.max(0.0, Math.min(1.0, rawConfidence * coverageRatio))
	return {
		score: Number(finalScore.toFixed(4)),
		confidence: Number(finalConfidence.toFixed(4)),
		gross_score: Number(clampedGross.toFixed(4)),
		conflict: Number(conflict.toFixed(4)),
		dispersion: Number(dispersion.toFixed(4)),
		coverage_ratio: Number(coverageRatio.toFixed(4)),
		factor_attribution: attribution
	}
}

export function calculateNetImpact(factorAttribution = {}, baselineScoresMap = new Map(), options = {}) {
	const movers = []
	for (const [constituentId, attr] of Object.entries(factorAttribution)) {
		const currentScore = attr.score || 0.0
		const baselineScore = (baselineScoresMap instanceof Map && baselineScoresMap.has(constituentId))
			? baselineScoresMap.get(constituentId)
			: currentScore
		const deltaScore = currentScore - baselineScore
		const normWeight = attr.norm_weight || 0.0
		const netImpact = normWeight * deltaScore
		movers.push({
			constituent: constituentId,
			norm_weight: normWeight,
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
		if (movers[0].net_impact > 0) movers[0].tag = "TOP POSITIVE DRIVER"
		else if (movers[0].net_impact < 0) movers[0].tag = "TOP NEGATIVE DRIVER"
		else movers[0].tag = "TOP POSITIVE DRIVER"
	} else if (movers.length > 1) {
		if (movers[0].net_impact > 0 || movers.every(function(m) { return m.net_impact === 0 })) {
			movers[0].tag = "TOP POSITIVE DRIVER"
		}
		if (movers[movers.length - 1].net_impact < 0 || movers.every(function(m) { return m.net_impact === 0 })) {
			movers[movers.length - 1].tag = "TOP NEGATIVE DRIVER"
		}
	}
	if (options.sortByMagnitude) {
		movers.sort(function(a, b) {
			const diff = Math.abs(b.net_impact) - Math.abs(a.net_impact)
			if (diff !== 0) return diff
			return Math.abs(b.delta_score) - Math.abs(a.delta_score)
		})
	}
	return movers
}

export function hydrateCompositeMath(db, compositeTopic, options = {}) {
	const parsed = parseTopicId(compositeTopic)
	const existingState = db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
	const constituentStateMap = buildConstituentStateMap(compositeTopic, db, db, options)
	const rollup = calculateTier1Rollup(compositeTopic, constituentStateMap)
	if (rollup.coverage_ratio === 0 && !existingState) return null
	const scoreAtLastShift = (existingState && existingState.score_at_last_shift !== null && existingState.score_at_last_shift !== undefined)
		? existingState.score_at_last_shift
		: (existingState ? existingState.score : rollup.score)
	const updatedState = {
		topic_id: parsed.id,
		owner_id: parsed.owner_id,
		score: rollup.score,
		confidence: rollup.confidence,
		gross_score: rollup.gross_score,
		conflict: rollup.conflict,
		dispersion: rollup.dispersion,
		score_at_last_synthesis: existingState ? existingState.score_at_last_synthesis : null,
		synthesized_at: existingState ? existingState.synthesized_at : null,
		score_at_last_shift: scoreAtLastShift,
		thesis: existingState ? existingState.thesis : "",
		top_drivers: existingState ? existingState.top_drivers : [],
		factor_attribution: rollup.factor_attribution,
		last_article_id: null,
		updated_at: existingState?.updated_at || options.now || Date.now()
	}
	db.topicState.upsert(updatedState)
	return updatedState
}

export function computeDecayedRollupBaseline(compTopic, rollup, constituentMap, lastRollupLog, now, db = null) {
	const baseAttr = lastRollupLog?.metadata_json?.factor_attribution
	const baselineAt = Number(lastRollupLog?.created_at || 0)
	if (!baseAttr || typeof baseAttr !== "object" || !(baselineAt > 0) || now <= baselineAt) {
		return null
	}
	const rawDeps = parseDependencies(compTopic)
	const depEntries = Object.entries(rawDeps)
	let totalAbsWeight = 0.0
	for (const [, rawWeight] of depEntries) {
		totalAbsWeight += Math.abs(Number(rawWeight) || 0)
	}
	if (totalAbsWeight === 0.0) {
		return { score: 0.0, factor_attribution: {} }
	}
	const elapsedMs = now - baselineAt
	const ownerCtx = { id: compTopic.owner_id }
	let baselineScore = 0.0
	const decayedAttr = {}
	for (const [depRef, rawWeight] of depEntries) {
		const qualified = toQualifiedTopicId(depRef)
		const weightNum = Number(rawWeight) || 0
		const normWeight = weightNum / totalAbsWeight
		const curAttr = rollup.factor_attribution?.[qualified]
		const prevEntry = baseAttr[qualified]
		const depParsed = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
		const depQualified = toQualifiedTopicId(depParsed)
		let depState = constituentMap.get(depQualified) || constituentMap.get(depRef)
		if (!depState && compTopic && compTopic.owner_id && !String(depRef).includes("/")) {
			depState = constituentMap.get(`${compTopic.owner_id}/${depRef}`)
		}
		const depUpdatedAt = Number(depState?.updated_at || 0)
		const wasEvaluated = Boolean(prevEntry && prevEntry.evaluated !== false)
		let baseScore = 0.0
		let baseConfidence = 0.0
		let evaluated = wasEvaluated
		if (wasEvaluated && depState && depUpdatedAt > 0 && depUpdatedAt <= baselineAt) {
			baseScore = Math.max(-1.0, Math.min(1.0, Number(depState.score) || 0.0))
			baseConfidence = Math.max(0.0, Math.min(1.0, Number(depState.confidence) || 0.0))
		} else if (wasEvaluated) {
			const prevScore = Math.max(-1.0, Math.min(1.0, Number(prevEntry.score) || 0.0))
			const prevConf = Math.max(0.0, Math.min(1.0, Number(prevEntry.confidence) || 0.0))
			const depTopic = db?.topics?.get ? db.topics.get(depParsed.id, depParsed.owner_id) : null
			if (depTopic && !isCompositeTopic(depTopic) && typeof db?.topicState?.resolveHalfLifeMs === "function") {
				const halfLifeMs = db.topicState.resolveHalfLifeMs(depTopic, now)
				if (halfLifeMs) {
					const decayed = decayLeafState(prevScore, prevConf, elapsedMs, halfLifeMs)
					baseScore = decayed.score
					baseConfidence = decayed.confidence
				} else {
					baseScore = prevScore
					baseConfidence = prevConf
				}
			} else {
				baseScore = prevScore
				baseConfidence = prevConf
			}
		} else if (!prevEntry && curAttr?.evaluated && depState && depUpdatedAt > 0 && depUpdatedAt <= baselineAt) {
			evaluated = false
		}
		const contribution = normWeight * baseScore
		baselineScore += contribution
		decayedAttr[qualified] = {
			norm_weight: Number(normWeight.toFixed(4)),
			score: Number(baseScore.toFixed(4)),
			confidence: Number(baseConfidence.toFixed(4)),
			contribution: Number(contribution.toFixed(4)),
			evaluated: evaluated
		}
	}
	const finalBaselineScore = Math.max(-1.0, Math.min(1.0, baselineScore))
	return {
		score: Number(finalBaselineScore.toFixed(4)),
		factor_attribution: decayedAttr
	}
}

export async function runCompositeSynthesisWaves({
	db,
	synthesizer,
	dirtyComposites = [],
	baselineCutoffMs = null,
	engineConfig = null,
	onSynthesized = null,
	isClosed = null
} = {}) {
	if (!Array.isArray(dirtyComposites) || dirtyComposites.length === 0) return
	const cutoff = baselineCutoffMs !== null && baselineCutoffMs !== undefined
		? baselineCutoffMs
		: (Date.now() - 86400000)
	const waves = new Map()
	for (const item of dirtyComposites) {
		const r = item.rank || 1
		if (!waves.has(r)) waves.set(r, [])
		waves.get(r).push(item)
	}
	const sortedRanks = Array.from(waves.keys()).sort(function(a, b) { return a - b })
	for (const rank of sortedRanks) {
		if (isClosed && isClosed()) return
		const waveItems = waves.get(rank)
		const synthConcurrency = synthesizer?.concurrency || (synthesizer?.provider === "native" ? 1 : 3)
		const waveQueue = new Queue({
			concurrency: synthConcurrency,
			autostart: false
		})
		for (const item of waveItems) {
			waveQueue.push(async function() {
				if (isClosed && isClosed()) return
				const compTopic = item.topic
				const compQualified = toQualifiedTopicId(compTopic)
				try {
					const freshState = db.topicState.get(compTopic.id, compTopic.owner_id, { raw: true })
					if (!freshState) return
					if (engineConfig && !needsSynthesis(freshState, engineConfig, resolveCompositeSynthesisOptions(db, compTopic, freshState))) return
					const synthResult = await synthesizeAndPersistComposite(db, synthesizer, compTopic, freshState, cutoff, "Composite wave narrative synthesis", { isClosed })
					if (isClosed && isClosed()) return
					if (synthResult && !synthResult.failed && typeof onSynthesized === "function") {
						const liveState = db.topicState.get(compTopic.id, compTopic.owner_id)
						if (liveState) onSynthesized(compTopic, liveState)
					}
				} catch (err) {
					console.error(`[Composite] Wave synthesis error for ${compQualified}:`, err.message)
				}
			})
		}
		await waveQueue.start()
	}
}

export async function rollupAndSynthesizeComposites({
	db,
	rankedComposites = [],
	articles = [],
	articlesByComposite = null,
	shiftThreshold = undefined,
	synthesizer = null,
	lazySynthesis = false,
	deferSynthesis = false,
	baselineCutoffMs = null,
	engineConfig = {},
	onShift = null,
	onSynthesized = null
} = {}) {
	const stateMap = new Map()
	const allShifts = []
	const dirtyComposites = []
	const fallbackArticles = (articles || []).filter(function(a) { return a && a.id })
	for (const compInfo of rankedComposites) {
		const compTopic = compInfo.topic || compInfo
		const parsed = parseTopicId(compInfo.id || compTopic)
		const compQualified = toQualifiedTopicId(parsed)
		const now = Date.now()
		const previousState = db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
		const oldScore = previousState ? previousState.score : 0.0
		const constituentMap = buildConstituentStateMap(compTopic, stateMap, db, { now })
		const rollup = calculateTier1Rollup(compTopic, constituentMap)
		if (rollup.coverage_ratio === 0 && !previousState) continue
		const lastShiftScore = (previousState && previousState.score_at_last_shift !== null && previousState.score_at_last_shift !== undefined)
			? previousState.score_at_last_shift
			: oldScore
		const lastSynthScore = (previousState && previousState.score_at_last_synthesis !== null && previousState.score_at_last_synthesis !== undefined)
			? previousState.score_at_last_synthesis
			: null
		const effectivePriorAttribution = previousState?.factor_attribution || null
		const lastRollupLog = typeof db.logs?.getLatestRollup === "function" ? db.logs.getLatestRollup(parsed.id, parsed.owner_id) : null
		const decayedBaseline = computeDecayedRollupBaseline(compTopic, rollup, constituentMap, lastRollupLog, now, db)
		const baselineScore = decayedBaseline ? decayedBaseline.score : lastShiftScore
		const baselineShiftAttribution = decayedBaseline ? decayedBaseline.factor_attribution : (lastRollupLog?.metadata_json?.factor_attribution || effectivePriorAttribution)
		const compArticlesRaw = (articlesByComposite instanceof Map && articlesByComposite.has(compQualified))
			? articlesByComposite.get(compQualified)
			: fallbackArticles
		const validCompArticles = (compArticlesRaw || []).filter(function(a) { return a && a.id })
		const cumulativeDelta = Math.round((rollup.score - baselineScore) * 10000) / 10000
		const attributionShift = computeAttributionShift(rollup.factor_attribution, baselineShiftAttribution)
		const resolvedShiftThreshold = (shiftThreshold !== undefined && shiftThreshold !== null)
			? shiftThreshold
			: resolveScaledThreshold(engineConfig, rollup.factor_attribution)
		const rotationThreshold = resolvedShiftThreshold > 0 ? Math.round(resolvedShiftThreshold * 2 * 10000) / 10000 : 0.0
		const crossedNetShift = Math.abs(cumulativeDelta) >= resolvedShiftThreshold
		const crossedRotationShift = resolvedShiftThreshold > 0 && attributionShift >= rotationThreshold
		let scoreAtLastShift = lastShiftScore
		const triggerArticleIds = validCompArticles.map(function(a) { return a.id })
		const triggerArticle = validCompArticles.length > 0 ? validCompArticles[validCompArticles.length - 1] : null
		if (crossedNetShift || crossedRotationShift) {
			const shiftMeta = {
				gross_score: rollup.gross_score,
				conflict: rollup.conflict,
				dispersion: rollup.dispersion,
				attribution_shift: attributionShift,
				factor_attribution: rollup.factor_attribution,
				previous_factor_attribution: baselineShiftAttribution
			}
			if (triggerArticleIds.length > 0) {
				shiftMeta.trigger_article_ids = triggerArticleIds
			}
			const rollupLogId = Number(db.logs.insert({
				event: "analyzed",
				article_id: null,
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				old_score: baselineScore,
				new_score: rollup.score,
				score_delta: cumulativeDelta,
				confidence: rollup.confidence,
				reason: null,
				metadata_json: shiftMeta,
				created_at: now
			}))
			scoreAtLastShift = rollup.score
			const shift = {
				id: rollupLogId,
				type: "rollup",
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				old_score: baselineScore,
				new_score: rollup.score,
				score_delta: cumulativeDelta,
				confidence: rollup.confidence,
				gross_score: rollup.gross_score,
				conflict: rollup.conflict,
				dispersion: rollup.dispersion,
				attribution_shift: attributionShift,
				reason: null,
				trigger_article_ids: triggerArticleIds.length > 0 ? triggerArticleIds : undefined,
				factor_attribution: rollup.factor_attribution,
				previous_factor_attribution: baselineShiftAttribution,
				created_at: now
			}
			allShifts.push(shift)
			if (typeof onShift === "function") {
				onShift(shift, triggerArticle)
			}
		}
		const compNeedsSynth = needsSynthesis(previousState, engineConfig, resolveCompositeSynthesisOptions(db, parsed, previousState, {
			score: rollup.score,
			factorAttribution: rollup.factor_attribution
		}))
		const updatedState = {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: rollup.score,
			confidence: rollup.confidence,
			gross_score: rollup.gross_score,
			conflict: rollup.conflict,
			dispersion: rollup.dispersion,
			score_at_last_synthesis: lastSynthScore,
			synthesized_at: previousState ? previousState.synthesized_at : null,
			score_at_last_shift: scoreAtLastShift,
			thesis: previousState ? previousState.thesis : "",
			top_drivers: previousState ? previousState.top_drivers : [],
			factor_attribution: rollup.factor_attribution,
			last_article_id: null,
			updated_at: now
		}
		db.topicState.upsert(updatedState)
		stateMap.set(compQualified, {
			...updatedState,
			coverage_ratio: rollup.coverage_ratio,
			evaluated: true
		})
		if (compNeedsSynth && !lazySynthesis && typeof synthesizer?.synthesizeComposite === "function") {
			dirtyComposites.push({ topic: compTopic, state: updatedState, rank: compInfo.rank })
		}
	}
	if (dirtyComposites.length > 0 && !deferSynthesis) {
		await runCompositeSynthesisWaves({ db, synthesizer, dirtyComposites, baselineCutoffMs, engineConfig, onSynthesized })
	}
	return {
		stateMap,
		shifts: allShifts,
		dirtyComposites
	}
}
