import { createHash } from "node:crypto"
import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { DEFAULT_OWNER } from "../topic.js"
import { resolveTopicSources, extractDomainDescriptors, interpolateTopicTemplate } from "../resolver.js"
import Queue from "queue"

const rssConfig = loadSourceConfig("rss")

export function cleanHtmlText(raw) {
	if (!raw || typeof raw !== "string") return ""
	let text = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
	text = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ")
	text = text.replace(/https?:\/\/[^\s"'>]+/g, " ")
	text = text.replace(/<[^>]+>/g, " ")
	return text.replace(/\s+/g, " ").trim()
}

export function expandTopicRssFeeds(topic) {
	const sources = resolveTopicSources(topic)
	const feedUrls = []
	for (const src of sources) {
		if (typeof src !== "string") continue
		const trimmed = src.trim()
		if (!trimmed.toLowerCase().startsWith("rss:")) continue
		const rawUrl = trimmed.slice(4).trim()
		if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) continue
		const expanded = interpolateTopicTemplate(rawUrl, topic)
		for (const u of expanded) {
			if (u && !feedUrls.includes(u)) feedUrls.push(u)
		}
	}
	return feedUrls
}

export class RssSource extends BaseSource {
	constructor(userAgent = null) {
		super("RSS_News")
		this.maxAgeMs = rssConfig.max_age_ms || (24 * 60 * 60 * 1000)
		this.userAgent = userAgent || process.env.RSS_USER_AGENT || rssConfig.user_agent || "FeedFetcher-Google; (+http://www.google.com/feedfetcher.html)"
		this.concurrency = rssConfig.concurrency || 20
		this.minWords = rssConfig.min_words !== undefined ? rssConfig.min_words : 25
	}

	hashId(input) {
		return "rss_" + createHash("sha256").update(input).digest("hex").slice(0, 16)
	}

	normalizeUrl(raw) {
		if (!raw) return null
		try {
			const u = new URL(raw)
			u.hash = ""
			u.searchParams.delete("utm_source")
			u.searchParams.delete("utm_medium")
			u.searchParams.delete("utm_campaign")
			u.searchParams.delete("utm_content")
			u.searchParams.delete("utm_term")
			return u.toString()
		} catch {
			return raw.trim()
		}
	}

	parseXml(xmlText) {
		const items = []
		const itemRegex = /<item>([\s\S]*?)<\/item>/gi
		let match

		while ((match = itemRegex.exec(xmlText)) !== null) {
			const block = match[1]
			const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block)
			const linkMatch = /<link[^>]*>([\s\S]*?)<\/link>/i.exec(block)
			const pubDateMatch = /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block)
			const descMatch = /<description[^>]*>([\s\S]*?)<\/description>/i.exec(block)
			const sourceMatch = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)

			const title = titleMatch ? cleanHtmlText(titleMatch[1]) : ""
			const url = linkMatch ? linkMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1").trim() : ""
			const pubDateStr = pubDateMatch ? pubDateMatch[1].trim() : ""
			const description = descMatch ? cleanHtmlText(descMatch[1]) : ""
			const newsSource = sourceMatch ? cleanHtmlText(sourceMatch[1]) : "RSS Feed"

			const publishedAt = pubDateStr ? new Date(pubDateStr).getTime() : Date.now()

			if (title || url) {
				items.push({
					title: title,
					url: url,
					description: description,
					publishedAt: isNaN(publishedAt) ? Date.now() : publishedAt,
					source: newsSource
				})
			}
		}

		return items
	}

	isLowContent(item) {
		if (!item) return true
		const desc = (item.description || "").trim()
		const title = (item.title || "").trim()
		if (!desc && !title) return true
		
		const descWords = (desc || title).split(/\s+/).filter(Boolean).length
		if (descWords < this.minWords) return true

		const cleanDesc = desc.toLowerCase().replace(/[^a-z0-9]/g, "")
		const cleanTitle = title.toLowerCase().replace(/[^a-z0-9]/g, "")
		if (cleanDesc && cleanTitle && (cleanDesc === cleanTitle || cleanDesc.startsWith(cleanTitle) || cleanTitle.startsWith(cleanDesc))) {
			if (descWords < 25) return true
		}

		return false
	}

	async fetchArticles(options = {}) {
		const leafTopics = options.leafTopics || []
		if (!Array.isArray(leafTopics) || leafTopics.length === 0) return []
		const topicsToSearch = leafTopics
		const store = options.store || null

		const now = Date.now()
		const effectiveMaxAge = options.lookbackMs || options.maxAgeMs || this.maxAgeMs
		const cutoff = now - effectiveMaxAge
		const batch = this.createBatchContext()
		const articles = []
		const uniqueFeeds = new Set()
		const feedToOriginTemplates = new Map()

		for (const topic of topicsToSearch) {
			const sources = resolveTopicSources(topic)
			for (const src of sources) {
				if (typeof src !== "string") continue
				const trimmed = src.trim()
				if (!trimmed.toLowerCase().startsWith("rss:")) continue
				const rawUrl = trimmed.slice(4).trim()
				if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) continue
				const expanded = interpolateTopicTemplate(rawUrl, topic)
				for (const u of expanded) {
					if (!u) continue
					uniqueFeeds.add(u)
					if (!feedToOriginTemplates.has(u)) feedToOriginTemplates.set(u, new Set())
					feedToOriginTemplates.get(u).add(src.trim().toLowerCase())
					feedToOriginTemplates.get(u).add(rawUrl.toLowerCase())
					feedToOriginTemplates.get(u).add(`rss:${rawUrl.toLowerCase()}`)
				}
			}
		}

		const userAgent = this.userAgent
		const parseXml = this.parseXml.bind(this)
		const feedQueue = new Queue({
			concurrency: this.concurrency,
			autostart: false
		})
		for (const feedUrl of uniqueFeeds) {
			feedQueue.push(async function() {
				try {
					const { notModified, status, response: res } = await this.fetchWithConditionalCache(feedUrl, {
						headers: {
							"User-Agent": userAgent
						}
					})
					if (notModified) {
						if (store?.recordSourceSuccess) store.recordSourceSuccess(feedUrl, "RSS")
						else if (store?.sourceHealth) store.sourceHealth.recordSuccess(feedUrl, "RSS")
						return
					}
					if (!res || !res.ok) {
						const httpStatus = res?.status || status || 0
						const statusText = res?.statusText || "Unknown"
						console.error(`[RssSource] HTTP ${httpStatus} (${statusText}) fetching RSS feed [${feedUrl}]`)
						if (store?.recordSourceError) store.recordSourceError(feedUrl, "RSS", httpStatus, `HTTP ${httpStatus} (${statusText})`)
						else if (store?.sourceHealth) store.sourceHealth.recordError(feedUrl, "RSS", httpStatus, `HTTP ${httpStatus} (${statusText})`)
						return
					}
					if (store?.recordSourceSuccess) store.recordSourceSuccess(feedUrl, "RSS")
					else if (store?.sourceHealth) store.sourceHealth.recordSuccess(feedUrl, "RSS")
					const xmlText = await res.text()
					const parsed = parseXml(xmlText)
					for (const item of parsed) {
						if (item.publishedAt < cutoff) continue
						if (this.isLowContent(item)) continue
						const normalizedUrl = this.normalizeUrl(item.url)
						const domainDescs = extractDomainDescriptors(feedUrl)
						const templates = feedToOriginTemplates.get(feedUrl) ? Array.from(feedToOriginTemplates.get(feedUrl)) : []
						const originSources = Array.from(new Set([feedUrl.toLowerCase(), ...domainDescs, ...templates]))
						const art = {
							id: this.hashId(normalizedUrl || item.title),
							url: normalizedUrl || item.url,
							title: item.title,
							content: item.description || item.title,
							source: item.source !== "RSS Feed" ? `RSS (${item.source})` : "RSS News",
							published_at: item.publishedAt,
							sources: originSources,
							raw_json: item
						}
						if (this.isDuplicate(art, store, batch)) continue
						articles.push(art)
					}
				} catch (err) {
					console.error(`[RssSource] Error fetching RSS feed [${feedUrl}]:`, err.message)
					if (store?.recordSourceError) store.recordSourceError(feedUrl, "RSS", 0, err.message)
					else if (store?.sourceHealth) store.sourceHealth.recordError(feedUrl, "RSS", 0, err.message)
				}
			}.bind(this))
		}
		await feedQueue.start()

		return articles
	}
}
