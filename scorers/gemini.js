import { BaseScorer, calculateSignificance } from "./base.js"
import { GoogleGenAI } from "@google/genai"
import { loadEngineConfig } from "../config.js"

const engineConfig = loadEngineConfig()

export class GeminiScorer extends BaseScorer {
	constructor(apiKey = null, model = null, options = {}) {
		super("GeminiScorer")
		const cfg = options.engineConfig || engineConfig
		const envModel = process.env.SCORER_MODEL
		const envConcurrency = process.env.SCORER_CONCURRENCY
		this.apiKey = apiKey || process.env.GEMINI_API_KEY
		this.model = model || envModel || cfg.scorer?.model || "gemini-3.1-flash-lite"
		this.concurrency = (typeof options.concurrency === "number") ? options.concurrency : (envConcurrency ? parseInt(envConcurrency, 10) : (cfg.scorer?.concurrency || 3))
		this.ai = this.apiKey ? new GoogleGenAI({ apiKey: this.apiKey }) : null
	}

	async init() {
	}

	formatUsageSummary(usageMetadata) {
		const timestamp = new Date().toISOString()
		if (!usageMetadata) return `Time: ${timestamp} | Model: ${this.model} | Mode: remote`
		const inTokens = usageMetadata.promptTokenCount ?? usageMetadata.prompt_token_count ?? "?"
		const outTokens = usageMetadata.candidatesTokenCount ?? usageMetadata.candidates_token_count ?? "?"
		const totalTokens = usageMetadata.totalTokenCount ?? usageMetadata.total_token_count ?? "?"
		return `Time: ${timestamp} | Model: ${this.model} | Mode: remote | Tokens: input=${inTokens}, output=${outTokens}, total=${totalTokens}`
	}

	ensureAi() {
		if (!this.ai) {
			if (!this.apiKey && process.env.GEMINI_API_KEY) {
				this.apiKey = process.env.GEMINI_API_KEY
				this.ai = new GoogleGenAI({ apiKey: this.apiKey })
			}
		}
		if (!this.ai) {
			throw new Error("[GeminiScorer] GEMINI_API_KEY environment variable is missing. Please set GEMINI_API_KEY in your .env file.")
		}
	}

	async evaluateProcessing(topicRef, article, processingConfig = {}, context = {}) {
		if (!article) return { match: false, confidence: 0, reason: "No article provided", entities: [] }
		this.ensureAi()
		const ctx = { ...context, processingConfig: processingConfig }
		const { prompt, qualifiedTopic } = this.buildProcessingPrompt(topicRef, article, ctx, this.engineConfig || engineConfig)
		console.log(`[GeminiScorer] Calling AI model (${this.model}) for processing evaluation on ${qualifiedTopic}...`)
		let attempts = 0
		while (attempts < 2) {
			attempts++
			try {
				const startTime = Date.now()
				const response = await this.ai.models.generateContent({
					model: this.model,
					contents: prompt,
					config: {
						responseMimeType: "application/json"
					}
				})
				const text = response.text
				const result = this.safeParseJson(text)
				this.validateProcessingOutput(result)
				const latencyMs = Date.now() - startTime
				result._latencyMs = latencyMs
				result._usage = response.usageMetadata
				const usageStr = this.formatUsageSummary(response.usageMetadata)
				console.log(`[GeminiScorer] AI processing evaluation complete for ${qualifiedTopic}: match=${result.match} (confidence: ${result.confidence})${usageStr ? ` | ${usageStr}` : ""}`)
				return result
			} catch (err) {
				console.error(`[GeminiScorer] Processing evaluation attempt ${attempts} failed:`, err.message)
				if (attempts >= 2) throw err
			}
		}
	}

