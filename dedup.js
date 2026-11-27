import { parseTopicId } from "./topic.js"
import { loadEngineConfig } from "./config.js"

const STOP_WORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has", "have", "he", "in", "is", "it",
	"its", "of", "on", "or", "says", "said", "say", "that", "the", "their", "they", "this", "to", "was", "were", "will",
	"with", "after", "about", "into", "over", "under", "between", "through", "during", "before", "around", "could",
	"would", "should", "may", "might", "can", "new", "news", "daily", "report", "reports", "reportedly", "more", "than",
	"amid", "while", "despite", "following", "ahead", "headline", "focus"
])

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
	const base = String(rawTitle)
		.replace(/^(\[[^\]]+\]\s*)+/, "")
		.trim()
	const cleaned = base
		.replace(/^(?:update|breaking|live|correction)\s*:\s*/i, "")
		.replace(/^[A-Za-z][A-Za-z\s]{1,22}\s+\|\s+/, "")
		.replace(/\s*\((?:live coverage|live updates|live blog)\)\s*$/i, "")
		.replace(/\s+[\-|]\s+[A-Za-z0-9.&'!\u0600-\u06FF]+(?:\s+[A-Za-z0-9.&'!\u0600-\u06FF]+){0,4}$/, "")
		.trim()
	if (!cleaned) return base
	if (tokenizeText(cleaned).length < 3 && tokenizeText(base).length >= 3) {
		return base
	}
	return cleaned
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
	if (w.endsWith("ial") && w.length > 6) {
		w = w.slice(0, -3)
		if (w === "bacter") w = "bacteria"
	}
	else if (w.endsWith("al") && w.length > 6) w = w.slice(0, -2)
	else if (w.endsWith("er") && w.length > 5 && !w.endsWith("ber") && !w.endsWith("ter") && !w.endsWith("ver") && !w.endsWith("per") && !w.endsWith("fer")) w = w.slice(0, -2)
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

function addCharTrigrams(tokens, map, weight = 0.25) {
	for (const t of tokens) {
		if (t.length < 4) continue
		const padded = `^${t}$`
		for (let i = 0; i <= padded.length - 3; i++) {
			const tri = `#${padded.slice(i, i + 3)}`
			map.set(tri, (map.get(tri) || 0) + weight)
		}
	}
}

const COMMON_PAREN_ACRONYMS = new Set(["us", "usa", "uk", "eu", "un", "ceo", "cfo", "cto", "coo", "ai", "ipo", "etf", "sec", "fed", "fda", "doj", "ftc", "gdp", "cpi", "ppi", "pce", "pmi", "nfp", "yoy", "qoq", "mom", "ap", "afp", "nyt", "wsj", "ft", "bbc", "cnn", "cnbc"])

export function extractParenCodes(rawText) {
	const codes = new Set()
	if (!rawText) return codes
	const matches = String(rawText).matchAll(/\((?:[A-Z]{2,6}\s*:\s*)?([A-Z][A-Z0-9.-]{0,11})\)/g)
	for (const m of matches) {
		const raw = m[1]
		if (/^(?:I|II|III|IV|VI|VII|VIII|IX)$/.test(raw)) continue
		const norm = raw.toLowerCase().replace(/[^a-z0-9]/g, "")
		if (norm.length >= 2 && !STOP_WORDS.has(norm) && !COMMON_PAREN_ACRONYMS.has(norm)) {
			codes.add(norm)
		}
	}
	return codes
}

