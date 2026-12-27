import { BaseSource } from "./sources/base.js"
import { partitionTopicSources, syncFeedSchedules } from "./sources/index.js"

function parseTimestamp(val) {
	if (!val) return null
	const parsed = typeof val === "number" ? val : Date.parse(val)
	return isNaN(parsed) ? null : parsed
}

function formatAuthors(authors) {
	if (!authors) return null
	return Array.isArray(authors) ? authors.map(function(a) { return a.name || a }).join(", ") : String(authors)
}

export function normalizeArticle(raw) {
	if (!raw || typeof raw !== "object") return null
	const isCloudEvent = Boolean(raw.specversion || (raw.type && raw.data && typeof raw.data === "object"))
	const isJsonFeed = !isCloudEvent && Boolean(raw.content_text || raw.content_html || raw.date_published)
	const data = isCloudEvent ? (raw.data || {}) : raw
	const source = isCloudEvent
		? (raw.source || data.source || "cloudevent")
		: (raw.source || (isJsonFeed ? "json_feed" : "unknown"))
	const sources = (isCloudEvent ? (raw.sources || data.sources) : raw.sources)
		|| (raw.source ? [raw.source] : (isCloudEvent && data.source ? [data.source] : []))
	const publishedAt = isCloudEvent
		? (parseTimestamp(raw.time) ?? parseTimestamp(data.published_at) ?? Date.now())
		: isJsonFeed
			? (parseTimestamp(raw.date_published) ?? (typeof raw.published_at === "number" ? raw.published_at : Date.now()))
			: (parseTimestamp(raw.published_at) ?? Date.now())
	const art = {
		id: isCloudEvent ? (raw.id || data.id) : (raw.id ? String(raw.id) : undefined),
		url: isCloudEvent ? (data.url || data.link || null) : (isJsonFeed ? (raw.url || raw.external_url || null) : (raw.url || null)),
		title: isCloudEvent ? (data.title || raw.subject || data.headline || "") : (raw.title || ""),
		content: isCloudEvent
			? (data.content || data.content_text || data.content_html || data.summary || data.text || data.body || "")
			: isJsonFeed
				? (raw.content_text || raw.content_html || raw.summary || "")
				: (raw.content || raw.summary || raw.text || raw.body || ""),
		source,
		sources,
		source_instance: (isCloudEvent ? raw.source_instance : null) || data.source_instance || null,
		source_template: (isCloudEvent ? raw.source_template : null) || data.source_template || null,
		published_at: publishedAt,
		author: isCloudEvent
			? (data.author || (Array.isArray(data.authors) ? formatAuthors(data.authors) : null))
			: isJsonFeed
				? (formatAuthors(raw.authors) || raw.author || null)
				: (raw.author || (raw.raw && typeof raw.raw === "object" ? raw.raw.author : null) || null),
		metadata: data.metadata || null,
		raw: isCloudEvent ? (raw.raw || data.raw || raw) : (isJsonFeed ? (raw.raw || raw) : (raw.raw || null))
	}
	if (!isCloudEvent && !isJsonFeed) {
		art.target_topic_ids = Array.isArray(raw.target_topic_ids) ? raw.target_topic_ids : null
	}
	return art
}

export async function fetchAndIngestFromSources(options = {}) {
	const { db, sources = [], leafTopics = [], lookbackMs, forceFetch = true, onArticleIngested, onSourceComplete, onSourceError } = options
	let totalFetched = 0
	let totalInserted = 0
	let totalDuplicates = 0
	const breakdown = {}
	const partitioned = partitionTopicSources(leafTopics, sources, db)
	syncFeedSchedules(db, partitioned, { prune: false })
	for (const source of sources) {
		if (!source) continue
		const hasFetch = typeof source.fetchArticles === "function" && source.fetchArticles !== BaseSource.prototype.fetchArticles
		if (!hasFetch && source.scheduled === false) continue
		try {
			const articles = await source.fetchArticles({
				db,
				specs: partitioned.get(source) || [],
				lookbackMs,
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
