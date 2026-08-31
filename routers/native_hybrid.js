import { BaseRouter } from "./base.js"
import { VectorRouter, buildArticleSemanticText, buildTopicSemanticProfile, dotProduct } from "./vector.js"
import { NativeRouter } from "./native.js"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"
import { loadEngineConfig } from "../config.js"

const engineConfig = loadEngineConfig()

export class NativeHybridRouter extends BaseRouter {
	constructor(options = {}) {
		super("NativeHybridRouter")
		const cfg = options.engineConfig || engineConfig
		this.engineConfig = cfg
		this.topK = options.topK || cfg.router?.hybrid_top_k || 3
		this.minVectorSimilarity = options.minVectorSimilarity !== undefined ? options.minVectorSimilarity : (cfg.router?.hybrid_min_similarity !== undefined ? cfg.router.hybrid_min_similarity : 0.20)
		
		this.vectorRouter = options.vectorRouter || new VectorRouter({
			engineConfig: this.engineConfig,
			model: options.vectorModel || (this.engineConfig.router && this.engineConfig.router.model),
			quantized: options.quantized !== undefined ? options.quantized : (this.engineConfig.router && this.engineConfig.router.quantized)
		})

		this.nativeRouter = options.nativeRouter || new NativeRouter({
			engineConfig: this.engineConfig,
			endpoint: options.endpoint,
			model: options.model,
			batchSize: options.batchSize || 1,
			autoSpawn: options.autoSpawn
		})
	}

	extractTickerMentions(text) {
		if (!text) return new Set()
		const matches = text.match(/(?:\$|\b)([A-Z]{1,5})\b/g) || []
		const cleaned = new Set()
		for (const m of matches) {
			const sym = m.startsWith("$") ? m.slice(1) : m
			cleaned.add(sym)
		}
		return cleaned
	}

	async routeArticlesBatch(articles, candidateTopicRefs, store = null) {
		if (!articles || articles.length === 0 || !candidateTopicRefs || candidateTopicRefs.length === 0) {
			return new Map()
		}

		await this.nativeRouter.init()

		const startTime = performance.now()
		const qualifiedTopics = candidateTopicRefs.map(toQualifiedTopicId)
		const topicEntries = []

		for (const qRef of qualifiedTopics) {
			const parsed = parseTopicId(qRef)
			const topic = (store && typeof store.getTopic === "function") ? store.getTopic(parsed.id, parsed.owner_id) : (store instanceof Map ? store.get(qRef) : null)
			const fallbackTopic = topic || { id: parsed.id, owner_id: parsed.owner_id, type: "EQUITY" }
			const vector = await this.vectorRouter.getTopicVector(fallbackTopic)
			const queries = fallbackTopic.queries_json ? (typeof fallbackTopic.queries_json === "string" ? JSON.parse(fallbackTopic.queries_json) : fallbackTopic.queries_json) : {}
			const tickers = queries.tickers || [fallbackTopic.id]
			topicEntries.push({
				ref: qRef,
				id: parsed.id,
				name: fallbackTopic.name,
				tickers: tickers,
				vector: vector
			})
		}

		this.logBatchStart(articles.length, qualifiedTopics.length, `${this.vectorRouter.model} + ${this.nativeRouter.model}`)

		const resultMap = new Map()

		for (const art of articles) {
			const artId = BaseRouter.articleId(art)
			const artText = buildArticleSemanticText(art, this.vectorRouter.maxWords)
			if (!artText) {
				resultMap.set(artId, [])
				this.logArticleRoute(art, [])
				continue
			}

			const artVector = await this.vectorRouter.getEmbedding(artText)
			const fullArticleText = `${art.title || ""} ${art.content || ""}`
			const mentionedTickers = this.extractTickerMentions(fullArticleText)

			// Rank candidate topics for this specific article
			const scoredTopics = []
			for (const tEntry of topicEntries) {
				const sim = dotProduct(artVector, tEntry.vector)
				const hasTickerMatch = tEntry.tickers.some(function(t) { return mentionedTickers.has(t) })
				scoredTopics.push({
					ref: tEntry.ref,
					sim: sim,
					hasTickerMatch: hasTickerMatch
				})
			}

			// Prioritize ticker mentions first, then highest vector similarities
			scoredTopics.sort(function(a, b) {
				if (a.hasTickerMatch && !b.hasTickerMatch) return -1
				if (!a.hasTickerMatch && b.hasTickerMatch) return 1
				return b.sim - a.sim
			})

			// Filter down to the top-K viable candidate topics
			const viableCandidates = scoredTopics
				.filter(function(t) { return t.hasTickerMatch || t.sim >= this.minVectorSimilarity }.bind(this))
				.slice(0, this.topK)
				.map(function(t) { return t.ref })

			if (viableCandidates.length === 0) {
				resultMap.set(artId, [])
				this.logArticleRoute(art, [])
				continue
			}

			// Stage 2: Let Native LLM decide among the filtered top-K candidates
			const nativeDecisionMap = await this.nativeRouter.routeArticlesBatch([art], viableCandidates, store)
			const finalMatches = nativeDecisionMap.get(artId) || []

			resultMap.set(artId, finalMatches)
			this.logArticleRoute(art, finalMatches)
		}

		const elapsedMs = (performance.now() - startTime).toFixed(1)
		const perArticleMs = (elapsedMs / articles.length).toFixed(1)
		console.log(`[NativeHybridRouter] Batch routing complete for ${articles.length} article(s) in ${elapsedMs}ms (${perArticleMs}ms/art)`)

		return resultMap
	}
}
