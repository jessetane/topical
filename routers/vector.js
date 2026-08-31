import { pipeline, env } from "@xenova/transformers"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { BaseRouter } from "./base.js"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"
import { loadEngineConfig } from "../config.js"
import { DefaultTypeConfigs, DefaultTopicConfig } from "../types.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
env.cacheDir = join(__dirname, "../var/cache/transformers")

const engineConfig = loadEngineConfig()

export function buildTopicSemanticProfile(topic) {
	const name = (topic && topic.name) ? topic.name : (topic ? topic.id : "")
	const id = topic ? topic.id : ""
	const queries = (topic && topic.queries_json) ? (typeof topic.queries_json === "string" ? JSON.parse(topic.queries_json) : topic.queries_json) : {}
	const rawKeywords = queries.keywords || []
	const keywords = rawKeywords.filter(function(k) { return k && !k.startsWith("$") }).join(", ")
	const description = (topic && topic.description) ? topic.description : ""

	const parts = []
	if (name && name !== id) {
		parts.push(`${name} (${id})`)
	} else if (id) {
		parts.push(id)
	}
	if (description) parts.push(description.trim().replace(/\.+$/, ""))
	if (keywords) parts.push(keywords.trim().replace(/\.+$/, ""))

	return parts.join(". ").trim()
}

export function getEffectiveThreshold(topic, engineCfg = engineConfig, typeConfigMap = DefaultTypeConfigs) {
	const topicCfg = topic && topic.config_json
	if (topicCfg) {
		const val = topicCfg.relevance_threshold ?? topicCfg.min_relevance ?? topicCfg.threshold ?? topicCfg.pickiness
		if (val !== undefined && val !== null) return Number(val)
	}
	const type = topic && topic.type
	const typeCfg = (typeConfigMap && typeConfigMap[type]) || (DefaultTopicConfig && DefaultTopicConfig[type])
	if (typeCfg) {
		const val = typeCfg.relevance_threshold ?? typeCfg.min_relevance ?? typeCfg.threshold ?? typeCfg.pickiness
		if (val !== undefined && val !== null) return Number(val)
	}
	const engineVal = engineCfg ? (engineCfg.relevance_threshold ?? engineCfg.router?.relevance_threshold ?? engineCfg.min_relevance ?? engineCfg.threshold ?? engineCfg.pickiness) : null
	return Number(engineVal !== undefined && engineVal !== null ? engineVal : 0.25)
}

export const getEffectivePickiness = getEffectiveThreshold

export function buildArticleSemanticText(article, maxWords = null) {
	if (!article) return ""
	const limit = typeof maxWords === "number" && maxWords > 0
		? maxWords
		: (engineConfig && engineConfig.router && typeof engineConfig.router.max_words === "number" ? engineConfig.router.max_words : 250)
	const title = (article.title || "").trim()
	const content = (article.content || "").trim()

	const cleanTitle = title.toLowerCase().replace(/[^a-z0-9]/g, "")
	const cleanContent = content.toLowerCase().replace(/[^a-z0-9]/g, "")
	const isDuplicate = !content || (cleanTitle && cleanContent && (cleanTitle === cleanContent || cleanContent.startsWith(cleanTitle) || cleanTitle.startsWith(cleanContent)))

	const snippet = !isDuplicate ? content.split(/\s+/).slice(0, limit).join(" ").trim() : ""
	if (title && snippet) return `${title}\n${snippet}`
	return title || snippet || ""
}

export function dotProduct(vecA, vecB) {
	if (!vecA || !vecB || vecA.length !== vecB.length) return 0
	let sum = 0
	for (let i = 0; i < vecA.length; i++) {
		sum += vecA[i] * vecB[i]
	}
	return sum
}

let sharedExtractorPromise = null

export async function getSharedExtractor(model = "Xenova/all-MiniLM-L6-v2", quantized = true) {
	if (!sharedExtractorPromise) {
		sharedExtractorPromise = pipeline("feature-extraction", model, { quantized: quantized })
	}
	return sharedExtractorPromise
}

