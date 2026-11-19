import { createHash } from "node:crypto"
import { BaseSource } from "./base.js"
import { isSecSubmissionsSourceUrl } from "./sec.js"
import { resolveTopicSources, resolveTopicSourceEntries, extractDomainDescriptors, interpolateTopicTemplate } from "../resolver.js"
import { resolveMaxIntervalMs, DEFAULT_MAX_INTERVAL_MS } from "../db/feeds.js"
import Queue from "queue"

export function decodeHtmlEntities(raw) {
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

export function stripCdata(raw) {
	if (!raw || typeof raw !== "string") return ""
	return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1").trim()
}

export function cleanHtmlText(raw) {
	if (!raw || typeof raw !== "string") return ""
	let text = stripCdata(raw)
	text = decodeHtmlEntities(text)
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
		if (isSecSubmissionsSourceUrl(rawUrl)) continue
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
		const currentAppName = process.env.APP_NAME || "Topical"
		this.govUserAgent = process.env.SEC_USER_AGENT || `${currentAppName}/1.0 (admin@example.com)`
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
			const pubDateMatch = /<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block) || /<dc:date[^>]*>([\s\S]*?)<\/dc:date>/i.exec(block)
			const descMatch = /<description[^>]*>([\s\S]*?)<\/description>/i.exec(block)
			const sourceMatch = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)
			const title = titleMatch ? cleanHtmlText(titleMatch[1]) : ""
			const url = linkMatch ? stripCdata(linkMatch[1]) : ""
			const pubDateStr = pubDateMatch ? stripCdata(pubDateMatch[1]) : ""
			const description = descMatch ? cleanHtmlText(descMatch[1]) : ""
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
				const descMatch = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(block) || /<content[^>]*>([\s\S]*?)<\/content>/i.exec(block) || /<description[^>]*>([\s\S]*?)<\/description>/i.exec(block)
				const sourceMatch = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)
				const title = titleMatch ? cleanHtmlText(titleMatch[1]) : ""
				const url = linkMatch ? stripCdata(linkMatch[1]) : ""
				const updatedStr = updatedMatch ? stripCdata(updatedMatch[1]) : ""
				const description = descMatch ? cleanHtmlText(descMatch[1]) : ""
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
		const combined = `${title} ${desc}`
		if (/\b(?:grows|trims|lowers|raises|increases|decreases|boosts|sheds|cuts|reduces)\s+(?:stock\s+|its\s+|their\s+)?(?:position|stake|holdings)(?:\s+in)?\b/i.test(combined)) return true
		if (/\b(?:acquires|purchases|sells|buys)\s+\d+[\d,]*\s+shares\s+of\b/i.test(combined)) return true
		if (/\b(?:shares|stock)\s+(?:bought|sold|acquired|purchased)\s+by\b/i.test(combined)) return true
		if (/\b(?:options?\s+chain|quotes\s*&\s*news)\b/i.test(combined) || /\b\d{6}[CP]\d{6,8}\b/i.test(combined)) return true
		return false
	}

	extractPrimaryReleaseText(rawHtml, maxChars = 3500, isFomcMinutes = false) {
		if (!rawHtml || typeof rawHtml !== "string") return ""
		const containerMatch = /<div[^>]+id=["']article["'][^>]*>([\s\S]*?)(?:<div[^>]+class=["'][^"']*lastUpdate|<\/main>|<footer)/i.exec(rawHtml) ||
			/<div[^>]+class=["'][^"']*normalnews[^"']*["'][^>]*>([\s\S]*?)(?:<table|<\/div>)/i.exec(rawHtml) ||
			/<div[^>]+class=["'][^"']*main_col[^"']*["'][^>]*>([\s\S]*?)(?:<div[^>]+class=["'][^"']*footer|<footer|<\/body>)/i.exec(rawHtml) ||
			/<article[^>]*>([\s\S]*?)<\/article>/i.exec(rawHtml) ||
			/<main[^>]*>([\s\S]*?)<\/main>/i.exec(rawHtml)
		if (!containerMatch) return ""
		const scoped = containerMatch[1]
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
		try {
			const parsedUrl = new URL(articleUrl)
			const pathLower = parsedUrl.pathname.toLowerCase()
			if (pathLower.endsWith(".pdf") || pathLower.endsWith(".zip") || pathLower.endsWith(".xlsx") || pathLower.endsWith(".xls") || pathLower.endsWith(".csv")) {
				return ""
			}
		} catch {
			return ""
		}
		const headers = { "User-Agent": userAgent, "Accept": "text/html,application/xhtml+xml,text/plain" }
		try {
			const res = await fetch(articleUrl, { headers, signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000) })
			if (!res || !res.ok) return ""
			const contentType = (res.headers?.get?.("content-type") || "").toLowerCase()
			if (contentType.includes("application/pdf") || contentType.includes("application/octet-stream")) {
				if (res.body) await res.arrayBuffer().catch(function() {})
				return ""
			}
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
		const platformFeeds = new Set()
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
				if (isSecSubmissionsSourceUrl(rawUrl)) continue
				const entryMaxMs = resolveMaxIntervalMs(entry)
				const isPlatformFeed = Boolean(entry.isPlatform)
				const expanded = interpolateTopicTemplate(rawUrl, topic)
				if (expanded.length === 0) {
					console.warn(`[RssSource] Template interpolation produced no URLs for template "${rawUrl}" on topic "${topic.id || topic}".`)
				}
				for (const u of expanded) {
					if (!u) continue
					uniqueFeeds.add(u)
					if (isPlatformFeed) platformFeeds.add(u)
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
		const govUserAgent = this.govUserAgent
		const parseXml = this.parseXml.bind(this)
		const forceFetch = Boolean(options.forceFetch)
		const respectSchedule = Boolean(options.respectSchedule)
		const allFeedUrls = Array.from(uniqueFeeds)
		if (db?.feeds && typeof db.feeds.syncUrls === "function" && allFeedUrls.length > 0) {
			db.feeds.syncUrls(Array.from(feedSyncSpecs.values()), "RSS")
		}
		if (respectSchedule && !forceFetch && db?.feeds && typeof db.feeds.pruneOrphans === "function") {
			db.feeds.pruneOrphans(allFeedUrls, ["RSS"])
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
					const isGovFeed = /\.gov\//i.test(feedUrl)
					const headers = isGovFeed
						? { "User-Agent": govUserAgent, "Accept": "application/atom+xml, application/xml, text/xml" }
						: { "User-Agent": userAgent }
					const feedRow = feedRowMap.get(feedUrl)
					const feedMaxIntervalMs = Number(feedRow?.max_interval_ms || feedSyncSpecs.get(feedUrl)?.maxIntervalMs || DEFAULT_MAX_INTERVAL_MS)
					const isLiveScheduledPoll = Boolean(respectSchedule && !forceFetch && !options.maxAgeMs && db?.feeds)
					const effectiveWatermarkAt = isLiveScheduledPoll
						? (Number(feedRow?.watermark_at) || ((!feedRow || !feedRow.last_fetched_at) ? (now - Math.min(effectiveMaxAge, 2 * feedMaxIntervalMs)) : 0))
						: 0
					const watermarkOpt = effectiveWatermarkAt > 0 ? effectiveWatermarkAt : undefined
					try {
						const { notModified, status, response: res } = await this.fetchWithConditionalCache(feedUrl, { headers, bypassCache: forceFetch })
						if (notModified) {
							if (db?.feeds) {
								db.feeds.recordFetchResult(feedUrl, {
									now,
									source_id: "RSS",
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
							if (db?.feeds) db.feeds.recordFetchResult(feedUrl, { now, source_id: "RSS", status: httpStatus, watermark_at: watermarkOpt, error: recordErrMsg })
							return
						}
						const rawText = await res.text()
						const xmlText = (rawText && rawText.length > maxResponseBytes) ? rawText.slice(0, maxResponseBytes) : rawText
						const parsed = parseXml(xmlText)
						if (!Array.isArray(parsed) || parsed.length === 0) {
							console.warn(`[RssSource] RSS feed [${feedUrl}] returned 0 parseable items (response size: ${xmlText ? xmlText.length : 0} bytes).`)
						}
						let newItemCount = 0
						const feedCutoff = effectiveWatermarkAt > 0 ? Math.max(cutoff, effectiveWatermarkAt) : cutoff
						for (const item of parsed) {
							if (item.publishedAt < feedCutoff) continue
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
							if (platformFeeds.has(feedUrl) && !isGoogleNews && normalizedUrl) {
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
								source_id: "RSS",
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
						if (db?.feeds) db.feeds.recordFetchResult(feedUrl, { now, source_id: "RSS", status: 0, watermark_at: watermarkOpt, error: err.message })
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