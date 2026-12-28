import { BaseScorer } from "./base.js"
import { GeminiScorer } from "./gemini.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, resolveEffectiveTopic, evaluateFormula } from "../topic.js"
import { loadEngineConfig, resolveUserAgent } from "../config.js"
import { fetchArticleText } from "../sources/article_text.js"

const engineConfig = loadEngineConfig()

export const JEV_MIN_DELTA = 0.01

export const JEV_MATCH_GUIDANCE = "Match primary reporting, official announcements/disclosures, investigative scoops, quantitative/empirical data or structural analysis, or authoritative institutional assessments only when the provided Content itself substantiates a net-new concrete event or data; reject curiosity-gap or clickbait teasers that withhold the underlying facts ('have a warning', 'something to say', 'here is why / what to know'), truncated fragments or paywalled stubs cut off before stating verifiable substance ('Continue Reading', 'Read more'), broadcast video or podcast clip promo blurbs introducing speakers or summarizing topics without primary reporting, paid promotional wire releases and routine vendor partnership, alliance-joining, or customer-win notices lacking material operational commitments, pure opinion/commentary or rhetorical-question thesis essays without net-new primary catalysts ('Case For', 'Can X Become', 'Can X Drive'), generic listicles, daily watchlists, newsletter roundups, or periodic digests ('This Week In', 'In Brief', 'Week of', 'things to watch'), event schedules or panel rosters, syndicated commercial research-report or forecast catalog press releases (e.g. 'Report 2026-2035', 'Analysis & Forecast', 'Global Report 2026'), and ex-post recaps rehashing prior events without net-new concrete events or facts."

export const JEV_CREDIBILITY_GUIDANCE = "Scale score_delta by source and author credibility, materiality, and primary reporting: official disclosures/releases, investigative scoops, quantitative/empirical data and structural analysis, authoritative institutional assessments, and primary reporting of net-new hard data command full weight; follow-on opinion/commentary, retrospective recaps of prior events without net-new data, periodic digests/listicles, and immaterial items outside the rubric's scope must be scored as neutral Bucket 2 (0.0) even when summarizing real recent events."

export const JEV_SCORE_CRITERIA = [
	"transformative -1.0 pole shift with hard primary data per the Scoring Rubric (-1.0)",
	"moderate -0.5 pole shift with credible reporting or data per the Scoring Rubric (-0.5)",
	"neutral, immaterial, retrospective recap, or low-credibility commentary without net-new hard data (0.0)",
	"moderate +0.5 pole shift with credible reporting or data per the Scoring Rubric (+0.5)",
	"transformative +1.0 pole shift with hard primary data per the Scoring Rubric (+1.0)"
]

export const JEV_DUPLICATE_GUIDANCE = "Determine whether INCOMING ARTICLE and PRIOR ARTICLE have the same primary subject and cover the same underlying incident, official announcement, or directional move (including paraphrased rewrites, re-syndications, minor numeric revisions, or fuller write-ups of the same incident). Return false if PRIOR ARTICLE only mentions the topic in passing within commentary, an interview, a digest, or a story centered on a different primary subject; if INCOMING ARTICLE reports an opposing direction/outcome (e.g. rise vs fall, expand vs shrink, gain vs loss), a new official counter-action or institutional response by another party, a subsequent concrete stage of an ongoing event (e.g. formal talks/agreement after an arrival, or substantive outcomes absent from an earlier preview/schedule notice), or a distinct event."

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

function stripJevAnswerBloat (ans) {
	if (!ans || typeof ans !== "object" || Array.isArray(ans)) return ans
	const { legend: _legend, criteria: _criteria, instructions: _instructions, question: _question, ...rest } = ans
	return rest
}

