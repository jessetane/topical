import { BaseScorer, evaluateFormula } from "./base.js"
import { GeminiScorer } from "./gemini.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic } from "../topic.js"
import { resolveEffectiveTopic } from "../resolver.js"
import { loadEngineConfig, getScorerMaxWords } from "../config.js"

const engineConfig = loadEngineConfig()

const JEV_SCORE_CRITERIA = [
	"major negative catalyst (-1.0)",
	"moderate negative catalyst (-0.5)",
	"neutral, immaterial, or noise (0.0)",
	"moderate positive catalyst (+0.5)",
	"major positive catalyst (+1.0)"
]

export class JevScorer extends BaseScorer {
	constructor(apiKey = null, model = null, options = {}) {
		super("JevScorer")
		const cfg = options.engineConfig || engineConfig
		this.endpoint = options.endpoint || process.env.TYPESAFE_ENDPOINT || cfg.scorer?.endpoint || "https://api.typesafe.ai/v1/systemone"
		this.apiKey = apiKey || process.env.TYPESAFE_API_KEY || cfg.scorer?.api_key || ""
		this.model = model || process.env.TYPESAFE_MODEL || cfg.scorer?.model || "jev-latest"
		const envConcurrency = process.env.SCORER_CONCURRENCY
		this.concurrency = typeof options.concurrency === "number" ? options.concurrency : (envConcurrency ? parseInt(envConcurrency, 10) : (cfg.scorer?.concurrency || 10))
		this.maxTopicsPerCall = options.maxTopicsPerCall || cfg.scorer?.max_topics_per_call || 50
		this.engineConfig = cfg
		this.fetchImpl = options.fetch || globalThis.fetch
		this.geminiScorer = options.geminiScorer || new GeminiScorer(options.geminiApiKey || null, options.geminiModel || "gemini-3.1-flash-lite", { engineConfig: cfg })
	}

	_mapJevScoreToDelta(rawScore) {
		if (typeof rawScore !== "number" || isNaN(rawScore)) return 0.0
		const delta = Math.round(((rawScore - 2) / 2) * 10000) / 10000
		const clamped = Math.max(-1.0, Math.min(1.0, delta))
		return Math.abs(clamped) < 0.08 ? 0.0 : clamped
	}

	_buildGroundedSummary(article, topicLabel, scoreDelta) {
		const title = (article?.title || "Article event").trim()
		if (scoreDelta >= 0.5) return `Positive catalyst for ${topicLabel}: ${title}`
		if (scoreDelta > 0) return `Moderate positive signal for ${topicLabel}: ${title}`
		if (scoreDelta <= -0.5) return `Negative catalyst for ${topicLabel}: ${title}`
		if (scoreDelta < 0) return `Moderate negative signal for ${topicLabel}: ${title}`
		return `Evaluated for ${topicLabel}: ${title}`
	}

