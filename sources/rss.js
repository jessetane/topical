import { createHash } from "node:crypto"
import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { DEFAULT_OWNER } from "../topic.js"
import { resolveTopicSources, extractDomainDescriptors, interpolateTopicTemplate } from "../resolver.js"
import Queue from "queue"

const secConfig = loadSourceConfig("sec")

export function cleanHtmlText(raw) {
	if (!raw || typeof raw !== "string") return ""
	let text = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
	text = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ")
	text = text.replace(/https?:\/\/[^\s"'>]+/g, " ")
	text = text.replace(/<[^>]+>/g, " ")
	return text.replace(/\s+/g, " ").trim()
}

export function expandTopicRssFeeds(topic, db = null) {
	const sources = resolveTopicSources(topic, db)
	const feedUrls = []
	for (const src of sources) {
		if (typeof src !== "string") continue
		const rawUrl = src.trim()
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
		this.maxAgeMs = 24 * 60 * 60 * 1000
		this.userAgent = userAgent || process.env.RSS_USER_AGENT || "FeedFetcher-Google; (+http://www.google.com/feedfetcher.html)"
		const currentAppName = process.env.APP_NAME || "App"
		this.secUserAgent = process.env.SEC_USER_AGENT || secConfig.user_agent || `${currentAppName}Bot admin@localhost`
		this.concurrency = 20
		this.maxPerDomain = 2
		this.minWords = 4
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

	formatFeedDescriptor(rawUrl) {
		if (!rawUrl || typeof rawUrl !== "string") return ""
		try {
			const u = new URL(rawUrl)
			const host = u.hostname.toLowerCase().replace(/^www\./, "")
			let pathname = u.pathname.replace(/\/$/, "")
			if (pathname === "/feed" || pathname === "/rss" || pathname === "/feed.xml" || pathname === "/rss.xml" || pathname === "/index.xml" || pathname === "/atom.xml") {
				pathname = ""
			} else if (pathname.endsWith("/feed") || pathname.endsWith("/rss")) {
				pathname = pathname.replace(/\/(feed|rss)$/, "")
			}
			const search = u.search ? u.search : ""
			return `${host}${pathname}${search}`
		} catch {
			return rawUrl.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "")
		}
	}

	parseXml(xmlText) {
		const items = []
		if (!xmlText || typeof xmlText !== "string") return items
		const headerBlock = xmlText.split(/<item[\s>]/i)[0].split(/<entry[\s>]/i)[0]
		const channelTitleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(headerBlock)
		const channelTitle = channelTitleMatch ? cleanHtmlText(channelTitleMatch[1]) : ""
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
			const newsSource = sourceMatch ? cleanHtmlText(sourceMatch[1]) : ""
			const publishedAt = pubDateStr ? new Date(pubDateStr).getTime() : Date.now()
			if (title || url) {
				items.push({
					title: title,
					url: url,
					description: description,
					publishedAt: isNaN(publishedAt) ? Date.now() : publishedAt,
					source: newsSource,
					feedTitle: channelTitle
				})
			}
		}
		if (items.length === 0) {
			const entryRegex = /<entry>([\s\S]*?)<\/entry>/gi
			while ((match = entryRegex.exec(xmlText)) !== null) {
				const block = match[1]
				const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block)
				const linkMatch = /<link[^>]+href=["']([^"']+)["']/i.exec(block) || /<link[^>]*>([\s\S]*?)<\/link>/i.exec(block)
				const updatedMatch = /<updated[^>]*>([\s\S]*?)<\/updated>/i.exec(block) || /<published[^>]*>([\s\S]*?)<\/published>/i.exec(block) || /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block)
				const descMatch = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(block) || /<content[^>]*>([\s\S]*?)<\/content>/i.exec(block) || /<description[^>]*>([\s\S]*?)<\/description>/i.exec(block)
				const sourceMatch = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)
				const rawTitle = titleMatch ? titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1").trim() : ""
				const title = rawTitle ? cleanHtmlText(rawTitle) : ""
				const url = linkMatch ? linkMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1").trim() : ""
				const updatedStr = updatedMatch ? updatedMatch[1].trim() : ""
				const description = descMatch ? cleanHtmlText(descMatch[1]) : ""
				const newsSource = sourceMatch ? cleanHtmlText(sourceMatch[1]) : ""
				const publishedAt = updatedStr ? new Date(updatedStr).getTime() : Date.now()
				if (title || url) {
					items.push({
						title: title,
						url: url,
						description: description,
						publishedAt: isNaN(publishedAt) ? Date.now() : publishedAt,
						source: newsSource,
						feedTitle: channelTitle
					})
				}
			}
		}
		return items
	}

	isLowContent(item) {
		if (!item) return true
		const desc = (item.description || "").trim()
		const title = (item.title || "").trim()
		if (!desc && !title) return true
		if (/8-K|10-Q|10-K|SC 13D|6-K/i.test(title)) return false
		const words = (title || desc).split(/\s+/).filter(Boolean).length
		if (words < this.minWords) return true
		const combined = `${title} ${desc}`
		if (/\b(?:grows|trims|lowers|raises|increases|decreases|boosts|sheds)\s+(?:stock\s+|its\s+|their\s+)?(?:position|stake|holdings)\s+in\b/i.test(combined)) return true
		if (/\b(?:acquires|purchases|sells)\s+\d+[\d,]*\s+shares\s+of\b/i.test(combined)) return true
		if (/\b(?:options?\s+chain|quotes\s*&\s*news)\b/i.test(combined) || /\b\d{6}[CP]\d{6,8}\b/i.test(combined)) return true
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
			const sources = resolveTopicSources(topic, store || store?.bundle || store?.db || null)
			for (const src of sources) {
				if (typeof src !== "string") continue
				let rawUrl = src.trim()
				if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
					if (src !== "finnhub" && src !== "finnhub_general" && src !== "finnhub_company" && !src.startsWith("finnhub:") && !src.startsWith("finnhub_") && src !== "stocktwits" && !src.startsWith("stocktwits:")) {
						console.warn(`[RssSource] Unrecognized pull source or non-HTTP URL "${src}" for topic "${topic.id || topic}". Skipping.`)
					}
					continue
				}
				if (rawUrl.includes("finnhub.io") || rawUrl.includes("stocktwits.com/api")) {
					continue
				}
				const expanded = interpolateTopicTemplate(rawUrl, topic)
				if (expanded.length === 0) {
					console.warn(`[RssSource] Template interpolation produced no URLs for template "${rawUrl}" on topic "${topic.id || topic}".`)
				}
				for (const u of expanded) {
					if (!u) continue
					uniqueFeeds.add(u)
					if (!feedToOriginTemplates.has(u)) feedToOriginTemplates.set(u, new Set())
					feedToOriginTemplates.get(u).add(rawUrl.toLowerCase())
					if (src) feedToOriginTemplates.get(u).add(src.toLowerCase())
				}
			}
		}
		const userAgent = this.userAgent
		const secUserAgent = this.secUserAgent
		const parseXml = this.parseXml.bind(this)
		const forceFetch = Boolean(options.forceFetch)
		const respectSchedule = Boolean(options.respectSchedule)
		const allFeedUrls = Array.from(uniqueFeeds)
		if (store && typeof store.syncFeedUrls === "function" && allFeedUrls.length > 0) {
			store.syncFeedUrls(allFeedUrls)
		}
		const feedsToFetch = []
		const feedRowMap = new Map()
		for (const u of allFeedUrls) {
			const row = (store && typeof store.getFeed === "function") ? store.getFeed(u) : null
			if (row) {
				feedRowMap.set(u, row)
				if (!this.httpCache.has(u) && (row.etag || row.last_modified)) {
					this.httpCache.set(u, {
						etag: row.etag || null,
						lastModified: row.last_modified || null,
						lastFetchedAt: row.last_fetched_at || now
					})
				}
			}
			if (respectSchedule && !forceFetch && row && row.last_fetched_at && row.next_fetch_at > now) {
				continue
			}
			feedsToFetch.push(u)
		}
		const maxResponseBytes = 2 * 1024 * 1024
		const maxPerDomain = this.maxPerDomain || 2
		const domainQueues = new Map()
		const feedQueue = new Queue({
			concurrency: this.concurrency,
			autostart: false
		})
		for (const feedUrl of feedsToFetch) {
			feedQueue.push(async function() {
				let hostKey = "default"
				try {
					hostKey = new URL(feedUrl).hostname.toLowerCase()
				} catch {
					hostKey = "default"
				}
				if (!domainQueues.has(hostKey)) {
					domainQueues.set(hostKey, { active: 0, waiters: [] })
				}
				const dq = domainQueues.get(hostKey)
				if (dq.active >= maxPerDomain) {
					await new Promise(function(resolve) { dq.waiters.push(resolve) })
				}
				dq.active++
				try {
					const isSec = /sec\.gov/i.test(feedUrl)
					const sourceTag = isSec ? "SEC" : "RSS"
					const headers = isSec
						? { "User-Agent": secUserAgent, "Accept": "application/atom+xml, application/xml, text/xml" }
						: { "User-Agent": userAgent }
					try {
						const { notModified, status, response: res } = await this.fetchWithConditionalCache(feedUrl, { headers })
						if (notModified) {
							if (store?.recordSourceSuccess) store.recordSourceSuccess(feedUrl, sourceTag)
							else if (store?.sourceHealth) store.sourceHealth.recordSuccess(feedUrl, sourceTag)
							if (store?.recordFeedFetchResult) store.recordFeedFetchResult(feedUrl, { status: 304, newItems: 0 })
							return
						}
						if (!res || !res.ok) {
							const httpStatus = res?.status || status || 0
							const statusText = res?.statusText || "Unknown"
							const errBody = res ? await res.text().catch(function() { return "" }) : ""
							const recordErrMsg = `HTTP ${httpStatus} (${statusText})`
							const fullErrMsg = `${recordErrMsg}${errBody ? ` - ${errBody.slice(0, 300)}` : ""}`
							console.error(`[RssSource] Error fetching ${sourceTag} feed [${feedUrl}]: ${fullErrMsg}`)
							if (store?.recordSourceError) store.recordSourceError(feedUrl, sourceTag, httpStatus, recordErrMsg)
							else if (store?.sourceHealth) store.sourceHealth.recordError(feedUrl, sourceTag, httpStatus, recordErrMsg)
							if (store?.recordFeedFetchResult) store.recordFeedFetchResult(feedUrl, { status: httpStatus, error: recordErrMsg })
							return
						}
						if (store?.recordSourceSuccess) store.recordSourceSuccess(feedUrl, sourceTag)
						else if (store?.sourceHealth) store.sourceHealth.recordSuccess(feedUrl, sourceTag)
						const rawText = await res.text()
						const xmlText = (rawText && rawText.length > maxResponseBytes) ? rawText.slice(0, maxResponseBytes) : rawText
						const parsed = parseXml(xmlText)
						if (!Array.isArray(parsed) || parsed.length === 0) {
							console.warn(`[RssSource] ${sourceTag} feed [${feedUrl}] returned 0 parseable items (response size: ${xmlText ? xmlText.length : 0} bytes).`)
						}
						const cikMatch = /[?&]CIK=([^&]+)/i.exec(feedUrl)
						const feedTicker = cikMatch ? decodeURIComponent(cikMatch[1]).toUpperCase() : null
						let newItemCount = 0
						for (const item of parsed) {
							if (item.publishedAt < cutoff) continue
							if (this.isLowContent(item)) continue
							const normalizedUrl = this.normalizeUrl(item.url)
							const domainDescs = extractDomainDescriptors(feedUrl)
							const templates = feedToOriginTemplates.get(feedUrl) ? Array.from(feedToOriginTemplates.get(feedUrl)) : []
							const originSources = Array.from(new Set([
								feedUrl.toLowerCase(),
								...domainDescs,
								...templates
							]))
							let primaryTemplate = feedUrl
							for (const t of templates) {
								if (t.startsWith("http://") || t.startsWith("https://")) {
									primaryTemplate = t
									break
								}
							}
							const isGoogleNews = /news\.google\.com/i.test(feedUrl) || /google\.com\/rss/i.test(feedUrl)
							let sourceName = "RSS News"
							if (isSec) {
								sourceName = "SEC EDGAR"
							} else if (isGoogleNews) {
								sourceName = item.source ? `Google News RSS (${item.source})` : "Google News RSS"
							} else if (item.source) {
								sourceName = `RSS (${item.source})`
							} else if (item.feedTitle) {
								sourceName = `RSS (${item.feedTitle})`
							} else {
								const desc = this.formatFeedDescriptor(feedUrl) || (domainDescs.length > 0 ? domainDescs[0] : "News")
								sourceName = `RSS (${desc})`
							}
							const finalTitle = isSec && feedTicker && !item.title.toUpperCase().includes(feedTicker)
								? `[SEC: ${feedTicker}] ${item.title}`
								: item.title
							const art = {
								id: this.hashId(normalizedUrl || finalTitle),
								url: normalizedUrl || item.url,
								title: finalTitle,
								content: item.description || finalTitle,
								source: sourceName,
								published_at: item.publishedAt,
								sources: originSources,
								source_instance: feedUrl,
								source_template: primaryTemplate,
								raw: item
							}
							if (this.isDuplicate(art, store, batch)) continue
							newItemCount++
							articles.push(art)
						}
						if (store?.recordFeedFetchResult) {
							const cachedEntry = this.httpCache.get(feedUrl)
							store.recordFeedFetchResult(feedUrl, {
								status: 200,
								newItems: newItemCount,
								etag: cachedEntry?.etag || res.headers?.get?.("etag") || null,
								last_modified: cachedEntry?.lastModified || res.headers?.get?.("last-modified") || null
							})
						}
					} catch (err) {
						console.error(`[RssSource] Exception fetching ${sourceTag} feed [${feedUrl}]:`, err.stack || err.message)
						if (store?.recordSourceError) store.recordSourceError(feedUrl, sourceTag, 0, err.message)
						else if (store?.sourceHealth) store.sourceHealth.recordError(feedUrl, sourceTag, 0, err.message)
						if (store?.recordFeedFetchResult) store.recordFeedFetchResult(feedUrl, { status: 0, error: err.message })
					}
				} finally {
					dq.active--
					if (dq.waiters.length > 0) {
						const nextWaiter = dq.waiters.shift()
						nextWaiter()
					}
				}
			}.bind(this))
		}
		await feedQueue.start()
		return articles
	}
}