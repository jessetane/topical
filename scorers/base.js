import { Significance } from "../types.js"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"
import { loadPromptTemplate, loadEngineConfig, getScorerMaxWords } from "../config.js"

const engineConfig = loadEngineConfig()

export function calculateSignificance(scoreDelta, thresholds = engineConfig.significance_thresholds) {
	const absDelta = Math.abs(Number(scoreDelta) || 0)
	const th = thresholds || { critical: 0.25, major: 0.15, moderate: 0.08, low: 0.03 }
	if (absDelta >= (th.critical ?? 0.25)) return Significance.CRITICAL
	if (absDelta >= (th.major ?? 0.15)) return Significance.MAJOR
	if (absDelta >= (th.moderate ?? 0.08)) return Significance.MODERATE
	return Significance.LOW
}

export function normalizeEntities(rawEntities) {
	if (!rawEntities) return []
	if (Array.isArray(rawEntities)) return rawEntities.map(String)
	if (typeof rawEntities === "object") {
		return Object.values(rawEntities).filter(Boolean).map(String)
	}
	return [String(rawEntities)]
}

export class BaseScorer {
	constructor(name) {
		this.name = name
	}

	buildProcessingPrompt(topicRef, article, context = {}, config = engineConfig) {
		const parsed = parseTopicId(topicRef)
		const qualifiedTopic = toQualifiedTopicId(parsed)
		const topic = context.topic || context.metadata || { id: parsed.id, name: parsed.id }
		const topicLabel = topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic
		const maxWords = getScorerMaxWords(article, config)
		const contentSnippet = (article.content || "").split(/\s+/).slice(0, maxWords).join(" ")
		const formattedArticle = `Source: ${article.source || ""}\nTitle: ${article.title || ""}\nPublished At: ${article.published_at ? new Date(article.published_at).toISOString() : ""}\nContent: ${contentSnippet}`
		const processingConfig = context.processingConfig || (topic.processing || {})
		const criteria = processingConfig.rules || topic.description || ""
		const extractSchema = processingConfig.extract || null
		let extractionInstructions = ""
		let extractionSchemaJson = ""
		if (extractSchema && typeof extractSchema === "object" && Object.keys(extractSchema).length > 0) {
			extractionInstructions = "If match is true, extract the requested entity fields based on the text. If a field is not mentioned in the article, set its value to null. Do not hallucinate or guess."
			const schemaIndented = JSON.stringify(extractSchema, null, 4).split("\n").map(function(line, idx) {
				return idx === 0 ? line : `  ${line}`
			}).join("\n")
			extractionSchemaJson = `,\n  "entities": ${schemaIndented}`
		}
		const template = loadPromptTemplate("processing")
		const prompt = template
			? template
				.replaceAll("{{topic_label}}", topicLabel)
				.replaceAll("{{criteria}}", criteria)
				.replaceAll("{{extraction_instructions}}", extractionInstructions ? `${extractionInstructions}\n` : "")
				.replaceAll("{{extraction_schema_json}}", extractionSchemaJson)
				.replaceAll("{{formatted_article}}", formattedArticle)
			: `You are an expert intelligence detector and structured information extractor.\nEvaluate incoming article for Topic "${topicLabel}".`
		return {
			prompt,
			qualifiedTopic,
			topicLabel
		}
	}