	async evaluateArticleMultiTopic(article, topicsContextList = []) {
		if (!article || !Array.isArray(topicsContextList) || topicsContextList.length === 0) {
			return new Map()
		}
		const maxWords = getScorerMaxWords(article, this.engineConfig)
		const snippet = (article.content || "").split(/\s+/).slice(0, maxWords).join(" ")
		const stateText = `Title: ${article.title || ""}\nSource: ${article.source || ""}\nPublished At: ${article.published_at ? new Date(article.published_at).toISOString() : ""}\nContent: ${snippet}`
		const allQuestions = {}
		const specs = []
		for (let i = 0; i < topicsContextList.length; i++) {
			const item = topicsContextList[i]
			const rawTopic = item.topic || item
			const topic = rawTopic.extends ? resolveEffectiveTopic(rawTopic, item.db || null) : rawTopic
			const parsed = parseTopicId(item.topicRef || topic)
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const analysisConfig = item.analysisConfig || topic.analysis || {}
			const topicLabel = topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic
			const matchCriteria = topic.match || analysisConfig.match || topic.routing?.match || topic.description || `Articles directly relevant to ${topicLabel}.`
			const scoreDeltaRules = topic.score_delta || analysisConfig.score_delta || null
			const scoreFormula = topic.score_formula || analysisConfig.score_formula || null
			const extractSchema = topic.extract || analysisConfig.extract || null
			const hasScoring = isScoredTopic(topic) || Boolean(scoreDeltaRules || scoreFormula)
			const matchKey = `t_${i}_match`
			const scoreKey = `t_${i}_score`
			allQuestions[matchKey] = {
				type: "noul",
				instructions: `${topicLabel}: ${matchCriteria}`
			}
			if (hasScoring) {
				const rubric = scoreDeltaRules || `Evaluate directional sentiment/price pressure on ${topicLabel}.`
				allQuestions[scoreKey] = {
					type: "score",
					instructions: `${topicLabel} Scoring Rubric: ${rubric}`,
					criteria: JEV_SCORE_CRITERIA
				}
			}
			specs.push({
				index: i,
				qualifiedTopic,
				topic,
				topicLabel,
				currentState: item.currentState || null,
				analysisConfig,
				hasScoring,
				scoreFormula,
				extractSchema,
				matchKey,
				scoreKey,
				threshold: Number(topic.routing?.threshold ?? analysisConfig.threshold ?? 0.5)
			})
		}
		const headers = { "Content-Type": "application/json" }
		const key = this.apiKey || process.env.TYPESAFE_API_KEY
		if (key) {
			headers["Authorization"] = `Bearer ${key}`
		}
		const startTime = Date.now()
		const chunkSize = this.maxTopicsPerCall || 50
		const answers = {}
		for (let c = 0; c < specs.length; c += chunkSize) {
			const specChunk = specs.slice(c, c + chunkSize)
			const chunkQuestions = {}
			for (const spec of specChunk) {
				chunkQuestions[spec.matchKey] = allQuestions[spec.matchKey]
				if (allQuestions[spec.scoreKey]) {
					chunkQuestions[spec.scoreKey] = allQuestions[spec.scoreKey]
				}
			}
			const res = await this.fetchImpl(this.endpoint, {
				method: "POST",
				headers: headers,
				body: JSON.stringify({
					model: this.model,
					state: stateText,
					questions: chunkQuestions
				})
			})
			if (!res.ok) {
				const errText = await res.text().catch(function() { return "" })
				throw new Error(`[JevScorer] System 1 HTTP ${res.status}: ${errText}`)
			}
			const data = await res.json()
			const chunkAnswers = data.answers || data.results || data || {}
			Object.assign(answers, chunkAnswers)
		}
		const latencyMs = Date.now() - startTime
		const resultsMap = new Map()
		for (const spec of specs) {
			const matchAns = answers[spec.matchKey]
			const noul = matchAns && typeof matchAns.noul === "number"
				? matchAns.noul
				: (typeof matchAns === "number" ? matchAns : (matchAns?.match === true ? 1.0 : 0.0))
			const isMatch = noul >= spec.threshold
			if (!isMatch) {
				const out = {
					match: false,
					score_delta: 0.0,
					confidence: Math.max(0.0, Math.min(1.0, Math.round((1 - noul) * 10000) / 10000)),
					reason: "Matching criteria not met",
					summary: "Matching criteria not met",
					_latencyMs: latencyMs
				}
				this.validateAnalysisOutput(out)
				resultsMap.set(spec.qualifiedTopic, out)
				continue
			}
			let scoreDelta = 0.0
			let confidence = Math.max(0.0, Math.min(1.0, Math.round(noul * 10000) / 10000))
			if (spec.hasScoring) {
				const scoreAns = answers[spec.scoreKey]
				const rawScore = scoreAns && typeof scoreAns.score === "number" ? scoreAns.score : (typeof scoreAns === "number" ? scoreAns : 2.0)
				scoreDelta = this._mapJevScoreToDelta(rawScore)
				if (scoreAns && typeof scoreAns.confidence === "number") {
					confidence = Math.max(0.0, Math.min(1.0, Math.round(scoreAns.confidence * 10000) / 10000))
				}
			}
			let entities = null
			let reason = this._buildGroundedSummary(article, spec.topicLabel, scoreDelta)
			const hasGeminiKey = Boolean(this.geminiScorer?.apiKey || process.env.SCORER_API_KEY || process.env.GEMINI_API_KEY)
			if (spec.extractSchema && Object.keys(spec.extractSchema).length > 0 && hasGeminiKey) {
				const gemRes = await this.geminiScorer.evaluateAnalysis(
					spec.qualifiedTopic,
					spec.currentState,
					article,
					{ ...spec.analysisConfig, extract: spec.extractSchema, score_formula: spec.scoreFormula },
					{ topic: spec.topic }
				)
				if (gemRes) {
					entities = gemRes.entities || null
					if (gemRes.summary || gemRes.reason) reason = gemRes.summary || gemRes.reason
					if (spec.scoreFormula && entities) {
						scoreDelta = evaluateFormula(spec.scoreFormula, entities)
					}
				}
			}
			const out = {
				match: true,
				score_delta: scoreDelta,
				confidence: confidence,
				reason: reason,
				summary: reason,
				entities: entities,
				_latencyMs: latencyMs
			}
			this.validateAnalysisOutput(out, { scoreFormula: spec.scoreFormula })
			resultsMap.set(spec.qualifiedTopic, out)
		}
		return resultsMap
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		if (!article) return currentThesis
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		const topic = context.topic || { id: parsed.id, owner_id: parsed.owner_id, name: context.metadata?.name || parsed.id, analysis: analysisConfig }
		const map = await this.evaluateArticleMultiTopic(article, [{
			topicRef: qualified,
			topic: topic,
			currentState: currentThesis,
			analysisConfig: analysisConfig,
			db: context.db || null
		}])
		return map.get(qualified) || { match: false, score_delta: 0.0, confidence: 0.0, reason: "No evaluation result", summary: "No evaluation result" }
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