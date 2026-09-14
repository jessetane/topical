import { BaseRouter } from "./base.js"
import { GoogleGenAI, Type } from "@google/genai"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"
import { loadPromptTemplate, loadEngineConfig } from "../config.js"

const engineConfig = loadEngineConfig()
const ARTICLE_BATCH_SIZE = (engineConfig.batch_sizes && engineConfig.batch_sizes.router) || 15
const MAX_CANDIDATE_TOPICS = 30

export class GeminiRouter extends BaseRouter {
	constructor(apiKey = process.env.GEMINI_API_KEY, model = engineConfig.default_model || "gemini-3.1-flash-lite") {
		super("GeminiRouter")
		this.apiKey = apiKey
		this.model = model
		this.ai = this.apiKey ? new GoogleGenAI({ apiKey: this.apiKey }) : null
	}

	formatUsageSummary(usageMetadata) {
		const timestamp = new Date().toISOString()
		if (!usageMetadata) return `Time: ${timestamp} | Model: ${this.model} | Mode: remote`
		const inTokens = usageMetadata.promptTokenCount ?? usageMetadata.prompt_token_count ?? "?"
		const outTokens = usageMetadata.candidatesTokenCount ?? usageMetadata.candidates_token_count ?? "?"
		const totalTokens = usageMetadata.totalTokenCount ?? usageMetadata.total_token_count ?? "?"
		return `Time: ${timestamp} | Model: ${this.model} | Mode: remote | Tokens: input=${inTokens}, output=${outTokens}, total=${totalTokens}`
	}

	async routeArticlesBatch(articles, candidateTopicRefs, store = null) {
		if (!articles || articles.length === 0 || !candidateTopicRefs || candidateTopicRefs.length === 0) return new Map()

		const qualifiedTopics = candidateTopicRefs.map(toQualifiedTopicId)
		const topicDetails = []

		for (const qRef of qualifiedTopics) {
			const parsed = parseTopicId(qRef)
			const topic = (store && typeof store.getTopic === "function") ? store.getTopic(parsed.id, parsed.owner_id) : (store instanceof Map ? store.get(qRef) : null)
			const thesis = (store && typeof store.getThesis === "function") ? store.getThesis(parsed.id, parsed.owner_id) : null
			const label = topic && topic.name ? `${qRef} (${topic.name})` : qRef
			const description = topic && topic.description ? topic.description.trim() : ""
			const routingRules = (topic && topic.routing && topic.routing.rules) ? topic.routing.rules : ""
			let drivers = []
			if (thesis && thesis.top_drivers) {
				drivers = Array.isArray(thesis.top_drivers) ? thesis.top_drivers : (typeof thesis.top_drivers === "string" ? JSON.parse(thesis.top_drivers) : [])
			}
			const catalystsStr = drivers.length > 0 ? drivers.join("; ") : ""
			topicDetails.push({ ref: qRef, label: label, description: description, routingRules: routingRules, catalysts: catalystsStr })
		}

		const resultMap = new Map()
		for (const art of articles) {
			resultMap.set(BaseRouter.articleId(art), [])
		}

		// Enforce candidate chunk size <= 30
		for (let t = 0; t < topicDetails.length; t += MAX_CANDIDATE_TOPICS) {
			const topicChunk = topicDetails.slice(t, t + MAX_CANDIDATE_TOPICS)
			const topicChunkRefs = topicChunk.map(function(item) { return item.ref })

			for (let a = 0; a < articles.length; a += ARTICLE_BATCH_SIZE) {
				const articleChunk = articles.slice(a, a + ARTICLE_BATCH_SIZE)
				const chunkResults = await this._routeChunk(articleChunk, topicChunkRefs, topicChunk)
				for (const [key, value] of chunkResults) {
					const existing = resultMap.get(key) || []
					const combined = Array.from(new Set([...existing, ...value]))
					resultMap.set(key, combined)
				}
			}
		}

		for (const art of articles) {
			const id = BaseRouter.articleId(art)
			this.logArticleRoute(art, resultMap.get(id) || [])
		}

		return resultMap
	}

	async _routeChunk(articles, qualifiedTopics, topicDetails = []) {
		const resultMap = new Map()
		const formattedArticles = articles.map(function(art, idx) {
			const snippet = (art.content || "").split(/\s+/).slice(0, 150).join(" ")
			return `[ARTICLE ${idx}] Title: ${art.title || "Untitled"}\nSource: ${art.source || "Unknown"}\nSnippet: ${snippet}`
		}).join("\n\n")

		const topicListStr = topicDetails.map(function(t) {
			const parts = [`- Topic "${t.ref}": ${t.label}`]
			if (t.description) parts.push(`Description: ${t.description}`)
			if (t.catalysts) parts.push(`Active Catalysts: ${t.catalysts}`)
			if (t.routingRules) parts.push(`Guidance: ${t.routingRules}`)
			return parts.join(" | ")
		}).join("\n")

		const template = loadPromptTemplate("router")
		const prompt = template
			? template.replace("{{topic_list}}", topicListStr).replace("{{formatted_articles}}", formattedArticles)
			: `You are ${(process.env.APP_NAME || "Sentinel")}'s high-precision topic intelligence news and event router.\nActive Topics:\n${topicListStr}\n\nNews Articles:\n${formattedArticles}`

		this.logBatchStart(articles.length, qualifiedTopics.length, this.model)

		if (!this.ai) {
			if (!this.apiKey && process.env.GEMINI_API_KEY) {
				this.apiKey = process.env.GEMINI_API_KEY
				this.ai = new GoogleGenAI({ apiKey: this.apiKey })
			}
		}

		if (!this.ai) {
			console.warn("[GeminiRouter] GEMINI_API_KEY missing, returning empty matches.")
			for (const art of articles) {
				resultMap.set(BaseRouter.articleId(art), [])
			}
			return resultMap
		}

		try {
			const response = await this.ai.models.generateContent({
				model: this.model,
				contents: prompt,
				config: {
					responseMimeType: "application/json",
					responseSchema: {
						type: Type.OBJECT,
						properties: {
							results: {
								type: Type.ARRAY,
								items: {
									type: Type.OBJECT,
									properties: {
										article_index: { type: Type.INTEGER },
										impacted_topics: {
											type: Type.ARRAY,
											items: { type: Type.STRING }
										}
									},
									required: ["article_index", "impacted_topics"]
								}
							}
						},
						required: ["results"]
					}
				}
			})

			const result = JSON.parse(response.text)
			const usageStr = this.formatUsageSummary(response.usageMetadata)
			this.logBatchComplete(articles.length, usageStr)

			const items = Array.isArray(result.results) ? result.results : []
			for (const item of items) {
				const idx = item.article_index
				if (typeof idx !== "number" || idx < 0 || idx >= articles.length) continue
				const art = articles[idx]
				const rawTopics = Array.isArray(item.impacted_topics) ? item.impacted_topics : []
				const valid = rawTopics.map(function(t) {
					try { return toQualifiedTopicId(t) } catch (e) { return null }
				}).filter(function(t) {
					return t && qualifiedTopics.includes(t)
				})
				resultMap.set(BaseRouter.articleId(art), valid)
			}

			for (const art of articles) {
				const id = BaseRouter.articleId(art)
				if (!resultMap.has(id)) {
					resultMap.set(id, [])
				}
			}
			return resultMap
		} catch (err) {
			console.error("[GeminiRouter] Batch routing error:", err.message)
			for (const art of articles) {
				resultMap.set(BaseRouter.articleId(art), [])
			}
			return resultMap
		}
	}
}