export function computeFeatureVector(text, titleText = "") {
	const tokens = tokenizeText(text)
	const cleanTitle = cleanHeadlineTitle(titleText)
	const titleTokens = tokenizeText(cleanTitle)
	const parenCodes = extractParenCodes(`${cleanTitle} ${text || ""}`)
	const weights = new Map()
	for (const t of tokens) {
		weights.set(t, (weights.get(t) || 0) + 1.0)
	}
	for (const t of titleTokens) {
		weights.set(t, (weights.get(t) || 0) + 1.5)
	}
	for (let i = 0; i < titleTokens.length - 1; i++) {
		const bigram = `${titleTokens[i]}_${titleTokens[i + 1]}`
		weights.set(bigram, (weights.get(bigram) || 0) + 0.75)
	}
	for (let i = 0; i < tokens.length - 1; i++) {
		const bigram = `${tokens[i]}_${tokens[i + 1]}`
		weights.set(bigram, (weights.get(bigram) || 0) + 0.5)
	}
	addCharTrigrams(tokens, weights, 0.22)
	let normSq = 0
	for (const val of weights.values()) {
		normSq += val * val
	}
	const norm = Math.sqrt(normSq) || 1
	return {
		weights,
		norm,
		tokens,
		titleTokens,
		tokenSet: new Set(tokens),
		titleSet: new Set(titleTokens),
		parenCodes
	}
}

export function computeIdfWeights(vecA, vecB, candidateVecs = []) {
	const bgDocs = (Array.isArray(candidateVecs) ? candidateVecs : []).filter(function(d) {
		return d && d.tokenSet && d !== vecA && d !== vecB
	})
	const bgCount = bgDocs.length
	const df = new Map()
	for (const d of bgDocs) {
		for (const t of d.tokenSet) {
			df.set(t, (df.get(t) || 0) + 1)
		}
	}
	const allTokens = new Set()
	if (vecA && vecA.tokenSet) {
		for (const t of vecA.tokenSet) allTokens.add(t)
	}
	if (vecB && vecB.tokenSet) {
		for (const t of vecB.tokenSet) allTokens.add(t)
	}
	for (const t of df.keys()) allTokens.add(t)
	const idf = new Map()
	for (const t of allTokens) {
		const count = df.get(t) || 0
		let w = Math.log(1 + (bgCount + 2) / (count + 1))
		if (/\d/.test(t)) w *= 1.4
		idf.set(t, w)
	}
	return idf
}

function featureIdfMultiplier(key, idf) {
	if (key.startsWith("#")) return 0.5
	if (key.includes("_") && !/^\d/.test(key)) {
		const sep = key.indexOf("_")
		const p1 = key.slice(0, sep)
		const p2 = key.slice(sep + 1)
		return ((idf.get(p1) || 1) + (idf.get(p2) || 1)) / 2
	}
	return idf.get(key) || 1
}

