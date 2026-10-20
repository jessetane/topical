import { BaseRouter } from "./base.js"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"
import { resolveEffectiveTopic } from "../resolver.js"
import { loadEngineConfig } from "../config.js"
import Queue from "queue"

const engineConfig = loadEngineConfig()

export class JevRouter extends BaseRouter {
	constructor(options = {}) {
		super("JevRouter")
		const cfg = options.engineConfig || engineConfig
		this.endpoint = options.endpoint || process.env.TYPESAFE_ENDPOINT || cfg.router?.endpoint || "https://api.typesafe.ai/v1/systemone"
		this.apiKey = options.apiKey || process.env.TYPESAFE_API_KEY || cfg.router?.api_key || ""
		this.model = options.model || process.env.TYPESAFE_MODEL || cfg.router?.model || "jev-latest"
		this.concurrency = options.concurrency || cfg.router?.concurrency || 10
		this.maxWords = options.maxWords || cfg.router?.max_words || 150
		this.maxTopicsPerCall = options.maxTopicsPerCall || cfg.router?.max_topics_per_call || 50
		this.defaultThreshold = options.threshold !== undefined ? options.threshold : (cfg.router?.relevance_threshold ?? 0.5)
		this.fetchImpl = options.fetch || globalThis.fetch
	}

	async routeArticlesBatch(articles, candidateTopicRefs, store = null) {
		if (!articles || articles.length === 0 || !candidateTopicRefs || candidateTopicRefs.length === 0) {
			return new Map()
		}
		const qualifiedTopics = candidateTopicRefs.map(toQualifiedTopicId)
		const topicDetails = []
		for (let i = 0; i < qualifiedTopics.length; i++) {
			const qRef = qualifiedTopics[i]
			const parsed = parseTopicId(qRef)
			let topic = (store && typeof store.getTopic === "function") ? store.getTopic(parsed.id, parsed.owner_id) : (store instanceof Map ? store.get(qRef) : null)
			if (topic && topic.extends) {
				topic = resolveEffectiveTopic(topic, store)
			}
			const label = topic && topic.name ? `${qRef} (${topic.name})` : qRef
			const desc = topic && topic.description ? topic.description.trim() : ""
			const matchCriteria = topic?.match || topic?.routing?.match || topic?.analysis?.match || desc || `Articles relevant to ${label}`
			const threshold = topic?.routing?.threshold !== undefined ? Number(topic.routing.threshold) : this.defaultThreshold
			topicDetails.push({
				key: `t_${i}`,
				ref: qRef,
				label: label,
				instructions: `${label}: ${matchCriteria}${desc && desc !== matchCriteria ? ` (${desc})` : ""}`,
				threshold: threshold
			})
		}
		const resultMap = new Map()
		for (const art of articles) {
			resultMap.set(BaseRouter.articleId(art), [])
		}
		this.logBatchStart(articles.length, qualifiedTopics.length, this.model)
		const q = new Queue({ concurrency: this.concurrency, autostart: false })
		for (const art of articles) {
			q.push(async function() {
				const artId = BaseRouter.articleId(art)
				const matched = await this._routeSingleArticle(art, topicDetails)
				resultMap.set(artId, matched)
				this.logArticleRoute(art, matched)
			}.bind(this))
		}
		if (q.length > 0) {
			await q.start()
		}
		this.logBatchComplete(articles.length, `Model: ${this.model}`)
		return resultMap
	}

	async _routeSingleArticle(art, topicDetails) {
		const snippet = (art.content || "").split(/\s+/).slice(0, this.maxWords).join(" ")
		const stateText = `Title: ${art.title || "Untitled"}\nSource: ${art.source || "Unknown"}\nContent: ${snippet}`
		const headers = { "Content-Type": "application/json" }
		const key = this.apiKey || process.env.TYPESAFE_API_KEY
		if (key) {
			headers["Authorization"] = `Bearer ${key}`
		}
		const chunkSize = this.maxTopicsPerCall || 50
		const answers = {}
		for (let c = 0; c < topicDetails.length; c += chunkSize) {
			const chunk = topicDetails.slice(c, c + chunkSize)
			const questions = {}
			for (const td of chunk) {
				questions[td.key] = {
					type: "noul",
					instructions: td.instructions
				}
			}
			const res = await this.fetchImpl(this.endpoint, {
				method: "POST",
				headers: headers,
				body: JSON.stringify({
					model: this.model,
					state: stateText,
					questions: questions
				})
			})
			if (!res.ok) {
				const errText = await res.text().catch(function() { return "" })
				throw new Error(`[JevRouter] System 1 HTTP ${res.status}: ${errText}`)
			}
			const data = await res.json()
			const chunkAnswers = data.answers || data.results || data || {}
			Object.assign(answers, chunkAnswers)
		}
		const matched = []
		for (const td of topicDetails) {
			const ans = answers[td.key]
			if (!ans) continue
			const noul = typeof ans.noul === "number" ? ans.noul : (typeof ans === "number" ? ans : (ans.match === true ? 1.0 : 0.0))
			if (noul >= td.threshold) {
				matched.push(td.ref)
			}
		}
		return matched
	}
}