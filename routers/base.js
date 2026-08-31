export class BaseRouter {
	constructor(name) {
		this.name = name
	}

	static articleId(art) {
		return art.id || art.url || art.title
	}

	logBatchStart(articleCount, topicCount, modelOrDetails = "") {
		const detailStr = modelOrDetails ? ` using ${modelOrDetails}` : ""
		console.log(`[${this.name}] Batch routing ${articleCount} article(s) against ${topicCount} topic(s)${detailStr}...`)
	}

	logBatchComplete(articleCount, summaryStr = "") {
		console.log(`[${this.name}] Batch routing complete for ${articleCount} article(s) (${summaryStr})`)
	}

	logArticleRoute(art, matchedTopics = [], detailStr = "") {
		const artLabel = (art && art.title) || BaseRouter.articleId(art)
		const matchStr = matchedTopics.length > 0 ? `[${matchedTopics.join(", ")}]` : "no matches"
		const extra = detailStr ? ` (${detailStr})` : ""
		console.log(`[${this.name}] "${artLabel}": ${matchStr}${extra}`)
	}

	async routeArticlesBatch(articles, candidateTopicRefs, store = null) {
		throw new Error("routeArticlesBatch must be implemented by concrete router provider")
	}
}