function computeIdfNorm(weights, idf) {
	let normSq = 0
	for (const [k, tf] of weights.entries()) {
		const val = tf * featureIdfMultiplier(k, idf)
		normSq += val * val
	}
	return Math.sqrt(normSq) || 1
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
	const minTokenCount = (vecA.tokenSet && vecB.tokenSet) ? Math.min(vecA.tokenSet.size, vecB.tokenSet.size) : 0
	const maxTokenCount = (vecA.tokenSet && vecB.tokenSet) ? Math.max(vecA.tokenSet.size, vecB.tokenSet.size) : 0
	const minW = Math.min(sumA, sumB)
	const maxW = Math.max(sumA, sumB)
	const titleMinCount = (vecA.titleSet && vecB.titleSet) ? Math.min(vecA.titleSet.size, vecB.titleSet.size) : 0
	let titleInterW = 0
	let titleSumA = 0
	let titleSumB = 0
	let disjointLead = false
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
		if (vecA.titleTokens && vecB.titleTokens && vecA.titleTokens[0] && vecB.titleTokens[0] && vecA.titleTokens[0] !== vecB.titleTokens[0]) {
			const leadA = vecA.titleTokens[0]
			const leadB = vecB.titleTokens[0]
			if (!vecB.tokenSet.has(leadA) && !vecA.tokenSet.has(leadB)) {
				disjointLead = true
				titleInterW *= 0.35
				interW *= 0.45
			}
		}
	}
	let disjointCodes = false
	if (vecA.parenCodes && vecB.parenCodes && vecA.parenCodes.size > 0 && vecB.parenCodes.size > 0) {
		let sharedCode = false
		for (const c of vecA.parenCodes) {
			if (vecB.parenCodes.has(c) || (vecB.tokenSet && vecB.tokenSet.has(c))) {
				sharedCode = true
				break
			}
		}
		if (!sharedCode) {
			for (const c of vecB.parenCodes) {
				if (vecA.tokenSet && vecA.tokenSet.has(c)) {
					sharedCode = true
					break
				}
			}
		}
		if (!sharedCode) {
			disjointCodes = true
			titleInterW *= 0.35
			interW *= 0.45
		}
	}
	const titleMinW = Math.min(titleSumA, titleSumB)
	const titleSparseOverlap = (titleMinCount >= 4 && titleMinW > 0) ? titleInterW / titleMinW : 0
	const denomW = minTokenCount <= 3 ? maxW : minW
	const sparseOverlap = denomW > 0 ? interW / denomW : 0
	const zeroTitleMatch = titleMinCount >= 4 && titleSparseOverlap < 0.15 && sparseOverlap < 0.85
	const sparseSim = zeroTitleMatch
		? (sparseOverlap * 0.30) + (titleSparseOverlap * 0.70)
		: Math.max(sparseOverlap, titleSparseOverlap)
	if (!vecA.weights || !vecB.weights) return sparseSim
	let dot = 0
	const [smaller, larger] = vecA.weights.size <= vecB.weights.size ? [vecA.weights, vecB.weights] : [vecB.weights, vecA.weights]
	for (const [k, v] of smaller.entries()) {
		const other = larger.get(k)
		if (other !== undefined) {
			const mult = featureIdfMultiplier(k, idf)
			dot += (v * mult) * (other * mult)
		}
	}
	const normA = computeIdfNorm(vecA.weights, idf)
	const normB = computeIdfNorm(vecB.weights, idf)
	const cosine = dot / (normA * normB)
	let raw = (cosine * 0.42) + (sparseSim * 0.58)
	if (disjointLead || disjointCodes) raw *= 0.72
	if (disjointCodes) return raw
	if (raw <= 0.24 || zeroTitleMatch) return raw
	if (minTokenCount <= 3 && (maxTokenCount > 5 || sparseSim < 0.75)) {
		return raw
	}
	if (titleMinCount < 4 && minTokenCount <= 6 && maxTokenCount <= 6 && sparseSim < 0.72) {
		return raw
	}
	return Math.min(1.0, Math.pow(raw, 0.34))
}

