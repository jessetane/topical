import { pipeline, env } from "@xenova/transformers"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { parseTopicId } from "./topic.js"
import { loadEngineConfig } from "./config.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
env.cacheDir = join(__dirname, "var/cache/transformers")

const STOP_WORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has", "have", "he", "in", "is", "it",
	"its", "of", "on", "or", "says", "said", "say", "that", "the", "their", "they", "this", "to", "was", "were", "will",
	"with", "after", "about", "into", "over", "under", "between", "through", "during", "before", "around", "could",
	"would", "should", "may", "might", "can", "new", "news", "daily", "report", "reports", "reportedly", "more", "than",
	"amid", "while", "despite", "following", "ahead", "headline", "focus"
])

let sharedExtractorPromise = null

export async function getSharedExtractor(model = "Xenova/all-MiniLM-L6-v2", quantized = true) {
	if (!sharedExtractorPromise) {
		sharedExtractorPromise = pipeline("feature-extraction", model, { quantized: quantized })
	}
	return sharedExtractorPromise
}

export function dotProduct(vecA, vecB) {
	if (!vecA || !vecB || vecA.length !== vecB.length) return 0
	let sum = 0
	for (let i = 0; i < vecA.length; i++) {
		sum += vecA[i] * vecB[i]
	}
	return sum
}

