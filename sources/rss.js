import { createHash } from "node:crypto"
import { BaseSource } from "./base.js"
import { resolveUserAgent } from "../config.js"
import { extractDomainDescriptors, isHttpUrl, normalizeHttpUrl } from "./url.js"
import { stripCdata, cleanHtmlText, isGoogleNewsUrl, extractArticleText, fetchArticleText } from "./article_text.js"
import Queue from "queue"

const MAX_RSS_CONTENT_CHARS = 6000

function pickRicherFeedText(...candidates) {
	let best = ""
	for (const raw of candidates) {
		const cleaned = cleanHtmlText(raw)
		if (!cleaned) continue
		const capped = cleaned.length > MAX_RSS_CONTENT_CHARS ? cleaned.slice(0, MAX_RSS_CONTENT_CHARS).trim() : cleaned
		if (capped.length > best.length) best = capped
	}
	return best
}

export class RssSource extends BaseSource {
	static sourceId = "RSS"
	static allowDomainMatch = true

	static matchesUrl(rawUrl) {
		return isHttpUrl(rawUrl)
	}

	constructor(userAgent = null) {
		super("RSS_News", { sourceId: RssSource.sourceId })
		this.maxAgeMs = 24 * 60 * 60 * 1000
		this.userAgent = resolveUserAgent(userAgent, { envVar: "RSS_USER_AGENT" })
		this.govUserAgent = process.env.SEC_USER_AGENT || this.userAgent
		this.concurrency = 20
		this.maxPerDomain = 2
		this.minWords = 4
	}

	hashId(input) {
		return "rss_" + createHash("sha256").update(input).digest("hex").slice(0, 16)
	}