	buildProcessingBatchPrompt(topicRef, articles, context = {}, config = engineConfig) {
		const parsed = parseTopicId(topicRef)
		const qualifiedTopic = toQualifiedTopicId(parsed)
		const topic = context.topic || context.metadata || { id: parsed.id, name: parsed.id }
		const topicLabel = topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic
		const processingConfig = context.processingConfig || (topic.processing || {})
		const criteria = processingConfig.rules || topic.description || ""
		const extractSchema = processingConfig.extract || null
		let extractionInstructions = ""
		let extractionSchemaJson = ""
		if (extractSchema && typeof extractSchema === "object" && Object.keys(extractSchema).length > 0) {
			extractionInstructions = "If match is true, extract the requested entity fields based on the text. If a field is not mentioned in the article, set its value to null. Do not hallucinate or guess."
			const schemaIndented = JSON.stringify(extractSchema, null, 4).split("\n").map(function(line, idx) {
				return idx === 0 ? line : `    ${line}`
			}).join("\n")
			extractionSchemaJson = `,\n    "entities": ${schemaIndented}`
		}
		const formattedArticles = articles.map(function(article, idx) {
			const maxWords = getScorerMaxWords(article, config)
			const contentSnippet = (article.content || "").split(/\s+/).slice(0, maxWords).join(" ")
			return `[ARTICLE ${idx}]\nSource: ${article.source || ""}\nTitle: ${article.title || ""}\nPublished At: ${article.published_at ? new Date(article.published_at).toISOString() : ""}\nContent: ${contentSnippet}`
		}).join("\n\n")
		const prompt = `You are an expert intelligence detector and structured information extractor.\n\nTopic: ${topicLabel}\n\nMatching Criteria:\n${criteria}\n${extractionInstructions ? `${extractionInstructions}\n` : ""}Task:\nEvaluate each incoming article against the topic matching criteria independently.\nRespond ONLY with strict JSON containing a "results" array of evaluation objects with 0-based article_index matching the [ARTICLE N] headers:\n{\n  "results": [\n    {\n      "article_index": 0,\n      "match": boolean,\n      "confidence": number (0.0 to 1.0),\n      "reason": "1-sentence explanation of why it matched or was ignored"${extractionSchemaJson ? extractionSchemaJson : ""}\n    }\n  ]\n}\n\nIncoming Articles:\n${formattedArticles}`
		return {
			prompt,
			qualifiedTopic,
			topicLabel
		}
	}

	buildAnalysisPrompt(topicRef, currentThesis, article, context = {}, config = engineConfig) {
		const parsed = parseTopicId(topicRef)
		const qualifiedTopic = toQualifiedTopicId(parsed)
		const topic = context.topic || context.metadata || { id: parsed.id, name: parsed.id }
		const analysisConfig = context.analysisConfig || (topic.analysis || {})
		const customScoringPrompt = analysisConfig.rules || ""
		const topicLabel = topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic
		let lastEvaluatedAt = context.lastEvaluatedAt || null
		let ageStr = "never"
		if (currentThesis && currentThesis.updated_at) {
			const diffMs = Date.now() - currentThesis.updated_at
			const diffMins = Math.max(0, Math.round(diffMs / 60000))
			if (diffMins < 60) ageStr = `${diffMins}m ago`
			else if (diffMins < 1440) ageStr = `${Math.round(diffMins / 60)}h ago`
			else ageStr = `${Math.round(diffMins / 1440)}d ago`
		}
		let topDrivers = []
		if (currentThesis && currentThesis.top_drivers) {
			if (Array.isArray(currentThesis.top_drivers)) {
				topDrivers = currentThesis.top_drivers
			} else if (typeof currentThesis.top_drivers === "string") {
				try { topDrivers = JSON.parse(currentThesis.top_drivers) } catch (e) { topDrivers = [] }
			}
		}
		const driversBlock = topDrivers.length > 0
			? `- Active Catalysts:\n${topDrivers.map(function(d) { return `  * ${d}` }).join("\n")}`
			: `- Active Catalysts: None registered`
		const maxWords = getScorerMaxWords(article, config)
		const contentSnippet = (article.content || "").split(/\s+/).slice(0, maxWords).join(" ")
		const formattedArticle = `Source: ${article.source || ""}\nTitle: ${article.title || ""}\nPublished At: ${article.published_at ? new Date(article.published_at).toISOString() : ""}\nContent: ${contentSnippet}`
		const template = loadPromptTemplate("scorer")
		const customRules = customScoringPrompt ? `Custom Topic Scoring Rules:\n${customScoringPrompt}\n` : ""
		const predateNote = (lastEvaluatedAt && article.published_at && article.published_at < lastEvaluatedAt)
			? `\nNote: This article (published ${new Date(article.published_at).toISOString()}) predates the most recently evaluated article (published ${new Date(lastEvaluatedAt).toISOString()}). The current thesis already reflects newer developments. Consider whether this article's impact is already priced into the current score and temper your adjustment accordingly — stale or already-absorbed news should produce minimal score movement.\n`
			: ""
		const prompt = template
			? template
				.replaceAll("{{topic_label}}", topicLabel)
				.replaceAll("{{custom_rules}}", customRules)
				.replaceAll("{{current_score}}", String(currentThesis ? currentThesis.score : 0.0))
				.replaceAll("{{current_confidence}}", String(currentThesis ? currentThesis.confidence : 0.0))
				.replaceAll("{{last_updated}}", ageStr)
				.replaceAll("{{current_thesis}}", currentThesis ? currentThesis.thesis_summary : "No prior thesis state.")
				.replaceAll("{{active_catalysts}}", driversBlock)
				.replaceAll("{{formatted_article}}", formattedArticle)
				.replaceAll("{{predate_note}}", predateNote)
			: `You are an expert quantitative intelligence engine and stateful sentiment analyst.\nEvaluate incoming article for Topic "${topicLabel}".`
		return {
			prompt,
			qualifiedTopic,
			topicLabel
		}
	}

