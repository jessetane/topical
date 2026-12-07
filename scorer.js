import { GeminiScorer } from "./scorers/gemini.js"
import { JevScorer } from "./scorers/jev.js"
import { MockScorer } from "./scorers/mock.js"
import { BaseScorer, normalizeEntities } from "./scorers/base.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, isCompositeTopic, resolveEffectiveTopic, computeDynamicHalfLifeMs, applyScoreDelta, applyConfidenceUpdate, applyLeafShift, BURST_LOOKBACK_MS } from "./topic.js"
import { findDuplicateCandidates, isExactContentMatch, MIN_SEMANTIC_DEDUP_DELTA } from "./dedup.js"
import { loadEngineConfig } from "./config.js"

export function createDefaultScorerProvider(engineConfig = null) {
	const cfg = engineConfig || loadEngineConfig()
	const envProvider = process.env.SCORER_PROVIDER
	let providerName = (envProvider || cfg.scorer?.provider || (process.env.TYPESAFE_API_KEY ? "jev" : "jev")).toLowerCase().trim()
	if (process.env.NODE_ENV === "test" && !process.env.LIVE_TESTS && !envProvider && !engineConfig) {
		providerName = "mock"
	}
	if (providerName === "mock") {
		return new MockScorer()
	}
	if (providerName === "gemini") {
		return new GeminiScorer(null, null, { engineConfig: cfg })
	}
	return new JevScorer(null, null, { engineConfig: cfg })
}

export class Scorer {
	constructor(provider = createDefaultScorerProvider(), options = {}) {
		this.provider = provider
		this.dedupEnabled = options !== null && options?.dedup !== false
		this.dedupLookbackMs = typeof options?.lookbackMs === "number" ? options.lookbackMs : null
		this.engineConfig = options?.engineConfig || provider?.engineConfig || loadEngineConfig()
	}

	async init() {
		if (this.provider && typeof this.provider.init === "function") {
			await this.provider.init()
		}
	}

	shutdown() {
		if (this.provider && typeof this.provider.shutdown === "function") {
			this.provider.shutdown()
		}
	}

	async evaluateArticle(db, topicRef, article, options = {}) {
		if (!article || !topicRef) return null
		const results = await this.evaluateArticleAcrossTopics(db, article, [topicRef], options)
		return results.length > 0 ? results[0] : null
	}

