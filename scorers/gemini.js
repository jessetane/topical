import { BaseScorer, calculateSignificance } from "./base.js"
import { GoogleGenAI } from "@google/genai"
import { loadEngineConfig } from "../config.js"

const engineConfig = loadEngineConfig()

export class GeminiScorer extends BaseScorer {
	constructor(apiKey = null, model = null, options = {}) {
		super("GeminiScorer")
		const cfg = options.engineConfig || engineConfig
		const envModel = process.env.SENTINEL_SCORER_MODEL || process.env.SCORER_MODEL
		const envConcurrency = process.env.SENTINEL_SCORER_CONCURRENCY || process.env.SCORER_CONCURRENCY
		this.apiKey = apiKey || process.env.GEMINI_API_KEY
		this.model = model || envModel || cfg.scorer?.model || "gemini-3.1-flash-lite"
		this.concurrency = (typeof options.concurrency === "number") ? options.concurrency : (envConcurrency ? parseInt(envConcurrency, 10) : (cfg.scorer?.concurrency || 3))
		this.ai = this.apiKey ? new GoogleGenAI({ apiKey: this.apiKey }) : null
	}

	async init() {
		// Initialization complete
	}

	formatUsageSummary(usageMetadata) {
		const timestamp = new Date().toISOString()
		if (!usageMetadata) return `Time: ${timestamp} | Model: ${this.model} | Mode: remote`
		const inTokens = usageMetadata.promptTokenCount ?? usageMetadata.prompt_token_count ?? "?"
		const outTokens = usageMetadata.candidatesTokenCount ?? usageMetadata.candidates_token_count ?? "?"
		const totalTokens = usageMetadata.totalTokenCount ?? usageMetadata.total_token_count ?? "?"
		return `Time: ${timestamp} | Model: ${this.model} | Mode: remote | Tokens: input=${inTokens}, output=${outTokens}, total=${totalTokens}`
	}

	async evaluateThesis(topicRef, currentThesis, article, context = {}) {
		if (!article) return currentThesis
		if (!this.ai) {
			if (!this.apiKey && process.env.GEMINI_API_KEY) {
				this.apiKey = process.env.GEMINI_API_KEY
				this.ai = new GoogleGenAI({ apiKey: this.apiKey })
			}
		}
		if (!this.ai) {
			throw new Error("[GeminiScorer] GEMINI_API_KEY environment variable is missing. Please set GEMINI_API_KEY in your .env file.")
		}

		const topic = context.topic || context.metadata
		const evalMode = topic?.eval_mode || topic?.config_json?.eval_mode || "sentiment"

		if (evalMode === "signal") {
			const { prompt, qualifiedTopic } = this.buildSignalPrompt(topicRef, article, context, this.engineConfig || engineConfig)
			console.log(`[GeminiScorer] Calling AI model (${this.model}) to evaluate signal for topic ${qualifiedTopic} using article: "${article.title || article.id}"...`)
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
					this.validateSignalOutput(result)
					const latencyMs = Date.now() - startTime
					result._latencyMs = latencyMs
					result._usage = response.usageMetadata
					const usageStr = this.formatUsageSummary(response.usageMetadata)
					console.log(`[GeminiScorer] AI signal evaluation complete for ${qualifiedTopic}: match=${result.match} (confidence: ${result.confidence})${usageStr ? ` | ${usageStr}` : ""}`)
					return result
				} catch (err) {
					console.error(`[GeminiScorer] Signal evaluation attempt ${attempts} failed:`, err.message)
					if (attempts >= 2) throw err
				}
			}
		}

		const { prompt, qualifiedTopic } = this.buildScoringPrompt(topicRef, currentThesis, article, context, this.engineConfig || engineConfig)

		console.log(`[GeminiScorer] Calling AI model (${this.model}) to evaluate topic ${qualifiedTopic} using article: "${article.title || article.id}"...`)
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
				const result = JSON.parse(text)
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
				console.log(`[GeminiScorer] AI evaluation complete for ${qualifiedTopic}: Delta ${delta > 0 ? "+" : ""}${delta} (New Score: ${computedScore}) [${result.significance}]${usageStr ? ` | ${usageStr}` : ""}`)
				return result
			} catch (err) {
				console.error(`[GeminiScorer] Evaluation attempt ${attempts} failed:`, err.message)
				if (attempts >= 2) throw err
			}
		}
	}
}
