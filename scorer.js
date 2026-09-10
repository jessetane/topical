import { GeminiScorer } from "./scorers/gemini.js"
import { NativeScorer } from "./scorers/native.js"
import { MockScorer } from "./scorers/mock.js"
import { BaseScorer, calculateSignificance } from "./scorers/base.js"
import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import { SemanticDeduplicator } from "./dedup.js"
import { loadEngineConfig } from "./config.js"

export function createDefaultScorerProvider(engineConfig = null) {
	const cfg = engineConfig || loadEngineConfig()
	const envProvider = process.env.SENTINEL_SCORER_PROVIDER || process.env.SCORER_PROVIDER
	let providerName = (envProvider || cfg.scorer?.provider || "native").toLowerCase().trim()
	if (process.env.NODE_ENV === "test" && !process.env.SENTINEL_LIVE_TESTS && !envProvider && !engineConfig) {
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

		const parsed = parseTopicId(topicRef)
		if (article.id && typeof store.hasEvaluationLog === "function" && store.hasEvaluationLog(article.id, parsed.id, parsed.owner_id)) {
			console.log(`[Scorer] Skipping already-evaluated article "${article.title || article.id}" for ${topicRef} [0 LLM tokens]`)
			const currentThesis = store.getThesis(parsed.id, parsed.owner_id)
			return {
				thesis: currentThesis,
				shiftEvent: null,
				topicId: parsed.id,
				ownerId: parsed.owner_id,
				qualifiedId: toQualifiedTopicId(parsed),
				alreadyEvaluated: true
			}
		}

		const currentThesis = store.getThesis(parsed.id, parsed.owner_id)

		if (this.deduplicator) {
			const dupCheck = await this.deduplicator.checkDuplicate(store, topicRef, article, null, inMemoryArticles)
			if (dupCheck && dupCheck.isDuplicate) {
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

				return {
					thesis: currentThesis,
					shiftEvent: null,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: toQualifiedTopicId(parsed),
					duplicate: true
				}
			}
		}

		const topic = store.getTopic(parsed.id, parsed.owner_id)
		const evalMode = topic?.eval_mode || "sentiment"
		const recentLogs = store.getRecentEvaluationLogsForTopic(parsed.id, parsed.owner_id, 3)

		let lastEvaluatedAt = null
		if (recentLogs.length > 0 && recentLogs[0].article_published_at) {
			lastEvaluatedAt = recentLogs[0].article_published_at
		}

		if (evalMode === "signal") {
			const evalResult = await this.provider.evaluateThesis(topicRef, null, article, {
				topic: topic,
				metadata: topic ? { symbol: topic.id, company_name: topic.name } : null
			})

			if (evalResult && evalResult.match === true) {
				if (article.id) {
					store.insertEvaluationLog({
						article_id: article.id,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						old_score: 0,
						new_score: 0,
						score_delta: 0,
						significance: "MODERATE",
						reason: evalResult.reason || "",
						metadata_json: evalResult,
						created_at: Date.now()
					})
				}

				return {
					evalMode: "signal",
					signalEvent: evalResult,
					article: article,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: toQualifiedTopicId(parsed)
				}
			} else {
				if (article.id) {
					store.insertEvaluationLog({
						article_id: article.id,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						old_score: 0,
						new_score: 0,
						score_delta: 0,
						significance: "LOW",
						reason: evalResult?.reason || "Signal criteria not matched",
						metadata_json: evalResult || null,
						created_at: Date.now()
					})
				}

				return {
					evalMode: "signal",
					signalEvent: null,
					article: article,
					topicId: parsed.id,
					ownerId: parsed.owner_id,
					qualifiedId: toQualifiedTopicId(parsed)
				}
			}
		}

		const evalResult = await this.provider.evaluateThesis(topicRef, currentThesis, article, {
			lastEvaluatedAt: lastEvaluatedAt,
			topic: topic,
			metadata: topic ? { symbol: topic.id, company_name: topic.name } : null,
			recentLogs: recentLogs
		})

		const oldScore = currentThesis ? currentThesis.score : 0.0
		const delta = Math.round(Number(evalResult.score_delta !== undefined ? evalResult.score_delta : (evalResult.score - oldScore)) * 10000) / 10000
		const newScore = Math.max(-1.0, Math.min(1.0, Math.round((oldScore + delta) * 10000) / 10000))
		const significance = evalResult.significance || calculateSignificance(delta)

		const effectiveDelta = Math.round((newScore - oldScore) * 10000) / 10000

		const finalThesisSummary = (currentThesis && currentThesis.thesis_summary) ? currentThesis.thesis_summary : (evalResult.thesis_summary ? evalResult.thesis_summary.trim() : "")
		const finalTopDrivers = (currentThesis && Array.isArray(currentThesis.top_drivers)) ? currentThesis.top_drivers : (Array.isArray(evalResult.top_drivers) ? evalResult.top_drivers : [])

		const updatedThesis = {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: newScore,
			confidence: evalResult.confidence !== undefined ? evalResult.confidence : (currentThesis ? currentThesis.confidence : 0.0),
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
				reason: evalResult.reason || "",
				created_at: Date.now()
			})
		}

		let shiftEvent = null
		if (effectiveDelta !== 0) {
			shiftEvent = {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				symbol: parsed.id,
				old_score: oldScore,
				new_score: newScore,
				score_delta: effectiveDelta,
				significance: significance,
				summary: evalResult.reason || (article.title ? article.title : "Sentiment shift event"),
				trigger_article_ids: article.id ? [article.id] : [],
				created_at: Date.now()
			}
			shiftEvent.id = store.insertShiftEvent(shiftEvent)
		}

		return {
			evalMode: "sentiment",
			thesis: updatedThesis,
			shiftEvent: shiftEvent,
			topicId: parsed.id,
			ownerId: parsed.owner_id,
			qualifiedId: toQualifiedTopicId(parsed)
		}
	}
}