export function isStubContentUpgrade(priorArticle, incomingArticle) {
	const oldLen = (priorArticle?.content || "").trim().length
	const newLen = (incomingArticle?.content || "").trim().length
	return oldLen < 400 && newLen > oldLen + 150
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
		this.maxWords = options.maxWords || 250
		this.threshold = options.threshold !== undefined ? options.threshold : null
		this.lookbackMs = options.lookbackMs !== undefined ? options.lookbackMs : null
		this.articleVectorCache = new Map()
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
		if (this.articleVectorCache.size > 2000) {
			const firstKey = this.articleVectorCache.keys().next().value
			this.articleVectorCache.delete(firstKey)
		}
		return vec
	}

	async _findMatches(article, allPrevious, cutoff, targetTime, minSimilarity = 0) {
		if (!allPrevious || allPrevious.length === 0) return []
		const seenIds = new Set()
		const targetKey = article.id || (article.title + ":" + (article.content || "").slice(0, 100))
		const candidates = allPrevious.filter(function(a) {
			if (!a) return false
			const artKey = a.id || (a.title + ":" + (a.content || "").slice(0, 100))
			if (artKey === targetKey || seenIds.has(artKey)) return false
			seenIds.add(artKey)
			const rawTs = a.published_at || a.ingested_at || a.evaluated_at
			const timestamp = rawTs ? (typeof rawTs === "number" ? rawTs : new Date(rawTs).getTime()) : 0
			return !timestamp || (timestamp >= cutoff && timestamp <= targetTime)
		})
		if (candidates.length === 0) return []
		const candidateVec = await this.getArticleVector(article)
		if (!candidateVec) return []
		const prevVecEntries = []
		for (const prev of candidates) {
			const prevVec = await this.getArticleVector(prev)
			if (prevVec) prevVecEntries.push({ article: prev, vec: prevVec })
		}
		const allCandidateVecs = prevVecEntries.map(function(e) { return e.vec })
		const matches = []
		for (const entry of prevVecEntries) {
			const sim = computeSimilarity(candidateVec, entry.vec, allCandidateVecs)
			if (sim > 0 && sim >= minSimilarity) {
				matches.push({ similarity: sim, matchedArticle: entry.article })
			}
		}
		matches.sort(function(a, b) { return b.similarity - a.similarity })
		return matches
	}

	async _findBestMatch(article, allPrevious, cutoff, targetTime) {
		const matches = await this._findMatches(article, allPrevious, cutoff, targetTime, 0)
		return matches[0] || null
	}

	async checkDuplicate(db, topicRef, article, topicObj = null, inMemoryArticles = [], options = {}) {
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
		let matches = await this._findMatches(article, allPrevious, cutoff, targetTime, effectiveThreshold)
		if (matches.length === 0) return null
		if (typeof options?.verifyMatches === "function") {
			const autoConfirmed = []
			const needsVerify = []
			for (const m of matches) {
				if (m.similarity >= 0.94) autoConfirmed.push(m)
				else needsVerify.push(m)
			}
			let verifiedSet = new Set()
			if (needsVerify.length > 0) {
				const res = await options.verifyMatches(needsVerify)
				if (res instanceof Set) verifiedSet = res
			}
			matches = [...autoConfirmed, ...needsVerify.filter(function(m) { return verifiedSet.has(m.matchedArticle) })]
			matches.sort(function(a, b) { return b.similarity - a.similarity })
			if (matches.length === 0) return null
		}
		if (typeof options?.canBypassMatch === "function") {
			let firstUpgrade = null
			for (const m of matches) {
				const decision = options.canBypassMatch(m.matchedArticle, m.similarity, matches)
				if (!decision || !decision.bypass) {
					return {
						isDuplicate: true,
						similarity: m.similarity,
						matchedArticle: m.matchedArticle
					}
				}
				if (!firstUpgrade) {
					firstUpgrade = { match: m, decision }
				}
			}
			if (firstUpgrade) {
				return {
					isDuplicate: false,
					similarity: firstUpgrade.match.similarity,
					matchedArticle: firstUpgrade.match.matchedArticle,
					upgradedFrom: {
						article: firstUpgrade.match.matchedArticle,
						reason: firstUpgrade.decision.reason,
						log: firstUpgrade.decision.log || null
					}
				}
			}
		}
		return {
			isDuplicate: true,
			similarity: matches[0].similarity,
			matchedArticle: matches[0].matchedArticle
		}
	}

	async checkGlobalDuplicate(db, article, options = {}) {
		if (!db || !article) return null
		const effectiveLookback = this.lookbackMs !== null ? this.lookbackMs : getEffectiveDedupLookback(null, this.engineConfig)
		const rawTargetTime = article.published_at || article.ingested_at || article.created_at
		const parsedTargetTime = rawTargetTime ? (typeof rawTargetTime === "number" ? rawTargetTime : new Date(rawTargetTime).getTime()) : Date.now()
		const targetTime = (!isNaN(parsedTargetTime) && parsedTargetTime > 0) ? parsedTargetTime : Date.now()
		const cutoff = targetTime - effectiveLookback
		const maxRoutedSeq = typeof options.maxRoutedSeq === "number" ? options.maxRoutedSeq : Infinity
		const inMemoryRouted = Array.isArray(options.inMemoryRouted) ? options.inMemoryRouted : []
		const routedIdSet = new Set(inMemoryRouted.map(function(a) { return a && a.id }).filter(Boolean))
		const recentDb = (typeof db.articles?.list === "function"
			? db.articles.list({ limit: 200, since: cutoff })
			: []) || []
		const eligibleDb = recentDb.filter(function(a) {
			if (!a) return false
			if (a.id && routedIdSet.has(a.id)) return true
			return typeof a.seq === "number" && a.seq > 0 && a.seq <= maxRoutedSeq
		})
		const allPrevious = [...eligibleDb, ...inMemoryRouted]
		return this._findBestMatch(article, allPrevious, cutoff, targetTime)
	}
}
