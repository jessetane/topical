import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import { loadEngineConfig } from "./config.js"

const STOP_WORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has", "have", "he", "in", "is", "it",
	"its", "of", "on", "or", "says", "said", "that", "the", "their", "they", "this", "to", "was", "were", "will",
	"with", "after", "about", "into", "over", "under", "between", "through", "during", "before", "around", "could",
	"would", "should", "may", "might", "can", "new", "news", "daily", "report", "reports", "reportedly"
])

export function normalizeToken(word) {
	if (!word) return ""
	let w = word.toLowerCase()
	if (w.length <= 1 && !/^\d$/.test(w)) return ""
	if (w === "canadian") return "canada"
	if (w === "delayed" || w === "delays" || w === "temporarily") return "pause"
	if (w === "goods" || w === "imports") return "import"
	if (w === "talks" || w === "discussions" || w === "negotiations") return "negotiation"
	if (w.endsWith("ies") && w.length > 4) w = w.slice(0, -3) + "y"
	else if (w.endsWith("ating") && w.length > 6) w = w.slice(0, -5) + "ate"
	else if (w.endsWith("ing") && w.length > 5) w = w.slice(0, -3)
	else if (w.endsWith("ed") && w.length > 4) {
		w = w.slice(0, -2)
		if (w.endsWith("paus") || w.endsWith("purchas") || w.endsWith("announc") || w.endsWith("cit")) w += "e"
	}
	else if (w.endsWith("es") && w.length > 4 && !w.endsWith("ses") && !w.endsWith("zes")) {
		if (w.endsWith("pauses") || w.endsWith("strikes") || w.endsWith("acquires") || w.endsWith("purchases")) w = w.slice(0, -1)
		else w = w.slice(0, -2)
	}
	else if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss") && !w.endsWith("us")) w = w.slice(0, -1)
	return w
}

export function buildArticleSemanticText(article, maxWords = 250) {
	if (!article) return ""
	const limit = typeof maxWords === "number" && maxWords > 0 ? maxWords : 250
	let title = (article.title || "").trim()
	title = title.replace(/^(\[[^\]]+\]\s*)+/, "").replace(/\s+-\s+[A-Za-z0-9.\s]+$/, "").trim()
	const content = (article.content || "").trim()
	const cleanTitle = title.toLowerCase().replace(/[^a-z0-9]/g, "")
	const cleanContent = content.toLowerCase().replace(/[^a-z0-9]/g, "")
	const isDuplicate = !content || (cleanTitle && cleanContent && (cleanTitle === cleanContent || cleanContent.startsWith(cleanTitle) || cleanTitle.startsWith(cleanContent)))
	const snippet = !isDuplicate ? content.split(/\s+/).slice(0, limit).join(" ").trim() : ""
	if (title && snippet) return `${title}\n${snippet}`
	return title || snippet || ""
}

export function computeFeatureVector(text, titleText = "") {
	const rawTokens = String(text || "").toLowerCase().replace(/[^a-z0-9%\s]/g, " ").split(/\s+/).filter(Boolean)
	const tokens = []
	for (const raw of rawTokens) {
		if (STOP_WORDS.has(raw)) continue
		const norm = normalizeToken(raw)
		if (norm && !STOP_WORDS.has(norm)) tokens.push(norm)
	}
	const rawTitleTokens = String(titleText || "").replace(/^(\[[^\]]+\]\s*)+/, "").replace(/\s+-\s+[A-Za-z0-9.\s]+$/, "").toLowerCase().replace(/[^a-z0-9%\s]/g, " ").split(/\s+/).filter(Boolean)
	const titleTokens = []
	for (const raw of rawTitleTokens) {
		if (STOP_WORDS.has(raw)) continue
		const norm = normalizeToken(raw)
		if (norm && !STOP_WORDS.has(norm)) titleTokens.push(norm)
	}
	const weights = new Map()
	for (const t of tokens) {
		weights.set(t, (weights.get(t) || 0) + 1.0)
	}
	for (const t of titleTokens) {
		weights.set(t, (weights.get(t) || 0) + 1.5)
	}
	for (let i = 0; i < tokens.length - 1; i++) {
		const bigram = `${tokens[i]}_${tokens[i + 1]}`
		weights.set(bigram, (weights.get(bigram) || 0) + 0.5)
	}
	let normSq = 0
	for (const val of weights.values()) {
		normSq += val * val
	}
	const norm = Math.sqrt(normSq) || 1
	return { weights, norm, tokenSet: new Set(tokens), titleSet: new Set(titleTokens) }
}

export function computeSimilarity(vecA, vecB) {
	if (!vecA || !vecB) return 0
	if (Array.isArray(vecA) && Array.isArray(vecB)) {
		let sum = 0
		const len = Math.min(vecA.length, vecB.length)
		for (let i = 0; i < len; i++) sum += vecA[i] * vecB[i]
		return sum
	}
	if (!vecA.weights || !vecB.weights) return 0
	let dot = 0
	const [smaller, larger] = vecA.weights.size <= vecB.weights.size ? [vecA.weights, vecB.weights] : [vecB.weights, vecA.weights]
	for (const [k, v] of smaller.entries()) {
		const other = larger.get(k)
		if (other !== undefined) dot += v * other
	}
	const cosine = dot / (vecA.norm * vecB.norm)
	let inter = 0
	for (const t of vecA.tokenSet) {
		if (vecB.tokenSet.has(t)) inter++
	}
	const minSize = Math.min(vecA.tokenSet.size, vecB.tokenSet.size)
	const overlap = minSize > 0 ? inter / minSize : 0
	let titleInter = 0
	if (vecA.titleSet && vecB.titleSet) {
		for (const t of vecA.titleSet) {
			if (vecB.titleSet.has(t)) titleInter++
		}
	}
	const titleMin = (vecA.titleSet && vecB.titleSet) ? Math.min(vecA.titleSet.size, vecB.titleSet.size) : 0
	const titleOverlap = titleMin > 0 ? titleInter / titleMin : overlap
	const rawSim = Math.max((cosine * 0.45) + (overlap * 0.30) + (titleOverlap * 0.25), (titleOverlap * 0.65) + (overlap * 0.35))
	if (rawSim <= 0.15) return rawSim
	return Math.min(1.0, Math.pow(rawSim, 0.42))
}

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
		return computeFeatureVector(text, text)
	}

	async getArticleVector(article) {
		if (!article) return null
		const key = article.id || (article.title + ":" + (article.content || "").slice(0, 100))
		if (this.articleVectorCache.has(key)) {
			return this.articleVectorCache.get(key)
		}
		const text = buildArticleSemanticText(article, this.maxWords)
		if (!text) return null
		const vec = computeFeatureVector(text, article.title || "")
		this.articleVectorCache.set(key, vec)
		if (this.articleVectorCache.size > 1000) {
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
			const sim = computeSimilarity(candidateVec, prevVec)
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
				const sim = computeSimilarity(vec, uVec)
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
				const sim = computeSimilarity(vec, uVec)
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
					const sim = computeSimilarity(vec, prevVec)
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