import { parseTopicId, toQualifiedTopicId, parseDependencies, isCompositeTopic } from "./topic.js"
import { resolveTopicRef } from "./resolver.js"
import { DAGResolver } from "./dag.js"
import Queue from "queue"

export function buildConstituentStateMap(compTopic, stateSource, db = null) {
	const rawDeps = parseDependencies(compTopic)
	const constituentStateMap = new Map()
	const isMapSource = stateSource instanceof Map
	const ownerCtx = { id: compTopic.owner_id }
	for (const depRef of Object.keys(rawDeps)) {
		const depParsed = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
		const depQualified = toQualifiedTopicId(depParsed)
		if (isMapSource) {
			const depState = stateSource.get(depQualified) || stateSource.get(depRef)
			if (depState && depState.evaluated !== false) {
				const mappedState = {
					score: depState.score,
					base_score: depState.base_score !== undefined ? depState.base_score : 0.0,
					confidence: depState.confidence,
					last_article_id: depState.last_article_id,
					thesis: depState.thesis
				}
				constituentStateMap.set(depQualified, mappedState)
				constituentStateMap.set(depRef, mappedState)
			}
		} else if (stateSource && typeof stateSource.topicState?.get === "function") {
			const depState = stateSource.topicState.get(depParsed.id, depParsed.owner_id)
			constituentStateMap.set(depQualified, depState)
			constituentStateMap.set(depRef, depState)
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

export function isDampingEnabled(options = {}) {
	if (options.damping === true || options.damping_enabled === true) return true
	const envVal = process.env.DAMPING
	if (envVal !== undefined && envVal !== null) {
		const lower = String(envVal).trim().toLowerCase()
		if (lower === "true" || lower === "1" || lower === "on" || lower === "yes") return true
	}
	return false
}

export function calculateTier1Rollup(topic, constituentStateMap = new Map(), options = {}) {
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
	const articleCounts = new Map()
	const dampingActive = isDampingEnabled(options)
	if (dampingActive) {
		for (const state of constituentStateMap.values()) {
			if (state && state.last_article_id) {
				const artId = String(state.last_article_id).trim()
				articleCounts.set(artId, (articleCounts.get(artId) || 0) + 1)
			}
		}
	}
	function getArticleTouchCount(artId) {
		if (!dampingActive || !artId) return 1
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
		const articleId = (evaluated && state && state.last_article_id) ? String(state.last_article_id).trim() : null
		const touchCount = articleId ? getArticleTouchCount(articleId) : 1
		const dampingFactor = (dampingActive && touchCount > 1) ? Number((1 / touchCount).toFixed(4)) : 1.0
		const baseScore = (evaluated && state && typeof state.base_score === "number" && !isNaN(state.base_score))
			? Math.max(-1.0, Math.min(1.0, state.base_score))
			: 0.0
		const deltaScore = constituentScore - baseScore
		const effectiveScore = dampingActive
			? Math.max(-1.0, Math.min(1.0, baseScore + deltaScore * dampingFactor))
			: constituentScore
		const contribution = normWeight * effectiveScore
		compositeScore += contribution
		rawConfidence += Math.abs(normWeight) * constituentConfidence
		attribution[qualified] = {
			raw_weight: weightNum,
			norm_weight: Number(normWeight.toFixed(4)),
			score: Number(constituentScore.toFixed(4)),
			base_score: Number(baseScore.toFixed(4)),
			effective_score: Number(effectiveScore.toFixed(4)),
			confidence: Number(constituentConfidence.toFixed(4)),
			damping_factor: dampingFactor,
			multi_constituent_count: touchCount,
			last_article_id: articleId,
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

export function applyArticleToHierarchy(stateMap, article, evals, rankedComposites, options = {}) {
	const shiftThreshold = typeof options.shiftThreshold === "number" ? options.shiftThreshold : 0.02
	const modifiedSet = options.modifiedSet || null
	const articleTimelines = options.articleTimelines || null
	const compositeEvals = []
	for (const ev of (evals || [])) {
		const qk = toQualifiedTopicId({ id: ev.topic_id, owner_id: ev.owner_id })
		if (modifiedSet && !modifiedSet.has(qk)) continue
		const prev = stateMap.get(qk)
		const didMove = Math.abs(Number(ev.score_delta) || (ev.new_score - ev.old_score) || 0) >= 0.0001
		const isInitialMove = !prev?.evaluated && Math.abs(Number(ev.new_score) || 0) >= 0.0001
		const hasMoved = didMove || isInitialMove
		const lastArtId = hasMoved ? article.id : (prev ? prev.last_article_id : null)
		const baseScore = hasMoved ? (prev?.score ?? (typeof ev.old_score === "number" ? ev.old_score : 0.0)) : (prev?.base_score ?? 0.0)
		stateMap.set(qk, {
			...(prev || {}),
			topic_id: ev.topic_id,
			owner_id: ev.owner_id,
			score: ev.new_score,
			base_score: baseScore,
			confidence: ev.confidence !== undefined && ev.confidence !== null ? ev.confidence : (prev?.confidence ?? 0.8),
			last_article_id: lastArtId,
			thesis: prev?.thesis || ev.reason || null,
			evaluated: true,
			did_move: hasMoved,
			touched_article_id: article.id
		})
	}
	for (const compInfo of rankedComposites) {
		const compTopic = compInfo.topic || compInfo
		const parsed = parseTopicId(compTopic)
		const compQualified = toQualifiedTopicId(parsed)
		const rawDeps = parseDependencies(compTopic)
		const prevComp = stateMap.get(compQualified)
		const prevScore = prevComp ? prevComp.score : 0.0
		const lastShiftScore = (prevComp && prevComp.last_shift_score !== undefined && prevComp.last_shift_score !== null) ? prevComp.last_shift_score : 0.0
		const constituentStateMap = new Map()
		let anyConstituentTouched = false
		const ownerCtx = { id: compTopic.owner_id }
		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = (options.db ? resolveTopicRef(depRef, ownerCtx, options.db) : null) || parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(depParsed)
			const depState = stateMap.get(depQualified) || stateMap.get(depRef)
			if (depState && depState.evaluated !== false) {
				const mappedState = {
					score: depState.score,
					base_score: depState.base_score !== undefined ? depState.base_score : 0.0,
					confidence: depState.confidence,
					last_article_id: depState.last_article_id,
					thesis: depState.thesis
				}
				constituentStateMap.set(depQualified, mappedState)
				constituentStateMap.set(depRef, mappedState)
				if (depState.touched_article_id === article.id && depState.did_move) {
					anyConstituentTouched = true
				}
			}
		}
		if (anyConstituentTouched) {
			const rollup = calculateTier1Rollup(compTopic, constituentStateMap, options)
			const didRollupMove = Math.abs(rollup.score - prevScore) >= 0.0001
			const compLastArtId = didRollupMove ? article.id : (prevComp ? prevComp.last_article_id : null)
			let nextShiftScore = lastShiftScore
			const stepDelta = Math.round((rollup.score - lastShiftScore) * 10000) / 10000
			if (Math.abs(stepDelta) >= shiftThreshold) {
				const evalLog = {
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					symbol: parsed.id,
					old_score: lastShiftScore,
					new_score: rollup.score,
					score_delta: stepDelta,
					reason: `Composite score moved to ${rollup.score > 0 ? "+" : ""}${rollup.score.toFixed(2)} on "${article.title || article.id}"`,
					trigger_article_ids: [article.id],
					created_at: article.published_at || article.ingested_at || article.created_at || Date.now()
				}
				compositeEvals.push(evalLog)
				nextShiftScore = rollup.score
			}
			stateMap.set(compQualified, {
				...(prevComp || {}),
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: rollup.score,
				base_score: prevScore,
				confidence: rollup.confidence,
				coverage_ratio: rollup.coverage_ratio,
				factor_attribution: rollup.factor_attribution,
				last_article_id: compLastArtId,
				last_shift_score: nextShiftScore,
				evaluated: true,
				did_move: didRollupMove,
				touched_article_id: article.id
			})
			if (articleTimelines) {
				if (!articleTimelines.has(compQualified)) {
					articleTimelines.set(compQualified, new Map())
				}
				articleTimelines.get(compQualified).set(article.id, {
					score: rollup.score,
					confidence: rollup.confidence,
					did_move: didRollupMove
				})
			}
		}
	}
	return compositeEvals
}

export function hydrateCompositeMath(db, compositeTopic, options = {}) {
	const parsed = parseTopicId(compositeTopic)
	const constituentStateMap = buildConstituentStateMap(compositeTopic, db, db)
	const rollup = calculateTier1Rollup(compositeTopic, constituentStateMap, options)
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

export async function runCompositeWavePipeline({
	db,
	rankedComposites,
	articles = [],
	initialStateMap = null,
	modifiedSet = null,
	preserveExistingState = true,
	shiftReason = null,
	shiftThreshold = 0.02,
	emitTerminalShifts = false,
	synthesizer = null,
	lazySynthesis = false,
	forceSynthesize = false,
	baselineCutoffMs = null,
	engineConfig = {},
	damping,
	damping_enabled,
	onShift = null,
	onSynthesized = null
} = {}) {
	const stateMap = initialStateMap instanceof Map ? initialStateMap : new Map()
	const sortedArticles = [...(articles || [])].sort(function(a, b) {
		const timeA = (a.published_at || a.ingested_at || a.created_at || 0)
		const timeB = (b.published_at || b.ingested_at || b.created_at || 0)
		if (timeA !== timeB) return timeA - timeB
		const idA = String(a.id || "")
		const idB = String(b.id || "")
		return idA < idB ? -1 : (idA > idB ? 1 : 0)
	})
	const batchArticleIds = new Set(sortedArticles.map(function(a) { return a.id }))
	for (const compInfo of rankedComposites) {
		const parsed = parseTopicId(compInfo.id)
		if (!stateMap.has(compInfo.id)) {
			const compState = preserveExistingState ? db.topicState.get(parsed.id, parsed.owner_id, { raw: true }) : null
			stateMap.set(compInfo.id, {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: compState ? compState.score : 0.0,
				confidence: compState ? compState.confidence : 0.0,
				last_article_id: compState ? compState.last_article_id : null,
				last_shift_score: (compState && compState.score_at_last_shift !== null && compState.score_at_last_shift !== undefined)
					? compState.score_at_last_shift
					: (compState ? compState.score : 0.0),
				score_at_last_synthesis: compState ? compState.score_at_last_synthesis : null,
				synthesized_at: compState ? compState.synthesized_at : null,
				thesis: compState ? compState.thesis : null,
				factor_attribution: compState ? compState.factor_attribution : null,
				top_drivers: compState ? compState.top_drivers : [],
				evaluated: compState !== null && compState !== undefined,
				updated_at: compState ? compState.updated_at : 0
			})
		}
		const rawDeps = parseDependencies(compInfo.topic)
		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = resolveTopicRef(depRef, { id: compInfo.topic.owner_id }, db) || parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(depParsed)
			if (!stateMap.has(depQualified)) {
				const depState = db.topicState.get(depParsed.id, depParsed.owner_id)
				const stateObj = preserveExistingState
					? {
						topic_id: depParsed.id,
						owner_id: depParsed.owner_id,
						score: depState ? depState.score : 0.0,
						confidence: depState ? depState.confidence : 0.8,
						last_article_id: depState ? depState.last_article_id : null,
						thesis: depState ? depState.thesis : null,
						evaluated: depState !== null && depState !== undefined
					}
					: {
						topic_id: depParsed.id,
						owner_id: depParsed.owner_id,
						score: 0.0,
						confidence: depState?.confidence !== undefined && depState?.confidence !== null ? depState.confidence : 0.8,
						last_article_id: null,
						thesis: depState?.thesis || null,
						evaluated: false
					}
				stateMap.set(depQualified, stateObj)
				if (depRef !== depQualified) {
					stateMap.set(depRef, stateObj)
				}
			}
		}
	}
	if (preserveExistingState && sortedArticles.length > 0) {
		for (const article of sortedArticles) {
			const evals = db.logs ? db.logs.list({ articleId: article.id, event: "analyzed" }) : []
			for (const ev of evals) {
				const qk = toQualifiedTopicId({ id: ev.topic_id, owner_id: ev.owner_id })
				if (modifiedSet && !modifiedSet.has(qk)) continue
				const curr = stateMap.get(qk)
				if (!curr || !curr._preBatchInitialized) {
					const depState = db.topicState.get(ev.topic_id, ev.owner_id)
					const hasBatchArt = depState && depState.last_article_id && batchArticleIds.has(depState.last_article_id)
					stateMap.set(qk, {
						...(curr || {}),
						topic_id: ev.topic_id,
						owner_id: ev.owner_id,
						score: ev.old_score !== undefined && ev.old_score !== null ? ev.old_score : (depState ? depState.score : 0.0),
						confidence: depState ? depState.confidence : 0.8,
						last_article_id: hasBatchArt ? null : (depState ? depState.last_article_id : null),
						thesis: depState ? depState.thesis : null,
						evaluated: true,
						_preBatchInitialized: true
					})
				}
			}
		}
	}
	const emittedShiftsCompSet = new Set()
	const allShifts = []
	const articleTimelines = new Map()
	const lastRollupTimeByComp = new Map()
	if (preserveExistingState) {
		for (const compInfo of rankedComposites) {
			const parsed = parseTopicId(compInfo.id)
			const compQualified = toQualifiedTopicId(parsed)
			const compState = stateMap.get(compInfo.id)
			if (compState && compState.updated_at > 0) {
				lastRollupTimeByComp.set(compQualified, compState.updated_at)
			}
		}
	}
	const rollupOpts = {
		...engineConfig,
		damping: damping !== undefined ? damping : engineConfig.damping,
		damping_enabled: damping_enabled !== undefined ? damping_enabled : engineConfig.damping_enabled
	}
	for (const article of sortedArticles) {
		const evals = db.logs ? db.logs.list({ articleId: article.id, event: "analyzed" }) : []
		const shifts = applyArticleToHierarchy(stateMap, article, evals, rankedComposites, {
			...rollupOpts,
			db: db,
			shiftThreshold: shiftThreshold,
			modifiedSet: modifiedSet,
			articleTimelines: articleTimelines
		})
		for (const shift of shifts) {
			const shiftQk = toQualifiedTopicId({ id: shift.topic_id, owner_id: shift.owner_id })
			let shiftTime = shift.created_at || Date.now()
			if (preserveExistingState) {
				const priorTime = lastRollupTimeByComp.get(shiftQk) || 0
				if (priorTime > 0 && shiftTime <= priorTime) {
					shiftTime = priorTime + 1
				}
				lastRollupTimeByComp.set(shiftQk, shiftTime)
				shift.created_at = shiftTime
			}
			const reason = shiftReason || shift.reason || "Rollup"
			db.logs.insert({
				event: "analyzed",
				article_id: null,
				topic_id: shift.topic_id,
				owner_id: shift.owner_id,
				old_score: shift.old_score,
				new_score: shift.new_score,
				score_delta: shift.score_delta,
				reason: reason,
				created_at: shiftTime
			})
			emittedShiftsCompSet.add(shiftQk)
			allShifts.push(shift)
			if (typeof onShift === "function") {
				onShift(shift, article)
			}
		}
	}
	const dirtyComposites = []
	for (const compInfo of rankedComposites) {
		const compTopic = compInfo.topic
		const parsed = parseTopicId(compInfo.id)
		const compQualified = toQualifiedTopicId(parsed)
		const compState = stateMap.get(compInfo.id)
		const constituentStateMap = buildConstituentStateMap(compTopic, stateMap, db)
		const finalRollup = calculateTier1Rollup(compTopic, constituentStateMap, rollupOpts)
		const lastShiftScore = compState && compState.last_shift_score !== undefined ? compState.last_shift_score : 0.0
		const cumulativeDelta = Math.round((finalRollup.score - lastShiftScore) * 10000) / 10000
		if (emitTerminalShifts && !emittedShiftsCompSet.has(compQualified) && Math.abs(cumulativeDelta) >= shiftThreshold) {
			const priorTime = preserveExistingState ? (lastRollupTimeByComp.get(compQualified) || 0) : 0
			let termTime = Date.now()
			if (priorTime > 0 && termTime <= priorTime) {
				termTime = priorTime + 1
			}
			if (preserveExistingState) {
				lastRollupTimeByComp.set(compQualified, termTime)
			}
			const termReason = shiftReason || "Rollup"
			db.logs.insert({
				event: "analyzed",
				article_id: null,
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				old_score: lastShiftScore,
				new_score: finalRollup.score,
				score_delta: cumulativeDelta,
				reason: termReason,
				created_at: termTime
			})
			if (compState) compState.last_shift_score = finalRollup.score
			const termShift = {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				old_score: lastShiftScore,
				new_score: finalRollup.score,
				score_delta: cumulativeDelta,
				confidence: finalRollup.confidence,
				reason: termReason,
				created_at: termTime
			}
			allShifts.push(termShift)
			if (typeof onShift === "function") {
				onShift(termShift, null)
			}
		}
		const previousState = preserveExistingState ? db.topicState.get(parsed.id, parsed.owner_id, { raw: true }) : null
		let baselineAttribution = previousState?.factor_attribution || null
		if (preserveExistingState && db.logs) {
			const latestSynth = db.logs.getLatestSynthesized(parsed.id, parsed.owner_id)
			if (latestSynth?.metadata_json?.factor_attribution) {
				baselineAttribution = latestSynth.metadata_json.factor_attribution
			}
		}
		const compNeedsSynth = forceSynthesize || needsSynthesis(previousState, engineConfig, {
			score: finalRollup.score,
			factorAttribution: finalRollup.factor_attribution,
			baselineAttribution: baselineAttribution
		})
		const priorRollupTime = lastRollupTimeByComp.get(compQualified) || 0
		const updatedNow = Math.max(Date.now(), priorRollupTime)
		const updatedState = {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: finalRollup.score,
			confidence: finalRollup.confidence,
			score_at_last_synthesis: previousState ? previousState.score_at_last_synthesis : null,
			synthesized_at: previousState ? previousState.synthesized_at : null,
			score_at_last_shift: compState ? compState.last_shift_score : 0.0,
			thesis: previousState ? previousState.thesis : `Composite rolled up score: ${finalRollup.score}`,
			top_drivers: previousState ? previousState.top_drivers : [],
			factor_attribution: finalRollup.factor_attribution,
			last_article_id: null,
			updated_at: updatedNow
		}
		db.topicState.upsert(updatedState)
		stateMap.set(compQualified, {
			...(compState || {}),
			score: finalRollup.score,
			base_score: preserveExistingState ? finalRollup.score : (compState ? compState.base_score : 0.0),
			confidence: finalRollup.confidence,
			coverage_ratio: finalRollup.coverage_ratio,
			factor_attribution: finalRollup.factor_attribution,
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
		shifts: allShifts,
		articleTimelines
	}
}

export async function recomposeTopic(db, topicRef, options = {}) {
	const parsed = parseTopicId(topicRef)
	const qualified = toQualifiedTopicId(parsed)
	const topic = db.topics.get(parsed.id, parsed.owner_id)
	if (!topic) {
		throw new Error(`Topic "${qualified}" not found`)
	}
	const rawDeps = parseDependencies(topic)
	const depEntries = Object.entries(rawDeps)
	if (depEntries.length === 0) {
		throw new Error(`Topic "${qualified}" is not a composite topic (no dependencies configured)`)
	}
	const dag = new DAGResolver()
	dag.checkAcyclic(qualified, rawDeps, db, [qualified])
	const subtreeComposites = dag.getSubtreeComposites(topic, db)
	const rankedComposites = subtreeComposites.map(function(c) {
		return { topic: c, rank: dag.getTopologicalRank(c, db), id: toQualifiedTopicId(c) }
	}).sort(function(a, b) {
		return a.rank - b.rank
	})
	for (const compInfo of rankedComposites) {
		db.topicState.delete(compInfo.topic.id, compInfo.topic.owner_id)
		db.logs.deleteForTopic(compInfo.topic.id, compInfo.topic.owner_id)
	}
	const allLeaves = dag.getSubtreeLeaves(topic, db)
	const byOwner = new Map()
	for (const leaf of allLeaves) {
		if (!byOwner.has(leaf.owner_id)) byOwner.set(leaf.owner_id, [])
		byOwner.get(leaf.owner_id).push(leaf.id)
	}
	const constituentClauses = []
	const queryParams = []
	for (const [ownerId, topicIds] of byOwner.entries()) {
		const placeholders = topicIds.map(function() { return "?" }).join(", ")
		constituentClauses.push(`(l.owner_id = ? AND l.topic_id IN (${placeholders}))`)
		queryParams.push(ownerId, ...topicIds)
	}
	let articles = []
	if (constituentClauses.length > 0) {
		const whereClause = constituentClauses.join(" OR ")
		const articlesQuery = `
			SELECT DISTINCT a.id, a.title, a.published_at, a.ingested_at
			FROM articles a
			JOIN logs l ON a.id = l.article_id AND l.event = 'analyzed'
			WHERE ${whereClause}
			ORDER BY COALESCE(a.published_at, a.ingested_at, 0) ASC, a.id ASC
		`
		articles = db.sqlite.prepare(articlesQuery).all(...queryParams)
	}
	const shiftThreshold = typeof options.shiftThreshold === "number"
		? options.shiftThreshold
		: (options.engineConfig?.composite_shift_threshold ?? options.engineConfig?.shift_threshold ?? 0.02)
	const horizonEnd = articles.length > 0
		? (articles[articles.length - 1].published_at || articles[articles.length - 1].ingested_at || Date.now())
		: Date.now()
	const pipelineRes = await runCompositeWavePipeline({
		db: db,
		rankedComposites: rankedComposites,
		articles: articles,
		preserveExistingState: false,
		shiftThreshold: shiftThreshold,
		emitTerminalShifts: false,
		synthesizer: options.synthesizer || null,
		forceSynthesize: true,
		baselineCutoffMs: horizonEnd - 86400000,
		engineConfig: options.engineConfig || {},
		damping: options.damping,
		damping_enabled: options.damping_enabled
	})
	const rootState = pipelineRes.stateMap.get(qualified)
	const shiftsEmitted = pipelineRes.shifts.filter(function(s) {
		return s.topic_id === parsed.id && s.owner_id === parsed.owner_id
	})
	const timelineMap = pipelineRes.articleTimelines.get(qualified) || new Map()
	const recomposeResult = {
		topic: qualified,
		articles_processed: articles.length,
		shifts_emitted: shiftsEmitted.length,
		final_score: rootState.score,
		final_confidence: rootState.confidence,
		coverage_ratio: rootState.coverage_ratio,
		factor_attribution: rootState.factor_attribution,
		state: db.topicState.get(parsed.id, parsed.owner_id),
		shifts: shiftsEmitted,
		timeline: Object.fromEntries(timelineMap)
	}
	if (options.recomposed) {
		options.recomposed.set(qualified, recomposeResult)
	}
	return recomposeResult
}
