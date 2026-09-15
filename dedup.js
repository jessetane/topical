import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import { loadEngineConfig } from "./config.js"
import { dotProduct, buildArticleSemanticText, getSharedExtractor } from "./routers/vector.js"

export function getEffectiveDedupThreshold(topic, engineCfg = loadEngineConfig()) {
	if (topic) {
		const val = topic.processing?.dedup_threshold ?? topic.analysis?.dedup_threshold ?? topic.routing?.dedup_threshold ?? topic.dedup_threshold
		if (val !== undefined && val !== null) return Number(val)
	}
	const engineVal = engineCfg ? (engineCfg.semantic_dedup_threshold ?? engineCfg.dedup_threshold) : null
	return Number(engineVal !== undefined && engineVal !== null ? engineVal : 0.82)
}

export function getEffectiveDedupLookback(topic, engineCfg = loadEngineConfig()) {
	if (topic) {
		const val = topic.processing?.dedup_lookback_ms ?? topic.analysis?.dedup_lookback_ms ?? topic.routing?.dedup_lookback_ms ?? topic.dedup_lookback_ms
		if (val !== undefined && val !== null) return Number(val)
	}
	const engineVal = engineCfg ? (engineCfg.semantic_dedup_lookback_ms ?? engineCfg.dedup_lookback_ms) : null
	return Number(engineVal !== undefined && engineVal !== null ? engineVal : 86400000)
}

export class SemanticDeduplicator {
	constructor(options = {}) {
		this.engineConfig = options.engineConfig || loadEngineConfig()
		this.model = options.model || (this.engineConfig.vector && this.engineConfig.vector.model) || "Xenova/all-MiniLM-L6-v2"
		this.quantized = options.quantized !== undefined ? options.quantized : true
		this.threshold = options.threshold !== undefined ? options.threshold : null
		this.lookbackMs = options.lookbackMs !== undefined ? options.lookbackMs : null
		this.maxWords = options.maxWords || (this.engineConfig.router && this.engineConfig.router.max_words) || 250
		this.articleVectorCache = new Map()
		this.inFlightArticlesByTopic = new Map()
	}

	trackInFlightArticle(topicRef, article) {
		if (!topicRef || !article) return
		const parsed = parseTopicId(topicRef)
		const key = toQualifiedTopicId(parsed)
		if (!this.inFlightArticlesByTopic.has(key)) {
			this.inFlightArticlesByTopic.set(key, new Map())
		}
		const topicMap = this.inFlightArticlesByTopic.get(key)
		const artKey = article.id || (article.title + ":" + (article.content || "").slice(0, 100))
		topicMap.set(artKey, article)
	}

	untrackInFlightArticle(topicRef, article) {
		if (!topicRef || !article) return
		const parsed = parseTopicId(topicRef)
		const key = toQualifiedTopicId(parsed)
		const topicMap = this.inFlightArticlesByTopic.get(key)
		if (topicMap) {
			const artKey = article.id || (article.title + ":" + (article.content || "").slice(0, 100))
			topicMap.delete(artKey)
			if (topicMap.size === 0) {
				this.inFlightArticlesByTopic.delete(key)
			}
		}
	}

	getInFlightArticles(topicRef) {
		if (!topicRef) return []
		const parsed = parseTopicId(topicRef)
		const key = toQualifiedTopicId(parsed)
		const topicMap = this.inFlightArticlesByTopic.get(key)
		if (!topicMap) return []
		return Array.from(topicMap.values())
	}

	async getEmbedding(text) {
		const extractor = await getSharedExtractor(this.model, this.quantized)
		const cleanText = text && text.trim() ? text.trim() : "empty document"
		const output = await extractor(cleanText, { pooling: "mean", normalize: true })
		return Array.from(output.data)
	}

	async getArticleVector(article) {
		if (!article) return null
		const key = article.id || (article.title + ":" + (article.content || "").slice(0, 100))
		if (this.articleVectorCache.has(key)) {
			return this.articleVectorCache.get(key)
		}
		const text = buildArticleSemanticText(article, this.maxWords)
		if (!text) return null
		const vec = await this.getEmbedding(text)
		this.articleVectorCache.set(key, vec)
		if (this.articleVectorCache.size > 500) {
			const firstKey = this.articleVectorCache.keys().next().value
			this.articleVectorCache.delete(firstKey)
		}
		return vec
	}

