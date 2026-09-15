import { GeminiScorer } from "./scorers/gemini.js"
import { NativeScorer } from "./scorers/native.js"
import { MockScorer } from "./scorers/mock.js"
import { BaseScorer, calculateSignificance } from "./scorers/base.js"
import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import { SemanticDeduplicator } from "./dedup.js"
import { loadEngineConfig } from "./config.js"
import { resolveEffectiveTopic } from "./resolver.js"

export function createDefaultScorerProvider(engineConfig = null) {
	const cfg = engineConfig || loadEngineConfig()
	const envProvider = process.env.SCORER_PROVIDER
	let providerName = (envProvider || cfg.scorer?.provider || "native").toLowerCase().trim()
	if (process.env.NODE_ENV === "test" && !process.env.LIVE_TESTS && !process.env.SENTINEL_LIVE_TESTS && !envProvider && !engineConfig) {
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
			if (article.id && typeof store.hasEvaluationLog === "function" && store.hasEvaluationLog(article.id, parsed.id, parsed.owner_id)) {
				console.log(`[Scorer] Skipping already-evaluated article "${article.title || article.id}" for ${topicRef} [0 LLM tokens]`)
				const currentThesis = store.getThesis(parsed.id, parsed.owner_id)
				results.push({
					article: article,
					thesis: currentThesis,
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
					const currentThesis = store.getThesis(parsed.id, parsed.owner_id)
					const oldScore = currentThesis ? currentThesis.score : 0.0
					const matchTitle = (dupCheck.matchedArticle && dupCheck.matchedArticle.title) ? dupCheck.matchedArticle.title : "prior article"
					const reason = `Duplicate coverage of "${matchTitle}" (similarity: ${dupCheck.similarity.toFixed(2)})`
					console.log(`[Scorer] Semantic near-duplicate suppressed for ${topicRef}: "${article.title || article.id}" ~ "${matchTitle}" (sim: ${dupCheck.similarity.toFixed(2)}) [0 LLM tokens]`)
					if (article.id) {
						store.insertEvaluationLog({
							article_id: article.id,
							topic_id: parsed.id,
							owner_id: parsed.owner_id,
							old_score: oldScore,
							new_score: oldScore,
							score_delta: 0,
							significance: "LOW",
							reason: reason,
							created_at: Date.now()
						})
					}
					results.push({
						article: article,
						thesis: currentThesis,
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

		let processResults = []
		if (topic && topic.processing) {
			if (typeof this.provider.evaluateProcessingBatch === "function") {
				processResults = await this.provider.evaluateProcessingBatch(topicRef, candidateArticles, topic.processing, {
					topic: topic,
					metadata: { symbol: topic.id, name: topic.name }
				})
			} else if (typeof this.provider.evaluateProcessing === "function") {
				for (const art of candidateArticles) {
					const pRes = await this.provider.evaluateProcessing(topicRef, art, topic.processing, {
						topic: topic,
						metadata: { symbol: topic.id, name: topic.name }
					})
					processResults.push(pRes)
				}
			} else if (typeof this.provider.evaluateThesis === "function") {
				for (const art of candidateArticles) {
					const pRes = await this.provider.evaluateThesis(topicRef, null, art, {
						topic: topic,
						metadata: { symbol: topic.id, name: topic.name }
					})
					processResults.push(pRes)
				}
			}
		}

		const hasAnalysis = Boolean(topic?.analysis || (!topic?.processing && !topic?.routing))

		for (let i = 0; i < candidateArticles.length; i++) {
			const article = candidateArticles[i]
			const processResult = (processResults && processResults.length > i) ? processResults[i] : null
			const rawEnt = processResult?.entities
			const matchedEntities = Array.isArray(rawEnt) ? rawEnt : (rawEnt ? [rawEnt] : [])
			const currentThesis = store.getThesis(parsed.id, parsed.owner_id)

			if (topic?.processing && hasAnalysis && processResult && processResult.match === false) {
				const oldScore = currentThesis ? currentThesis.score : 0.0
				if (article.id) {
					store.insertEvaluationLog({
						article_id: article.id,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						old_score: oldScore,
						new_score: oldScore,
						score_delta: 0,
						significance: "LOW",
						reason: processResult.reason || "Processing criteria not matched",
						entities: null,
						created_at: Date.now()
					})
				}
				results.push({
					article: article,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: qualifiedId,
					thesis: currentThesis,
					processed: processResult,
					analyzed: null,
					isShift: false,
					score_delta: 0,
					match: false
				})
				inMemoryArticles.push(article)
				continue
			}

			let analysisResult = null
			let effectiveDelta = 0
			let oldScore = 0.0
			let newScore = 0.0
			let significance = null
			let updatedThesis = currentThesis

			if (hasAnalysis) {
				const recentLogs = store.getRecentEvaluationLogsForTopic ? store.getRecentEvaluationLogsForTopic(parsed.id, parsed.owner_id, 3) : []
				let lastEvaluatedAt = null
				if (recentLogs.length > 0 && recentLogs[0].article_published_at) {
					lastEvaluatedAt = recentLogs[0].article_published_at
				}
				if (typeof this.provider.evaluateAnalysis === "function") {
					analysisResult = await this.provider.evaluateAnalysis(topicRef, currentThesis, article, topic?.analysis || {}, {
						lastEvaluatedAt: lastEvaluatedAt,
						topic: topic,
						metadata: topic ? { symbol: topic.id, name: topic.name, company_name: topic.name } : null,
						recentLogs: recentLogs
					})
				} else {
					analysisResult = await this.provider.evaluateThesis(topicRef, currentThesis, article, {
						lastEvaluatedAt: lastEvaluatedAt,
						topic: topic,
						metadata: topic ? { symbol: topic.id, name: topic.name, company_name: topic.name } : null,
						recentLogs: recentLogs
					})
				}
				oldScore = currentThesis ? currentThesis.score : 0.0
				const delta = Math.round(Number(analysisResult.score_delta !== undefined ? analysisResult.score_delta : (analysisResult.score - oldScore)) * 10000) / 10000
				newScore = Math.max(-1.0, Math.min(1.0, Math.round((oldScore + delta) * 10000) / 10000))
				significance = analysisResult.significance || calculateSignificance(delta)
				effectiveDelta = Math.round((newScore - oldScore) * 10000) / 10000
				const finalThesisSummary = (currentThesis && currentThesis.thesis_summary) ? currentThesis.thesis_summary : (analysisResult.thesis_summary ? analysisResult.thesis_summary.trim() : "")
				const finalTopDrivers = (currentThesis && Array.isArray(currentThesis.top_drivers)) ? currentThesis.top_drivers : (Array.isArray(analysisResult.top_drivers) ? analysisResult.top_drivers : [])
				updatedThesis = {
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					score: newScore,
					confidence: analysisResult.confidence !== undefined ? analysisResult.confidence : (currentThesis ? currentThesis.confidence : 0.0),
					score_at_last_synthesis: currentThesis?.score_at_last_synthesis !== undefined ? currentThesis.score_at_last_synthesis : null,
					score_at_last_shift: effectiveDelta !== 0 ? newScore : (currentThesis?.score_at_last_shift !== undefined ? currentThesis.score_at_last_shift : (currentThesis?.score ?? 0.0)),
					thesis_summary: finalThesisSummary,
					top_drivers: finalTopDrivers,
					factor_attribution: null,
					last_article_id: effectiveDelta !== 0 ? article.id : (currentThesis ? currentThesis.last_article_id : article.id),
					updated_at: Date.now()
				}
				store.upsertThesis(updatedThesis)
				if (article.id) {
					store.insertEvaluationLog({
						article_id: article.id,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						old_score: oldScore,
						new_score: newScore,
						score_delta: delta,
						significance: significance,
						reason: analysisResult.reason || "",
						entities: (processResult && processResult.match && matchedEntities.length > 0) ? JSON.stringify(matchedEntities) : null,
						created_at: Date.now()
					})
				}
			} else if (processResult) {
				if (article.id) {
					store.insertEvaluationLog({
						article_id: article.id,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						old_score: 0,
						new_score: 0,
						score_delta: 0,
						significance: processResult.match ? "MODERATE" : "LOW",
						reason: processResult.reason || "",
						entities: processResult.match && matchedEntities.length > 0 ? JSON.stringify(matchedEntities) : null,
						created_at: Date.now()
					})
				}
			}

			results.push({
				article: article,
				topicId: parsed.id,
				ownerId: parsed.owner_id,
				qualifiedId: qualifiedId,
				thesis: updatedThesis,
				processed: processResult,
				analyzed: analysisResult,
				isShift: effectiveDelta !== 0,
				score_delta: effectiveDelta,
				match: processResult ? processResult.match : true
			})
			inMemoryArticles.push(article)
		}

		return results
	}
}
