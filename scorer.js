import { GeminiScorer } from "./scorers/gemini.js"
import { NativeScorer } from "./scorers/native.js"
import { MockScorer } from "./scorers/mock.js"
import { BaseScorer } from "./scorers/base.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, parseDecayDurationMs } from "./topic.js"
import { SemanticDeduplicator } from "./dedup.js"
import { loadEngineConfig } from "./config.js"
import { resolveEffectiveTopic } from "./resolver.js"

export function createDefaultScorerProvider(engineConfig = null) {
	const cfg = engineConfig || loadEngineConfig()
	const envProvider = process.env.SCORER_PROVIDER
	let providerName = (envProvider || cfg.scorer?.provider || "native").toLowerCase().trim()
	if (process.env.NODE_ENV === "test" && !process.env.LIVE_TESTS && !envProvider && !engineConfig) {
		providerName = "mock"
	}
	if (providerName === "mock") {
		return new MockScorer()
	}
	if (providerName === "gemini") {
		return new GeminiScorer(null, null, { engineConfig: cfg })
	}
	return new NativeScorer(null, null, { engineConfig: cfg })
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
			const currentState = store.getTopicState(parsed.id, parsed.owner_id)
			analysisResults = await this.provider.evaluateAnalysisBatch(topicRef, currentState, candidateArticles, analysisConfig, {
				topic: topic,
				metadata: { symbol: topic.id, name: topic.name }
			})
		} else if (typeof this.provider.evaluateAnalysis === "function") {
			for (const art of candidateArticles) {
				const currentState = store.getTopicState(parsed.id, parsed.owner_id)
				const res = await this.provider.evaluateAnalysis(topicRef, currentState, art, analysisConfig, {
					topic: topic,
					metadata: { symbol: topic.id, name: topic.name }
				})
				analysisResults.push(res)
			}
		}

		const hasScoring = isScoredTopic(topic)
		const decayOption = topic?.analysis?.decay
		const decayMs = (hasScoring && decayOption !== undefined && decayOption !== null) ? parseDecayDurationMs(decayOption) : null
		for (let i = 0; i < candidateArticles.length; i++) {
			const article = candidateArticles[i]
			const analysisResult = (analysisResults && analysisResults.length > i) ? analysisResults[i] : null
			const currentState = store.getTopicState(parsed.id, parsed.owner_id)
			const oldScore = hasScoring && currentState ? currentState.score : 0.0
			const articleTime = article.published_at ? (typeof article.published_at === "number" ? article.published_at : new Date(article.published_at).getTime()) : Date.now()
			const validArticleTime = (!isNaN(articleTime) && articleTime > 0) ? articleTime : Date.now()
			const lastUpdated = currentState?.updated_at ? (typeof currentState.updated_at === "number" ? currentState.updated_at : new Date(currentState.updated_at).getTime()) : validArticleTime
			const validLastUpdated = (!isNaN(lastUpdated) && lastUpdated > 0) ? lastUpdated : validArticleTime
			let baseScore = oldScore
			if (hasScoring && decayMs && oldScore !== 0) {
				const elapsedMs = Math.max(0, validArticleTime - validLastUpdated)
				if (elapsedMs > 0) {
					const decayFactor = Math.pow(0.5, elapsedMs / decayMs)
					baseScore = Math.round(oldScore * decayFactor * 10000) / 10000
				}
			}
			if (analysisResult && analysisResult.match === false) {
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
			const delta = (hasScoring && analysisResult && typeof analysisResult.score_delta === "number") ? analysisResult.score_delta : 0.0
			const newScore = hasScoring ? Math.max(-1.0, Math.min(1.0, Math.round((baseScore + delta) * 10000) / 10000)) : 0.0
			const effectiveDelta = hasScoring ? Math.round((newScore - oldScore) * 10000) / 10000 : 0.0
			const finalThesis = (currentState && currentState.thesis) ? currentState.thesis : (analysisResult?.thesis ? analysisResult.thesis.trim() : "")
			const finalTopDrivers = (currentState && Array.isArray(currentState.top_drivers)) ? currentState.top_drivers : (Array.isArray(analysisResult?.top_drivers) ? analysisResult.top_drivers : [])
			const updatedState = {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: newScore,
				confidence: analysisResult?.confidence !== undefined ? analysisResult.confidence : (currentState ? currentState.confidence : 0.0),
				score_at_last_synthesis: currentState?.score_at_last_synthesis !== undefined ? currentState.score_at_last_synthesis : null,
				score_at_last_shift: effectiveDelta !== 0 ? newScore : (currentState?.score_at_last_shift !== undefined ? currentState.score_at_last_shift : (currentState?.score ?? 0.0)),
				thesis: finalThesis,
				top_drivers: finalTopDrivers,
				factor_attribution: currentState?.factor_attribution || null,
				last_article_id: effectiveDelta !== 0 ? article.id : (currentState ? currentState.last_article_id : article.id),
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

			results.push({
				article: article,
				topicId: parsed.id,
				ownerId: parsed.owner_id,
				qualifiedId: qualifiedId,
				thesis: updatedState,
				state: updatedState,
				analyzed: analysisResult,
				isShift: effectiveDelta !== 0,
				score_delta: effectiveDelta,
				match: true
			})
			inMemoryArticles.push(article)
		}

		return results
	}
}
