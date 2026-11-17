import { BaseScorer } from "./base.js"
import { GeminiScorer } from "./gemini.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, resolveEffectiveTopic, evaluateFormula } from "../topic.js"
import { loadEngineConfig } from "../config.js"

const engineConfig = loadEngineConfig()

export const JEV_MIN_DELTA = 0.01

export const JEV_MATCH_GUIDANCE = "Match primary reporting, official announcements/disclosures, investigative scoops, or authoritative institutional assessments introducing net-new events or data; reject follow-on opinion/commentary ('What Does X Mean', 'Case For'), generic listicles or periodic digests ('This Week In', 'In Brief'), and ex-post recaps rehashing prior events."

export const JEV_CREDIBILITY_GUIDANCE = "Scale score_delta by source and author credibility, materiality, and primary reporting: official disclosures/releases, investigative scoops, authoritative institutional assessments, and primary reporting of net-new hard data command full weight; follow-on opinion/commentary, retrospective recaps of prior events, periodic digests/listicles, and immaterial items outside the rubric's scope must be scored as neutral Bucket 2 (0.0) even when summarizing real recent events."

export const JEV_SCORE_CRITERIA = [
	"transformative -1.0 pole shift with hard primary data per the Scoring Rubric (-1.0)",
	"moderate -0.5 pole shift with credible reporting or data per the Scoring Rubric (-0.5)",
	"neutral, immaterial, retrospective recap, or low-credibility commentary without net-new hard data (0.0)",
	"moderate +0.5 pole shift with credible reporting or data per the Scoring Rubric (+0.5)",
	"transformative +1.0 pole shift with hard primary data per the Scoring Rubric (+1.0)"
]

export function mapJevScoreToDelta(rawScore) {
	if (typeof rawScore !== "number" || isNaN(rawScore)) return 0.0
	const u = Math.max(-1.0, Math.min(1.0, (rawScore - 2) / 2))
	const curved = u * Math.abs(u)
	const delta = Math.max(-1.0, Math.min(1.0, Math.round(curved * 10000) / 10000))
	if (Math.abs(delta) < JEV_MIN_DELTA) return 0.0
	return delta
}

export function deriveJevConfidence(scoreAns, noul = null, scoreDelta = 0.0) {
	const probs = scoreAns && typeof scoreAns === "object" ? scoreAns.probabilities : null
	if (probs && typeof probs === "object") {
		const p0 = Number(probs["0"] ?? probs[0] ?? 0) || 0
		const p1 = Number(probs["1"] ?? probs[1] ?? 0) || 0
		const p2 = Number(probs["2"] ?? probs[2] ?? 0) || 0
		const p3 = Number(probs["3"] ?? probs[3] ?? 0) || 0
		const p4 = Number(probs["4"] ?? probs[4] ?? 0) || 0
		const total = p0 + p1 + p2 + p3 + p4
		if (total > 0) {
			const mass = scoreDelta < 0 ? (p0 + p1) : (scoreDelta > 0 ? (p3 + p4) : p2)
			return Math.max(0.0, Math.min(1.0, Math.round((mass / total) * 10000) / 10000))
		}
	}
	if (scoreAns && typeof scoreAns.confidence === "number" && !isNaN(scoreAns.confidence)) {
		return Math.max(0.0, Math.min(1.0, Math.round(scoreAns.confidence * 10000) / 10000))
	}
	if (typeof noul === "number" && !isNaN(noul)) {
		return Math.max(0.0, Math.min(1.0, Math.round(noul * 10000) / 10000))
	}
	return 0.8
}

export function buildGroundedSummary(article, topicLabel, scoreDelta) {
	const title = (article?.title || "Article event").trim()
	if (scoreDelta >= 0.15) return `Positive catalyst for ${topicLabel}: ${title}`
	if (scoreDelta > 0) return `Moderate positive signal for ${topicLabel}: ${title}`
	if (scoreDelta <= -0.15) return `Negative catalyst for ${topicLabel}: ${title}`
	if (scoreDelta < 0) return `Moderate negative signal for ${topicLabel}: ${title}`
	return `Evaluated for ${topicLabel}: ${title}`
}

