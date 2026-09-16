import { GoogleGenAI } from "@google/genai"
import { BaseScorer } from "./base.js"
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
		this.model = model || envModel || cfg.scorer?.model || cfg.gemini?.model || "gemini-2.5-flash"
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
		this.ensureAi()
		const ctx = { ...context, analysisConfig: analysisConfig }
		const { prompt, qualifiedTopic, scoreFormula } = this.buildAnalysisPrompt(topicRef, currentThesis, article, ctx, this.engineConfig || engineConfig)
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
				this.validateAnalysisOutput(result, { scoreFormula: scoreFormula })
				const oldScore = currentThesis ? currentThesis.score : 0.0
				const delta = result.score_delta !== undefined ? result.score_delta : 0.0
				const computedScore = Math.max(-1.0, Math.min(1.0, Math.round((oldScore + delta) * 10000) / 10000))
				result.score = computedScore
				const latencyMs = Date.now() - startTime
				result._latencyMs = latencyMs
				result._usage = response.usageMetadata
				const usageStr = this.formatUsageSummary(response.usageMetadata, latencyMs)
				console.log(`[GeminiScorer] AI analysis complete for ${qualifiedTopic}: match=${result.match} Delta ${delta > 0 ? "+" : ""}${delta} (New Score: ${computedScore})${usageStr ? ` | ${usageStr}` : ""}`)
				return result
			} catch (err) {
				console.error(`[GeminiScorer] Analysis attempt ${attempts} failed:`, err.message)
				if (attempts >= 2) throw err
			}
		}
	}

	async evaluateAnalysisBatch(topicRef, currentThesis, articles, analysisConfig = {}, context = {}) {
		if (!articles || articles.length === 0) return []
		const results = []
		for (const article of articles) {
			const res = await this.evaluateAnalysis(topicRef, currentThesis, article, analysisConfig, context)
			results.push(res)
		}
		return results
	}
}
