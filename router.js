import { VectorRouter } from "./routers/vector.js"
import { GeminiRouter } from "./routers/gemini.js"
import { NativeRouter } from "./routers/native.js"
import { NativeHybridRouter } from "./routers/native_hybrid.js"
import { MockRouter } from "./routers/mock.js"
import { parseTopicId, toQualifiedTopicId, DEFAULT_OWNER } from "./topic.js"
import { loadEngineConfig } from "./config.js"
import { isArticleSourceAllowedForTopic } from "./resolver.js"

export function createDefaultRouterProvider(engineConfig = null) {
	const cfg = engineConfig || loadEngineConfig()
	const envProvider = process.env.ROUTER_PROVIDER || process.env.SENTINEL_ROUTER_PROVIDER
	let providerType = (envProvider || (cfg && cfg.router && cfg.router.provider) || "vector").toLowerCase().trim()
	if (process.env.NODE_ENV === "test" && !process.env.SENTINEL_LIVE_TESTS && !envProvider && !engineConfig) {
		providerType = "mock"
	}
	if (providerType === "mock") {
		return new MockRouter()
	}
	if (providerType === "gemini") {
		return new GeminiRouter()
	}
	if (providerType === "native-hybrid" || providerType === "native_hybrid" || providerType === "hybrid") {
		return new NativeHybridRouter()
	}
	if (providerType === "native") {
		return new NativeRouter()
	}
	return new VectorRouter()
}

export class Router {
	constructor(provider = null) {
		this.provider = provider || createDefaultRouterProvider()
	}

	async routeArticles(articles, activeLeafTopics = [], store = null) {
		if (!articles || articles.length === 0 || !activeLeafTopics || activeLeafTopics.length === 0) {
			return new Map()
		}
		const leafTopicsMap = new Map()
		const leafTopicRefs = []
		for (const t of activeLeafTopics) {
			if (typeof t === "string") {
				const qualified = toQualifiedTopicId(t)
				const parsed = parseTopicId(t)
				leafTopicRefs.push(qualified)
				const resolved = store && typeof store.getTopic === "function" ? store.getTopic(parsed.id, parsed.owner_id) : null
				leafTopicsMap.set(qualified, resolved || { id: parsed.id, owner_id: parsed.owner_id, type: "EQUITY" })
			} else if (t && t.id) {
				const qualified = toQualifiedTopicId(t)
				leafTopicRefs.push(qualified)
				leafTopicsMap.set(qualified, t)
			}
		}
		const topicContext = (store && typeof store.getTopic === "function") ? store : leafTopicsMap

		// Group articles by candidate topic scopes
		const scopeGroups = new Map() // key: sorted comma-separated candidate topic refs -> { candidateRefs, articles }
		for (const art of articles) {
			let candidateRefs = leafTopicRefs
			if (Array.isArray(art.target_topic_ids) && art.target_topic_ids.length > 0) {
				const targetSet = new Set(art.target_topic_ids.map(toQualifiedTopicId))
				candidateRefs = leafTopicRefs.filter(function(ref) { return targetSet.has(ref) })
			} else {
				candidateRefs = leafTopicRefs.filter(function(ref) {
					const topic = leafTopicsMap.get(ref)
					return isArticleSourceAllowedForTopic(topic, art)
				})
			}
			const groupKey = candidateRefs.slice().sort().join(",")
			if (!scopeGroups.has(groupKey)) {
				scopeGroups.set(groupKey, { candidateRefs: candidateRefs, articles: [] })
			}
			scopeGroups.get(groupKey).articles.push(art)
		}

		const combinedResults = new Map()
		for (const group of scopeGroups.values()) {
			if (group.candidateRefs.length === 0 || group.articles.length === 0) {
				for (const art of group.articles) {
					const artId = art.id || art.url || art.title
					if (artId) combinedResults.set(artId, [])
				}
				continue
			}
			const groupResults = await this.provider.routeArticlesBatch(group.articles, group.candidateRefs, topicContext)
			for (const [key, value] of groupResults.entries()) {
				combinedResults.set(key, value)
			}
		}

		return combinedResults
	}
}