export class VectorRouter extends BaseRouter {
	constructor(options = {}) {
		super("VectorRouter")
		this.model = options.model || (engineConfig.router && engineConfig.router.model) || "Xenova/all-MiniLM-L6-v2"
		this.quantized = options.quantized !== undefined ? options.quantized : ((engineConfig.router && engineConfig.router.quantized) !== undefined ? engineConfig.router.quantized : true)
		this.engineConfig = options.engineConfig || engineConfig
		this.maxWords = options.maxWords || (this.engineConfig.router && this.engineConfig.router.max_words) || 250
		this.topK = options.topK !== undefined ? options.topK : (this.engineConfig.router && this.engineConfig.router.top_k !== undefined ? this.engineConfig.router.top_k : null)
		this.topKMargin = options.topKMargin !== undefined ? options.topKMargin : (this.engineConfig.router && this.engineConfig.router.top_k_margin !== undefined ? this.engineConfig.router.top_k_margin : null)
		this.topicVectorCache = new Map()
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

	async countTokens(text) {
		const extractor = await this.getExtractor()
		if (extractor && extractor.tokenizer) {
			const cleanText = text && text.trim() ? text.trim() : "empty document"
			const tokens = extractor.tokenizer.encode(cleanText)
			return Array.isArray(tokens) ? tokens.length : (tokens && tokens.input_ids ? tokens.input_ids.data.length : 0)
		}
		return 0
	}

	formatUsageSummary(inTokens = 0, outTokens = 0, elapsedMs = null, perArticleMs = null) {
		const timestamp = new Date().toISOString()
		const latencyStr = elapsedMs !== null ? ` | Latency: ${elapsedMs}ms (${perArticleMs}ms/art)` : ""
		return `Time: ${timestamp}${latencyStr} | Model: ${this.model} | Mode: local | Tokens: input=${inTokens}, output=${outTokens}, total=${inTokens + outTokens}`
	}

	async getTopicVector(topic) {
		const qualified = toQualifiedTopicId(`${topic.owner_id || "global"}/${topic.id}`)
		const profileText = buildTopicSemanticProfile(topic)
		const cached = this.topicVectorCache.get(qualified)
		if (cached && cached.profileText === profileText) {
			return cached.vector
		}
		const vector = await this.getEmbedding(profileText)
		this.topicVectorCache.set(qualified, { profileText: profileText, vector: vector })
		return vector
	}

	invalidateTopicCache(topicRef) {
		if (!topicRef) {
			this.topicVectorCache.clear()
			return
		}
		try {
			const qualified = toQualifiedTopicId(topicRef)
			this.topicVectorCache.delete(qualified)
		} catch (e) {}
	}

	async routeArticlesBatch(articles, candidateTopicRefs, store = null) {
		if (!articles || articles.length === 0 || !candidateTopicRefs || candidateTopicRefs.length === 0) {
			return new Map()
		}

		const startTime = performance.now()
		const qualifiedTopics = candidateTopicRefs.map(toQualifiedTopicId)
		const topicEntries = []
		let inputTokens = 0

		for (const qRef of qualifiedTopics) {
			const parsed = parseTopicId(qRef)
			let topic = null
			if (store && typeof store.getTopic === "function") {
				topic = store.getTopic(parsed.id, parsed.owner_id)
			} else if (store instanceof Map) {
				topic = store.get(qRef)
			}
			if (!topic) {
				topic = { id: parsed.id, owner_id: parsed.owner_id, type: "EQUITY" }
			}
			const profileText = buildTopicSemanticProfile(topic)
			const cached = this.topicVectorCache.get(qRef)
			if (!cached || cached.profileText !== profileText) {
				inputTokens += await this.countTokens(profileText)
			}
			const vector = await this.getTopicVector(topic)
			const threshold = getEffectiveThreshold(topic, this.engineConfig)
			topicEntries.push({ ref: qRef, topic: topic, vector: vector, threshold: threshold })
		}

		this.logBatchStart(articles.length, qualifiedTopics.length, this.model)
		const resultMap = new Map()

		for (const art of articles) {
			const artId = BaseRouter.articleId(art)
			const artText = buildArticleSemanticText(art, this.maxWords)
			if (!artText) {
				resultMap.set(artId, [])
				this.logArticleRoute(art, [])
				continue
			}

			const artVector = await this.getEmbedding(artText)
			inputTokens += await this.countTokens(artText)
			const scored = []
			for (const tEntry of topicEntries) {
				const similarity = dotProduct(artVector, tEntry.vector)
				if (similarity >= tEntry.threshold) {
					scored.push({ ref: tEntry.ref, similarity: similarity })
				}
			}

			scored.sort(function(a, b) { return b.similarity - a.similarity })

			let matched = []
			if (scored.length > 0) {
				const topScore = scored[0].similarity
				const topKLimit = (this.topK !== null && this.topK !== undefined) ? this.topK : scored.length
				matched = scored
					.filter(function(item, idx) {
						if (idx === 0) return true
						if (idx >= topKLimit) return false
						if (this.topKMargin !== null && this.topKMargin !== undefined) {
							return (topScore - item.similarity) <= this.topKMargin
						}
						return true
					}.bind(this))
					.map(function(item) { return item.ref })
			}

			resultMap.set(artId, matched)
			this.logArticleRoute(art, matched)
		}

		const elapsedMs = (performance.now() - startTime).toFixed(1)
		const perArticleMs = (elapsedMs / articles.length).toFixed(1)
		const usageSummary = this.formatUsageSummary(inputTokens, 0, elapsedMs, perArticleMs)
		this.logBatchComplete(articles.length, usageSummary)

		return resultMap
	}
}
