import { VectorRouter } from "./routers/vector.js"
import { GeminiRouter } from "./routers/gemini.js"
import { NativeRouter } from "./routers/native.js"
import { NativeHybridRouter } from "./routers/native_hybrid.js"
import { toQualifiedTopicId } from "./topic.js"
import { loadEngineConfig } from "./config.js"

export function createDefaultRouterProvider() {
	const engineConfig = loadEngineConfig()
	const envProvider = process.env.SENTINEL_ROUTER_PROVIDER || process.env.ROUTER_PROVIDER
	const providerType = (envProvider || (engineConfig && engineConfig.router && engineConfig.router.provider) || "vector").toLowerCase().trim()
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
				leafTopicRefs.push(qualified)
				const resolved = store && typeof store.getTopic === "function" ? store.getTopic(t, "global") : null
				leafTopicsMap.set(qualified, resolved || { id: t, owner_id: "global", type: "EQUITY" })
			} else if (t && t.id) {
				const qualified = toQualifiedTopicId(`${t.owner_id || "global"}/${t.id}`)
				leafTopicRefs.push(qualified)
				leafTopicsMap.set(qualified, t)
			}
		}
		const topicContext = (store && typeof store.getTopic === "function") ? store : leafTopicsMap
		return this.provider.routeArticlesBatch(articles, leafTopicRefs, topicContext)
	}
}

