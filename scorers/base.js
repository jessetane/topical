import { parseTopicId, toQualifiedTopicId, resolveEffectiveTopic, evaluateFormula } from "../topic.js"
import { loadEngineConfig, loadPromptTemplate } from "../config.js"

const engineConfig = loadEngineConfig()

export function normalizeEntities(rawEntities) {
	if (!rawEntities || typeof rawEntities !== "object") return null
	if (Array.isArray(rawEntities)) {
		const cleaned = []
		for (const item of rawEntities) {
			if (item === null || item === undefined) continue
			if (typeof item === "string") {
				const trimmed = item.trim()
				if (!trimmed || trimmed.toLowerCase() === "null" || trimmed.toLowerCase() === "undefined") continue
				cleaned.push(trimmed)
			} else if (typeof item === "object") {
				const nested = normalizeEntities(item)
				if (nested !== null) cleaned.push(nested)
			} else {
				cleaned.push(item)
			}
		}
		return cleaned.length > 0 ? cleaned : null
	}
	const cleaned = {}
	for (const [k, v] of Object.entries(rawEntities)) {
		if (v === null || v === undefined) continue
		if (typeof v === "string") {
			const trimmed = v.trim()
			if (!trimmed || trimmed.toLowerCase() === "null" || trimmed.toLowerCase() === "undefined") continue
			cleaned[k] = trimmed
		} else if (typeof v === "object") {
			const nested = normalizeEntities(v)
			if (nested !== null) cleaned[k] = nested
		} else {
			cleaned[k] = v
		}
	}
	return Object.keys(cleaned).length > 0 ? cleaned : null
}

function parseFieldSpec(spec) {
	if (spec && typeof spec === "object" && !Array.isArray(spec)) {
		const rawType = typeof spec.type === "string" ? spec.type.toLowerCase().trim() : "string"
		const jsonType = (rawType === "number" || rawType === "integer" || rawType === "boolean") ? rawType : "string"
		const desc = typeof spec.description === "string" ? spec.description.trim() : ""
		return { type: [jsonType, "null"], ...(desc ? { description: desc } : {}) }
	}
	const str = typeof spec === "string" ? spec.trim() : ""
	const m = str.match(/^(string|number|integer|boolean)\b(?:\s*\(([\s\S]*)\)|\s*[:\-–—]\s*([\s\S]*))?$/i)
	if (m) {
		const jsonType = m[1].toLowerCase()
		const desc = (m[2] ?? m[3] ?? "").trim()
		return { type: [jsonType, "null"], ...(desc ? { description: desc } : {}) }
	}
	return { type: ["string", "null"], ...(str ? { description: str } : {}) }
}

