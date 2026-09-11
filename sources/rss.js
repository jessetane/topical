import { createHash } from "node:crypto"
import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { DEFAULT_OWNER, toQualifiedTopicId } from "../topic.js"
import { resolveTopicSources } from "../resolver.js"
import Queue from "queue"

const rssConfig = loadSourceConfig("rss")

export function cleanHtmlText(raw) {
	if (!raw) return ""
	let text = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
	text = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ")
	text = text.replace(/<[^>]+>/g, " ")
	text = text.replace(/https?:\/\/[^\s]+/g, " ")
	return text.replace(/\s+/g, " ").trim()
}

export function expandTopicRssFeeds(topic) {
	const sources = resolveTopicSources(topic)
	const feedUrls = []
	const queries = topic.queries_json || {}
	const tickers = queries.tickers && queries.tickers.length > 0 ? queries.tickers : [topic.id]
	const rawKeywords = queries.keywords || []
	const cleanKeywords = rawKeywords.filter(function(k) { return k && !k.startsWith("$") })
	const keywordQuery = cleanKeywords.length > 0 ? cleanKeywords.slice(0, 2).map(function(k) { return `"${k}"` }).join(" OR ") : ""

	for (const src of sources) {
		if (typeof src !== "string") continue
		let rawUrl = src.trim()
		if (rawUrl.startsWith("rss:")) {
			rawUrl = rawUrl.slice(4).trim()
		} else if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
			continue
		}
		if (!rawUrl) continue

		if (rawUrl.includes("{ticker}")) {
			for (const t of tickers) {
				feedUrls.push(rawUrl.replace(/\{ticker\}/g, encodeURIComponent(t)))
			}
		} else if (rawUrl.includes("{keywords}") || rawUrl.includes("{query}")) {
			if (keywordQuery) {
				const interpolated = rawUrl.replace(/\{keywords\}|\{query\}/g, encodeURIComponent(keywordQuery))
				feedUrls.push(interpolated)
			}
		} else {
			feedUrls.push(rawUrl)
		}
	}

	return feedUrls
}

export class RssSource extends BaseSource {
	constructor() {
		super("RSS_News")
		this.maxAgeMs = rssConfig.max_age_ms || (24 * 60 * 60 * 1000)
		this.userAgent = rssConfig.user_agent || "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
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
		const { leafTopics = [], symbols = [], store = null } = options
		const topicsToSearch = [...leafTopics]

		for (const sym of symbols) {
			const clean = sym.trim().toUpperCase()
			const existing = topicsToSearch.find(function(t) { return t.id === clean })
			if (!existing) {
				const topic = store ? store.getTopic(clean, DEFAULT_OWNER) : null
				if (topic) {
					topicsToSearch.push(topic)
				} else {
					topicsToSearch.push({
						id: clean,
						owner_id: DEFAULT_OWNER,
						type: "EQUITY",
						queries_json: { tickers: [clean], keywords: [clean] }
					})
				}
			}
		}

		if (topicsToSearch.length === 0) return []

		const now = Date.now()
		const effectiveMaxAge = options.lookbackMs || options.maxAgeMs || this.maxAgeMs
		const cutoff = now - effectiveMaxAge
		const batch = this.createBatchContext()
		const articles = []
		const uniqueFeeds = new Map() // feedUrl -> array of associated topic qualified IDs

		for (const topic of topicsToSearch) {
			const qualified = toQualifiedTopicId(topic)
			const urls = expandTopicRssFeeds(topic)
			for (const feedUrl of urls) {
				if (!uniqueFeeds.has(feedUrl)) uniqueFeeds.set(feedUrl, [])
				const arr = uniqueFeeds.get(feedUrl)
				if (!arr.includes(qualified)) arr.push(qualified)
			}
		}

		const userAgent = this.userAgent
		const parseXml = this.parseXml.bind(this)
		const feedQueue = new Queue({
			concurrency: this.concurrency,
			autostart: false
		})
		for (const [feedUrl, topicIds] of uniqueFeeds.entries()) {
			feedQueue.push(async function() {
				try {
					const { notModified, status, response: res } = await this.fetchWithConditionalCache(feedUrl, {
						headers: {
							"User-Agent": userAgent
						}
					})
					if (notModified || !res || !res.ok) return
					const xmlText = await res.text()
					const parsed = parseXml(xmlText)
					for (const item of parsed) {
						if (item.publishedAt < cutoff) continue
						if (this.isLowContent(item)) continue
						const normalizedUrl = this.normalizeUrl(item.url)
						const art = {
							id: this.hashId(normalizedUrl || item.title),
							url: normalizedUrl || item.url,
							title: item.title,
							content: item.description || item.title,
							source: item.source !== "RSS Feed" ? `RSS (${item.source})` : "RSS News",
							published_at: item.publishedAt,
							target_topic_ids: [...topicIds],
							raw_json: item
						}
						if (this.isDuplicate(art, store, batch)) continue
						articles.push(art)
					}
				} catch (err) {
					console.error(`[RssSource] Error fetching RSS feed for [${topicIds.join(", ")}]:`, err.message)
				}
			}.bind(this))
		}
		await feedQueue.start()

		return articles
	}
}
