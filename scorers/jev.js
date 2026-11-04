import { BaseScorer } from "./base.js"
import { GeminiScorer } from "./gemini.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, resolveEffectiveTopic, evaluateFormula } from "../topic.js"
import { loadEngineConfig } from "../config.js"

const engineConfig = loadEngineConfig()

const JEV_SCORE_CRITERIA = [
	"major net-new negative catalyst (-1.0)",
	"moderate net-new negative catalyst (-0.5)",
	"neutral, immaterial, or low-credibility commentary without hard data (0.0)",
	"moderate net-new positive catalyst (+0.5)",
	"major net-new positive catalyst (+1.0)"
]

const CREDIBILITY_DIRECTIVE = "Evaluate this article statelessly on its own merits based on the topic description, source credibility, author authority, and primary factual depth. Primary regulatory filings (SEC 8-K, 10-Q, 10-K) and institutional journalism (Reuters, Bloomberg, WSJ, CNBC, FT) reporting hard financial figures (revenue/EPS beats or misses, FCF/CapEx surprises, guidance changes) command full deltas, whereas brief social media posts (StockTwits), retail commentary, pundit opinions, and isolated executive pep-talk quotes without net-new hard data receive minimal weight (|score_delta| <= 0.05) or 0.0."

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
		this.threshold = typeof options.threshold === "number" ? options.threshold : Number(cfg.scorer?.threshold ?? 0.5)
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

	_buildStateText(article) {
		const content = (article?.content || "").trim()
		const lines = [
			`Title: ${article?.title || ""}`,
			`Source: ${article?.source || ""}`
		]
		if (article?.author) {
			lines.push(`Author: ${article.author}`)
		}
		lines.push(`Published At: ${article?.published_at ? new Date(article.published_at).toISOString() : ""}`)
		lines.push(`Content: ${content}`)
		return lines.join("\n")
	}

	async evaluateArticleMultiTopic(article, topicsContextList = []) {
		if (!article || !Array.isArray(topicsContextList) || topicsContextList.length === 0) {
			return new Map()
		}
		const stateText = this._buildStateText(article)
		const allQuestions = {}
		const specs = []
		for (let i = 0; i < topicsContextList.length; i++) {
			const item = topicsContextList[i]
			const rawTopic = item.topic || item
			const topic = rawTopic.extends ? resolveEffectiveTopic(rawTopic, item.db || null) : rawTopic
			const parsed = parseTopicId(item.topicRef || topic)
			const qualifiedTopic = toQualifiedTopicId(parsed)
			const topicLabel = topic.name ? `${qualifiedTopic} (${topic.name})` : qualifiedTopic
			const matchCriteria = topic.match || topic.description || `Articles directly relevant to ${topicLabel}.`
			const scoreRules = topic.score || null
			const scoreFormula = topic.score_formula || null
			const extractSchema = topic.extract || null
			const hasScoring = isScoredTopic(topic, item.db || null) || Boolean(scoreRules || scoreFormula)
			const matchKey = `t_${i}_match`
			const scoreKey = `t_${i}_score`
			allQuestions[matchKey] = {
				type: "noul",
				instructions: `${topicLabel}: ${matchCriteria}`
			}
			if (hasScoring) {
				const rubric = scoreRules || `Evaluate directional sentiment/price pressure on ${topicLabel}.`
				allQuestions[scoreKey] = {
					type: "score",
					instructions: `${topicLabel} Scoring Rubric: ${rubric}\n${CREDIBILITY_DIRECTIVE}`,
					criteria: JEV_SCORE_CRITERIA
				}
			}
			specs.push({
				index: i,
				qualifiedTopic,
				topic,
				topicLabel,
				currentState: item.currentState || null,
				hasScoring,
				scoreFormula,
				extractSchema,
				matchKey,
				scoreKey,
				threshold: this.threshold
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
					{ ...spec.topic, extract: spec.extractSchema, score_formula: spec.scoreFormula },
					{ topic: spec.topic }
				)
				if (!gemRes || gemRes.match === false) {
					const rejectedReason = gemRes?.reason || gemRes?.summary || ""
					resultsMap.set(spec.qualifiedTopic, {
						match: false,
						score_delta: null,
						confidence: null,
						reason: rejectedReason,
						summary: rejectedReason,
						entities: null,
						_latencyMs: latencyMs
					})
					continue
				}
				entities = gemRes.entities || null
				if (gemRes.summary || gemRes.reason) reason = gemRes.summary || gemRes.reason
				if (spec.scoreFormula && entities) {
					scoreDelta = evaluateFormula(spec.scoreFormula, entities)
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
		const topic = context.topic || { id: parsed.id, owner_id: parsed.owner_id, name: context.metadata?.name || parsed.id, ...analysisConfig }
		const map = await this.evaluateArticleMultiTopic(article, [{
			topicRef: qualified,
			topic: topic,
			currentState: currentThesis,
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