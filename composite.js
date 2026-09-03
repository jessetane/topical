import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import { TopicType, Significance } from "./types.js"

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

export function calculateTier1Rollup(topic, constituentThesesMap = new Map(), options = {}) {
	let rawDeps = topic.dependencies_json
	if (typeof rawDeps === "string") {
		try {
			rawDeps = JSON.parse(rawDeps)
		} catch (e) {
			rawDeps = {}
		}
	}
	rawDeps = rawDeps || {}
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
		for (const thesis of constituentThesesMap.values()) {
			if (thesis && thesis.last_article_id) {
				const artId = String(thesis.last_article_id).trim()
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
		const thesis = constituentThesesMap.get(qualified)
		const evaluated = thesis !== undefined && thesis !== null
		const constituentScore = evaluated ? Math.max(-1.0, Math.min(1.0, Number(thesis.score) || 0.0)) : 0.0
		const constituentConfidence = evaluated ? Math.max(0.0, Math.min(1.0, Number(thesis.confidence) || 0.0)) : 0.0
		if (evaluated) {
			evaluatedAbsWeight += Math.abs(weightNum)
		}
		const articleId = (evaluated && thesis && thesis.last_article_id) ? String(thesis.last_article_id).trim() : null
		const touchCount = articleId ? getArticleTouchCount(articleId) : 1
		const dampingFactor = (dampingActive && touchCount > 1) ? Number((1 / touchCount).toFixed(4)) : 1.0
		const baseScore = (evaluated && thesis && typeof thesis.base_score === "number" && !isNaN(thesis.base_score))
			? Math.max(-1.0, Math.min(1.0, thesis.base_score))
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

export function getSubtreeComposites(store, compTopic, visited = new Set()) {
	const qualified = toQualifiedTopicId(compTopic)
	if (visited.has(qualified)) return []
	visited.add(qualified)
	const composites = []
	let rawDeps = compTopic.dependencies_json
	if (typeof rawDeps === "string") {
		try { rawDeps = JSON.parse(rawDeps) } catch (e) { rawDeps = {} }
	}
	rawDeps = rawDeps || {}
	for (const depRef of Object.keys(rawDeps)) {
		const parsed = parseTopicId(depRef)
		const depTopic = store.getTopic(parsed.id, parsed.owner_id)
		if (depTopic && depTopic.type === TopicType.COMPOSITE) {
			composites.push(...getSubtreeComposites(store, depTopic, visited))
		}
	}
	composites.push(compTopic)
	return composites
}

export function getCompositeRank(topic, store, cache = new Map()) {
	const qk = toQualifiedTopicId(topic)
	if (cache.has(qk)) return cache.get(qk)
	let rawDeps = topic.dependencies_json
	if (typeof rawDeps === "string") {
		try { rawDeps = JSON.parse(rawDeps) } catch (e) { rawDeps = {} }
	}
	rawDeps = rawDeps || {}
	let maxChildRank = 0
	for (const depRef of Object.keys(rawDeps)) {
		const parsed = parseTopicId(depRef)
		const depTopic = store.getTopic(parsed.id, parsed.owner_id)
		if (depTopic && depTopic.type === TopicType.COMPOSITE) {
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
	let rawDeps = compTopic.dependencies_json
	if (typeof rawDeps === "string") {
		try {
			rawDeps = JSON.parse(rawDeps)
		} catch (e) {
			rawDeps = {}
		}
	}
	rawDeps = rawDeps || {}
	for (const depRef of Object.keys(rawDeps)) {
		const parsed = parseTopicId(depRef)
		const depQualified = toQualifiedTopicId(parsed)
		if (visited.has(depQualified)) continue
		visited.add(depQualified)
		const depTopic = store.getTopic(parsed.id, parsed.owner_id)
		if (depTopic && depTopic.type === TopicType.COMPOSITE) {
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
	const shiftEvents = []

	// 1. Update leaf states from this article's evaluation logs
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
			thesis_summary: prev?.thesis_summary || ev.reason || null,
			evaluated: true,
			did_move: hasMoved,
			touched_article_id: article.id
		})
	}

	// 2. Cascade rollups in topological order
	for (const compInfo of rankedComposites) {
		const compTopic = compInfo.topic || compInfo
		const parsed = parseTopicId(compTopic)
		const compQualified = toQualifiedTopicId(parsed)

		let rawDeps = compTopic.dependencies_json
		if (typeof rawDeps === "string") {
			try { rawDeps = JSON.parse(rawDeps) } catch (e) { rawDeps = {} }
		}
		rawDeps = rawDeps || {}

		const prevComp = stateMap.get(compQualified)
		const prevScore = prevComp ? prevComp.score : 0.0
		const lastShiftScore = (prevComp && prevComp.last_shift_score !== undefined && prevComp.last_shift_score !== null) ? prevComp.last_shift_score : 0.0

		const constituentThesesMap = new Map()
		let anyConstituentTouched = false

		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = parseTopicId(depRef)
			const depQualified = toQualifiedTopicId(depParsed)
			const depState = stateMap.get(depQualified)

			if (depState && depState.evaluated !== false) {
				constituentThesesMap.set(depQualified, {
					score: depState.score,
					base_score: depState.base_score !== undefined ? depState.base_score : 0.0,
					confidence: depState.confidence,
					last_article_id: depState.last_article_id,
					thesis_summary: depState.thesis_summary
				})
				if (depState.touched_article_id === article.id && depState.did_move) {
					anyConstituentTouched = true
				}
			}
		}

		if (anyConstituentTouched) {
			const rollup = calculateTier1Rollup(compTopic, constituentThesesMap, options)
			const didRollupMove = Math.abs(rollup.score - prevScore) >= 0.0001
			const compLastArtId = didRollupMove ? article.id : (prevComp ? prevComp.last_article_id : null)

			let nextShiftScore = lastShiftScore
			const stepDelta = Math.round((rollup.score - lastShiftScore) * 10000) / 10000

			if (Math.abs(stepDelta) >= shiftThreshold) {
				const shiftEvent = {
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					symbol: parsed.id,
					old_score: lastShiftScore,
					new_score: rollup.score,
					score_delta: stepDelta,
					significance: Math.abs(stepDelta) >= 0.3 ? Significance.MAJOR : Significance.ROLLUP,
					summary: `Composite score moved to ${rollup.score > 0 ? "+" : ""}${rollup.score.toFixed(2)} on "${article.title || article.id}"`,
					trigger_article_ids: [article.id],
					created_at: article.published_at || article.ingested_at || article.created_at || Date.now()
				}
				shiftEvents.push(shiftEvent)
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

	return shiftEvents
}

export async function recomposeTopic(store, topicRef, options = {}) {
	const parsed = parseTopicId(topicRef)
	const qualified = toQualifiedTopicId(parsed)
	const topic = store.getTopic(parsed.id, parsed.owner_id)
	if (!topic) {
		throw new Error(`Topic "${qualified}" not found`)
	}
	if (topic.type !== TopicType.COMPOSITE) {
		throw new Error(`Topic "${qualified}" is not a composite topic (type: ${topic.type})`)
	}
	let rawDeps = topic.dependencies_json
	if (typeof rawDeps === "string") {
		try {
			rawDeps = JSON.parse(rawDeps)
		} catch (e) {
			rawDeps = {}
		}
	}
	rawDeps = rawDeps || {}
	const depEntries = Object.entries(rawDeps)
	if (depEntries.length === 0) {
		throw new Error(`Composite "${qualified}" has no dependencies configured`)
	}

	function detectCycles(currTopic, path = new Set()) {
		const qk = toQualifiedTopicId(currTopic)
		if (path.has(qk)) {
			throw new Error(`Cyclic composite dependency detected at ${qk}`)
		}
		path.add(qk)
		let rDeps = currTopic.dependencies_json
		if (typeof rDeps === "string") {
			try { rDeps = JSON.parse(rDeps) } catch (e) { rDeps = {} }
		}
		rDeps = rDeps || {}
		for (const depRef of Object.keys(rDeps)) {
			const depP = parseTopicId(depRef)
			const depT = store.getTopic(depP.id, depP.owner_id)
			if (depT && depT.type === TopicType.COMPOSITE) {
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
		constituentClauses.push(`(e.owner_id = ? AND e.topic_id IN (${placeholders}))`)
		queryParams.push(ownerId, ...topicIds)
	}

	let articles = []
	let evalsStmt = null
	if (constituentClauses.length > 0) {
		const whereClause = constituentClauses.join(" OR ")
		const articlesQuery = `
			SELECT DISTINCT a.id, a.title, a.published_at, a.ingested_at
			FROM articles a
			JOIN evaluation_logs e ON a.id = e.article_id
			WHERE ${whereClause}
			ORDER BY COALESCE(a.published_at, a.ingested_at, 0) ASC, a.id ASC
		`
		articles = store.db.prepare(articlesQuery).all(...queryParams)
		const evalsQuery = `
			SELECT e.topic_id, e.owner_id, e.old_score, e.new_score, e.score_delta, e.significance, e.reason, e.created_at
			FROM evaluation_logs e
			WHERE e.article_id = ?
			ORDER BY e.created_at ASC, e.id ASC
		`
		evalsStmt = store.db.prepare(evalsQuery)
	}

	const playbackState = new Map()
	for (const leaf of allLeaves) {
		const leafQk = toQualifiedTopicId(leaf)
		const existingThesis = store.getThesis(leaf.id, leaf.owner_id)
		playbackState.set(leafQk, {
			topic_id: leaf.id,
			owner_id: leaf.owner_id,
			score: 0.0,
			confidence: existingThesis?.confidence !== undefined && existingThesis?.confidence !== null ? existingThesis.confidence : 0.8,
			last_article_id: null,
			thesis_summary: existingThesis?.thesis_summary || null,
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
			s.id = store.insertShiftEvent(s)
			if (s.topic_id === parsed.id && s.owner_id === parsed.owner_id) {
				shiftsEmitted.push(s)
			}
		}
	}

	for (const compInfo of rankedComposites) {
		const compTopic = compInfo.topic
		let cDeps = compTopic.dependencies_json
		if (typeof cDeps === "string") {
			try { cDeps = JSON.parse(cDeps) } catch (e) { cDeps = {} }
		}
		cDeps = cDeps || {}
		const cThesesMap = new Map()
		for (const depRef of Object.keys(cDeps)) {
			const depParsed = parseTopicId(depRef)
			const depQk = toQualifiedTopicId(depParsed)
			const depState = playbackState.get(depQk)
			if (depState && depState.evaluated !== false) {
				cThesesMap.set(depQk, {
					score: depState.score,
					base_score: depState.base_score !== undefined ? depState.base_score : 0.0,
					confidence: depState.confidence,
					last_article_id: depState.last_article_id,
					thesis_summary: depState.thesis_summary
				})
			}
		}
		const finalRollup = calculateTier1Rollup(compTopic, cThesesMap, options)
		const compState = playbackState.get(compInfo.id)
		const lastShiftScore = compState ? compState.last_shift_score : 0.0

		const finalThesis = {
			topic_id: compTopic.id,
			owner_id: compTopic.owner_id,
			score: finalRollup.score,
			confidence: finalRollup.confidence,
			score_at_last_synthesis: null,
			score_at_last_shift: lastShiftScore,
			thesis_summary: `Composite rolled up score: ${finalRollup.score}`,
			top_drivers: [],
			factor_attribution: finalRollup.factor_attribution,
			last_article_id: null,
			updated_at: Date.now()
		}
		store.upsertThesis(finalThesis)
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
			const compFinalThesis = store.getThesis(cParsed.id, cParsed.owner_id)
			if (!compFinalThesis) continue

			try {
				let cDeps = compTopic.dependencies_json
				if (typeof cDeps === "string") {
					try { cDeps = JSON.parse(cDeps) } catch (e) { cDeps = {} }
				}
				cDeps = cDeps || {}
				const baselineScoresMap = new Map()
				for (const depRef of Object.keys(cDeps)) {
					const depParsed = parseTopicId(depRef)
					const baseScore = store.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
					if (baseScore !== null) {
						baselineScoresMap.set(toQualifiedTopicId(depParsed, compTopic.owner_id), baseScore)
					}
				}
				const synthRes = await synthFn.call(options.synthesizer, compTopic, compFinalThesis, baselineScoresMap)
				if (synthRes && !synthRes.failed) {
					compFinalThesis.thesis_summary = synthRes.thesis_summary
					compFinalThesis.top_drivers = synthRes.top_drivers
					compFinalThesis.score_at_last_synthesis = compFinalThesis.score
					store.upsertThesis(compFinalThesis)
				}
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
		thesis: store.getThesis(parsed.id, parsed.owner_id),
		shifts: shiftsEmitted,
		timeline: Object.fromEntries(timelineMap)
	}

	if (options.recomposed) {
		options.recomposed.set(qualified, recomposeResult)
	}
	return recomposeResult
}