	normalizeUrl(raw, baseUrl = null) {
		if (!raw) return null
		return normalizeHttpUrl(raw, baseUrl) || raw.trim()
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
		const itemRegex = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi
		let match
		while ((match = itemRegex.exec(xmlText)) !== null) {
			const block = match[1]
			const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block)
			const linkMatch = /<link[^>]*>([\s\S]*?)<\/link>/i.exec(block)
			const pubDateMatch = /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block) || /<dc:date[^>]*>([\s\S]*?)<\/dc:date>/i.exec(block)
			const descMatch = /<description[^>]*>([\s\S]*?)<\/description>/i.exec(block)
			const encodedMatch = /<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i.exec(block)
			const sourceMatch = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)
			const title = titleMatch ? cleanHtmlText(titleMatch[1]) : ""
			const url = linkMatch ? stripCdata(linkMatch[1]) : ""
			const pubDateStr = pubDateMatch ? stripCdata(pubDateMatch[1]) : ""
			const description = pickRicherFeedText(descMatch?.[1], encodedMatch?.[1])
			const newsSource = sourceMatch ? cleanHtmlText(sourceMatch[1]) : ""
			const publishedAt = pubDateStr ? Date.parse(pubDateStr) : Date.now()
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
			const entryRegex = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi
			while ((match = entryRegex.exec(xmlText)) !== null) {
				const block = match[1]
				const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(block)
				const linkMatch = /<link[^>]+href=["']([^"']+)["']/i.exec(block) || /<link[^>]*>([\s\S]*?)<\/link>/i.exec(block)
				const updatedMatch = /<updated[^>]*>([\s\S]*?)<\/updated>/i.exec(block) || /<published[^>]*>([\s\S]*?)<\/published>/i.exec(block) || /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block) || /<dc:date[^>]*>([\s\S]*?)<\/dc:date>/i.exec(block)
				const summaryMatch = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(block)
				const contentMatch = /<content[^>]*>([\s\S]*?)<\/content>/i.exec(block)
				const descMatch = /<description[^>]*>([\s\S]*?)<\/description>/i.exec(block)
				const sourceMatch = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)
				const title = titleMatch ? cleanHtmlText(titleMatch[1]) : ""
				const url = linkMatch ? stripCdata(linkMatch[1]) : ""
				const updatedStr = updatedMatch ? stripCdata(updatedMatch[1]) : ""
				const description = pickRicherFeedText(summaryMatch?.[1], contentMatch?.[1], descMatch?.[1])
				const newsSource = sourceMatch ? cleanHtmlText(sourceMatch[1]) : ""
				const publishedAt = updatedStr ? Date.parse(updatedStr) : Date.now()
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
		const words = (title || desc).split(/\s+/).filter(Boolean).length
		if (words < this.minWords) return true
		const combined = `${title} ${desc.slice(0, 400)}`
		if (/\b(?:grows|trims|lowers|raises|increases|decreases|boosts|sheds|cuts|reduces)\s+(?:stock\s+|its\s+|their\s+)?(?:position|stake|holdings)(?:\s+in)?\b/i.test(combined)) return true
		if (/\b(?:acquires|purchases|sells|buys)\s+\d+[\d,]*\s+shares\s+of\b/i.test(combined)) return true
		if (/\b(?:shares|stock)\s+(?:bought|sold|acquired|purchased)\s+by\b/i.test(combined)) return true
		if (/\b(?:options?\s+chain|quotes\s*&\s*news)\b/i.test(combined) || /\b\d{6}[CP]\d{6,8}\b/i.test(combined)) return true
		return false
	}

	async fetchPrimaryReleaseSnippet(articleUrl, userAgent) {
		return fetchArticleText(articleUrl, {
			userAgent: userAgent || this.userAgent,
			timeoutMs: this.fetchTimeoutMs || 10000,
			maxChars: 3000
		})
	}

	async fetchArticles(options = {}) {
		if (!Array.isArray(options.specs)) {
			throw new TypeError("RssSource.fetchArticles requires partitioned options.specs array")
		}
		if (options.specs.length === 0) return []
		const db = options.db || null
		const forceFetch = Boolean(options.forceFetch)
		const batch = this.createBatchContext()
		const articles = []
		const { dueSpecs, now, cutoff } = this.prepareDueSpecs(options.specs, options)
		if (dueSpecs.length === 0) return []
		const userAgent = this.userAgent
		const govUserAgent = this.govUserAgent
		const parseXml = this.parseXml.bind(this)
		const maxResponseBytes = 2 * 1024 * 1024
		const maxPerDomain = this.maxPerDomain || 2
		const domainQueues = new Map()
		const feedQueue = new Queue({
			concurrency: this.concurrency,
			autostart: false
		})
		for (const spec of dueSpecs) {
			const feedUrl = spec.url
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
					const isGovFeed = /\.gov\//i.test(feedUrl)
					const headers = isGovFeed
						? { "User-Agent": govUserAgent, "Accept": "application/atom+xml, application/xml, text/xml" }
						: { "User-Agent": userAgent }
					const effectiveWatermarkAt = spec.watermarkAt || 0
					const watermarkOpt = effectiveWatermarkAt > 0 ? effectiveWatermarkAt : undefined
					const feedCutoff = effectiveWatermarkAt > 0 ? Math.max(cutoff, effectiveWatermarkAt) : cutoff
					try {
						const { notModified, status, response: res } = await this.fetchWithConditionalCache(feedUrl, { headers, bypassCache: forceFetch })
						if (notModified) {
							if (db?.feeds) {
								db.feeds.recordFetchResult(feedUrl, {
									now,
									source_id: this.sourceId,
									status: 304,
									newItems: 0,
									watermark_at: watermarkOpt,
									cache_control: res?.headers?.get?.("cache-control") || null
								})
							}
							return
						}
						if (!res || !res.ok) {
							const httpStatus = res?.status || status || 0
							const statusText = res?.statusText || "Unknown"
							const errBody = res ? await res.text().catch(function() { return "" }) : ""
							const recordErrMsg = `HTTP ${httpStatus} (${statusText})`
							const fullErrMsg = `${recordErrMsg}${errBody ? ` - ${errBody.slice(0, 300)}` : ""}`
							console.error(`[RssSource] Error fetching RSS feed [${feedUrl}]: ${fullErrMsg}`)
							if (db?.feeds) db.feeds.recordFetchResult(feedUrl, { now, source_id: this.sourceId, status: httpStatus, watermark_at: watermarkOpt, error: recordErrMsg })
							return
						}
						const body = Buffer.from(await res.arrayBuffer())
						if (this.isUnchangedBody(feedUrl, body, { cutoff: feedCutoff, force: forceFetch })) {
							if (db?.feeds) {
								const cachedEntry = this.httpCache.get(feedUrl)
								db.feeds.recordFetchResult(feedUrl, {
									now,
									source_id: this.sourceId,
									status: res.status,
									newItems: 0,
									watermark_at: watermarkOpt,
									etag: cachedEntry?.etag || res.headers?.get?.("etag") || null,
									last_modified: cachedEntry?.lastModified || res.headers?.get?.("last-modified") || null,
									cache_control: res.headers?.get?.("cache-control") || null
								})
							}
							return
						}
						const rawText = body.toString("utf8")
						const xmlText = rawText.length > maxResponseBytes ? rawText.slice(0, maxResponseBytes) : rawText
						const parsed = parseXml(xmlText)
						if (!Array.isArray(parsed) || parsed.length === 0) {
							console.warn(`[RssSource] RSS feed [${feedUrl}] returned 0 parseable items (response size: ${xmlText ? xmlText.length : 0} bytes).`)
						}
						let newItemCount = 0
						const templates = Array.from(spec.templates)
						const primaryTemplate = spec.primaryTemplate || feedUrl
						for (const item of parsed) {
							if (item.publishedAt < feedCutoff) continue
							if (this.isLowContent(item)) continue
							const normalizedUrl = this.normalizeUrl(item.url, feedUrl)
							const domainDescs = extractDomainDescriptors(feedUrl)
							const originSources = Array.from(new Set([
								feedUrl.toLowerCase(),
								...domainDescs,
								...templates
							]))
							const isGoogleNews = isGoogleNewsUrl(feedUrl)
							let sourceName = "RSS News"
							if (isGoogleNews) {
								sourceName = item.source ? `Google News RSS (${item.source})` : "Google News RSS"
							} else if (item.source) {
								sourceName = `RSS (${item.source})`
							} else if (item.feedTitle) {
								sourceName = `RSS (${item.feedTitle})`
							} else {
								const desc = this.formatFeedDescriptor(feedUrl) || (domainDescs.length > 0 ? domainDescs[0] : "News")
								sourceName = `RSS (${desc})`
							}
							const art = {
								id: this.hashId(normalizedUrl || item.title),
								url: normalizedUrl || item.url,
								title: item.title,
								content: item.description || item.title,
								source: sourceName,
								published_at: item.publishedAt,
								sources: originSources,
								source_instance: feedUrl,
								source_template: primaryTemplate,
								raw: item
							}
							if (this.isDuplicate(art, db, batch)) continue
							if (spec.isPlatform && !isGoogleNews && normalizedUrl) {
								const descTrim = (item.description || "").trim()
								const titleTrim = (item.title || "").trim()
								const isOfficialHost = isGovFeed || hostKey.endsWith(".eu") || hostKey.endsWith(".int")
								if (!descTrim || descTrim === titleTrim || (isOfficialHost && descTrim.length < 240)) {
									const snippet = await this.fetchPrimaryReleaseSnippet(normalizedUrl, isGovFeed ? govUserAgent : userAgent)
									if (snippet && snippet !== descTrim) {
										art.content = (!descTrim || descTrim === titleTrim) ? snippet : `${descTrim}\n\n${snippet}`
									}
								}
							}
							newItemCount++
							articles.push(art)
						}
						if (db?.feeds) {
							const cachedEntry = this.httpCache.get(feedUrl)
							db.feeds.recordFetchResult(feedUrl, {
								now,
								source_id: this.sourceId,
								status: 200,
								newItems: newItemCount,
								watermark_at: watermarkOpt,
								etag: cachedEntry?.etag || res.headers?.get?.("etag") || null,
								last_modified: cachedEntry?.lastModified || res.headers?.get?.("last-modified") || null,
								cache_control: res.headers?.get?.("cache-control") || null
							})
						}
					} catch (err) {
						console.error(`[RssSource] Exception fetching RSS feed [${feedUrl}]:`, err.stack || err.message)
						if (db?.feeds) db.feeds.recordFetchResult(feedUrl, { now, source_id: this.sourceId, status: 0, watermark_at: watermarkOpt, error: err.message })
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