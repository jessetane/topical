import { parseTopicId, toQualifiedTopicId, parseDependencies, isCompositeTopic } from "./topic.js"
import { resolveTopicRef } from "./resolver.js"

export { parseDependencies, isCompositeTopic }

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
		} else if (stateSource && typeof stateSource.getTopicState === "function") {
			const depState = stateSource.getTopicState(depParsed.id, depParsed.owner_id)
			constituentStateMap.set(depQualified, depState)
			constituentStateMap.set(depRef, depState)
		}
	}
	return constituentStateMap
}

export function computeCompositeBaselineScores(store, compTopic, cutoffMs) {
	const rawDeps = parseDependencies(compTopic)
	const baselineScoresMap = new Map()
	const ownerCtx = { id: compTopic.owner_id }
	for (const depRef of Object.keys(rawDeps)) {
		const depParsed = (store?.db ? resolveTopicRef(depRef, ownerCtx, store.db) : null) || parseTopicId(depRef)
		const baseScore = store.getBaselineScore(depParsed.id, depParsed.owner_id, cutoffMs)
		if (baseScore !== null) {
			baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
			baselineScoresMap.set(toQualifiedTopicId(depParsed, compTopic.owner_id), baseScore)
			baselineScoresMap.set(depRef, baseScore)
		}
	}
	return baselineScoresMap
}