	async checkDuplicate(store, topicRef, article, topicObj = null, inMemoryArticles = []) {
		if (!store || !topicRef || !article) return null
		const parsed = parseTopicId(topicRef)
		const topic = topicObj || (typeof store.getTopic === "function" ? store.getTopic(parsed.id, parsed.owner_id) : null)
		const effectiveThreshold = this.threshold !== null ? this.threshold : getEffectiveDedupThreshold(topic, this.engineConfig)
		const effectiveLookback = this.lookbackMs !== null ? this.lookbackMs : getEffectiveDedupLookback(topic, this.engineConfig)

		const now = Date.now()
		const cutoff = now - effectiveLookback
		const recentArticles = store.getArticlesForTopic(parsed.id, parsed.owner_id, 200, cutoff) || []
		const inFlightArticles = this.getInFlightArticles(topicRef)
		const allPrevious = [
			...recentArticles,
			...inFlightArticles,
			...(Array.isArray(inMemoryArticles) ? inMemoryArticles : [])
		]
		if (allPrevious.length === 0) return null

		const seenIds = new Set()
		const candidates = allPrevious.filter(function(a) {
			if (!a) return false
			const artKey = a.id || (a.title + ":" + (a.content || "").slice(0, 100))
			const targetKey = article.id || (article.title + ":" + (article.content || "").slice(0, 100))
			if (artKey === targetKey || seenIds.has(artKey)) return false
			seenIds.add(artKey)
			const timestamp = a.ingested_at || a.published_at || a.evaluated_at
			return !timestamp || timestamp >= cutoff
		})
		if (candidates.length === 0) return null

		const candidateVec = await this.getArticleVector(article)
		if (!candidateVec) return null

		let maxSim = 0
		let bestMatch = null

		for (const prev of candidates) {
			const prevVec = await this.getArticleVector(prev)
			if (!prevVec) continue
			const sim = dotProduct(candidateVec, prevVec)
			if (sim > maxSim) {
				maxSim = sim
				bestMatch = prev
			}
		}

		if (maxSim >= effectiveThreshold && bestMatch) {
			return {
				isDuplicate: true,
				similarity: maxSim,
				matchedArticle: bestMatch
			}
		}

		return null
	}

	async deduplicateArticleBatch(articles = [], threshold = null) {
		if (!articles || articles.length <= 1) {
			return { uniqueArticles: articles || [], duplicates: [] }
		}

		const effThreshold = threshold !== null ? threshold : (this.threshold !== null ? this.threshold : Number(this.engineConfig.semantic_dedup_threshold ?? 0.82))
		const uniqueArticles = []
		const duplicates = []
		const uniqueVectors = []

		for (const art of articles) {
			const vec = await this.getArticleVector(art)
			if (!vec) {
				uniqueArticles.push(art)
				continue
			}

			let maxSim = 0
			let matched = null

			for (let i = 0; i < uniqueArticles.length; i++) {
				const uVec = uniqueVectors[i]
				if (!uVec) continue
				const sim = dotProduct(vec, uVec)
				if (sim > maxSim) {
					maxSim = sim
					matched = uniqueArticles[i]
				}
			}

			if (maxSim >= effThreshold && matched) {
				if (Array.isArray(art.sources) && art.sources.length > 0) {
					matched.sources = Array.from(new Set([...(matched.sources || []), ...art.sources]))
				}
				duplicates.push({
					article: art,
					matchedArticle: matched,
					similarity: maxSim
				})
			} else {
				uniqueArticles.push(art)
				uniqueVectors.push(vec)
			}
		}

		return { uniqueArticles, duplicates }
	}

	async deduplicateIngestedBatch(articles = [], store = null, options = {}) {
		if (!articles || articles.length === 0) {
			return { uniqueArticles: [], duplicates: [] }
		}
		const effThreshold = options.threshold !== null && options.threshold !== undefined ? options.threshold : (this.threshold !== null ? this.threshold : Number(this.engineConfig.semantic_dedup_threshold ?? 0.82))
		const effLookback = options.lookbackMs !== null && options.lookbackMs !== undefined ? options.lookbackMs : (this.lookbackMs !== null ? this.lookbackMs : Number(this.engineConfig.semantic_dedup_lookback_ms ?? 86400000))
		let recentDbArticles = []
		if (store && typeof store.getArticles === "function") {
			const cutoff = Date.now() - effLookback
			recentDbArticles = store.getArticles(300, { since: cutoff }) || []
		}
		const uniqueArticles = []
		const duplicates = []
		const uniqueVectors = []
		for (const art of articles) {
			const vec = await this.getArticleVector(art)
			if (!vec) {
				uniqueArticles.push(art)
				continue
			}
			let maxSim = 0
			let matched = null
			for (let i = 0; i < uniqueArticles.length; i++) {
				const uVec = uniqueVectors[i]
				if (!uVec) continue
				const sim = dotProduct(vec, uVec)
				if (sim > maxSim) {
					maxSim = sim
					matched = uniqueArticles[i]
				}
			}
			if (maxSim < effThreshold && recentDbArticles.length > 0) {
				for (const prev of recentDbArticles) {
					const prevId = prev.id || (prev.title + ":" + (prev.content || "").slice(0, 100))
					const artId = art.id || (art.title + ":" + (art.content || "").slice(0, 100))
					if (prevId === artId) continue
					const prevVec = await this.getArticleVector(prev)
					if (!prevVec) continue
					const sim = dotProduct(vec, prevVec)
					if (sim > maxSim) {
						maxSim = sim
						matched = prev
					}
				}
			}
			if (maxSim >= effThreshold && matched) {
				if (Array.isArray(art.sources) && art.sources.length > 0) {
					matched.sources = Array.from(new Set([...(matched.sources || []), ...art.sources]))
				}
				duplicates.push({
					article: art,
					matchedArticle: matched,
					similarity: maxSim
				})
			} else {
				uniqueArticles.push(art)
				uniqueVectors.push(vec)
			}
		}
		return { uniqueArticles, duplicates }
	}
}