	_applyEvaluationResult(db, parsed, qTopic, effectiveTopic, article, analysisResult, options = {}) {
		const commitNow = Date.now()
		const articleTime = article.published_at ? (typeof article.published_at === "number" ? article.published_at : new Date(article.published_at).getTime()) : commitNow
		const validArticleTime = (!isNaN(articleTime) && articleTime > 0) ? Math.min(articleTime, commitNow) : commitNow
		const liveCommitTimeMs = (options.liveScoring && (commitNow - validArticleTime) >= 1000) ? commitNow : null
		const normalizedEntities = analysisResult?.entities ? normalizeEntities(analysisResult.entities) : null
		const normalizedAnalysis = analysisResult
			? (analysisResult.entities !== undefined ? { ...analysisResult, entities: normalizedEntities } : analysisResult)
			: analysisResult
		const articleConfidence = typeof normalizedAnalysis?.confidence === "number" && !isNaN(normalizedAnalysis.confidence) ? normalizedAnalysis.confidence : 0.8
		const hasScoring = isScoredTopic(effectiveTopic, db)
		let state = null
		let baseScore = null
		let newScore = null
		let delta = null
		let effectiveDelta = null
		let burstFactor = 1.0
		let ageFactor = 1.0
		let appliedDelta = null
		let isShift = false
		let commitAnchoredAt = null
		if (hasScoring) {
			const isLeaf = !isCompositeTopic(effectiveTopic)
			const currentState = db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
			const oldScore = currentState ? currentState.score : 0.0
			const oldConf = currentState && typeof currentState.confidence === "number" ? currentState.confidence : 0.0
			const lastUpdated = currentState?.updated_at ? (typeof currentState.updated_at === "number" ? currentState.updated_at : new Date(currentState.updated_at).getTime()) : validArticleTime
			const validLastUpdated = (!isNaN(lastUpdated) && lastUpdated > 0) ? lastUpdated : validArticleTime
			delta = (analysisResult && typeof analysisResult.score_delta === "number") ? analysisResult.score_delta : 0.0
			const eventAnchorMs = currentState ? Math.max(validLastUpdated, validArticleTime) : validArticleTime
			let effectiveUpdatedAt = eventAnchorMs
			let blendedConf = oldConf
			if (isLeaf) {
				const recentBurst = (delta !== 0 && typeof db.logs?.getRecentBurstShifts === "function")
					? db.logs.getRecentBurstShifts(parsed.id, parsed.owner_id, validArticleTime, BURST_LOOKBACK_MS)
					: []
				const step = applyLeafShift({
					oldScore,
					oldConfidence: oldConf,
					lastUpdatedMs: validLastUpdated,
					hasPriorState: Boolean(currentState),
					rawDelta: delta,
					articleConfidence,
					eventTimeMs: validArticleTime,
					commitTimeMs: liveCommitTimeMs,
					resolveHalfLifeMs: function(refTime) {
						return typeof db.topicState.resolveHalfLifeMs === "function"
							? db.topicState.resolveHalfLifeMs(effectiveTopic, refTime)
							: computeDynamicHalfLifeMs(0)
					},
					recentBurstShifts: recentBurst
				})
				baseScore = step.baseScore
				newScore = step.newScore
				effectiveDelta = step.effectiveDelta
				appliedDelta = step.appliedDelta
				burstFactor = step.burstFactor
				ageFactor = step.ageFactor
				effectiveUpdatedAt = step.anchorMs
				isShift = step.isShift
				blendedConf = step.newConfidence
				if (liveCommitTimeMs && step.anchorMs > eventAnchorMs && (step.isShift || baseScore !== oldScore || (delta !== 0 && ageFactor < 1.0))) {
					commitAnchoredAt = step.anchorMs
				}
			} else {
				baseScore = oldScore
				effectiveDelta = delta
				newScore = applyScoreDelta(baseScore, effectiveDelta)
				appliedDelta = Math.round((newScore - baseScore) * 10000) / 10000
				isShift = appliedDelta !== 0
				if (isShift) {
					blendedConf = applyConfidenceUpdate(baseScore, oldConf, effectiveDelta, articleConfidence)
				}
			}
			state = currentState
			if (isShift) {
				const finalThesis = (currentState && currentState.thesis) ? currentState.thesis : ""
				const finalTopDrivers = (currentState && Array.isArray(currentState.top_drivers)) ? currentState.top_drivers : []
				state = {
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					score: newScore,
					confidence: blendedConf,
					score_at_last_synthesis: currentState?.score_at_last_synthesis !== undefined ? currentState.score_at_last_synthesis : null,
					synthesized_at: currentState?.synthesized_at !== undefined ? currentState.synthesized_at : null,
					score_at_last_shift: newScore,
					thesis: finalThesis,
					top_drivers: finalTopDrivers,
					factor_attribution: currentState?.factor_attribution || null,
					last_article_id: article.id,
					updated_at: effectiveUpdatedAt
				}
				db.topicState.upsert(state)
			}
		}
		const appliedBurstFactor = (hasScoring && effectiveDelta !== null && effectiveDelta !== 0 && burstFactor < 1.0) ? burstFactor : undefined
		const appliedAgeFactor = (hasScoring && delta !== null && delta !== 0 && ageFactor < 1.0) ? ageFactor : undefined
		let logId = null
		let committedAt = null
		if (article.id) {
			committedAt = commitNow
			let logMetadata = normalizedAnalysis?.metadata_json ? { ...normalizedAnalysis.metadata_json } : null
			if (appliedBurstFactor !== undefined || appliedAgeFactor !== undefined) {
				logMetadata = { ...(logMetadata || {}), effective_delta: effectiveDelta }
				if (appliedBurstFactor !== undefined) logMetadata.burst_factor = appliedBurstFactor
				if (appliedAgeFactor !== undefined) logMetadata.age_factor = appliedAgeFactor
			}
			if (commitAnchoredAt !== null) {
				logMetadata = { ...(logMetadata || {}), anchor_at: commitAnchoredAt }
			}
			logId = Number(db.logs.insert({
				event: "analyzed",
				article_id: article.id,
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				old_score: hasScoring ? baseScore : null,
				new_score: hasScoring ? newScore : null,
				score_delta: hasScoring ? appliedDelta : null,
				confidence: articleConfidence,
				reason: normalizedAnalysis?.summary || normalizedAnalysis?.reason || "",
				entities: normalizedEntities,
				metadata_json: logMetadata,
				created_at: commitNow
			}))
		}
		return {
			id: logId,
			log_id: logId,
			created_at: committedAt,
			article: article,
			topicId: parsed.id,
			ownerId: parsed.owner_id,
			qualifiedId: qTopic,
			state: state,
			analyzed: hasScoring ? { ...(normalizedAnalysis || {}), old_score: baseScore, new_score: newScore } : normalizedAnalysis,
			applied: hasScoring ? isShift : undefined,
			isShift: isShift,
			score_delta: hasScoring ? appliedDelta : null,
			burst_factor: appliedBurstFactor,
			age_factor: appliedAgeFactor,
			match: true
		}
	}

