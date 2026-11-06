import { parseTopicId, toQualifiedTopicId, parseDependencies, isCompositeTopic, computeDynamicHalfLifeMs, decayScore } from "./topic.js"
import { resolveTopicRef } from "./resolver.js"
import Queue from "queue"

export function buildConstituentStateMap(compTopic, stateSource, db = null) {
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
				depState = db.topicState.get(depParsed.id, depParsed.owner_id)
			}
		} else if (stateSource && typeof stateSource.topicState?.get === "function") {
			depState = stateSource.topicState.get(depParsed.id, depParsed.owner_id)
		}
		if (depState) {
			const mappedState = {
				score: depState.score,
				confidence: depState.confidence,
				thesis: depState.thesis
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

export function needsSynthesis(state, effectiveConfig = {}, options = {}) {
	if (!state) return true
	const scoreToCheck = options.score !== undefined ? options.score : state.score
	const lastSynthScore = state.score_at_last_synthesis !== null && state.score_at_last_synthesis !== undefined ? state.score_at_last_synthesis : scoreToCheck
	const isFirst = state.score_at_last_synthesis === null || state.score_at_last_synthesis === undefined || (options.requireThesis && !state.thesis)
	const drift = Math.abs(scoreToCheck - lastSynthScore)
	const ttlMs = effectiveConfig.synthesizer?.ttl_ms || effectiveConfig.synthesis_ttl_ms || 86400000
	const driftThresh = effectiveConfig.synthesizer?.drift_threshold ?? effectiveConfig.llm_drift_threshold ?? 0.10
	const synthAt = state.synthesized_at !== undefined && state.synthesized_at !== null ? state.synthesized_at : (isFirst ? 0 : (state.updated_at || 0))
	const isStale = (Date.now() - synthAt) > ttlMs
	let attributionShift = 0
	const nextAttr = options.factorAttribution || null
	const baseAttr = options.baselineAttribution || state.factor_attribution || null
	if (nextAttr && baseAttr && typeof nextAttr === "object" && typeof baseAttr === "object") {
		const keys = new Set([...Object.keys(nextAttr), ...Object.keys(baseAttr)])
		for (const k of keys) {
			const nextContrib = Number(nextAttr[k]?.contribution || 0)
			const baseContrib = Number(baseAttr[k]?.contribution || 0)
			attributionShift += Math.abs(nextContrib - baseContrib)
		}
	}
	return isFirst || drift >= driftThresh || attributionShift >= driftThresh || isStale
}

export function adjustAttributionForPassiveDecay(compTopic, baselineAttribution, priorAttribution, decayedPriorAttribution, db = null) {
	if (!baselineAttribution || typeof baselineAttribution !== "object" || !priorAttribution || typeof priorAttribution !== "object" || !decayedPriorAttribution || typeof decayedPriorAttribution !== "object") {
		return { attribution: baselineAttribution, changed: false }
	}
	const adjustedSynthAttr = { ...baselineAttribution }
	let changed = false
	const ownerCtx = { id: compTopic.owner_id }
	const rawDeps = parseDependencies(compTopic)
	for (const depRef of Object.keys(rawDeps)) {
		const depParsed = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
		const depQualified = toQualifiedTopicId(depParsed)
		const priorDepAttr = priorAttribution[depQualified] || priorAttribution[depRef]
		const effPriorDepAttr = decayedPriorAttribution[depQualified] || decayedPriorAttribution[depRef]
		const synthDepAttr = baselineAttribution[depQualified] || baselineAttribution[depRef]
		const targetKey = baselineAttribution[depQualified] !== undefined ? depQualified : depRef
		if (priorDepAttr && effPriorDepAttr && synthDepAttr && effPriorDepAttr.score !== priorDepAttr.score) {
			const passiveScoreDecay = effPriorDepAttr.score - priorDepAttr.score
			const normWeight = Number(synthDepAttr.norm_weight ?? priorDepAttr.norm_weight ?? 0)
			const newBaseScore = Number((Number(synthDepAttr.score || 0) + passiveScoreDecay).toFixed(4))
			const newBaseContrib = Number((Number(synthDepAttr.contribution || 0) + normWeight * passiveScoreDecay).toFixed(4))
			adjustedSynthAttr[targetKey] = {
				...synthDepAttr,
				score: newBaseScore,
				contribution: newBaseContrib
			}
			changed = true
		}
	}
	return { attribution: adjustedSynthAttr, changed: changed }
}

export async function synthesizeAndPersistLeaf(db, synthesizer, leafTopic, leafState, reason = "Leaf narrative synthesis") {
	if (!synthesizer || !leafState || typeof synthesizer.synthesizeLeafTopic !== "function") return null
	const parsed = parseTopicId(leafTopic)
	const materialLogs = db.logs.getMaterialForTopic(parsed.id, parsed.owner_id, 14 * 86400000, 15)
	const synthRes = await synthesizer.synthesizeLeafTopic(leafTopic, leafState, materialLogs)
	if (synthRes && !synthRes.failed) {
		const synthNow = Date.now()
		leafState.thesis = synthRes.thesis
		leafState.top_drivers = synthRes.top_drivers
		leafState.score_at_last_synthesis = leafState.score
		leafState.synthesized_at = synthNow
		db.topicState.upsert(leafState)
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

export async function synthesizeAndPersistComposite(db, synthesizer, compTopic, compState, baselineCutoffMs, reason = "Composite wave narrative synthesis") {
	if (!synthesizer || !compState || typeof synthesizer.synthesizeComposite !== "function") return null
	const baselineScoresMap = computeCompositeBaselineScores(db, compTopic, baselineCutoffMs)
	const synthResult = await synthesizer.synthesizeComposite(compTopic, compState, baselineScoresMap)
	if (synthResult && !synthResult.failed) {
		const synthNow = Date.now()
		compState.thesis = synthResult.thesis
		compState.top_drivers = synthResult.top_drivers
		compState.score_at_last_synthesis = compState.score
		compState.synthesized_at = synthNow
		compState.updated_at = compState.updated_at || synthNow
		db.topicState.upsert(compState)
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
			coverage_ratio: 0.0,
			factor_attribution: {}
		}
	}
	let evaluatedAbsWeight = 0.0
	let compositeScore = 0.0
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
		rawConfidence += Math.abs(normWeight) * constituentConfidence
		attribution[qualified] = {
			raw_weight: weightNum,
			norm_weight: Number(normWeight.toFixed(4)),
			score: Number(constituentScore.toFixed(4)),
			confidence: Number(constituentConfidence.toFixed(4)),
			contribution: Number(contribution.toFixed(4)),
			evaluated: evaluated,
			thesis: state ? state.thesis : null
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

export function hydrateCompositeMath(db, compositeTopic) {
	const parsed = parseTopicId(compositeTopic)
	const constituentStateMap = buildConstituentStateMap(compositeTopic, db, db)
	const rollup = calculateTier1Rollup(compositeTopic, constituentStateMap)
	const existingState = db.topicState.get(parsed.id, parsed.owner_id)
	const updatedState = {
		topic_id: parsed.id,
		owner_id: parsed.owner_id,
		score: rollup.score,
		confidence: rollup.confidence,
		score_at_last_synthesis: existingState ? existingState.score_at_last_synthesis : null,
		synthesized_at: existingState ? existingState.synthesized_at : null,
		score_at_last_shift: existingState ? existingState.score_at_last_shift : null,
		thesis: existingState ? existingState.thesis : `Composite rolled up score: ${rollup.score}`,
		top_drivers: existingState ? existingState.top_drivers : [],
		factor_attribution: rollup.factor_attribution,
		last_article_id: null,
		updated_at: Date.now()
	}
	db.topicState.upsert(updatedState)
	return updatedState
}

export async function rollupAndSynthesizeComposites({
	db,
	rankedComposites = [],
	articles = [],
	articlesByComposite = null,
	modifiedLeaves = null,
	preBatchScoreByLeaf = null,
	shiftThreshold = 0.02,
	synthesizer = null,
	lazySynthesis = false,
	baselineCutoffMs = null,
	engineConfig = {},
	onShift = null,
	onSynthesized = null
} = {}) {
	const stateMap = new Map()
	const allShifts = []
	const dirtyComposites = []
	const modifiedLeafSet = modifiedLeaves
		? new Set(Array.from(modifiedLeaves).map(toQualifiedTopicId))
		: null
	const fallbackArticles = (articles || []).filter(function(a) { return a && a.id })
	for (const compInfo of rankedComposites) {
		const compTopic = compInfo.topic || compInfo
		const parsed = parseTopicId(compInfo.id || compTopic)
		const compQualified = toQualifiedTopicId(parsed)
		const previousState = db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
		const oldScore = previousState ? previousState.score : 0.0
		const rawLastShiftScore = (previousState && previousState.score_at_last_shift !== null && previousState.score_at_last_shift !== undefined)
			? previousState.score_at_last_shift
			: oldScore
		const constituentMap = buildConstituentStateMap(compTopic, stateMap, db)
		const rollup = calculateTier1Rollup(compTopic, constituentMap)
		if (rollup.coverage_ratio === 0 && !previousState) continue
		let lastShiftScore = rawLastShiftScore
		const rawLastSynthScore = (previousState && previousState.score_at_last_synthesis !== null && previousState.score_at_last_synthesis !== undefined)
			? previousState.score_at_last_synthesis
			: null
		let lastSynthScore = rawLastSynthScore
		let effectivePriorAttribution = previousState?.factor_attribution || null
		let decayBaselineScore = oldScore
		const compArticlesRaw = (articlesByComposite instanceof Map && articlesByComposite.has(compQualified))
			? articlesByComposite.get(compQualified)
			: fallbackArticles
		const validCompArticles = (compArticlesRaw || []).filter(function(a) { return a && a.id })
		if (previousState && previousState.factor_attribution && typeof previousState.factor_attribution === "object") {
			const baselineConstituentMap = new Map()
			const ownerCtx = { id: compTopic.owner_id }
			const rawDeps = parseDependencies(compTopic)
			const adjustedPriorAttr = {}
			for (const depRef of Object.keys(rawDeps)) {
				const depParsed = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
				const depQualified = toQualifiedTopicId(depParsed)
				const currentDepState = constituentMap.get(depQualified) || constituentMap.get(depRef)
				const priorDepAttr = previousState.factor_attribution[depQualified] || previousState.factor_attribution[depRef]
				const childCompEntry = stateMap.get(depQualified) || stateMap.get(depRef)
				const isModified = !modifiedLeafSet || modifiedLeafSet.has(depQualified) || Boolean(childCompEntry)
				if (!isModified && currentDepState) {
					baselineConstituentMap.set(depQualified, currentDepState)
					baselineConstituentMap.set(depRef, currentDepState)
					adjustedPriorAttr[depQualified] = { ...(priorDepAttr || {}), score: currentDepState.score }
				} else if (priorDepAttr && priorDepAttr.evaluated !== false) {
					let baselineDepScore = (childCompEntry && childCompEntry.decayBaselineScore !== undefined)
						? childCompEntry.decayBaselineScore
						: priorDepAttr.score
					if (!childCompEntry) {
						let preBatchRawScore = null
						if (preBatchScoreByLeaf instanceof Map && (preBatchScoreByLeaf.has(depQualified) || preBatchScoreByLeaf.has(depRef))) {
							preBatchRawScore = Number(preBatchScoreByLeaf.has(depQualified)
								? preBatchScoreByLeaf.get(depQualified)
								: preBatchScoreByLeaf.get(depRef))
						} else if (validCompArticles.length > 0 && db && typeof db.logs?.list === "function") {
							const batchArticleIds = new Set(validCompArticles.map(function(a) { return a.id }))
							const recentLogs = db.logs.list({ topic_id: depParsed.id, owner_id: depParsed.owner_id, event: "analyzed", limit: Math.max(20, validCompArticles.length * 2) })
							let earliestBatchLog = null
							for (let i = recentLogs.length - 1; i >= 0; i--) {
								const l = recentLogs[i]
								if (l && l.article_id && batchArticleIds.has(l.article_id) && l.old_score !== null && l.old_score !== undefined) {
									earliestBatchLog = l
									break
								}
							}
							if (earliestBatchLog) {
								preBatchRawScore = Number(earliestBatchLog.old_score)
							}
						}
						if (preBatchRawScore !== null && !isNaN(preBatchRawScore)) {
							baselineDepScore = preBatchRawScore
							if (baselineDepScore !== 0 && db && typeof db.topicState?.get === "function") {
								const rawDepState = db.topicState.get(depParsed.id, depParsed.owner_id, { raw: true })
								const depUpdatedAt = rawDepState?.updated_at ? (typeof rawDepState.updated_at === "number" ? rawDepState.updated_at : new Date(rawDepState.updated_at).getTime()) : 0
								const nowMs = Date.now()
								const elapsedFromUpdatedMs = depUpdatedAt > 0 ? Math.max(0, nowMs - depUpdatedAt) : 0
								if (elapsedFromUpdatedMs > 0) {
									const depTopic = (typeof db.topics?.get === "function" ? db.topics.get(depParsed.id, depParsed.owner_id) : null) || { id: depParsed.id, owner_id: depParsed.owner_id }
									const halfLifeMs = typeof db.topicState.resolveHalfLifeMs === "function"
										? db.topicState.resolveHalfLifeMs(depTopic, nowMs)
										: computeDynamicHalfLifeMs(0)
									if (halfLifeMs > 0) {
										baselineDepScore = decayScore(baselineDepScore, elapsedFromUpdatedMs, halfLifeMs)
									}
								}
							}
						}
					}
					const priorState = {
						score: baselineDepScore,
						confidence: priorDepAttr.confidence,
						thesis: priorDepAttr.thesis
					}
					baselineConstituentMap.set(depQualified, priorState)
					baselineConstituentMap.set(depRef, priorState)
					adjustedPriorAttr[depQualified] = { ...priorDepAttr, score: baselineDepScore }
				}
			}
			effectivePriorAttribution = adjustedPriorAttr
			const baselineRollup = calculateTier1Rollup(compTopic, baselineConstituentMap)
			decayBaselineScore = baselineRollup.score
			const pendingSubThresholdDrift = oldScore - rawLastShiftScore
			lastShiftScore = Math.max(-1.0, Math.min(1.0, Math.round((decayBaselineScore - pendingSubThresholdDrift) * 10000) / 10000))
			if (rawLastSynthScore !== null) {
				const pendingSynthDrift = oldScore - rawLastSynthScore
				lastSynthScore = Math.max(-1.0, Math.min(1.0, Math.round((decayBaselineScore - pendingSynthDrift) * 10000) / 10000))
			}
		}
		const cumulativeDelta = Math.round((rollup.score - lastShiftScore) * 10000) / 10000
		let scoreAtLastShift = lastShiftScore
		const now = Date.now()
		const triggerArticleIds = validCompArticles.map(function(a) { return a.id })
		const triggerArticle = validCompArticles.length > 0 ? validCompArticles[validCompArticles.length - 1] : null
		if (Math.abs(cumulativeDelta) >= shiftThreshold) {
			const shiftMeta = {
				factor_attribution: rollup.factor_attribution,
				previous_factor_attribution: effectivePriorAttribution
			}
			if (triggerArticleIds.length > 0) {
				shiftMeta.trigger_article_ids = triggerArticleIds
			}
			db.logs.insert({
				event: "analyzed",
				article_id: null,
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				old_score: lastShiftScore,
				new_score: rollup.score,
				score_delta: cumulativeDelta,
				confidence: rollup.confidence,
				reason: "Rollup",
				metadata_json: shiftMeta,
				created_at: now
			})
			scoreAtLastShift = rollup.score
			const shift = {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				old_score: lastShiftScore,
				new_score: rollup.score,
				score_delta: cumulativeDelta,
				confidence: rollup.confidence,
				reason: "Rollup",
				trigger_article_ids: triggerArticleIds.length > 0 ? triggerArticleIds : undefined,
				factor_attribution: rollup.factor_attribution,
				previous_factor_attribution: effectivePriorAttribution,
				created_at: now
			}
			allShifts.push(shift)
			if (typeof onShift === "function") {
				onShift(shift, triggerArticle)
			}
		}
		let baselineAttribution = previousState?.factor_attribution || null
		let latestSynth = null
		if (db.logs) {
			latestSynth = db.logs.getLatestSynthesized(parsed.id, parsed.owner_id)
			if (latestSynth?.metadata_json?.factor_attribution) {
				baselineAttribution = latestSynth.metadata_json.factor_attribution
			}
		}
		if (baselineAttribution && previousState?.factor_attribution && effectivePriorAttribution) {
			const { attribution: adjustedSynthAttr, changed } = adjustAttributionForPassiveDecay(compTopic, baselineAttribution, previousState.factor_attribution, effectivePriorAttribution, db)
			baselineAttribution = adjustedSynthAttr
			if (changed && latestSynth && latestSynth.id && typeof db.logs?.updateMetadata === "function") {
				db.logs.updateMetadata(latestSynth.id, {
					...(latestSynth.metadata_json || {}),
					factor_attribution: adjustedSynthAttr
				})
			}
		}
		const stateForSynthCheck = previousState ? { ...previousState, score_at_last_synthesis: lastSynthScore } : previousState
		const compNeedsSynth = needsSynthesis(stateForSynthCheck, engineConfig, {
			score: rollup.score,
			factorAttribution: rollup.factor_attribution,
			baselineAttribution: baselineAttribution
		})
		const updatedState = {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: rollup.score,
			confidence: rollup.confidence,
			score_at_last_synthesis: lastSynthScore,
			synthesized_at: previousState ? previousState.synthesized_at : null,
			score_at_last_shift: scoreAtLastShift,
			thesis: previousState ? previousState.thesis : `Composite rolled up score: ${rollup.score}`,
			top_drivers: previousState ? previousState.top_drivers : [],
			factor_attribution: rollup.factor_attribution,
			last_article_id: null,
			updated_at: now
		}
		db.topicState.upsert(updatedState)
		stateMap.set(compQualified, {
			...updatedState,
			decayBaselineScore: decayBaselineScore,
			coverage_ratio: rollup.coverage_ratio,
			evaluated: true
		})
		if (compNeedsSynth && !lazySynthesis && typeof synthesizer?.synthesizeComposite === "function") {
			dirtyComposites.push({ topic: compTopic, state: updatedState, rank: compInfo.rank })
		}
	}
	if (dirtyComposites.length > 0) {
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
			const waveItems = waves.get(rank)
			const synthConcurrency = synthesizer?.concurrency || (synthesizer?.provider === "native" ? 1 : 3)
			const waveQueue = new Queue({
				concurrency: synthConcurrency,
				autostart: false
			})
			for (const item of waveItems) {
				waveQueue.push(async function() {
					const compTopic = item.topic
					const compState = item.state
					const compQualified = toQualifiedTopicId(compTopic)
					try {
						const synthResult = await synthesizeAndPersistComposite(db, synthesizer, compTopic, compState, cutoff, "Composite wave narrative synthesis")
						if (synthResult && !synthResult.failed && typeof onSynthesized === "function") {
							onSynthesized(compTopic, compState)
						}
					} catch (err) {
						console.error(`[Composite] Wave synthesis error for ${compQualified}:`, err.message)
					}
				})
			}
			await waveQueue.start()
		}
	}
	return {
		stateMap,
		shifts: allShifts
	}
}
