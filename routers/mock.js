import { BaseRouter } from "./base.js"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"

export class MockRouter extends BaseRouter {
	constructor(options = {}) {
		super("MockRouter")
		this.customRoutes = options.routes || null
		this.defaultMatches = options.defaultMatches || null
	}

	async routeArticlesBatch(articles, candidateTopicRefs, store = null) {
		if (!articles || articles.length === 0 || !candidateTopicRefs || candidateTopicRefs.length === 0) {
			return new Map()
		}
		const qualifiedTopics = candidateTopicRefs.map(toQualifiedTopicId)
		const resultMap = new Map()
		for (const art of articles) {
			const id = BaseRouter.articleId(art)
			if (this.customRoutes && this.customRoutes.has(id)) {
				resultMap.set(id, this.customRoutes.get(id))
				continue
			}
			if (this.defaultMatches !== null) {
				resultMap.set(id, this.defaultMatches.slice())
				continue
			}
			if (Array.isArray(art.target_topic_ids) && art.target_topic_ids.length > 0) {
				const targets = art.target_topic_ids.map(toQualifiedTopicId).filter(function(t) {
					return qualifiedTopics.includes(t)
				})
				if (targets.length > 0) {
					resultMap.set(id, targets)
					continue
				}
			}
			const matched = []
			const textToSearch = `${art.title || ""} ${art.content || ""}`.toLowerCase()
			for (const qRef of qualifiedTopics) {
				const parsed = parseTopicId(qRef)
				const topic = (store && typeof store.getTopic === "function") ? store.getTopic(parsed.id, parsed.owner_id) : (store instanceof Map ? store.get(qRef) : null)
				const ticker = parsed.id.toLowerCase()
				const name = (topic && topic.name ? topic.name : "").toLowerCase()
				if (textToSearch.includes(ticker) || (name && textToSearch.includes(name))) {
					matched.push(qRef)
				}
			}
			resultMap.set(id, matched.length > 0 ? matched : qualifiedTopics.slice(0, 1))
		}
		return resultMap
	}
}