function stripJevAnswerBloat (ans) {
	if (!ans || typeof ans !== "object" || Array.isArray(ans)) return ans
	const { legend: _legend, criteria: _criteria, instructions: _instructions, question: _question, ...rest } = ans
	return rest
}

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
		const rawThreshold = typeof options.threshold === "number" ? options.threshold : Number(cfg.scorer?.threshold ?? 0.5)
		this.threshold = !isNaN(rawThreshold) && rawThreshold >= 0 ? rawThreshold : 0.5
		this.fetchTimeoutMs = options.fetchTimeoutMs || cfg.scorer?.timeout_ms || 30000
		this.twoPassMinTopics = typeof options.twoPassMinTopics === "number" ? options.twoPassMinTopics : (cfg.scorer?.two_pass_min_topics || 4)
		this.engineConfig = cfg
		this.fetchImpl = options.fetch || globalThis.fetch
		this.geminiScorer = options.geminiScorer || new GeminiScorer(options.geminiApiKey || null, options.geminiModel || "gemini-3.1-flash-lite", { engineConfig: cfg })
	}

	_mapJevScoreToDelta(rawScore) {
		return mapJevScoreToDelta(rawScore)
	}

	_buildGroundedSummary(article, topicLabel, scoreDelta) {
		return buildGroundedSummary(article, topicLabel, scoreDelta)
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
			const topicDesc = (topic.description || "").trim()
			const topicMatch = (topic.match || "").trim()
			const baseMatchCriteria = (topicDesc && topicMatch && !topicMatch.includes(topicDesc))
				? `${topicDesc} ${topicMatch}`
				: (topicMatch || topicDesc || `Articles directly relevant to ${topicLabel}.`)
			const hasScoring = isScoredTopic(topic, item.db || null) || Boolean(topic.score || topic.score_formula)
			const matchCriteria = (hasScoring && !baseMatchCriteria.includes(JEV_MATCH_GUIDANCE))
				? `${baseMatchCriteria} ${JEV_MATCH_GUIDANCE}`
				: baseMatchCriteria
			const scoreRules = topic.score || null
			const scoreFormula = topic.score_formula || null
			const extractSchema = topic.extract || null
			const hasRubricScoring = hasScoring && !scoreFormula
			const matchKey = `t_${i}_match`
			const scoreKey = `t_${i}_score`
			allQuestions[matchKey] = {
				type: "noul",
				instructions: `${topicLabel}: ${matchCriteria}`
			}
			if (hasRubricScoring) {
				const rawRubric = scoreRules || `Evaluate directional sentiment/price pressure on ${topicLabel}.`
				const baseRubric = (topicDesc && !rawRubric.includes(topicDesc)) ? `${topicDesc} ${rawRubric}` : rawRubric
				const rubric = baseRubric.includes(JEV_CREDIBILITY_GUIDANCE) ? baseRubric : `${baseRubric} ${JEV_CREDIBILITY_GUIDANCE}`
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
				hasScoring,
				hasRubricScoring,
				scoreFormula,
				extractSchema,
				matchKey,
				scoreKey,
				threshold: typeof item.threshold === "number" && !isNaN(item.threshold) ? item.threshold : this.threshold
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
		const rubricSpecCount = specs.filter(function(s) { return Boolean(allQuestions[s.scoreKey]) }).length
		const useTwoPass = rubricSpecCount >= this.twoPassMinTopics
		const postChunkQuestions = async function(chunkQuestions) {
			const res = await this.fetchImpl(this.endpoint, {
				method: "POST",
				headers: headers,
				signal: AbortSignal.timeout(this.fetchTimeoutMs || 30000),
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
		}.bind(this)
		if (!useTwoPass) {
			for (let c = 0; c < specs.length; c += chunkSize) {
				const specChunk = specs.slice(c, c + chunkSize)
				const chunkQuestions = {}
				for (const spec of specChunk) {
					chunkQuestions[spec.matchKey] = allQuestions[spec.matchKey]
					if (allQuestions[spec.scoreKey]) {
						chunkQuestions[spec.scoreKey] = allQuestions[spec.scoreKey]
					}
				}
				await postChunkQuestions(chunkQuestions)
			}
		} else {
			for (let c = 0; c < specs.length; c += chunkSize) {
				const specChunk = specs.slice(c, c + chunkSize)
				const matchChunkQuestions = {}
				for (const spec of specChunk) {
					matchChunkQuestions[spec.matchKey] = allQuestions[spec.matchKey]
				}
				await postChunkQuestions(matchChunkQuestions)
			}
			const matchedScoreSpecs = specs.filter(function(spec) {
				if (!allQuestions[spec.scoreKey]) return false
				const matchAns = answers[spec.matchKey]
				const noul = matchAns && typeof matchAns.noul === "number"
					? matchAns.noul
					: (typeof matchAns === "number" ? matchAns : (matchAns?.match === true ? 1.0 : 0.0))
				return noul >= spec.threshold
			})
			for (let c = 0; c < matchedScoreSpecs.length; c += chunkSize) {
				const scoreSpecChunk = matchedScoreSpecs.slice(c, c + chunkSize)
				const scoreChunkQuestions = {}
				for (const spec of scoreSpecChunk) {
					scoreChunkQuestions[spec.scoreKey] = allQuestions[spec.scoreKey]
				}
				await postChunkQuestions(scoreChunkQuestions)
			}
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
			const scoreAns = spec.hasRubricScoring ? answers[spec.scoreKey] : undefined
			let rawScore = null
			if (spec.hasRubricScoring) {
				rawScore = scoreAns && typeof scoreAns.score === "number" ? scoreAns.score : (typeof scoreAns === "number" ? scoreAns : 2.0)
				scoreDelta = this._mapJevScoreToDelta(rawScore)
				confidence = deriveJevConfidence(scoreAns, noul, scoreDelta)
			}
			let entities = null
			let stage2Reason = null
			if (spec.extractSchema && Object.keys(spec.extractSchema).length > 0) {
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
				if (gemRes.summary || gemRes.reason) stage2Reason = gemRes.summary || gemRes.reason
				if (!spec.hasRubricScoring && typeof gemRes.confidence === "number") {
					confidence = Math.max(0.0, Math.min(1.0, Math.round(gemRes.confidence * 10000) / 10000))
				}
				if (spec.scoreFormula) {
					scoreDelta = evaluateFormula(spec.scoreFormula, entities || {})
				}
			} else if (spec.scoreFormula) {
				scoreDelta = evaluateFormula(spec.scoreFormula, {})
			}
			const jevMeta = { noul }
			if (matchAns !== undefined) jevMeta.match = stripJevAnswerBloat(matchAns)
			if (spec.hasRubricScoring && scoreAns !== undefined) {
				jevMeta.raw_score = rawScore
				jevMeta.score = stripJevAnswerBloat(scoreAns)
			}
			const reason = stage2Reason || this._buildGroundedSummary(article, spec.topicLabel, scoreDelta)
			const out = {
				match: true,
				score_delta: scoreDelta,
				confidence: confidence,
				reason: reason,
				summary: reason,
				entities: entities,
				metadata_json: { jev: jevMeta },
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