export function buildResponseJsonSchema(extractSchema = null) {
	const itemProperties = {
		article_index: { type: "integer" },
		match: { type: "boolean" },
		summary: { type: ["string", "null"] },
		reason: { type: ["string", "null"] },
		confidence: { type: ["number", "null"] }
	}
	const itemRequired = ["article_index", "match"]
	if (extractSchema && typeof extractSchema === "object") {
		const entityProperties = {}
		const entityRequired = []
		if (Array.isArray(extractSchema)) {
			for (const item of extractSchema) {
				if (typeof item === "string" && item.trim()) {
					const name = item.trim()
					entityProperties[name] = { type: ["string", "null"] }
					entityRequired.push(name)
				} else if (item && typeof item === "object" && typeof item.name === "string" && item.name.trim()) {
					const name = item.name.trim()
					entityProperties[name] = parseFieldSpec(item)
					entityRequired.push(name)
				}
			}
		} else {
			const props = (extractSchema.type === "object" && extractSchema.properties && typeof extractSchema.properties === "object")
				? extractSchema.properties
				: extractSchema
			for (const [key, spec] of Object.entries(props)) {
				entityProperties[key] = parseFieldSpec(spec)
				entityRequired.push(key)
			}
		}
		if (entityRequired.length > 0) {
			itemProperties.entities = {
				type: ["object", "null"],
				properties: entityProperties,
				required: entityRequired
			}
		}
	}
	return {
		type: "object",
		properties: {
			results: {
				type: "array",
				items: {
					type: "object",
					properties: itemProperties,
					required: itemRequired
				}
			}
		},
		required: ["results"]
	}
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
		const topicLabel = topic && topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic
		const topicDesc = (topic?.description || "").trim()
		const topicMatch = (topic?.match || "").trim()
		const matchCriteria = (topicDesc && topicMatch && !topicMatch.includes(topicDesc))
			? `${topicDesc} ${topicMatch}`
			: (topicMatch || topicDesc || `Articles directly relevant to ${topicLabel}.`)
		const rawFormula = topic?.score_formula
		const scoreFormula = (typeof rawFormula === "string" && rawFormula.trim()) ? rawFormula : null
		const extractSchema = topic?.extract || null
		const hasScoring = Boolean(scoreFormula || topic?.score)
		let extractionInstructions = ""
		let extractionSchemaJson = ""
		if (extractSchema && typeof extractSchema === "object" && Object.keys(extractSchema).length > 0) {
			extractionInstructions = "Extract the requested entity fields based on the text. If a field is not mentioned in the text, set its value to JSON null (never the string \"null\"). Do not hallucinate.\n\n"
			const schemaIndented = JSON.stringify(extractSchema, null, 2).split("\n").map(function(line, idx) {
				return idx === 0 ? line : `    ${line}`
			}).join("\n")
			extractionSchemaJson = `,\n    "entities": ${schemaIndented}`
		}
		const targetSchema = `{\n    "article_index": 0,\n    "match": true,\n    "summary": "1-sentence summary of extracted event",\n    "confidence": number (0.0 to 1.0)${extractionSchemaJson}\n  }`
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
				.replace("{{target_schema}}", targetSchema)
				.replace("{{extraction_instructions}}", extractionInstructions)
				.replace("{{formatted_articles}}", formattedArticles)
			: `You are an expert quantitative intelligence analyst.\n\nTopic: ${topicLabel}\n\nMatching Criteria:\n${matchCriteria}\n\nTask:\nEvaluate each incoming article statelessly on its own merits against the topic matching criteria.\nRespond ONLY with strict JSON containing a "results" array of objects with 0-based article_index matching [ARTICLE N] headers:\n{\n  "results": [\n    ${targetSchema}\n  ]\n}\n\n${extractionInstructions}Incoming Articles:\n${formattedArticles}`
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
		if (result.reason !== undefined && result.reason !== null && typeof result.reason !== "string") {
			throw new Error("'reason' must be a string")
		}
		if (result.reason === undefined && result.summary === undefined) {
			throw new Error("'reason' must be a string")
		}
		if (result.match === false) {
			result.match = false
			result.score_delta = 0.0
			result.entities = null
			result.reason = typeof result.reason === "string" ? result.reason : (result.match_reason || "Matching criteria not met")
			result.summary = result.reason
			return true
		}
		result.match = true
		if (result.entities !== undefined) {
			result.entities = normalizeEntities(result.entities)
		}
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
		if (options.scoreFormula) {
			result.score_delta = evaluateFormula(options.scoreFormula, result.entities || {})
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
			} catch {
				const firstBrace = clean.indexOf("{")
				const lastBrace = clean.lastIndexOf("}")
				if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
					const sliced = clean.slice(firstBrace, lastBrace + 1)
					try {
						return JSON.parse(sliced)
					} catch {}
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

	async evaluateArticleMultiTopic(article, topicsContextList = []) {
		const resultsMap = new Map()
		if (!article || !Array.isArray(topicsContextList) || topicsContextList.length === 0) return resultsMap
		for (const item of topicsContextList) {
			const qTopic = toQualifiedTopicId(item.topicRef || item.topic)
			const res = await this.evaluateAnalysis(item.topicRef || qTopic, item.currentState || null, article, item.topic || {}, {
				topic: item.topic,
				metadata: { name: item.topic?.name },
				db: item.db || null
			})
			resultsMap.set(qTopic, res)
		}
		return resultsMap
	}
}
