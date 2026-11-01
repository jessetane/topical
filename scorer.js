import { GeminiScorer } from "./scorers/gemini.js"
import { JevScorer } from "./scorers/jev.js"
import { MockScorer } from "./scorers/mock.js"
import { BaseScorer } from "./scorers/base.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, isCompositeTopic, computeDynamicHalfLifeMs, decayScore, applyScoreDelta } from "./topic.js"
import { SemanticDeduplicator } from "./dedup.js"
import { loadEngineConfig } from "./config.js"
import { resolveEffectiveTopic } from "./resolver.js"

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

	async processArticle(store, topicRef, article, inMemoryArticles = []) {
		if (!article || !topicRef) return null
		const batch = await this.processArticlesBatch(store, topicRef, [article], inMemoryArticles)
		return (batch && batch.length > 0) ? batch[0] : null
	}

	_applyEvaluationResult(store, parsed, qTopic, effectiveTopic, article, analysisResult, inMemoryList) {
		const hasScoring = isScoredTopic(effectiveTopic)
		const isLeaf = !isCompositeTopic(effectiveTopic)
		const currentState = store.getTopicState(parsed.id, parsed.owner_id, { raw: true })
		const oldScore = hasScoring && currentState ? currentState.score : 0.0
		const articleTime = article.published_at ? (typeof article.published_at === "number" ? article.published_at : new Date(article.published_at).getTime()) : Date.now()
		const validArticleTime = (!isNaN(articleTime) && articleTime > 0) ? articleTime : Date.now()
		const lastUpdated = currentState?.updated_at ? (typeof currentState.updated_at === "number" ? currentState.updated_at : new Date(currentState.updated_at).getTime()) : validArticleTime
		const validLastUpdated = (!isNaN(lastUpdated) && lastUpdated > 0) ? lastUpdated : validArticleTime
		let baseScore = oldScore
		if (hasScoring && isLeaf && oldScore !== 0) {
			const elapsedMs = Math.max(0, validArticleTime - validLastUpdated)
			if (elapsedMs > 0) {
				const halfLifeMs = typeof store.resolveTopicHalfLifeMs === "function"
					? store.resolveTopicHalfLifeMs(effectiveTopic, validArticleTime)
					: computeDynamicHalfLifeMs(0)
				baseScore = decayScore(oldScore, elapsedMs, halfLifeMs)
			}
		}
		const delta = (hasScoring && analysisResult && typeof analysisResult.score_delta === "number") ? analysisResult.score_delta : 0.0
		const newScore = hasScoring ? applyScoreDelta(baseScore, delta) : 0.0
		const appliedDelta = hasScoring ? Math.round((newScore - baseScore) * 10000) / 10000 : 0.0
		const finalThesis = (currentState && currentState.thesis) ? currentState.thesis : ""
		const finalTopDrivers = (currentState && Array.isArray(currentState.top_drivers)) ? currentState.top_drivers : []
		const updatedState = {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: newScore,
			confidence: analysisResult?.confidence !== undefined ? analysisResult.confidence : (currentState ? currentState.confidence : 0.0),
			score_at_last_synthesis: currentState?.score_at_last_synthesis !== undefined ? currentState.score_at_last_synthesis : null,
			score_at_last_shift: appliedDelta !== 0 ? newScore : (currentState?.score_at_last_shift !== undefined ? currentState.score_at_last_shift : (currentState?.score ?? 0.0)),
			thesis: finalThesis,
			top_drivers: finalTopDrivers,
			factor_attribution: currentState?.factor_attribution || null,
			last_article_id: appliedDelta !== 0 ? article.id : (currentState ? currentState.last_article_id : article.id),
			updated_at: validArticleTime
		}
		store.upsertTopicState(updatedState)
		if (article.id) {
			store.insertLog({
				event: "analysis",
				article_id: article.id,
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				matched: 1,
				old_score: baseScore,
				new_score: newScore,
				score_delta: delta,
				confidence: analysisResult?.confidence !== undefined ? analysisResult.confidence : 0.8,
				reason: analysisResult?.summary || analysisResult?.reason || "",
				entities: analysisResult?.entities ? analysisResult.entities : null,
				created_at: Date.now()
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
			thesis: updatedState,
			state: updatedState,
			analyzed: { ...(analysisResult || {}), old_score: baseScore, new_score: newScore },
			isShift: appliedDelta !== 0,
			score_delta: appliedDelta,
			match: true
		}
	}

	async processArticlesBatch(store, topicRef, articles, inMemoryArticles = []) {
		if (!articles || articles.length === 0 || !topicRef) return []
		const parsed = parseTopicId(topicRef)
		const qualifiedId = toQualifiedTopicId(parsed)
		const rawTopic = store.getTopic(parsed.id, parsed.owner_id)
		const topic = resolveEffectiveTopic(rawTopic, store)
		const results = []
		const candidateArticles = []
		for (const article of articles) {
			if (!article) continue
			if (article.id && typeof store.hasLog === "function" && store.hasLog(article.id, parsed.id, parsed.owner_id, "analysis")) {
				console.log(`[Scorer] Skipping already-evaluated article "${article.title || article.id}" for ${topicRef} [0 LLM tokens]`)
				const currentState = store.getTopicState(parsed.id, parsed.owner_id)
				results.push({
					article: article,
					thesis: currentState,
					state: currentState,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qualifiedId,
					alreadyEvaluated: true
				})
				continue
			}
			if (this.deduplicator) {
				const dupCheck = await this.deduplicator.checkDuplicate(store, topicRef, article, null, inMemoryArticles)
				if (dupCheck && dupCheck.isDuplicate) {
					const currentState = store.getTopicState(parsed.id, parsed.owner_id)
					const oldScore = currentState ? currentState.score : 0.0
					const matchTitle = (dupCheck.matchedArticle && dupCheck.matchedArticle.title) ? dupCheck.matchedArticle.title : "prior article"
					const reason = `Duplicate coverage of "${matchTitle}" (similarity: ${dupCheck.similarity.toFixed(2)})`
					console.log(`[Scorer] Semantic near-duplicate suppressed for ${topicRef}: "${article.title || article.id}" ~ "${matchTitle}" (sim: ${dupCheck.similarity.toFixed(2)}) [0 LLM tokens]`)
					if (article.id) {
						store.insertLog({
							event: "analysis",
							article_id: article.id,
							topic_id: parsed.id,
							owner_id: parsed.owner_id,
							matched: 1,
							old_score: oldScore,
							new_score: oldScore,
							score_delta: 0,
							confidence: 1.0,
							reason: reason,
							created_at: Date.now()
						})
					}
					results.push({
						article: article,
						thesis: currentState,
						state: currentState,
						topicId: parsed.id,
						ownerId: parsed.owner_id,
						qualifiedId: qualifiedId,
						duplicate: true
					})
					continue
				}
			}
			candidateArticles.push(article)
		}
		if (candidateArticles.length === 0) return results
		const analysisConfig = topic?.analysis || {}
		let analysisResults = []
		if (typeof this.provider.evaluateAnalysisBatch === "function") {
			const currentState = store.getTopicState(parsed.id, parsed.owner_id, { raw: true })
			analysisResults = await this.provider.evaluateAnalysisBatch(topicRef, currentState, candidateArticles, analysisConfig, {
				topic: topic,
				metadata: { symbol: topic.id, name: topic.name },
				db: store
			})
		} else if (typeof this.provider.evaluateAnalysis === "function") {
			for (const art of candidateArticles) {
				const currentState = store.getTopicState(parsed.id, parsed.owner_id, { raw: true })
				const res = await this.provider.evaluateAnalysis(topicRef, currentState, art, analysisConfig, {
					topic: topic,
					metadata: { symbol: topic.id, name: topic.name },
					db: store
				})
				analysisResults.push(res)
			}
		}
		const hasScoring = isScoredTopic(topic)
		for (let i = 0; i < candidateArticles.length; i++) {
			const article = candidateArticles[i]
			const analysisResult = (analysisResults && analysisResults.length > i) ? analysisResults[i] : null
			if (analysisResult && analysisResult.match === false) {
				const currentState = store.getTopicState(parsed.id, parsed.owner_id, { raw: true })
				const oldScore = hasScoring && currentState ? currentState.score : 0.0
				if (article.id) {
					store.insertLog({
						event: "analysis",
						article_id: article.id,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						matched: 0,
						old_score: oldScore,
						new_score: oldScore,
						score_delta: 0,
						confidence: analysisResult.confidence || 0.0,
						reason: analysisResult.reason || "Matching criteria not met",
						entities: null,
						created_at: Date.now()
					})
				}
				results.push({
					article: article,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qualifiedId,
					thesis: currentState,
					state: currentState,
					analyzed: analysisResult,
					isShift: false,
					score_delta: 0,
					match: false
				})
				inMemoryArticles.push(article)
				continue
			}
			results.push(this._applyEvaluationResult(store, parsed, qualifiedId, topic, article, analysisResult, inMemoryArticles))
		}
		return results
	}

	async evaluateArticleAcrossTopics(store, article, candidateTopics = [], inMemoryByTopic = new Map()) {
		if (!article || !Array.isArray(candidateTopics) || candidateTopics.length === 0) return []
		if (typeof this.provider?.evaluateArticleMultiTopic !== "function" && typeof this.provider?.evaluateAnalysis !== "function" && typeof this.provider?.evaluateAnalysisBatch !== "function") return []
		const results = []
		const topicsContextList = []
		const evalEntries = []
		for (const rawCandidate of candidateTopics) {
			if (!rawCandidate) continue
			const parsed = parseTopicId(rawCandidate)
			const qTopic = toQualifiedTopicId(parsed)
			const rawTopic = typeof rawCandidate === "object" && rawCandidate.id ? rawCandidate : store.getTopic(parsed.id, parsed.owner_id)
			const effective = resolveEffectiveTopic(rawTopic, store)
			if (!effective || effective.is_template) continue
			const hasAnalysis = Boolean(effective.score_delta || effective.score_formula || (effective.extract && typeof effective.extract === "object" && Object.keys(effective.extract).length > 0))
			const topicInMemory = inMemoryByTopic.get(qTopic) || []
			if (!inMemoryByTopic.has(qTopic)) inMemoryByTopic.set(qTopic, topicInMemory)
			if (hasAnalysis && article.id && typeof store.hasLog === "function" && store.hasLog(article.id, parsed.id, parsed.owner_id, "analysis")) {
				const currentState = store.getTopicState(parsed.id, parsed.owner_id)
				results.push({
					article: article,
					thesis: currentState,
					state: currentState,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qTopic,
					alreadyEvaluated: true
				})
				continue
			}
			if (hasAnalysis && this.deduplicator) {
				const dupCheck = await this.deduplicator.checkDuplicate(store, qTopic, article, effective, topicInMemory)
				if (dupCheck && dupCheck.isDuplicate) {
					const currentState = store.getTopicState(parsed.id, parsed.owner_id)
					const oldScore = currentState ? currentState.score : 0.0
					const matchTitle = (dupCheck.matchedArticle && dupCheck.matchedArticle.title) ? dupCheck.matchedArticle.title : "prior article"
					const reason = `Duplicate coverage of "${matchTitle}" (similarity: ${dupCheck.similarity.toFixed(2)})`
					if (article.id) {
						store.insertLog({
							event: "analysis",
							article_id: article.id,
							topic_id: parsed.id,
							owner_id: parsed.owner_id,
							matched: 1,
							old_score: oldScore,
							new_score: oldScore,
							score_delta: 0,
							confidence: 1.0,
							reason: reason,
							created_at: Date.now()
						})
					}
					results.push({
						article: article,
						thesis: currentState,
						state: currentState,
						topicId: parsed.id,
						ownerId: parsed.owner_id,
						qualifiedId: qTopic,
						duplicate: true
					})
					continue
				}
			}
			const currentState = store.getTopicState(parsed.id, parsed.owner_id, { raw: true })
			const entry = {
				parsed,
				qTopic,
				effective,
				hasAnalysis,
				currentState,
				topicInMemory
			}
			evalEntries.push(entry)
			topicsContextList.push({
				topicRef: qTopic,
				topic: effective,
				currentState: currentState,
				analysisConfig: effective.analysis || {},
				db: store
			})
		}
		if (topicsContextList.length === 0) return results
		let multiMap
		if (typeof this.provider.evaluateArticleMultiTopic === "function") {
			multiMap = await this.provider.evaluateArticleMultiTopic(article, topicsContextList)
		} else {
			multiMap = await BaseScorer.prototype.evaluateArticleMultiTopic.call(this.provider, article, topicsContextList)
		}
		const routingLogs = []
		for (const entry of evalEntries) {
			const { parsed, qTopic, effective, hasAnalysis, currentState, topicInMemory } = entry
			const analysisResult = multiMap.get(qTopic)
			if (!analysisResult || analysisResult.match === false) {
				results.push({
					article: article,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qTopic,
					thesis: currentState,
					state: currentState,
					analyzed: analysisResult || null,
					isShift: false,
					score_delta: 0,
					match: false
				})
				continue
			}
			if (article.id) {
				routingLogs.push({
					event: "routing",
					article_id: article.id,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					matched: 1,
					metadata_json: { provider: this.provider.name || "JevScorer" }
				})
			}
			if (!hasAnalysis) {
				results.push({
					article: article,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qTopic,
					match: true,
					routingOnly: true,
					analyzed: analysisResult
				})
				continue
			}
			results.push(this._applyEvaluationResult(store, parsed, qTopic, effective, article, analysisResult, topicInMemory))
		}
		if (routingLogs.length > 0 && typeof store.insertLogsBatch === "function") {
			store.insertLogsBatch(routingLogs)
		} else {
			for (const rLog of routingLogs) store.insertLog(rLog)
		}
		return results
	}
}