import { createDb } from "./db/index.js"
import { DAGResolver } from "./dag.js"
import { parseTopicId, toQualifiedTopicId, DEFAULT_OWNER } from "./topic.js"
import { resolveTopic } from "./resolver.js"
import { FinnhubSource } from "./sources/finnhub.js"
import { StockTwitsSource } from "./sources/stocktwits.js"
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

export function normalizeArticle(raw) {
	if (!raw || typeof raw !== "object") return null
	if (raw.specversion || (raw.type && raw.data && typeof raw.data === "object")) {
		const data = raw.data || {}
		const publishedTime = raw.time ? (typeof raw.time === "number" ? raw.time : Date.parse(raw.time)) : (data.published_at ? (typeof data.published_at === "number" ? data.published_at : Date.parse(data.published_at)) : Date.now())
		return {
			id: raw.id || data.id,
			url: data.url || data.link || null,
			title: data.title || raw.subject || data.headline || "",
			content: data.content || data.content_text || data.content_html || data.summary || data.text || data.body || "",
			source: raw.source || data.source || "cloudevent",
			sources: raw.sources || data.sources || (raw.source ? [raw.source] : (data.source ? [data.source] : [])),
			source_instance: raw.source_instance || data.source_instance || null,
			source_template: raw.source_template || data.source_template || null,
			published_at: isNaN(publishedTime) ? Date.now() : publishedTime,
			author: data.author || (Array.isArray(data.authors) ? data.authors.map(function(a) { return a.name || a }).join(", ") : null),
			metadata: data.metadata || null,
			raw: raw.raw || data.raw || raw
		}
	}
	if (raw.content_text || raw.content_html || raw.date_published) {
		const publishedTime = raw.date_published ? Date.parse(raw.date_published) : (typeof raw.published_at === "number" ? raw.published_at : Date.now())
		return {
			id: raw.id ? String(raw.id) : undefined,
			url: raw.url || raw.external_url || null,
			title: raw.title || "",
			content: raw.content_text || raw.content_html || raw.summary || "",
			source: raw.source || "json_feed",
			sources: raw.sources || (raw.source ? [raw.source] : []),
			source_instance: raw.source_instance || null,
			source_template: raw.source_template || null,
			published_at: isNaN(publishedTime) ? Date.now() : publishedTime,
			author: raw.authors ? (Array.isArray(raw.authors) ? raw.authors.map(function(a) { return a.name || a }).join(", ") : String(raw.authors)) : (raw.author || null),
			metadata: raw.metadata || null,
			raw: raw.raw || raw
		}
	}
	const publishedTime = raw.published_at ? (typeof raw.published_at === "number" ? raw.published_at : Date.parse(raw.published_at)) : Date.now()
	return {
		id: raw.id ? String(raw.id) : undefined,
		url: raw.url || null,
		title: raw.title || "",
		content: raw.content || raw.summary || raw.text || raw.body || "",
		source: raw.source || "unknown",
		sources: raw.sources || (raw.source ? [raw.source] : []),
		source_instance: raw.source_instance || null,
		source_template: raw.source_template || null,
		published_at: isNaN(publishedTime) ? Date.now() : publishedTime,
		author: raw.author || (raw.raw && typeof raw.raw === "object" ? raw.raw.author : null) || null,
		metadata: raw.metadata || null,
		raw: raw.raw || null,
		target_topic_ids: Array.isArray(raw.target_topic_ids) ? raw.target_topic_ids : (raw.target_symbols || raw.symbols || null)
	}
}

export async function fetchAndIngestFromSources(options = {}) {
	const { db, sources = [], leafTopics = [], lookbackMs, maxTickers, forceFetch = true, onArticleIngested, onSourceComplete, onSourceError } = options
	let totalFetched = 0
	let totalInserted = 0
	let totalDuplicates = 0
	const breakdown = {}
	for (const source of sources) {
		try {
			const articles = await source.fetchArticles({
				db,
				leafTopics,
				lookbackMs,
				maxTickers,
				forceFetch
			})
			let srcInserted = 0
			let srcDups = 0
			for (const rawArt of articles) {
				const art = normalizeArticle(rawArt)
				if (!art || (!art.title && !art.url && !art.id)) continue
				totalFetched++
				const res = db.articles.insert(art)
				if (res.inserted) {
					srcInserted++
					totalInserted++
					if (typeof onArticleIngested === "function") {
						onArticleIngested(res.id, art)
					}
				} else {
					srcDups++
					totalDuplicates++
					if (res.id && Array.isArray(art.sources) && art.sources.length > 0 && typeof db.articles.get === "function" && typeof db.articles.updateSources === "function") {
						const existing = db.articles.get(res.id)
						if (existing) {
							const merged = Array.from(new Set([...(existing.sources || []), ...art.sources]))
							db.articles.updateSources(res.id, merged)
						}
					}
				}
			}
			const info = { fetched: articles.length, inserted: srcInserted, duplicates: srcDups }
			breakdown[source.name] = info
			if (typeof onSourceComplete === "function") {
				onSourceComplete(source, info)
			}
		} catch (err) {
			breakdown[source.name] = { error: err.message, fetched: 0, inserted: 0, duplicates: 0 }
			if (typeof onSourceError === "function") {
				onSourceError(source, err)
			}
		}
	}
	return { totalFetched, totalInserted, totalDuplicates, breakdown }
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
	const shouldCloseDb = !options.db
	const db = options.db || createDb(options.dbPath || process.env.DB_PATH || "var/data.db")
	const dagResolver = options.dagResolver || new DAGResolver()
	const onProgress = typeof options.onProgress === "function" ? options.onProgress : function() {}
	try {
		const leafRefs = dagResolver.getActiveLeaves(targetTopicRefs, db)
		const leafObjects = []
		for (const ref of leafRefs) {
			const parsed = parseTopicId(ref)
			let topic = db.topics.get(parsed.id, parsed.owner_id)
			if (!topic && parsed.owner_id === DEFAULT_OWNER) {
				topic = await resolveTopic(parsed.id, db)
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
			new StockTwitsSource(),
			new RssSource()
		]
		const { totalFetched, totalInserted, totalDuplicates, breakdown } = await fetchAndIngestFromSources({
			db,
			sources,
			leafTopics: leafObjects,
			lookbackMs,
			forceFetch: true,
			onSourceComplete: function(source, info) {
				onProgress(`[Backfill] [${source.name}] Fetched ${info.fetched} article(s) (${info.inserted} new, ${info.duplicates} duplicates/skipped)`)
			},
			onSourceError: function(source, err) {
				onProgress(`[Backfill] [${source.name}] Fetch error: ${err.message}`)
			}
		})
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
		if (shouldCloseDb) {
			db.close()
		}
	}
}