function formatDedupSection (tag, art, snippetLimit) {
	const body = (art?.content || "").trim().slice(0, snippetLimit)
	const lines = [
		`${tag}:`,
		`Title: ${art?.title || ""}`
	]
	if (art?.published_at) {
		lines.push(`Published At: ${new Date(art.published_at).toISOString()}`)
	}
	lines.push(`Content: ${body}`)
	return lines.join("\n")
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
		const rawDupThreshold = typeof options.dupVerifyThreshold === "number" ? options.dupVerifyThreshold : Number(cfg.scorer?.dedup_verify_threshold ?? 0.7)
		this.dupVerifyThreshold = !isNaN(rawDupThreshold) && rawDupThreshold >= 0 ? rawDupThreshold : 0.7
		this.maxDupCandidates = options.maxDupCandidates || cfg.scorer?.max_dup_candidates || 12
		this.dupSnippetChars = options.dupSnippetChars || cfg.scorer?.dup_snippet_chars || 3000
		this.fetchTimeoutMs = options.fetchTimeoutMs || cfg.scorer?.timeout_ms || 30000
		this.twoPassMinTopics = typeof options.twoPassMinTopics === "number" ? options.twoPassMinTopics : (cfg.scorer?.two_pass_min_topics || 4)
		this.engineConfig = cfg
		this.fetchImpl = options.fetch || globalThis.fetch
		this.articleFetchImpl = options.articleFetch === undefined ? globalThis.fetch : options.articleFetch
		this.articleUserAgent = resolveUserAgent(options.articleUserAgent, { envVar: "RSS_USER_AGENT" })
		this.extractMinContentChars = typeof options.extractMinContentChars === "number" ? options.extractMinContentChars : 1500
		this.scoreHydrationMinChars = typeof options.scoreHydrationMinChars === "number" ? options.scoreHydrationMinChars : 800
		this.extractMaxChars = typeof options.extractMaxChars === "number" ? options.extractMaxChars : 6000
		this.articleFetchTimeoutMs = typeof options.articleFetchTimeoutMs === "number" ? options.articleFetchTimeoutMs : 8000
		this.geminiScorer = options.geminiScorer || new GeminiScorer(options.geminiApiKey || null, options.geminiModel || "gemini-3.1-flash-lite", { engineConfig: cfg })
	}

	_isTruncatedContent(text) {
		const trimmed = (text || "").trim()
		if (!trimmed) return true
		return !/[.!?"\u201d\u2019)]$/.test(trimmed) || /(?:\[\u2026\]|\[\.{3}\]|\u2026|\.\.\.)\s*$/.test(trimmed)
	}

	_shouldHydrateForScoring(article) {
		if (!this.articleFetchImpl || !article?.url) return false
		const content = (article.content || "").trim()
		if (content.length >= this.extractMinContentChars) return false
		if (content.length < this.scoreHydrationMinChars) return true
		return this._isTruncatedContent(content)
	}

	async _hydrateArticleContent(article, db = null) {
		const currentContent = (article?.content || "").trim()
		if (!this.articleFetchImpl || !article?.url || currentContent.length >= this.extractMinContentChars) {
			return { article, upgraded: false }
		}
		const fetchedText = await fetchArticleText(article.url, {
			fetchImpl: this.articleFetchImpl,
			userAgent: this.articleUserAgent,
			timeoutMs: this.articleFetchTimeoutMs,
			maxChars: this.extractMaxChars
		})
		if (!fetchedText || fetchedText.length <= currentContent.length + 80) {
			return { article, upgraded: false }
		}
		article.content = fetchedText
		if (article.id && typeof db?.articles?.upgradeContent === "function") {
			db.articles.upgradeContent(article.id, fetchedText)
		}
		return { article, upgraded: true }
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

	async _postSystemOne(stateText, questions) {
		const headers = { "Content-Type": "application/json" }
		const key = this.apiKey || process.env.TYPESAFE_API_KEY
		if (key) {
			headers["Authorization"] = `Bearer ${key}`
		}
		const res = await this.fetchImpl(this.endpoint, {
			method: "POST",
			headers: headers,
			signal: AbortSignal.timeout(this.fetchTimeoutMs || 30000),
			body: JSON.stringify({
				model: this.model,
				state: stateText,
				questions: questions
			})
		})
		if (!res.ok) {
			const errText = await res.text().catch(function() { return "" })
			throw new Error(`[JevScorer] System 1 HTTP ${res.status}: ${errText}`)
		}
		const data = await res.json()
		if (!data || typeof data.answers !== "object" || data.answers === null) {
			throw new Error("[JevScorer] System 1 response missing answers object")
		}
		return data.answers
	}

	/**
	 * Verify candidate prior articles using System 1 so opposing directions, distinct events, or post-preview outcomes are not dropped.
	 */
	async verifyDuplicateCandidates(article, candidates = []) {
		const verdicts = new Map()
		if (!article || !Array.isArray(candidates) || candidates.length === 0) return verdicts
		const chunkSize = Math.max(1, this.maxDupCandidates || 12)
		const snippetLimit = this.dupSnippetChars || 3000
		const minNoul = this.dupVerifyThreshold
		for (let offset = 0; offset < candidates.length; offset += chunkSize) {
			const batch = candidates.slice(offset, offset + chunkSize)
			const isSingle = batch.length === 1
			const sections = []
			const questions = {}
			for (let i = 0; i < batch.length; i++) {
				const cand = batch[i]
				const tag = isSingle ? "PRIOR ARTICLE" : `PRIOR ARTICLE ${i}`
				sections.push(formatDedupSection(tag, cand, snippetLimit))
				const qKey = `dup_${i}`
				questions[qKey] = {
					type: "noul",
					instructions: isSingle
						? JEV_DUPLICATE_GUIDANCE
						: `Compare INCOMING ARTICLE against ${tag}: ${JEV_DUPLICATE_GUIDANCE}`
				}
			}
			sections.push(formatDedupSection("INCOMING ARTICLE", article, snippetLimit))
			const answers = await this._postSystemOne(sections.join("\n\n"), questions)
			for (let i = 0; i < batch.length; i++) {
				const ans = answers[`dup_${i}`]
				const noul = typeof ans?.noul === "number" ? ans.noul : null
				if (!batch[i]?.id) {
					throw new Error("[JevScorer] Duplicate candidate missing id")
				}
				const isDup = noul !== null ? noul >= minNoul : false
				verdicts.set(batch[i].id, isDup)
			}
		}
		return verdicts
	}

	async evaluateArticleMultiTopic(article, topicsContextList = [], options = {}) {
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
				const rawRubric = scoreRules || `Evaluate intrinsic directional momentum and trajectory on ${topicLabel}.`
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
		const startTime = Date.now()
		const chunkSize = this.maxTopicsPerCall || 50
		const answers = {}
		const sharedDb = topicsContextList.find(function(item) { return Boolean(item?.db) })?.db || null
		const initialContent = (article?.content || "").trim()
		const initiallyChoppedStub = initialContent.length < 280 && this._isTruncatedContent(initialContent)
		let hydratedPromise = null
		const ensureHydrated = function() {
			if (!hydratedPromise) {
				hydratedPromise = this._hydrateArticleContent(article, sharedDb)
			}
			return hydratedPromise
		}.bind(this)
		const rubricSpecCount = specs.filter(function(s) { return Boolean(allQuestions[s.scoreKey]) }).length
		const needsPreScoreHydration = rubricSpecCount > 0 && this._shouldHydrateForScoring(article)
		const useTwoPass = rubricSpecCount >= this.twoPassMinTopics || needsPreScoreHydration
		const postChunkQuestions = async function(chunkQuestions, customStateText = stateText) {
			const chunkAnswers = await this._postSystemOne(customStateText, chunkQuestions)
			Object.assign(answers, chunkAnswers)
		}.bind(this)
		const resolveSpecNoul = function(spec) {
			const matchAns = answers[spec.matchKey]
			return typeof matchAns?.noul === "number" ? matchAns.noul : 0.0
		}
		let suppressedTopics = new Set()
		let unhydratableStub = false
		const runDedupFilter = async function(ids, filterOpts) {
			if (typeof options?.filterMatchedTopics !== "function" || ids.length === 0) return new Set()
			const res = (await options.filterMatchedTopics(ids, filterOpts)) || new Set()
			for (const qId of res) suppressedTopics.add(qId)
			return res
		}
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
			const matchedIds = specs.filter(function(s) { return resolveSpecNoul(s) >= s.threshold }).map(function(s) { return s.qualifiedTopic })
			await runDedupFilter(matchedIds)
		} else {
			for (let c = 0; c < specs.length; c += chunkSize) {
				const specChunk = specs.slice(c, c + chunkSize)
				const matchChunkQuestions = {}
				for (const spec of specChunk) {
					matchChunkQuestions[spec.matchKey] = allQuestions[spec.matchKey]
				}
				await postChunkQuestions(matchChunkQuestions)
			}
			const matchedIds = specs.filter(function(s) { return resolveSpecNoul(s) >= s.threshold }).map(function(s) { return s.qualifiedTopic })
			await runDedupFilter(matchedIds, needsPreScoreHydration ? { exactOnly: true } : undefined)
			let matchedScoreSpecs = specs.filter(function(spec) {
				if (!allQuestions[spec.scoreKey] || suppressedTopics.has(spec.qualifiedTopic)) return false
				return resolveSpecNoul(spec) >= spec.threshold
			})
			let scoreStateText = stateText
			let hydratedUpgraded = false
			if (needsPreScoreHydration) {
				if (matchedScoreSpecs.length > 0) {
					const hydRes = await ensureHydrated()
					hydratedUpgraded = hydRes.upgraded
					if (hydratedUpgraded) {
						scoreStateText = this._buildStateText(hydRes.article)
					} else if (initiallyChoppedStub) {
						unhydratableStub = true
						matchedScoreSpecs = []
					}
				}
				const remainingIds = specs
					.filter(function(s) {
						return !suppressedTopics.has(s.qualifiedTopic) && !(unhydratableStub && s.hasRubricScoring) && resolveSpecNoul(s) >= s.threshold
					})
					.map(function(s) { return s.qualifiedTopic })
				await runDedupFilter(remainingIds)
				matchedScoreSpecs = matchedScoreSpecs.filter(function(spec) {
					return !suppressedTopics.has(spec.qualifiedTopic)
				})
			}
			for (let c = 0; c < matchedScoreSpecs.length; c += chunkSize) {
				const scoreSpecChunk = matchedScoreSpecs.slice(c, c + chunkSize)
				const scoreChunkQuestions = {}
				for (const spec of scoreSpecChunk) {
					if (hydratedUpgraded) {
						scoreChunkQuestions[spec.matchKey] = allQuestions[spec.matchKey]
					}
					scoreChunkQuestions[spec.scoreKey] = allQuestions[spec.scoreKey]
				}
				await postChunkQuestions(scoreChunkQuestions, scoreStateText)
			}
		}
		const latencyMs = Date.now() - startTime
		const resultsMap = new Map()
		for (const spec of specs) {
			const matchAns = answers[spec.matchKey]
			const noul = resolveSpecNoul(spec)
			const rejectedAsStub = unhydratableStub && spec.hasRubricScoring
			const isMatch = !rejectedAsStub && noul >= spec.threshold
			if (!isMatch) {
				const rejectReason = rejectedAsStub ? "Truncated stub could not be hydrated" : "Matching criteria not met"
				const out = {
					match: false,
					score_delta: 0.0,
					confidence: rejectedAsStub ? 1.0 : Math.max(0.0, Math.min(1.0, Math.round((1 - noul) * 10000) / 10000)),
					reason: rejectReason,
					summary: rejectReason,
					_latencyMs: latencyMs
				}
				this.validateAnalysisOutput(out)
				resultsMap.set(spec.qualifiedTopic, out)
				continue
			}
			if (suppressedTopics.has(spec.qualifiedTopic)) continue
			let scoreDelta = 0.0
			let confidence = Math.max(0.0, Math.min(1.0, Math.round(noul * 10000) / 10000))
			const scoreAns = spec.hasRubricScoring ? answers[spec.scoreKey] : undefined
			let rawScore = null
			if (spec.hasRubricScoring) {
				rawScore = typeof scoreAns?.score === "number" ? scoreAns.score : 2.0
				scoreDelta = mapJevScoreToDelta(rawScore)
				confidence = deriveJevConfidence(scoreAns, noul, scoreDelta)
			}
			let entities = null
			let stage2Reason = null
			if (spec.extractSchema && Object.keys(spec.extractSchema).length > 0) {
				const hydRes = await ensureHydrated()
				const articleForExtract = hydRes.article
				const gemRes = await this.geminiScorer.evaluateAnalysis(
					spec.qualifiedTopic,
					spec.currentState,
					articleForExtract,
					{ ...spec.topic, extract: spec.extractSchema, score_formula: spec.scoreFormula },
					{ topic: spec.topic }
				)
				if (!gemRes || gemRes.match === false) {
					const rejectedReason = gemRes?.reason || gemRes?.summary || "Matching criteria not met"
					const out = {
						match: false,
						score_delta: 0.0,
						confidence: typeof gemRes?.confidence === "number"
							? Math.max(0.0, Math.min(1.0, Math.round(gemRes.confidence * 10000) / 10000))
							: Math.max(0.0, Math.min(1.0, Math.round((1 - noul) * 10000) / 10000)),
						reason: rejectedReason,
						summary: rejectedReason,
						entities: null,
						_latencyMs: latencyMs
					}
					this.validateAnalysisOutput(out)
					resultsMap.set(spec.qualifiedTopic, out)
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
			const reason = stage2Reason || null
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
		const topic = context.topic || { id: parsed.id, owner_id: parsed.owner_id, name: parsed.id, ...analysisConfig }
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