export function cleanHeadlineTitle(rawTitle) {
	if (!rawTitle) return ""
	return String(rawTitle)
		.replace(/^(\[[^\]]+\]\s*)+/, "")
		.replace(/^(stock market today|us market open|top midday stories|market update|update)\s*:\s*/i, "")
		.replace(/\s*\((live coverage|live updates|live blog)\)\s*$/i, "")
		.replace(/\s+by\s+[A-Za-z0-9.&'!\s|-]+$/i, "")
		.replace(/(\s+[\-|]\s+[A-Za-z0-9.&'!\s|\u0600-\u06FF]+)+$/, "")
		.trim()
}

export function normalizeToken(word) {
	if (!word) return ""
	let w = word.toLowerCase()
	if (w.length <= 1 && !/^\d$/.test(w)) return ""
	if (w.endsWith("ations") && w.length > 7) w = w.slice(0, -6) + "ate"
	else if (w.endsWith("ation") && w.length > 6) w = w.slice(0, -5) + "ate"
	else if (w.endsWith("itions") && w.length > 7) w = w.slice(0, -6) + "ite"
	else if (w.endsWith("ition") && w.length > 6) w = w.slice(0, -5) + "ite"
	else if (w.endsWith("ments") && w.length > 6) w = w.slice(0, -5)
	else if (w.endsWith("ment") && w.length > 5) w = w.slice(0, -4)
	else if (w.endsWith("ies") && w.length > 4) w = w.slice(0, -3) + "y"
	else if (w.endsWith("ied") && w.length > 4) w = w.slice(0, -3) + "y"
	else if (w.endsWith("ating") && w.length > 6) w = w.slice(0, -5) + "ate"
	else if (w.endsWith("ing") && w.length > 5) w = w.slice(0, -3)
	else if (w.endsWith("ed") && w.length > 4) {
		w = w.slice(0, -2)
		if (/(paus|purchas|announc|cit|investigat|accelerat|acquir|strik|prob|slid|div|plung|pric|fil|clos|open|rais|eas)$/.test(w)) w += "e"
	}
	else if (w.endsWith("es") && w.length > 4 && !w.endsWith("ses") && !w.endsWith("zes")) {
		if (/(pauses|strikes|acquires|purchases|investigates|accelerates|probes|slides|dives|plunges|prices|files|closes|opens|raises|eases|rises|falls|shines|leaves)$/.test(w)) w = w.slice(0, -1)
		else w = w.slice(0, -2)
	}
	else if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss") && !w.endsWith("us")) w = w.slice(0, -1)
	if (w.endsWith("ican") && w.length > 6) w = w.slice(0, -2) + "o"
	else if (w.endsWith("ian") && w.length > 5) {
		const stem = w.slice(0, -3)
		if (stem === "canad") w = "canada"
		else if (stem === "russ") w = "russia"
		else if (stem === "ital") w = "italy"
		else if (stem === "ind") w = "india"
		else if (stem === "austral") w = "australia"
		else if (stem === "brazil") w = "brazil"
	}
	return w
}

export function tokenizeText(rawText) {
	const normalized = String(rawText || "")
		.toLowerCase()
		.replace(/(\d+)\.(\d+)/g, "$1_$2")
		.replace(/(\d+(?:_\d+)?)\s*(?:%|percent|pc)\b/g, "$1%")
		.replace(/[^a-z0-9%_\s]/g, " ")
	const rawTokens = normalized.split(/\s+/).filter(Boolean)
	const tokens = []
	for (const raw of rawTokens) {
		if (STOP_WORDS.has(raw)) continue
		const norm = normalizeToken(raw)
		if (norm && !STOP_WORDS.has(norm)) tokens.push(norm)
	}
	return tokens
}

export function buildArticleSemanticText(article, maxWords = 250) {
	if (!article) return ""
	const limit = typeof maxWords === "number" && maxWords > 0 ? maxWords : 250
	const title = cleanHeadlineTitle(article.title)
	const content = (article.content || "").trim()
	const cleanTitle = title.toLowerCase().replace(/[^a-z0-9]/g, "")
	const cleanContent = content.toLowerCase().replace(/[^a-z0-9]/g, "")
	const isDuplicate = !content || (cleanTitle && cleanContent && (cleanTitle === cleanContent || cleanContent.startsWith(cleanTitle) || cleanTitle.startsWith(cleanContent)))
	const snippet = !isDuplicate ? content.split(/\s+/).slice(0, limit).join(" ").trim() : ""
	if (title && snippet) return `${title}\n${snippet}`
	return title || snippet || ""
}

export function computeFeatureVector(text, titleText = "", fullEmbed = null, titleEmbed = null) {
	const tokens = tokenizeText(text)
	const titleTokens = tokenizeText(cleanHeadlineTitle(titleText))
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
	return {
		fullEmbed,
		titleEmbed,
		weights,
		norm,
		tokens,
		titleTokens,
		tokenSet: new Set(tokens),
		titleSet: new Set(titleTokens)
	}
}

export function computeIdfWeights(vecA, vecB, candidateVecs = []) {
	const docs = [vecA, vecB, ...(Array.isArray(candidateVecs) ? candidateVecs : [])].filter(function(d) {
		return d && d.tokenSet
	})
	const totalDocs = docs.length || 2
	const df = new Map()
	for (const d of docs) {
		for (const t of d.tokenSet) {
			df.set(t, (df.get(t) || 0) + 1)
		}
	}
	const idf = new Map()
	for (const [t, count] of df.entries()) {
		let w = Math.log(1 + (totalDocs + 1) / (count + 0.5))
		if (/\d/.test(t)) w *= 1.4
		idf.set(t, w)
	}
	return idf
}

export function computeSimilarity(vecA, vecB, candidateVecs = []) {
	if (!vecA || !vecB) return 0
	if (Array.isArray(vecA) && Array.isArray(vecB)) {
		return dotProduct(vecA, vecB)
	}
	const idf = computeIdfWeights(vecA, vecB, candidateVecs)
	let interW = 0
	let sumA = 0
	let sumB = 0
	if (vecA.tokenSet && vecB.tokenSet) {
		for (const t of vecA.tokenSet) {
			const w = idf.get(t) || 1
			sumA += w
			if (vecB.tokenSet.has(t)) interW += w
		}
		for (const t of vecB.tokenSet) {
			const w = idf.get(t) || 1
			sumB += w
		}
	}
	const minW = Math.min(sumA, sumB)
	const sparseOverlap = minW > 0 ? interW / minW : 0
	let titleInterW = 0
	let titleSumA = 0
	let titleSumB = 0
	const titleMinCount = (vecA.titleSet && vecB.titleSet) ? Math.min(vecA.titleSet.size, vecB.titleSet.size) : 0
	if (titleMinCount >= 4) {
		for (const t of vecA.titleSet) {
			const w = idf.get(t) || 1
			titleSumA += w
			if (vecB.titleSet.has(t)) titleInterW += w
		}
		for (const t of vecB.titleSet) {
			const w = idf.get(t) || 1
			titleSumB += w
		}
	}
	const titleMinW = Math.min(titleSumA, titleSumB)
	const titleSparseOverlap = (titleMinCount >= 4 && titleMinW > 0) ? titleInterW / titleMinW : 0
	const sparseSim = Math.max(sparseOverlap, titleSparseOverlap)
	const fullCos = dotProduct(vecA.fullEmbed, vecB.fullEmbed)
	const titleCos = (vecA.titleEmbed && vecB.titleEmbed && titleMinCount >= 4)
		? dotProduct(vecA.titleEmbed, vecB.titleEmbed)
		: 0
	const denseSim = titleCos > 0 ? Math.max(fullCos, (titleCos * 0.80) + (fullCos * 0.20)) : fullCos
	const raw = (denseSim * 0.65) + (sparseSim * 0.35)
	if (raw > 0.38 && sparseSim >= 0.22 && (denseSim >= 0.68 || titleCos >= 0.68)) {
		return Math.min(1.0, Math.pow(raw, 0.50))
	}
	return raw
}

export function getEffectiveDedupThreshold(topic, engineCfg = loadEngineConfig()) {
	if (topic) {
		const val = topic.dedup_threshold
		if (val !== undefined && val !== null) return Number(val)
	}
	const engineVal = engineCfg ? (engineCfg.semantic_dedup_threshold ?? engineCfg.dedup_threshold) : null
	return Number(engineVal !== undefined && engineVal !== null ? engineVal : 0.78)
}

export function getEffectiveDedupLookback(topic, engineCfg = loadEngineConfig()) {
	if (topic) {
		const val = topic.dedup_lookback_ms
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
		this.maxWords = options.maxWords || 250
		this.threshold = options.threshold !== undefined ? options.threshold : null
		this.lookbackMs = options.lookbackMs !== undefined ? options.lookbackMs : null
		this.articleVectorCache = new Map()
	}

	async getExtractor() {
		return getSharedExtractor(this.model, this.quantized)
	}

	async getEmbedding(text) {
		const extractor = await this.getExtractor()
		const cleanText = text && text.trim() ? text.trim() : "empty document"
		const output = await extractor(cleanText, { pooling: "mean", normalize: true })
		return Array.from(output.data)
	}

	async getArticleVector(article, computeEmbeddings = true) {
		if (!article) return null
		const key = article.id || (article.title + ":" + (article.content || "").slice(0, 100))
		const cached = this.articleVectorCache.get(key)
		if (cached && (!computeEmbeddings || cached.fullEmbed)) {
			return cached
		}
		const text = buildArticleSemanticText(article, this.maxWords)
		if (!text) return null
		if (!computeEmbeddings) {
			return cached || computeFeatureVector(text, article.title || "", null, null)
		}
		const cleanTitle = cleanHeadlineTitle(article.title || "")
		const titleTokens = tokenizeText(cleanTitle)
		const fullEmbed = await this.getEmbedding(text)
		const titleEmbed = titleTokens.length >= 4 ? await this.getEmbedding(cleanTitle) : null
		const vec = computeFeatureVector(text, article.title || "", fullEmbed, titleEmbed)
		this.articleVectorCache.set(key, vec)
		if (this.articleVectorCache.size > 5000) {
			const firstKey = this.articleVectorCache.keys().next().value
			this.articleVectorCache.delete(firstKey)
		}
		return vec
	}

	async checkDuplicate(db, topicRef, article, topicObj = null, inMemoryArticles = []) {
		if (!db || !topicRef || !article) return null
		const parsed = parseTopicId(topicRef)
		const topic = topicObj || (typeof db.topics?.get === "function" ? db.topics.get(parsed.id, parsed.owner_id) : null)
		const effectiveThreshold = this.threshold !== null ? this.threshold : getEffectiveDedupThreshold(topic, this.engineConfig)
		const effectiveLookback = this.lookbackMs !== null ? this.lookbackMs : getEffectiveDedupLookback(topic, this.engineConfig)
		const rawTargetTime = article.published_at || article.ingested_at || article.created_at
		const parsedTargetTime = rawTargetTime ? (typeof rawTargetTime === "number" ? rawTargetTime : new Date(rawTargetTime).getTime()) : Date.now()
		const targetTime = (!isNaN(parsedTargetTime) && parsedTargetTime > 0) ? parsedTargetTime : Date.now()
		const cutoff = targetTime - effectiveLookback
		const recentArticles = (typeof db.articles?.list === "function"
			? db.articles.list({ topic: parsed.id, ownerId: parsed.owner_id, limit: 200, since: cutoff })
			: []) || []
		const allPrevious = [
			...recentArticles,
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
			const rawTs = a.published_at || a.ingested_at || a.evaluated_at
			const timestamp = rawTs ? (typeof rawTs === "number" ? rawTs : new Date(rawTs).getTime()) : 0
			return !timestamp || (timestamp >= cutoff && timestamp <= targetTime)
		})
		if (candidates.length === 0) return null
		const candidateSparseVec = await this.getArticleVector(article, false)
		if (!candidateSparseVec) return null
		const sparseEntries = []
		for (const prev of candidates) {
			const prevSparse = await this.getArticleVector(prev, false)
			if (prevSparse) sparseEntries.push({ article: prev, sparseVec: prevSparse })
		}
		if (sparseEntries.length === 0) return null
		const allCandidateVecs = sparseEntries.map(function(e) { return e.sparseVec })
		const idf = computeIdfWeights(candidateSparseVec, candidateSparseVec, allCandidateVecs)
		let sumA = 0
		for (const t of candidateSparseVec.tokenSet) sumA += (idf.get(t) || 1)
		let titleSumA = 0
		for (const t of candidateSparseVec.titleSet) titleSumA += (idf.get(t) || 1)
		const shortlisted = []
		for (const entry of sparseEntries) {
			const vB = entry.sparseVec
			let interW = 0
			let sumB = 0
			for (const t of vB.tokenSet) {
				const w = idf.get(t) || 1
				sumB += w
				if (candidateSparseVec.tokenSet.has(t)) interW += w
			}
			const minW = Math.min(sumA, sumB)
			const sparseOverlap = minW > 0 ? interW / minW : 0
			let titleSparseOverlap = 0
			const titleMinCount = Math.min(candidateSparseVec.titleSet.size, vB.titleSet.size)
			if (titleMinCount >= 4) {
				let titleInterW = 0
				let titleSumB = 0
				for (const t of vB.titleSet) {
					const w = idf.get(t) || 1
					titleSumB += w
					if (candidateSparseVec.titleSet.has(t)) titleInterW += w
				}
				const titleMinW = Math.min(titleSumA, titleSumB)
				titleSparseOverlap = titleMinW > 0 ? titleInterW / titleMinW : 0
			}
			const sparseSim = Math.max(sparseOverlap, titleSparseOverlap)
			if (sparseSim >= 0.22) {
				shortlisted.push(entry.article)
			}
		}
		if (shortlisted.length === 0) return null
		const candidateVec = await this.getArticleVector(article, true)
		if (!candidateVec) return null
		let maxSim = 0
		let bestMatch = null
		for (const prev of shortlisted) {
			const prevVec = await this.getArticleVector(prev, true)
			if (!prevVec) continue
			const sim = computeSimilarity(candidateVec, prevVec, allCandidateVecs)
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
}
