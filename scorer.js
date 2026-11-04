import { GeminiScorer } from "./scorers/gemini.js"
import { JevScorer } from "./scorers/jev.js"
import { MockScorer } from "./scorers/mock.js"
import { BaseScorer } from "./scorers/base.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, isCompositeTopic, resolveEffectiveTopic, computeDynamicHalfLifeMs, decayScore, applyScoreDelta } from "./topic.js"
import { SemanticDeduplicator } from "./dedup.js"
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
	constructor(provider = createDefaultScorerProvider(), deduplicator = new SemanticDeduplicator()) {
		this.provider = provider
		this.deduplicator = deduplicator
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

	async evaluateArticle(db, topicRef, article, inMemoryArticles = []) {
		if (!article || !topicRef) return null
		const qTopic = toQualifiedTopicId(parseTopicId(topicRef))
		const inMemoryByTopic = new Map([[qTopic, inMemoryArticles]])
		const results = await this.evaluateArticleAcrossTopics(db, article, [topicRef], inMemoryByTopic)
		return results.length > 0 ? results[0] : null
	}

	_applyEvaluationResult(db, parsed, qTopic, effectiveTopic, article, analysisResult, inMemoryList) {
		const articleTime = article.published_at ? (typeof article.published_at === "number" ? article.published_at : new Date(article.published_at).getTime()) : Date.now()
		const validArticleTime = (!isNaN(articleTime) && articleTime > 0) ? articleTime : Date.now()
		const hasScoring = isScoredTopic(effectiveTopic, db)
		if (!hasScoring) {
			if (article.id) {
				db.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					old_score: null,
					new_score: null,
					score_delta: null,
					confidence: analysisResult?.confidence !== undefined ? analysisResult.confidence : 0.8,
					reason: analysisResult?.summary || analysisResult?.reason || "",
					entities: analysisResult?.entities ? analysisResult.entities : null,
					created_at: validArticleTime
				})
			}
			if (Array.isArray(inMemoryList)) {
				inMemoryList.push(article)
			}
			return {
				article: article,
				topicId: parsed.id,
				ownerId: parsed.owner_id,
				qualifiedId: qTopic,
				state: null,
				analyzed: analysisResult,
				isShift: false,
				score_delta: null,
				match: true
			}
		}
		const isLeaf = !isCompositeTopic(effectiveTopic)
		const currentState = db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
		const oldScore = currentState ? currentState.score : 0.0
		const lastUpdated = currentState?.updated_at ? (typeof currentState.updated_at === "number" ? currentState.updated_at : new Date(currentState.updated_at).getTime()) : validArticleTime
		const validLastUpdated = (!isNaN(lastUpdated) && lastUpdated > 0) ? lastUpdated : validArticleTime
		let baseScore = oldScore
		if (isLeaf && oldScore !== 0) {
			const elapsedMs = Math.max(0, validArticleTime - validLastUpdated)
			if (elapsedMs > 0) {
				const halfLifeMs = typeof db.topicState.resolveHalfLifeMs === "function"
					? db.topicState.resolveHalfLifeMs(effectiveTopic, validArticleTime)
					: computeDynamicHalfLifeMs(0)
				baseScore = decayScore(oldScore, elapsedMs, halfLifeMs)
			}
		}
		const delta = (analysisResult && typeof analysisResult.score_delta === "number") ? analysisResult.score_delta : 0.0
		const newScore = applyScoreDelta(baseScore, delta)
		const appliedDelta = Math.round((newScore - baseScore) * 10000) / 10000
		if (appliedDelta === 0) {
			return {
				article: article,
				topicId: parsed.id,
				ownerId: parsed.owner_id,
				qualifiedId: qTopic,
				state: currentState,
				analyzed: null,
				applied: false,
				isShift: false,
				score_delta: 0,
				match: true
			}
		}
		const finalThesis = (currentState && currentState.thesis) ? currentState.thesis : ""
		const finalTopDrivers = (currentState && Array.isArray(currentState.top_drivers)) ? currentState.top_drivers : []
		const updatedState = {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: newScore,
			confidence: analysisResult?.confidence !== undefined ? analysisResult.confidence : (currentState ? currentState.confidence : 0.0),
			score_at_last_synthesis: currentState?.score_at_last_synthesis !== undefined ? currentState.score_at_last_synthesis : null,
			synthesized_at: currentState?.synthesized_at !== undefined ? currentState.synthesized_at : null,
			score_at_last_shift: newScore,
			thesis: finalThesis,
			top_drivers: finalTopDrivers,
			factor_attribution: currentState?.factor_attribution || null,
			last_article_id: article.id,
			updated_at: validArticleTime
		}
		db.topicState.upsert(updatedState)
		if (article.id) {
			db.logs.insert({
				event: "analyzed",
				article_id: article.id,
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				old_score: baseScore,
				new_score: newScore,
				score_delta: delta,
				confidence: analysisResult?.confidence !== undefined ? analysisResult.confidence : 0.8,
				reason: analysisResult?.summary || analysisResult?.reason || "",
				entities: analysisResult?.entities ? analysisResult.entities : null,
				created_at: validArticleTime
			})
		}
		if (Array.isArray(inMemoryList)) {
			inMemoryList.push(article)
		}
		return {
			article: article,
			topicId: parsed.id,
			ownerId: parsed.owner_id,
			qualifiedId: qTopic,
			state: updatedState,
			analyzed: { ...(analysisResult || {}), old_score: baseScore, new_score: newScore },
			applied: true,
			isShift: true,
			score_delta: appliedDelta,
			match: true
		}
	}

	async evaluateArticleAcrossTopics(db, article, candidateTopics = [], inMemoryByTopic = new Map()) {
		if (!article || !Array.isArray(candidateTopics) || candidateTopics.length === 0) return []
		if (typeof this.provider?.evaluateArticleMultiTopic !== "function" && typeof this.provider?.evaluateAnalysis !== "function" && typeof this.provider?.evaluateAnalysisBatch !== "function") return []
		const results = []
		const topicsContextList = []
		const evalEntries = []
		for (const rawCandidate of candidateTopics) {
			if (!rawCandidate) continue
			const parsed = parseTopicId(rawCandidate)
			const qTopic = toQualifiedTopicId(parsed)
			const rawTopic = typeof rawCandidate === "object" && rawCandidate.id ? rawCandidate : db.topics.get(parsed.id, parsed.owner_id)
			const effective = resolveEffectiveTopic(rawTopic || { id: parsed.id, owner_id: parsed.owner_id, name: parsed.id }, db)
			if (!effective || effective.is_template) continue
			const hasScoring = isScoredTopic(effective, db)
			const topicInMemory = inMemoryByTopic.get(qTopic) || []
			if (!inMemoryByTopic.has(qTopic)) inMemoryByTopic.set(qTopic, topicInMemory)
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
			if (this.deduplicator) {
				const dupCheck = await this.deduplicator.checkDuplicate(db, qTopic, article, effective, topicInMemory)
				if (dupCheck && dupCheck.isDuplicate) {
					const currentState = db.topicState.get(parsed.id, parsed.owner_id)
					const oldScore = hasScoring ? (currentState ? currentState.score : 0.0) : null
					const matchTitle = (dupCheck.matchedArticle && dupCheck.matchedArticle.title) ? dupCheck.matchedArticle.title : "prior article"
					const reason = `Duplicate coverage of "${matchTitle}" (similarity: ${dupCheck.similarity.toFixed(2)})`
					const articleTime = article.published_at ? (typeof article.published_at === "number" ? article.published_at : new Date(article.published_at).getTime()) : Date.now()
					const validArticleTime = (!isNaN(articleTime) && articleTime > 0) ? articleTime : Date.now()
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
							reason: reason,
							created_at: validArticleTime
						})
					}
					results.push({
						article: article,
						state: currentState,
						topicId: parsed.id,
						ownerId: parsed.owner_id,
						qualifiedId: qTopic,
						duplicate: true
					})
					continue
				}
			}
			const currentState = db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
			const entry = {
				parsed,
				qTopic,
				effective,
				currentState,
				topicInMemory
			}
			evalEntries.push(entry)
			topicsContextList.push({
				topicRef: qTopic,
				qualifiedTopic: qTopic,
				topic: effective,
				currentState: currentState,
				db: db
			})
		}
		if (topicsContextList.length === 0) return results
		let multiMap
		if (typeof this.provider.evaluateArticleMultiTopic === "function") {
			multiMap = await this.provider.evaluateArticleMultiTopic(article, topicsContextList)
		} else {
			multiMap = await BaseScorer.prototype.evaluateArticleMultiTopic.call(this.provider, article, topicsContextList)
		}
		for (const entry of evalEntries) {
			const { parsed, qTopic, effective, currentState, topicInMemory } = entry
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
			results.push(this._applyEvaluationResult(db, parsed, qTopic, effective, article, analysisResult, topicInMemory))
		}
		return results
	}
}
