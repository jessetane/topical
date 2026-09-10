import { Significance, DefaultPrompts } from "../types.js"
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

export class BaseScorer {
	constructor(name) {
		this.name = name
	}

	buildScoringPrompt(topicRef, currentThesis, article, context = {}, config = engineConfig) {
		const parsed = parseTopicId(topicRef)
		const qualifiedTopic = toQualifiedTopicId(parsed)
		const topic = context.topic || context.metadata || { id: parsed.id, name: parsed.id, type: "EQUITY" }
		const topicType = topic.type || "EQUITY"
		const topicPrompts = typeof topic.prompts === "object" && topic.prompts !== null ? topic.prompts : (typeof topic.prompts_json === "string" ? (function() { try { return JSON.parse(topic.prompts_json) } catch (e) { return {} } })() : (topic.prompts_json || {}))
		const defaultScoringPrompt = DefaultPrompts[topicType] ? (DefaultPrompts[topicType].evaluation_rules || "") : ""
		const customScoringPrompt = topicPrompts.evaluation_rules || ""
		const topicLabel = topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic

		let lastEvaluatedAt = context.lastEvaluatedAt || null
		let recentLogs = Array.isArray(context.recentLogs) ? context.recentLogs : []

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
		const formattedArticle = `Source: ${article.source}\nTitle: ${article.title}\nPublished At: ${new Date(article.published_at).toISOString()}\nContent: ${contentSnippet}`

		const template = loadPromptTemplate("scorer")
		const domainGuidelines = defaultScoringPrompt ? `Domain Evaluation Guidelines:\n${defaultScoringPrompt}\n` : ""
		const customRules = customScoringPrompt ? `Custom Topic Scoring Rules:\n${customScoringPrompt}\n` : ""
		const predateNote = (lastEvaluatedAt && article.published_at && article.published_at < lastEvaluatedAt)
			? `\nNote: This article (published ${new Date(article.published_at).toISOString()}) predates the most recently evaluated article (published ${new Date(lastEvaluatedAt).toISOString()}). The current thesis already reflects newer developments. Consider whether this article's impact is already priced into the current score and temper your adjustment accordingly — stale or already-absorbed news should produce minimal score movement.\n`
			: ""

		const prompt = template
			? template
				.replaceAll("{{topic_label}}", topicLabel)
				.replaceAll("{{topic_type}}", topicType)
				.replaceAll("{{domain_guidelines}}", domainGuidelines)
				.replaceAll("{{custom_rules}}", customRules)
				.replaceAll("{{current_score}}", String(currentThesis ? currentThesis.score : 0.0))
				.replaceAll("{{current_confidence}}", String(currentThesis ? currentThesis.confidence : 0.0))
				.replaceAll("{{last_updated}}", ageStr)
				.replaceAll("{{current_thesis}}", currentThesis ? currentThesis.thesis_summary : "No prior thesis state.")
				.replaceAll("{{active_catalysts}}", driversBlock)
				.replaceAll("{{formatted_article}}", formattedArticle)
				.replaceAll("{{predate_note}}", predateNote)
			: `You are ${process.env.APP_NAME || "SENTINEL"}, an expert quantitative intelligence engine and stateful sentiment analyst.\nEvaluate incoming article for Topic "${topicLabel}".`

		return {
			prompt,
			qualifiedTopic,
			topicLabel,
			topicType
		}
	}

	buildSignalPrompt(topicRef, article, context = {}, config = engineConfig) {
		const parsed = parseTopicId(topicRef)
		const qualifiedTopic = toQualifiedTopicId(parsed)
		const topic = context.topic || context.metadata || { id: parsed.id, name: parsed.id, type: "CUSTOM" }
		const topicType = topic.type || "CUSTOM"
		const topicLabel = topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic

		const maxWords = getScorerMaxWords(article, config)
		const contentSnippet = (article.content || "").split(/\s+/).slice(0, maxWords).join(" ")
		const formattedArticle = `Source: ${article.source}\nTitle: ${article.title}\nPublished At: ${new Date(article.published_at).toISOString()}\nContent: ${contentSnippet}`

		const rawPrompts = typeof topic.prompts === "object" && topic.prompts !== null ? topic.prompts : (typeof topic.prompts_json === "string" ? (function() { try { return JSON.parse(topic.prompts_json) } catch (e) { return {} } })() : (topic.prompts_json || {}))
		const criteria = rawPrompts.evaluation_rules || topic.description || ""
		const extractSchema = rawPrompts.extract || null

		let extractionInstructions = ""
		let extractionSchemaJson = ""

		if (extractSchema && typeof extractSchema === "object" && Object.keys(extractSchema).length > 0) {
			extractionInstructions = "If match is true, extract the requested entity fields based on the text. If a field is not mentioned in the article, set its value to null. Do not hallucinate or guess."
			const schemaIndented = JSON.stringify(extractSchema, null, 4).split("\n").map(function(line, idx) {
				return idx === 0 ? line : `  ${line}`
			}).join("\n")
			extractionSchemaJson = `,\n  "entities": ${schemaIndented}`
		}

		const template = loadPromptTemplate("signal_evaluator")
		const prompt = template
			? template
				.replaceAll("{{topic_label}}", topicLabel)
				.replaceAll("{{topic_type}}", topicType)
				.replaceAll("{{criteria}}", criteria)
				.replaceAll("{{extraction_instructions}}", extractionInstructions ? `${extractionInstructions}\n` : "")
				.replaceAll("{{extraction_schema_json}}", extractionSchemaJson)
				.replaceAll("{{formatted_article}}", formattedArticle)
			: `You are an expert intelligence detector and structured information extractor.\nEvaluate incoming article for Topic "${topicLabel}".`

		return {
			prompt,
			qualifiedTopic,
			topicLabel,
			topicType
		}
	}

	validateSignalOutput(result) {
		if (typeof result !== "object" || result === null) {
			throw new Error("Signal output must be a valid JSON object")
		}
		if (typeof result.match !== "boolean") {
			throw new Error("Signal output 'match' field must be a boolean")
		}
		if (typeof result.confidence !== "number" || result.confidence < 0.0 || result.confidence > 1.0) {
			throw new Error("Signal output 'confidence' must be a number between 0.0 and 1.0")
		}
		if (typeof result.reason !== "string") {
			throw new Error("Signal output 'reason' must be a string")
		}
		if (result.entities !== undefined && result.entities !== null && typeof result.entities !== "object") {
			throw new Error("Signal output 'entities' must be an object or null")
		}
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
			// Strip markdown fences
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
		// Default no-op
	}

	shutdown() {
		// Default no-op
	}

	async evaluateThesis(symbol, currentThesis, article, context = {}) {
		throw new Error("evaluateThesis must be implemented by concrete scorer provider")
	}
}
