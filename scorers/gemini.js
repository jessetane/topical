import { GoogleGenAI } from "@google/genai"
import { BaseScorer, buildResponseJsonSchema } from "./base.js"
import { loadEngineConfig } from "../config.js"

const engineConfig = loadEngineConfig()

export class GeminiScorer extends BaseScorer {
	constructor(apiKey = null, model = null, options = {}) {
		super("GeminiScorer")
		const cfg = options.engineConfig || engineConfig
		const envKey = process.env.SCORER_API_KEY || process.env.GEMINI_API_KEY
		const envModel = process.env.SCORER_MODEL
		const envConcurrency = process.env.SCORER_CONCURRENCY
		this.apiKey = apiKey || envKey || cfg.scorer?.api_key || cfg.gemini?.api_key || ""
		const cfgScorerModel = (cfg.scorer?.provider || "gemini").toLowerCase().trim() === "gemini" ? cfg.scorer?.model : null
		this.model = model || envModel || cfgScorerModel || cfg.gemini?.model || "gemini-2.5-flash"
		this.concurrency = (typeof options.concurrency === "number") ? options.concurrency : (envConcurrency ? parseInt(envConcurrency, 10) : (cfg.scorer?.concurrency || 3))
		this.engineConfig = cfg
		this.ai = null
	}

	ensureAi() {
		if (this.ai) return
		const key = this.apiKey || process.env.SCORER_API_KEY || process.env.GEMINI_API_KEY
		if (!key) {
			throw new Error("[GeminiScorer] No API key available. Please provide an API key or set GEMINI_API_KEY.")
		}
		this.ai = new GoogleGenAI({ apiKey: key })
	}

	formatUsageSummary(usage, latencyMs = null) {
		if (!usage) return latencyMs ? `${latencyMs}ms` : ""
		const promptTokens = usage.promptTokenCount || 0
		const candidatesTokens = usage.candidatesTokenCount || 0
		const totalTokens = usage.totalTokenCount || (promptTokens + candidatesTokens)
		const parts = [`${totalTokens} tokens (${promptTokens} in / ${candidatesTokens} out)`]
		if (latencyMs) parts.push(`${latencyMs}ms`)
		return parts.join(" | ")
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		if (!article) return currentThesis
		const batch = await this.evaluateAnalysisBatch(topicRef, currentThesis, [article], analysisConfig, context)
		return (batch && batch.length > 0) ? batch[0] : null
	}

	async evaluateAnalysisBatch(topicRef, currentThesis, articles, analysisConfig = {}, context = {}) {
		if (!articles || articles.length === 0) return []
		this.ensureAi()
		const ctx = { ...context, topic: context.topic || analysisConfig }
		const { prompt, qualifiedTopic, scoreFormula, extractSchema } = this.buildAnalysisPrompt(topicRef, currentThesis, articles, ctx, this.engineConfig || engineConfig)
		const responseJsonSchema = buildResponseJsonSchema(extractSchema)
		console.log(`[GeminiScorer] Calling AI model (${this.model}) for analysis on topic ${qualifiedTopic} (${articles.length} article(s))...`)
		let attempts = 0
		while (attempts < 2) {
			attempts++
			try {
				const startTime = Date.now()
				const response = await this.ai.models.generateContent({
					model: this.model,
					contents: prompt,
					config: {
						responseMimeType: "application/json",
						responseJsonSchema: responseJsonSchema
					}
				})
				const text = response.text
				const parsedJson = this.safeParseJson(text)
				const rawResults = Array.isArray(parsedJson.results) ? parsedJson.results : (Array.isArray(parsedJson) ? parsedJson : [parsedJson])
				const latencyMs = Date.now() - startTime
				const usageStr = this.formatUsageSummary(response.usageMetadata, latencyMs)
				const results = []
				for (let i = 0; i < articles.length; i++) {
					const matchedObj = rawResults.find(function(r) { return r && (r.article_index === i || r.index === i) }) || rawResults[i] || { match: false, reason: "No result returned for article index" }
					const cloned = { ...matchedObj }
					this.validateAnalysisOutput(cloned, { scoreFormula: scoreFormula })
					cloned._latencyMs = latencyMs
					cloned._usage = response.usageMetadata
					results.push(cloned)
				}
				console.log(`[GeminiScorer] AI analysis complete for ${qualifiedTopic} (${articles.length} article(s)) | ${usageStr}`)
				return results
			} catch (err) {
				console.error(`[GeminiScorer] Analysis attempt ${attempts} failed:`, err.message)
				if (attempts >= 2) throw err
			}
		}
	}
}