export async function synthesizeAndPersistComposite(store, synthesizer, compTopic, compState, baselineCutoffMs, reason = "Composite wave narrative synthesis") {
	if (!synthesizer || !compState) return null
	const synthFn = synthesizer.synthesizeComposite || synthesizer.synthesizeCompositeTopic
	if (typeof synthFn !== "function") return null
	const baselineScoresMap = computeCompositeBaselineScores(store, compTopic, baselineCutoffMs)
	const synthResult = await synthFn.call(synthesizer, compTopic, compState, baselineScoresMap)
	if (synthResult && !synthResult.failed) {
		compState.thesis = synthResult.thesis
		compState.top_drivers = synthResult.top_drivers
		compState.score_at_last_synthesis = compState.score
		compState.updated_at = Date.now()
		store.upsertTopicState(compState)
		store.insertLog({
			event: "synthesis",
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
			created_at: compState.updated_at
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
		const state = constituentStateMap.get(qualified)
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

export function getSubtreeComposites(store, compTopic, visited = new Set()) {
	const qualified = toQualifiedTopicId(compTopic)
	if (visited.has(qualified)) return []
	visited.add(qualified)
	const composites = []
	const rawDeps = parseDependencies(compTopic)
	for (const depRef of Object.keys(rawDeps)) {
		const parsed = parseTopicId(depRef)
		const depTopic = store.getTopic(parsed.id, parsed.owner_id)
		if (depTopic && isCompositeTopic(depTopic)) {
			composites.push(...getSubtreeComposites(store, depTopic, visited))
		}
	}
	composites.push(compTopic)
	return composites
}

export function getCompositeRank(topic, store, cache = new Map()) {
	const qk = toQualifiedTopicId(topic)
	if (cache.has(qk)) return cache.get(qk)
	const rawDeps = parseDependencies(topic)
	let maxChildRank = 0
	for (const depRef of Object.keys(rawDeps)) {
		const parsed = parseTopicId(depRef)
		const depTopic = store.getTopic(parsed.id, parsed.owner_id)
		if (depTopic && isCompositeTopic(depTopic)) {
			const r = getCompositeRank(depTopic, store, cache)
			if (r > maxChildRank) maxChildRank = r
		}
	}
	const rank = 1 + maxChildRank
	cache.set(qk, rank)
	return rank
}

export function getSubtreeLeaves(store, compTopic, visited = new Set()) {
	const leaves = []
	const rawDeps = parseDependencies(compTopic)
	for (const depRef of Object.keys(rawDeps)) {
		const parsed = parseTopicId(depRef)
		const depQualified = toQualifiedTopicId(parsed)
		if (visited.has(depQualified)) continue
		visited.add(depQualified)
		const depTopic = store.getTopic(parsed.id, parsed.owner_id)
		if (depTopic && isCompositeTopic(depTopic)) {
			leaves.push(...getSubtreeLeaves(store, depTopic, visited))
		} else {
			leaves.push(parsed)
		}
	}
	return leaves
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
		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(depParsed)
			const depState = stateMap.get(depQualified)
			if (depState && depState.evaluated !== false) {
				constituentStateMap.set(depQualified, {
					score: depState.score,
					base_score: depState.base_score !== undefined ? depState.base_score : 0.0,
					confidence: depState.confidence,
					last_article_id: depState.last_article_id,
					thesis: depState.thesis
				})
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

export async function recomposeTopic(store, topicRef, options = {}) {
	const parsed = parseTopicId(topicRef)
	const qualified = toQualifiedTopicId(parsed)
	const topic = store.getTopic(parsed.id, parsed.owner_id)
	if (!topic) {
		throw new Error(`Topic "${qualified}" not found`)
	}
	const rawDeps = parseDependencies(topic)
	const depEntries = Object.entries(rawDeps)
	if (depEntries.length === 0) {
		throw new Error(`Topic "${qualified}" is not a composite topic (no dependencies configured)`)
	}
	function detectCycles(currTopic, path = new Set()) {
		const qk = toQualifiedTopicId(currTopic)
		if (path.has(qk)) {
			throw new Error(`Cyclic composite dependency detected at ${qk}`)
		}
		path.add(qk)
		const rDeps = parseDependencies(currTopic)
		for (const depRef of Object.keys(rDeps)) {
			const depP = parseTopicId(depRef)
			const depT = store.getTopic(depP.id, depP.owner_id)
			if (depT && isCompositeTopic(depT)) {
				detectCycles(depT, new Set(path))
			}
		}
	}
	detectCycles(topic)
	const subtreeComposites = getSubtreeComposites(store, topic)
	const rankedComposites = subtreeComposites.map(function(c) {
		return { topic: c, rank: getCompositeRank(c, store), id: toQualifiedTopicId(c) }
	}).sort(function(a, b) {
		return a.rank - b.rank
	})
	for (const compInfo of rankedComposites) {
		store.resetCompositeRollup(compInfo.topic.id, compInfo.topic.owner_id)
	}
	const allLeaves = getSubtreeLeaves(store, topic)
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
	let evalsStmt = null
	if (constituentClauses.length > 0) {
		const whereClause = constituentClauses.join(" OR ")
		const articlesQuery = `
			SELECT DISTINCT a.id, a.title, a.published_at, a.ingested_at
			FROM articles a
			JOIN logs l ON a.id = l.article_id AND l.event = 'analysis'
			WHERE ${whereClause}
			ORDER BY COALESCE(a.published_at, a.ingested_at, 0) ASC, a.id ASC
		`
		articles = store.db.prepare(articlesQuery).all(...queryParams)
		const evalsQuery = `
			SELECT l.topic_id, l.owner_id, l.old_score, l.new_score, l.score_delta, l.reason, l.created_at
			FROM logs l
			WHERE l.article_id = ? AND l.event = 'analysis'
			ORDER BY l.created_at ASC, l.id ASC
		`
		evalsStmt = store.db.prepare(evalsQuery)
	}
	const playbackState = new Map()
	for (const leaf of allLeaves) {
		const leafQk = toQualifiedTopicId(leaf)
		const existingState = store.getTopicState(leaf.id, leaf.owner_id)
		playbackState.set(leafQk, {
			topic_id: leaf.id,
			owner_id: leaf.owner_id,
			score: 0.0,
			confidence: existingState?.confidence !== undefined && existingState?.confidence !== null ? existingState.confidence : 0.8,
			last_article_id: null,
			thesis: existingState?.thesis || null,
			evaluated: false
		})
	}
	for (const compInfo of rankedComposites) {
		playbackState.set(compInfo.id, {
			topic_id: compInfo.topic.id,
			owner_id: compInfo.topic.owner_id,
			score: 0.0,
			confidence: 0.0,
			last_article_id: null,
			last_shift_score: 0.0,
			evaluated: false
		})
	}
	const shiftThreshold = typeof options.shiftThreshold === "number"
		? options.shiftThreshold
		: (options.engineConfig?.composite_shift_threshold ?? options.engineConfig?.shift_threshold ?? 0.02)
	const shiftsEmitted = []
	const articleTimelines = new Map()
	for (const article of articles) {
		const evals = evalsStmt ? evalsStmt.all(article.id) : []
		const shifts = applyArticleToHierarchy(playbackState, article, evals, rankedComposites, {
			...options,
			shiftThreshold: shiftThreshold,
			articleTimelines: articleTimelines
		})
		for (const s of shifts) {
			store.insertLog({
				event: "analysis",
				article_id: null,
				topic_id: s.topic_id,
				owner_id: s.owner_id,
				old_score: s.old_score,
				new_score: s.new_score,
				score_delta: s.score_delta,
				reason: s.reason || s.summary || "Composite DAG rollup",
				entities: null,
				created_at: s.created_at || Date.now()
			})
			if (s.topic_id === parsed.id && s.owner_id === parsed.owner_id) {
				shiftsEmitted.push(s)
			}
		}
	}
	for (const compInfo of rankedComposites) {
		const compTopic = compInfo.topic
		const cStateMap = buildConstituentStateMap(compTopic, playbackState, store.db)
		const finalRollup = calculateTier1Rollup(compTopic, cStateMap, options)
		const compState = playbackState.get(compInfo.id)
		const lastShiftScore = compState ? compState.last_shift_score : 0.0
		const finalState = {
			topic_id: compTopic.id,
			owner_id: compTopic.owner_id,
			score: finalRollup.score,
			confidence: finalRollup.confidence,
			score_at_last_synthesis: null,
			score_at_last_shift: lastShiftScore,
			thesis: `Composite rolled up score: ${finalRollup.score}`,
			top_drivers: [],
			factor_attribution: finalRollup.factor_attribution,
			last_article_id: null,
			updated_at: Date.now()
		}
		store.upsertTopicState(finalState)
		playbackState.set(compInfo.id, {
			...(compState || {}),
			score: finalRollup.score,
			confidence: finalRollup.confidence,
			coverage_ratio: finalRollup.coverage_ratio,
			factor_attribution: finalRollup.factor_attribution
		})
	}
	const rootState = playbackState.get(qualified)
	const synthFn = options.synthesizer && (options.synthesizer.synthesizeComposite || options.synthesizer.synthesizeCompositeTopic)
	if (typeof synthFn === "function") {
		const horizonEnd = articles.length > 0
			? (articles[articles.length - 1].published_at || articles[articles.length - 1].ingested_at || Date.now())
			: Date.now()
		const baselineCutoff = horizonEnd - 86400000
		for (const compInfo of rankedComposites) {
			const compTopic = compInfo.topic
			const cParsed = parseTopicId(compTopic)
			const cQualified = toQualifiedTopicId(cParsed)
			const compFinalState = store.getTopicState(cParsed.id, cParsed.owner_id)
			if (!compFinalState) continue
			try {
				await synthesizeAndPersistComposite(store, options.synthesizer, compTopic, compFinalState, baselineCutoff, "Composite wave narrative synthesis")
			} catch (err) {
				console.error(`[Recompose] Wave synthesis error for ${cQualified}:`, err.message)
			}
		}
	}
	const timelineMap = articleTimelines.get(qualified) || new Map()
	const recomposeResult = {
		topic: qualified,
		articles_processed: articles.length,
		shifts_emitted: shiftsEmitted.length,
		final_score: rootState.score,
		final_confidence: rootState.confidence,
		coverage_ratio: rootState.coverage_ratio,
		factor_attribution: rootState.factor_attribution,
		state: store.getTopicState(parsed.id, parsed.owner_id),
		thesis: store.getTopicState(parsed.id, parsed.owner_id),
		shifts: shiftsEmitted,
		timeline: Object.fromEntries(timelineMap)
	}
	if (options.recomposed) {
		options.recomposed.set(qualified, recomposeResult)
	}
	return recomposeResult
}