	async evaluateArticleAcrossTopics(db, article, candidateTopics = [], options = {}) {
		if (!article || !Array.isArray(candidateTopics) || candidateTopics.length === 0) return []
		if (typeof this.provider?.evaluateArticleMultiTopic !== "function" && typeof this.provider?.evaluateAnalysis !== "function" && typeof this.provider?.evaluateAnalysisBatch !== "function") return []
		const results = []
		const topicsContextList = []
		const evalEntries = []
		const entryByTopic = new Map()
		for (const rawCandidate of candidateTopics) {
			if (!rawCandidate) continue
			const parsed = parseTopicId(rawCandidate)
			const qTopic = toQualifiedTopicId(parsed)
			const rawTopic = typeof rawCandidate === "object" && rawCandidate.id ? rawCandidate : db.topics.get(parsed.id, parsed.owner_id)
			const effective = resolveEffectiveTopic(rawTopic || { id: parsed.id, owner_id: parsed.owner_id, name: parsed.id }, db)
			if (!effective || effective.is_template) continue
			if (article.id && typeof db.logs?.has === "function" && (db.logs.has(article.id, parsed.id, parsed.owner_id, "analyzed") || db.logs.has(article.id, parsed.id, parsed.owner_id, "duplicate"))) {
				const currentState = db.topicState.get(parsed.id, parsed.owner_id)
				results.push({
					article: article,
					state: currentState,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qTopic,
					alreadyEvaluated: true
				})
				continue
			}
			const currentState = db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
			const entry = {
				parsed,
				qTopic,
				effective,
				hasScoring: isScoredTopic(effective, db),
				currentState
			}
			evalEntries.push(entry)
			entryByTopic.set(qTopic, entry)
			topicsContextList.push({
				topicRef: qTopic,
				qualifiedTopic: qTopic,
				topic: effective,
				currentState: currentState,
				threshold: effective.match_threshold ?? options.threshold,
				db: db
			})
		}
		if (topicsContextList.length === 0) return results
		const dupByTopic = new Map()
		let filterCalled = false
		const scorerRef = this
		const filterMatchedTopics = async function(matchedTopicIds = [], filterOptions = {}) {
			const exactOnly = Boolean(filterOptions?.exactOnly)
			if (!exactOnly) filterCalled = true
			const suppressed = new Set()
			if (!scorerRef.dedupEnabled || !Array.isArray(matchedTopicIds) || matchedTopicIds.length === 0) return suppressed
			const hasPairVerifier = !exactOnly && typeof scorerRef.provider?.verifyDuplicateCandidates === "function"
			const pendingByTopic = new Map()
			const uniqueByKey = new Map()
			const candidateKey = function(c) {
				return c.id || `${c.title || ""}:${(c.content || "").slice(0, 100)}`
			}
			for (const qTopic of matchedTopicIds) {
				if (dupByTopic.has(qTopic)) {
					suppressed.add(qTopic)
					continue
				}
				const entry = entryByTopic.get(qTopic)
				if (!entry) continue
				const candidates = findDuplicateCandidates(db, entry.parsed, article, {
					lookbackMs: scorerRef.dedupLookbackMs,
					engineConfig: scorerRef.engineConfig,
					exactOnly: exactOnly,
					minAbsDelta: entry.hasScoring ? MIN_SEMANTIC_DEDUP_DELTA : 0
				})
				if (candidates.length === 0) continue
				const exactHit = candidates.find(function(c) { return isExactContentMatch(article, c) })
				if (exactHit) {
					dupByTopic.set(qTopic, exactHit)
					suppressed.add(qTopic)
					continue
				}
				if (!hasPairVerifier) continue
				pendingByTopic.set(qTopic, candidates)
				for (const c of candidates) {
					const key = candidateKey(c)
					if (!uniqueByKey.has(key)) {
						uniqueByKey.set(key, c)
					}
				}
			}
			if (uniqueByKey.size > 0) {
				const verdicts = await scorerRef.provider.verifyDuplicateCandidates(article, Array.from(uniqueByKey.values()))
				const isVerifiedDup = function(c) {
					if (!verdicts) return false
					if (verdicts.has(c)) return Boolean(verdicts.get(c))
					if (c.id && verdicts.has(c.id)) return Boolean(verdicts.get(c.id))
					const canon = uniqueByKey.get(candidateKey(c))
					return canon ? Boolean(verdicts.get(canon)) : false
				}
				for (const [qTopic, cands] of pendingByTopic.entries()) {
					const confirmedArt = cands.find(isVerifiedDup)
					if (confirmedArt) {
						dupByTopic.set(qTopic, confirmedArt)
						suppressed.add(qTopic)
					}
				}
			}
			return suppressed
		}
		let multiMap
		if (typeof this.provider.evaluateArticleMultiTopic === "function") {
			multiMap = await this.provider.evaluateArticleMultiTopic(article, topicsContextList, { filterMatchedTopics })
		} else {
			multiMap = await BaseScorer.prototype.evaluateArticleMultiTopic.call(this.provider, article, topicsContextList)
		}
		if (!filterCalled && this.dedupEnabled) {
			const matchedIds = evalEntries
				.filter(function(e) { return Boolean(multiMap.get(e.qTopic)?.match) })
				.map(function(e) { return e.qTopic })
			if (matchedIds.length > 0) {
				await filterMatchedTopics(matchedIds)
			}
		}
		for (const entry of evalEntries) {
			const { parsed, qTopic, effective, hasScoring, currentState } = entry
			if (dupByTopic.has(qTopic)) {
				const matchedArticle = dupByTopic.get(qTopic)
				const liveState = db.topicState.get(parsed.id, parsed.owner_id)
				const oldScore = hasScoring ? (liveState ? liveState.score : 0.0) : null
				const matchTitle = matchedArticle?.title || "prior article"
				if (article.id) {
					db.logs.insert({
						event: "duplicate",
						article_id: article.id,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						old_score: oldScore,
						new_score: oldScore,
						score_delta: hasScoring ? 0 : null,
						confidence: 1.0,
						reason: `Duplicate coverage of "${matchTitle}"`,
						created_at: Date.now()
					})
				}
				results.push({
					article: article,
					state: liveState,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qTopic,
					duplicate: true
				})
				continue
			}
			const analysisResult = multiMap.get(qTopic)
			if (!analysisResult || analysisResult.match === false) {
				results.push({
					article: article,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qTopic,
					state: currentState,
					analyzed: analysisResult || null,
					isShift: false,
					score_delta: 0,
					match: false
				})
				continue
			}
			results.push(this._applyEvaluationResult(db, parsed, qTopic, effective, article, analysisResult, options))
		}
		return results
	}
}
