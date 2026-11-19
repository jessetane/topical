import { createHash } from "node:crypto"
import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { resolveTopicSources, resolveTopicSourceEntries, extractDomainDescriptors, interpolateTopicTemplate } from "../resolver.js"
import { resolveMaxIntervalMs } from "../db/feeds.js"
import Queue from "queue"

const secConfig = loadSourceConfig("sec")

function decodeHtmlEntities(raw) {
	if (!raw || typeof raw !== "string") return ""
	return raw
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, "\"")
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&nbsp;/gi, " ")
		.replace(/&#x([0-9a-f]+);/gi, function(_, hex) {
			const code = parseInt(hex, 16)
			return (code > 0 && code <= 0x10ffff) ? String.fromCodePoint(code) : " "
		})
		.replace(/&#(\d+);/g, function(_, dec) {
			const code = parseInt(dec, 10)
			return (code > 0 && code <= 0x10ffff) ? String.fromCodePoint(code) : " "
		})
}

export function cleanHtmlText(raw) {
	if (!raw || typeof raw !== "string") return ""
	let text = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
	text = decodeHtmlEntities(text)
	text = text.replace(/https?:\/\/[^\s"'>]+/g, " ")
	text = text.replace(/<[^>]+>/g, " ")
	return text.replace(/\s+/g, " ").trim()
}

export function extractSecDocumentText(rawHtml, skipToItem = false, maxChars = 2000) {
	if (!rawHtml || typeof rawHtml !== "string") return ""
	const stripped = rawHtml
		.replace(/<ix:header[\s\S]*?<\/ix:header>/gi, " ")
		.replace(/<head[\s\S]*?<\/head>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<[^>]+>/g, " ")
	const text = decodeHtmlEntities(stripped).replace(/\s+/g, " ").trim()
	if (!text) return ""
	if (skipToItem) {
		const itemIdx = text.search(/\bItem\s+[1-9]\.\d{2}\b/i)
		if (itemIdx >= 0 && itemIdx < 12000) {
			return text.slice(itemIdx, itemIdx + maxChars).trim()
		}
	}
	return text.slice(0, maxChars).trim()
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

	normalizeUrl(raw, baseUrl = null) {
		if (!raw) return null
		try {
			const trimmed = raw.trim()
			const u = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed)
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
		const itemRegex = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi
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
			const entryRegex = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi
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
		if (/\b(?:grows|trims|lowers|raises|increases|decreases|boosts|sheds|cuts|reduces)\s+(?:stock\s+|its\s+|their\s+)?(?:position|stake|holdings)(?:\s+in)?\b/i.test(combined)) return true
		if (/\b(?:acquires|purchases|sells|buys)\s+\d+[\d,]*\s+shares\s+of\b/i.test(combined)) return true
		if (/\b(?:shares|stock)\s+(?:bought|sold|acquired|purchased)\s+by\b/i.test(combined)) return true
		if (/\b(?:options?\s+chain|quotes\s*&\s*news)\b/i.test(combined) || /\b\d{6}[CP]\d{6,8}\b/i.test(combined)) return true
		return false
	}

	async fetchSecFilingSnippet(indexUrl, secUserAgent) {
		if (!indexUrl) return ""
		const headers = { "User-Agent": secUserAgent, "Accept": "text/html,application/xhtml+xml,text/plain" }
		try {
			const idxRes = await fetch(indexUrl, { headers, signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000) })
			if (!idxRes || !idxRes.ok) return ""
			const idxHtml = await idxRes.text()
			if (!idxHtml || !/<table/i.test(idxHtml)) return ""
			let primaryDocUrl = null
			let exhibitDocUrl = null
			const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi
			let rowMatch
			while ((rowMatch = rowRegex.exec(idxHtml)) !== null) {
				const rowHtml = rowMatch[1]
				const cells = []
				const cellRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi
				let cellMatch
				while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
					cells.push(cleanHtmlText(cellMatch[1]))
				}
				if (cells.length < 4) continue
				const hrefMatch = /<a[^>]+href=["']([^"']+)["']/i.exec(rowHtml)
				if (!hrefMatch) continue
				const cleanHref = hrefMatch[1].replace(/^\/ix\?doc=/i, "").trim()
				if (!/\.(?:htm|html|txt)$/i.test(cleanHref)) continue
				const docType = (cells[3] || cells[1] || "").trim().toUpperCase()
				const sizeBytes = cells[4] ? parseInt(cells[4].replace(/[^0-9]/g, ""), 10) : 0
				if (sizeBytes > 1500000) continue
				let fullUrl
				try {
					fullUrl = new URL(cleanHref, indexUrl).toString()
				} catch {
					continue
				}
				if (!primaryDocUrl && /^(?:8-K|6-K|SC 13D)/i.test(docType)) {
					primaryDocUrl = fullUrl
				} else if (!exhibitDocUrl && /^EX-99\.1\b/i.test(docType) && sizeBytes <= 1000000) {
					exhibitDocUrl = fullUrl
				}
			}
			const snippets = []
			if (primaryDocUrl) {
				const docRes = await fetch(primaryDocUrl, { headers, signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000) })
				if (docRes && docRes.ok) {
					const docHtml = await docRes.text()
					const primaryText = extractSecDocumentText(docHtml, true, 2000)
					if (primaryText) snippets.push(primaryText)
				}
			}
			const needExhibit = exhibitDocUrl && (snippets.length === 0 || snippets[0].length < 900 || /exhibit\s+99\.1/i.test(snippets[0]))
			if (needExhibit) {
				const exRes = await fetch(exhibitDocUrl, { headers, signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000) })
				if (exRes && exRes.ok) {
					const exHtml = await exRes.text()
					const exText = extractSecDocumentText(exHtml, false, 1500)
					if (exText) snippets.push(`Exhibit 99.1: ${exText}`)
				}
			}
			return snippets.join("\n\n")
		} catch (err) {
			console.warn(`[RssSource] SEC filing body fetch skipped for [${indexUrl}]: ${err.message}`)
			return ""
		}
	}

	extractPrimaryReleaseText(rawHtml, maxChars = 3500, isFomcMinutes = false) {
		if (!rawHtml || typeof rawHtml !== "string") return ""
		const containerMatch = /<div[^>]+id=["']article["'][^>]*>([\s\S]*?)(?:<div[^>]+class=["'][^"']*lastUpdate|<\/main>|<footer)/i.exec(rawHtml) ||
			/<div[^>]+class=["'][^"']*normalnews[^"']*["'][^>]*>([\s\S]*?)(?:<table|<\/div>)/i.exec(rawHtml) ||
			/<article[^>]*>([\s\S]*?)<\/article>/i.exec(rawHtml) ||
			/<main[^>]*>([\s\S]*?)<\/main>/i.exec(rawHtml)
		const scoped = (containerMatch ? containerMatch[1] : rawHtml)
			.replace(/<head[\s\S]*?<\/head>/gi, " ")
			.replace(/<style[\s\S]*?<\/style>/gi, " ")
			.replace(/<script[\s\S]*?<\/script>/gi, " ")
			.replace(/<nav[\s\S]*?<\/nav>/gi, " ")
			.replace(/<header[\s\S]*?<\/header>/gi, " ")
			.replace(/<footer[\s\S]*?<\/footer>/gi, " ")
			.replace(/<!--[\s\S]*?-->/g, " ")
			.replace(/<[^>]+>/g, " ")
		const text = decodeHtmlEntities(scoped).replace(/\s+/g, " ").trim()
		if (!text) return ""
		if (isFomcMinutes) {
			const policyIdx = text.search(/(?:Policymakers(?:'|\u2019)?\s+Discussion\s+of\s+Current\s+Conditions|Participants(?:'|\u2019)?\s+Views\s+on\s+Current\s+Conditions|Committee\s+Policy\s+Action)/i)
			if (policyIdx >= 0) {
				const tail = text.slice(policyIdx).trim()
				if (tail.length <= maxChars) return tail
				const actionIdx = tail.search(/Committee\s+Policy\s+Actions?/i)
				if (actionIdx > 0 && actionIdx > maxChars - 1800) {
					const tailBudget = 1900
					const leadBudget = Math.max(1000, maxChars - tailBudget - 4)
					return `${tail.slice(0, leadBudget).trim()}\n\n${tail.slice(Math.max(leadBudget, actionIdx - 1100), actionIdx + 800).trim()}`.slice(0, maxChars).trim()
				}
				return tail.slice(0, maxChars).trim()
			}
		}
		return text.slice(0, maxChars).trim()
	}

	async fetchPrimaryReleaseSnippet(articleUrl, userAgent) {
		if (!articleUrl) return ""
		const headers = { "User-Agent": userAgent, "Accept": "text/html,application/xhtml+xml,text/plain" }
		try {
			const res = await fetch(articleUrl, { headers, signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000) })
			if (!res || !res.ok) return ""
			const html = await res.text()
			if (!html) return ""
			const isFed = /federalreserve\.gov/i.test(articleUrl)
			if (isFed) {
				const minutesHrefMatch = /href=["']([^"']*\/monetarypolicy\/fomcminutes\d{8}\.htm)["']/i.exec(html)
				if (minutesHrefMatch) {
					const minutesUrl = this.normalizeUrl(minutesHrefMatch[1], articleUrl)
					if (minutesUrl && new URL(minutesUrl).origin === new URL(articleUrl).origin) {
						const minRes = await fetch(minutesUrl, { headers, signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000) })
						if (minRes && minRes.ok) {
							const minHtml = await minRes.text()
							const minText = this.extractPrimaryReleaseText(minHtml, 3500, true)
							if (minText) return minText
						}
					}
				}
			}
			return this.extractPrimaryReleaseText(html, 3000, /fomcminutes/i.test(articleUrl))
		} catch (err) {
			console.warn(`[RssSource] Primary release body fetch skipped for [${articleUrl}]: ${err.message}`)
			return ""
		}
	}

	async fetchArticles(options = {}) {
		const leafTopics = options.leafTopics || []
		if (!Array.isArray(leafTopics) || leafTopics.length === 0) return []
		const topicsToSearch = leafTopics
		const db = options.db || null
		const now = Date.now()
		const effectiveMaxAge = options.maxAgeMs || (options.respectSchedule ? this.maxAgeMs : (options.lookbackMs || this.maxAgeMs))
		const cutoff = now - effectiveMaxAge
		const batch = this.createBatchContext()
		const articles = []
		const uniqueFeeds = new Set()
		const primaryFeeds = new Set()
		const feedSyncSpecs = new Map()
		const feedToOriginTemplates = new Map()
		for (const topic of topicsToSearch) {
			const entries = resolveTopicSourceEntries(topic, db)
			for (const entry of entries) {
				const src = entry?.url
				if (typeof src !== "string") continue
				let rawUrl = src.trim()
				if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
					console.warn(`[RssSource] Unrecognized pull source or non-HTTP URL "${src}" for topic "${topic.id || topic}". Skipping.`)
					continue
				}
				const entryMaxMs = resolveMaxIntervalMs(entry)
				const isTrustedPrimary = Boolean(entry.primary && entry.trustedPrimary)
				const expanded = interpolateTopicTemplate(rawUrl, topic)
				if (expanded.length === 0) {
					console.warn(`[RssSource] Template interpolation produced no URLs for template "${rawUrl}" on topic "${topic.id || topic}".`)
				}
				for (const u of expanded) {
					if (!u) continue
					uniqueFeeds.add(u)
					if (isTrustedPrimary) primaryFeeds.add(u)
					const prevSpec = feedSyncSpecs.get(u)
					if (!prevSpec) {
						feedSyncSpecs.set(u, { url: u, maxIntervalMs: entryMaxMs })
					} else if (entryMaxMs < prevSpec.maxIntervalMs) {
						prevSpec.maxIntervalMs = entryMaxMs
					}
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
		if (db?.feeds && typeof db.feeds.syncUrls === "function" && allFeedUrls.length > 0) {
			db.feeds.syncUrls(Array.from(feedSyncSpecs.values()))
		}
		if (respectSchedule && !forceFetch && db?.feeds && typeof db.feeds.pruneOrphans === "function") {
			db.feeds.pruneOrphans(allFeedUrls, ["RSS", "SEC"])
		}
		const feedsToFetch = []
		const feedRowMap = new Map()
		for (const u of allFeedUrls) {
			const row = (db?.feeds && typeof db.feeds.get === "function") ? db.feeds.get(u) : null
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
					const isGovFeed = /\.gov\//i.test(feedUrl)
					const sourceTag = isSec ? "SEC" : "RSS"
					const headers = (isSec || isGovFeed)
						? { "User-Agent": secUserAgent, "Accept": "application/atom+xml, application/xml, text/xml" }
						: { "User-Agent": userAgent }
					try {
						const { notModified, status, response: res } = await this.fetchWithConditionalCache(feedUrl, { headers })
						if (notModified) {
							if (db?.feeds) db.feeds.recordFetchResult(feedUrl, { now, source_id: sourceTag, status: 304, newItems: 0 })
							return
						}
						if (!res || !res.ok) {
							const httpStatus = res?.status || status || 0
							const statusText = res?.statusText || "Unknown"
							const errBody = res ? await res.text().catch(function() { return "" }) : ""
							const recordErrMsg = `HTTP ${httpStatus} (${statusText})`
							const fullErrMsg = `${recordErrMsg}${errBody ? ` - ${errBody.slice(0, 300)}` : ""}`
							console.error(`[RssSource] Error fetching ${sourceTag} feed [${feedUrl}]: ${fullErrMsg}`)
							if (db?.feeds) db.feeds.recordFetchResult(feedUrl, { now, source_id: sourceTag, status: httpStatus, error: recordErrMsg })
							return
						}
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
							const normalizedUrl = this.normalizeUrl(item.url, feedUrl)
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
							if (this.isDuplicate(art, db, batch)) continue
							if (isSec && normalizedUrl && /-index\.htm(?:l)?$/i.test(normalizedUrl) && /\b(?:8-K|6-K|SC 13D)\b/i.test(item.title)) {
								const snippet = await this.fetchSecFilingSnippet(normalizedUrl, secUserAgent)
								if (snippet) {
									art.content = `${art.content}\n\n${snippet}`
								}
							} else if (!isSec && primaryFeeds.has(feedUrl) && normalizedUrl) {
								const descTrim = (item.description || "").trim()
								const titleTrim = (item.title || "").trim()
								if (!descTrim || descTrim === titleTrim || descTrim.length < 280) {
									const snippet = await this.fetchPrimaryReleaseSnippet(normalizedUrl, isGovFeed ? secUserAgent : userAgent)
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
								source_id: sourceTag,
								status: 200,
								newItems: newItemCount,
								etag: cachedEntry?.etag || res.headers?.get?.("etag") || null,
								last_modified: cachedEntry?.lastModified || res.headers?.get?.("last-modified") || null
							})
						}
					} catch (err) {
						console.error(`[RssSource] Exception fetching ${sourceTag} feed [${feedUrl}]:`, err.stack || err.message)
						if (db?.feeds) db.feeds.recordFetchResult(feedUrl, { now, source_id: sourceTag, status: 0, error: err.message })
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