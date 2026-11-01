import { parseTopicId, toQualifiedTopicId } from "../topic.js"
import { resolveEffectiveTopic } from "../resolver.js"
import { loadEngineConfig, loadPromptTemplate } from "../config.js"

const engineConfig = loadEngineConfig()

export function normalizeEntities(rawEntities) {
	if (!rawEntities) return []
	if (Array.isArray(rawEntities)) return rawEntities.map(String)
	if (typeof rawEntities === "object") {
		return Object.values(rawEntities).filter(Boolean).map(String)
	}
	return [String(rawEntities)]
}

export function evaluateFormula(formula, variables = {}) {
	if (!formula || typeof formula !== "string") return 0.0
	const sanitized = formula.replace(/[a-zA-Z_][a-zA-Z0-9_]*/g, function(varName) {
		const val = variables[varName] !== undefined && variables[varName] !== null ? Number(variables[varName]) : 0.0
		return isNaN(val) ? "0.0" : String(val)
	})
	if (!/^[\d\s\+\-\*\/\(\)\.\,]+$/.test(sanitized)) {
		throw new Error(`Invalid score_formula syntax: "${formula}"`)
	}
	try {
		const res = Function(`"use strict"\nreturn (${sanitized})`)()
		const num = Number(res)
		return isNaN(num) ? 0.0 : Math.max(-1.0, Math.min(1.0, Math.round(num * 10000) / 10000))
	} catch (err) {
		throw new Error(`Failed to evaluate score_formula "${formula}": ${err.message}`)
	}
}

export function extractFormulaVariables(formula) {
	if (!formula || typeof formula !== "string") return []
	const matches = formula.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) || []
	const mathKeywords = new Set(["Math", "min", "max", "abs", "round", "floor", "ceil", "avg"])
	return Array.from(new Set(matches.filter(function(v) { return !mathKeywords.has(v) })))
}

export class BaseScorer {
	constructor(name) {
		this.name = name
	}

	buildAnalysisPrompt(topicRef, currentThesis, articles, context = {}, config = engineConfig) {
		const parsed = parseTopicId(topicRef)
		const qualifiedTopic = toQualifiedTopicId(parsed)
		const rawTopic = context.topic || context.metadata || { id: parsed.id, name: parsed.id }
		const topic = (rawTopic && rawTopic.extends) ? resolveEffectiveTopic(rawTopic, context.db || null) : rawTopic
		const analysisConfig = context.analysisConfig || (topic && topic.analysis) || {}
		const topicLabel = topic && topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic
		const matchCriteria = analysisConfig.match || topic.description || `Articles directly relevant to ${topicLabel}.`
		const scoreDeltaRules = (typeof analysisConfig.score_delta === "string" && analysisConfig.score_delta.trim()) ? analysisConfig.score_delta : null
		const scoreFormula = (typeof analysisConfig.score_formula === "string" && analysisConfig.score_formula.trim()) ? analysisConfig.score_formula : null
		const extractSchema = analysisConfig.extract || null
		const hasScoring = Boolean(scoreDeltaRules || scoreFormula)
		let scoringSection = ""
		let extractionInstructions = ""
		let extractionSchemaJson = ""
		if (extractSchema && typeof extractSchema === "object" && Object.keys(extractSchema).length > 0) {
			extractionInstructions = "Extract the requested entity fields based on the text. If a field is not mentioned, set its value to null. Do not hallucinate.\n\n"
			const schemaIndented = JSON.stringify(extractSchema, null, 2).split("\n").map(function(line, idx) {
				return idx === 0 ? line : `    ${line}`
			}).join("\n")
			extractionSchemaJson = `,\n    "entities": ${schemaIndented}`
		}
		if (hasScoring && scoreDeltaRules) {
			scoringSection = `Scoring Rubric:\n${scoreDeltaRules}\n- Source & Author Credibility: Evaluate each article statelessly on its own merits given the topic description, source, and author. Primary regulatory filings (SEC 8-K, 10-Q, 10-K) and institutional journalism (Reuters, Bloomberg, WSJ, CNBC, FT) reporting hard financial figures (revenue/EPS beats or misses, FCF/CapEx surprises, guidance changes) command full deltas, whereas brief social media posts (StockTwits), retail commentary, pundit opinions, and isolated executive pep-talk quotes without net-new hard data receive minimal weight (|score_delta| <= 0.05) or 0.0.\n\n`
		}
		let targetSchema = ""
		if (hasScoring && !scoreFormula) {
			targetSchema = `{\n    "article_index": 0,\n    "match": true,\n    "summary": "1-sentence summary of catalyst or finding",\n    "confidence": number (0.0 to 1.0),\n    "score_delta": number (-1.0 to +1.0 score shift, 0.0 for no shift)${extractionSchemaJson}\n  }`
		} else {
			targetSchema = `{\n    "article_index": 0,\n    "match": true,\n    "summary": "1-sentence summary of extracted event",\n    "confidence": number (0.0 to 1.0)${extractionSchemaJson}\n  }`
		}
		const articleList = Array.isArray(articles) ? articles : [articles]
		const formattedArticles = articleList.map(function(article, idx) {
			const content = (article.content || "").trim()
			const authorLine = article.author ? `\nAuthor: ${article.author}` : ""
			return `[ARTICLE ${idx}]\nSource: ${article.source || ""}${authorLine}\nTitle: ${article.title || ""}\nPublished At: ${article.published_at ? new Date(article.published_at).toISOString() : ""}\nContent: ${content}`
		}).join("\n\n")
		const template = loadPromptTemplate("scorer", config?.configDir)
		const prompt = template
			? template
				.replace("{{topic_label}}", topicLabel)
				.replace("{{match_criteria}}", matchCriteria)
				.replace("{{scoring_section}}", scoringSection)
				.replace("{{state_section}}", "")
				.replace("{{target_schema}}", targetSchema)
				.replace("{{extraction_instructions}}", extractionInstructions)
				.replace("{{formatted_articles}}", formattedArticles)
			: `You are an expert quantitative intelligence analyst.\n\nTopic: ${topicLabel}\n\nMatching Criteria:\n${matchCriteria}\n\n${scoringSection}Task:\nEvaluate each incoming article statelessly on its own merits against the topic matching criteria, source credibility, and author authority.\nRespond ONLY with strict JSON containing a "results" array of objects with 0-based article_index matching [ARTICLE N] headers:\n{\n  "results": [\n    ${targetSchema}\n  ]\n}\n\n${extractionInstructions}Incoming Articles:\n${formattedArticles}`
		return {
			prompt,
			qualifiedTopic,
			topicLabel,
			hasScoring,
			scoreFormula,
			extractSchema
		}
	}