	async evaluateProcessingBatch(topicRef, articles, processingConfig = {}, context = {}) {
		if (!articles || articles.length === 0) return []
		if (articles.length === 1) {
			const single = await this.evaluateProcessing(topicRef, articles[0], processingConfig, context)
			return [single]
		}
		this.ensureAi()
		const ctx = { ...context, processingConfig: processingConfig }
		const { prompt, qualifiedTopic } = this.buildProcessingBatchPrompt(topicRef, articles, ctx, this.engineConfig || engineConfig)
		console.log(`[GeminiScorer] Calling AI model (${this.model}) for batch processing evaluation of ${articles.length} articles on ${qualifiedTopic}...`)
		let attempts = 0
		while (attempts < 2) {
			attempts++
			try {
				const startTime = Date.now()
				const response = await this.ai.models.generateContent({
					model: this.model,
					contents: prompt,
					config: {
						responseMimeType: "application/json"
					}
				})
				const text = response.text
				const parsed = this.safeParseJson(text)
				const items = Array.isArray(parsed?.results) ? parsed.results : (Array.isArray(parsed) ? parsed : [])
				const latencyMs = Date.now() - startTime
				const usageStr = this.formatUsageSummary(response.usageMetadata)
				const results = articles.map(function(art, idx) {
					const found = items.find(function(it) { return it && it.article_index === idx })
					const fallbackResult = { match: false, confidence: 0, reason: "No evaluation returned in batch", entities: [] }
					const itemResult = found ? { ...found } : fallbackResult
					if (typeof itemResult.match !== "boolean") itemResult.match = false
					if (typeof itemResult.confidence !== "number") itemResult.confidence = itemResult.match ? 0.8 : 0.0
					if (typeof itemResult.reason !== "string") itemResult.reason = itemResult.match ? "Matched batch criteria" : "Ignored in batch"
					const rawEnt = itemResult.entities
					itemResult.entities = Array.isArray(rawEnt) ? rawEnt : (rawEnt ? [rawEnt] : [])
					itemResult._latencyMs = Math.round(latencyMs / articles.length)
					itemResult._usage = response.usageMetadata
					return itemResult
				})
				console.log(`[GeminiScorer] AI batch processing evaluation complete for ${articles.length} articles on ${qualifiedTopic}${usageStr ? ` | ${usageStr}` : ""}`)
				return results
			} catch (err) {
				console.error(`[GeminiScorer] Batch processing evaluation attempt ${attempts} failed:`, err.message)
				if (attempts >= 2) {
					console.warn(`[GeminiScorer] Falling back to sequential evaluation for ${articles.length} articles on ${qualifiedTopic}`)
					return super.evaluateProcessingBatch(topicRef, articles, processingConfig, context)
				}
			}
		}
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		if (!article) return currentThesis
		this.ensureAi()
		const ctx = { ...context, analysisConfig: analysisConfig }
		const { prompt, qualifiedTopic } = this.buildAnalysisPrompt(topicRef, currentThesis, article, ctx, this.engineConfig || engineConfig)
		console.log(`[GeminiScorer] Calling AI model (${this.model}) for analysis on topic ${qualifiedTopic} using article: "${article.title || article.id}"...`)
		let attempts = 0
		while (attempts < 2) {
			attempts++
			try {
				const startTime = Date.now()
				const response = await this.ai.models.generateContent({
					model: this.model,
					contents: prompt,
					config: {
						responseMimeType: "application/json"
					}
				})
				const text = response.text
				const result = this.safeParseJson(text)
				this.validateOutput(result)
				const oldScore = currentThesis ? currentThesis.score : 0.0
				const delta = Math.round(Number(result.score_delta !== undefined ? result.score_delta : (result.score - oldScore)) * 10000) / 10000
				const computedScore = Math.max(-1.0, Math.min(1.0, Math.round((oldScore + delta) * 10000) / 10000))
				result.score_delta = delta
				result.score = computedScore
				result.significance = calculateSignificance(delta)
				const latencyMs = Date.now() - startTime
				result._latencyMs = latencyMs
				result._usage = response.usageMetadata
				const usageStr = this.formatUsageSummary(response.usageMetadata)
				console.log(`[GeminiScorer] AI analysis complete for ${qualifiedTopic}: Delta ${delta > 0 ? "+" : ""}${delta} (New Score: ${computedScore}) [${result.significance}]${usageStr ? ` | ${usageStr}` : ""}`)
				return result
			} catch (err) {
				console.error(`[GeminiScorer] Analysis attempt ${attempts} failed:`, err.message)
				if (attempts >= 2) throw err
			}
		}
	}

	async evaluateThesis(topicRef, currentThesis, article, context = {}) {
		return this.evaluateAnalysis(topicRef, currentThesis, article, context.analysisConfig || {}, context)
	}
}