	buildScoringPrompt(topicRef, currentThesis, article, context = {}, config = engineConfig) {
		return this.buildAnalysisPrompt(topicRef, currentThesis, article, context, config)
	}

	validateProcessingOutput(result) {
		if (typeof result !== "object" || result === null) {
			throw new Error("Processing output must be a valid JSON object")
		}
		if (typeof result.match !== "boolean") {
			throw new Error("Processing output 'match' field must be a boolean")
		}
		if (typeof result.confidence !== "number" || result.confidence < 0.0 || result.confidence > 1.0) {
			throw new Error("Processing output 'confidence' must be a number between 0.0 and 1.0")
		}
		if (typeof result.reason !== "string") {
			throw new Error("Processing output 'reason' must be a string")
		}
		const rawEntities = result.entities
		result.entities = Array.isArray(rawEntities) ? rawEntities : (rawEntities ? [rawEntities] : [])
		return true
	}

	safeParseJson(text) {
		if (!text || typeof text !== "string") {
			throw new Error("Empty or invalid response received from inference provider")
		}
		let clean = text.trim()
		try {
			return JSON.parse(clean)
		} catch (directErr) {
			if (clean.startsWith("```json")) {
				clean = clean.replace(/^```json\s*/, "").replace(/\s*```$/, "")
			} else if (clean.startsWith("```")) {
				clean = clean.replace(/^```\s*/, "").replace(/\s*```$/, "")
			}
			try {
				return JSON.parse(clean)
			} catch (fenceErr) {
				const firstBrace = clean.indexOf("{")
				const lastBrace = clean.lastIndexOf("}")
				if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
					const sliced = clean.slice(firstBrace, lastBrace + 1)
					try {
						return JSON.parse(sliced)
					} catch (sliceErr) {}
				}
				throw new Error(`Failed to parse valid JSON from model response: ${directErr.message}. Raw output snippet: ${text.slice(0, 150)}`)
			}
		}
	}

	validateOutput(result) {
		if (typeof result !== "object" || result === null) {
			throw new Error("Scorer output must be a valid JSON object")
		}
		if (typeof result.score_delta !== "number" && typeof result.score !== "number") {
			throw new Error("score_delta must be a number representing the sentiment shift")
		}
		if (typeof result.confidence !== "number" || result.confidence < 0.0 || result.confidence > 1.0) {
			throw new Error("Confidence must be a number between 0.0 and 1.0")
		}
		if (!result.significance) {
			result.significance = calculateSignificance(result.score_delta)
		} else {
			const validSignificance = Object.values(Significance).concat(["MEDIUM", "HIGH"])
			if (validSignificance.includes(result.significance)) {
				if (result.significance === "MEDIUM") result.significance = Significance.MODERATE
				if (result.significance === "HIGH") result.significance = Significance.MAJOR
			} else {
				throw new Error(`significance must be one of ${Object.values(Significance).join(", ")}`)
			}
		}
		if (typeof result.reason !== "string") {
			throw new Error("reason must be a string explaining the symbol evaluation rationale")
		}
		return true
	}

	async init() {
	}

	shutdown() {
	}

	async evaluateProcessing(topicRef, article, processingConfig = {}, context = {}) {
		throw new Error("evaluateProcessing must be implemented by concrete scorer provider")
	}

	async evaluateProcessingBatch(topicRef, articles, processingConfig = {}, context = {}) {
		if (!articles || articles.length === 0) return []
		const results = []
		for (const article of articles) {
			const res = await this.evaluateProcessing(topicRef, article, processingConfig, context)
			results.push(res)
		}
		return results
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		throw new Error("evaluateAnalysis must be implemented by concrete scorer provider")
	}

	async evaluateThesis(symbol, currentThesis, article, context = {}) {
		return this.evaluateAnalysis(symbol, currentThesis, article, context.analysisConfig || {}, context)
	}
}