	validateAnalysisOutput(result, options = {}) {
		if (typeof result !== "object" || result === null) {
			throw new Error("Analysis output must be a valid JSON object")
		}
		if (result.match !== undefined && typeof result.match !== "boolean") {
			throw new Error("'match' field must be a boolean")
		}
		if (result.confidence !== undefined && (typeof result.confidence !== "number" || result.confidence < 0 || result.confidence > 1)) {
			throw new Error("'confidence' must be a number between 0.0 and 1.0")
		}
		if (result.reason !== undefined && typeof result.reason !== "string") {
			throw new Error("'reason' must be a string")
		}
		if (result.reason === undefined && result.summary === undefined) {
			throw new Error("'reason' must be a string")
		}
		if (result.match === false) {
			result.match = false
			result.score_delta = 0.0
			result.reason = typeof result.reason === "string" ? result.reason : (result.match_reason || "Matching criteria not met")
			result.summary = result.reason
			return true
		}
		result.match = true
		if (result.confidence !== undefined && result.confidence !== null) {
			result.confidence = Math.max(0.0, Math.min(1.0, Number(result.confidence) || 0.8))
		} else {
			result.confidence = 0.8
		}
		if (result.summary === undefined && result.reason) {
			result.summary = result.reason
		}
		if (!result.reason && result.summary) {
			result.reason = result.summary
		}
		if (options.scoreFormula && result.entities) {
			result.score_delta = evaluateFormula(options.scoreFormula, result.entities)
		} else if (typeof result.score_delta === "number") {
			result.score_delta = Math.max(-1.0, Math.min(1.0, Math.round(Number(result.score_delta) * 10000) / 10000))
		} else if (typeof result.score === "number") {
			result.score_delta = Math.max(-1.0, Math.min(1.0, Math.round(Number(result.score) * 10000) / 10000))
		} else {
			result.score_delta = 0.0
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

	async init() {
	}

	shutdown() {
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		throw new Error("evaluateAnalysis must be implemented by concrete scorer provider")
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
