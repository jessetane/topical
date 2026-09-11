import { Store } from "./store.js"
import { DAGResolver } from "./dag.js"
import { parseTopicId, toQualifiedTopicId, DEFAULT_OWNER } from "./topic.js"
import { resolveTopic } from "./resolver.js"
import { FinnhubSource } from "./sources/finnhub.js"
import { SecSource } from "./sources/sec.js"
import { StockTwitsSource } from "./sources/stocktwits.js"
import { RedditSource } from "./sources/reddit.js"
import { RssSource } from "./sources/rss.js"

export function parseDurationMs(windowStr = "3d") {
	if (!windowStr) return 3 * 86400000
	const str = String(windowStr).trim().toLowerCase()
	if (str.endsWith("h")) {
		const hours = parseFloat(str.slice(0, -1)) || 24
		return hours * 3600000
	}
	if (str.endsWith("d")) {
		const days = parseFloat(str.slice(0, -1)) || 1
		return days * 86400000
	}
	if (str.endsWith("m")) {
		const mins = parseFloat(str.slice(0, -1)) || 60
		return mins * 60000
	}
	const num = parseFloat(str)
	return !isNaN(num) ? num : 3 * 86400000
}

export async function backfillHistoricalArticles(options = {}) {
	const rawTargetTopics = Array.isArray(options.targetTopics)
		? options.targetTopics
		: (options.targetTopics ? [options.targetTopics] : (options.topics ? (Array.isArray(options.topics) ? options.topics : [options.topics]) : []))

	const targetTopicRefs = rawTargetTopics.flatMap(function(t) {
		return typeof t === "string" ? t.split(",").map(function(s) { return s.trim() }).filter(Boolean) : [t]
	})

	if (targetTopicRefs.length === 0) {
		throw new Error("backfillHistoricalArticles requires specifying target topic(s)")
	}

	const windowStr = options.windowStr || options.duration || options.window || "3d"
	const lookbackMs = options.lookbackMs || parseDurationMs(windowStr)
	const shouldCloseStore = !options.store
	const store = options.store || new Store(options.dbPath || process.env.DB_PATH || "var/data.db")
	const dagResolver = options.dagResolver || new DAGResolver()
	const onProgress = typeof options.onProgress === "function" ? options.onProgress : function() {}

	try {
		const leafRefs = await dagResolver.getActiveLeaves(targetTopicRefs, function(id, owner) {
			return store.getTopic(id, owner)
		})
		const leafObjects = []
		for (const ref of leafRefs) {
			const parsed = parseTopicId(ref)
			let topic = store.getTopic(parsed.id, parsed.owner_id)
			if (!topic && parsed.owner_id === DEFAULT_OWNER) {
				topic = await resolveTopic(parsed.id, store)
			}
			if (topic) leafObjects.push(topic)
		}

		if (leafObjects.length === 0) {
			throw new Error(`Could not resolve any valid leaf topics from [${targetTopicRefs.join(", ")}]`)
		}

		onProgress(`[Backfill] Resolved ${leafObjects.length} leaf topic(s) from [${targetTopicRefs.join(", ")}]`)
		onProgress(`[Backfill] Lookback window: ${windowStr} (${Math.round(lookbackMs / 3600000)}h)`)

		const sources = options.sources || [
			new FinnhubSource(),
			new SecSource(),
			new StockTwitsSource(),
			new RedditSource(),
			new RssSource()
		]

		let totalFetched = 0
		let totalInserted = 0
		let totalDuplicates = 0
		const breakdown = {}

		for (const source of sources) {
			try {
				const articles = await source.fetchArticles({
					store: store,
					leafTopics: leafObjects,
					lookbackMs: lookbackMs
				})
				let srcInserted = 0
				let srcDups = 0
				for (const art of articles) {
					if (!art || (!art.title && !art.url && !art.id)) continue
					totalFetched++
					const res = store.insertArticle(art)
					if (res.inserted) {
						srcInserted++
						totalInserted++
					} else {
						srcDups++
						totalDuplicates++
						if (res.id && Array.isArray(art.sources) && art.sources.length > 0 && typeof store.updateArticleSources === "function") {
							const existing = typeof store.getArticle === "function" ? store.getArticle(res.id) : null
							if (existing) {
								const merged = Array.from(new Set([...(existing.sources || []), ...art.sources]))
								store.updateArticleSources(res.id, merged)
							}
						}
					}
				}
				breakdown[source.name] = { fetched: articles.length, inserted: srcInserted, duplicates: srcDups }
				onProgress(`[Backfill] [${source.name}] Fetched ${articles.length} article(s) (${srcInserted} new, ${srcDups} duplicates/skipped)`)
			} catch (err) {
				onProgress(`[Backfill] [${source.name}] Fetch error: ${err.message}`)
				breakdown[source.name] = { error: err.message, fetched: 0, inserted: 0, duplicates: 0 }
			}
		}

		return {
			targetTopics: targetTopicRefs,
			leafTopics: leafObjects.map(toQualifiedTopicId),
			lookbackMs: lookbackMs,
			windowStr: windowStr,
			totalFetched: totalFetched,
			totalInserted: totalInserted,
			totalDuplicates: totalDuplicates,
			breakdown: breakdown
		}
	} finally {
		if (shouldCloseStore) {
			store.close()
		}
	}
}
