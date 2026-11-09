import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { resolveTopicSources } from "../resolver.js"
import Queue from "queue"

const stocktwitsConfig = loadSourceConfig("stocktwits")

const SOCIAL_NOISE_DOMAINS = [
	"facebook.com",
	"fb.watch",
	"instagram.com",
	"tiktok.com",
	"giphy.com",
	"tenor.com",
	"imgur.com",
	"discord.gg",
	"discord.com",
	"t.me"
]

function isSocialNoiseLink(link) {
	if (!link || typeof link !== "object") return false
	const rawUrl = String(link.url || link.expanded_url || link.full_url || "").toLowerCase()
	const siteUrl = String(link.source?.website || "").toLowerCase()
	for (const d of SOCIAL_NOISE_DOMAINS) {
		if (rawUrl.includes(d) || siteUrl.includes(d)) return true
	}
	return false
}

const BOILERPLATE_TITLES = [
	"live news blog",
	"open outcrier",
	"javascript is disabled",
	"just a moment",
	"access denied",
	"attention required",
	"page not found",
	"subscribe to read",
	"sign in to continue"
]

function decodeHtmlEntities(str) {
	if (!str || typeof str !== "string") return ""
	return str
		.replace(/&amp;/gi, "&")
		.replace(/&quot;/gi, "\"")
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
}

function cleanMessageText(text) {
	if (!text || typeof text !== "string") return ""
	return decodeHtmlEntities(text)
		.replace(/https?:\/\/\S+/gi, " ")
		.replace(/^(\s*\$[A-Za-z0-9._-]+\s*)+/g, "")
		.replace(/(\s*\$[A-Za-z0-9._-]+\s*)+$/g, "")
		.replace(/\s+/g, " ")
		.trim()
}

function countMeaningfulWords(text) {
	if (!text) return 0
	const tokens = text
		.replace(/\$[A-Za-z0-9._-]+/g, " ")
		.replace(/[^A-Za-z0-9]+/g, " ")
		.trim()
		.split(/\s+/)
		.filter(function(w) { return w.length >= 2 })
	return tokens.length
}

function isUsableLinkTitle(rawTitle) {
	if (!rawTitle || typeof rawTitle !== "string") return false
	const decoded = decodeHtmlEntities(rawTitle).replace(/\s+/g, " ").trim()
	if (!decoded || /^https?:\/\/\S+$/i.test(decoded)) return false
	const lower = decoded.toLowerCase()
	for (const pattern of BOILERPLATE_TITLES) {
		if (lower.includes(pattern)) return false
	}
	return countMeaningfulWords(decoded) >= 4
}

function deriveBodyHeadline(rawBody) {
	const cleaned = cleanMessageText(rawBody)
	if (!cleaned || countMeaningfulWords(cleaned) === 0) return ""
	const lower = cleaned.toLowerCase()
	for (const pattern of BOILERPLATE_TITLES) {
		if (lower.includes(pattern)) return ""
	}
	const sentenceMatch = cleaned.match(/^(.+?[.!?])(?:\s|$)/)
	const candidate = (sentenceMatch && sentenceMatch[1].length <= 120) ? sentenceMatch[1].trim() : cleaned.slice(0, 120).trim()
	return countMeaningfulWords(candidate) > 0 ? candidate : ""
}

function formatStockTwitsAuthor(user) {
	if (!user || typeof user !== "object" || !user.username) return null
	const details = []
	if (typeof user.followers === "number" && user.followers > 0) {
		details.push(`${user.followers} followers`)
	}
	if (user.official) {
		details.push("official")
	}
	return details.length > 0 ? `@${user.username} (${details.join(", ")})` : `@${user.username}`
}

export class StockTwitsSource extends BaseSource {
	constructor(userAgent = null) {
		super("StockTwits")
		const currentAppName = process.env.APP_NAME || "App"
		this.userAgent = userAgent || `${currentAppName}Bot/1.0`
		this.history = new Map() // symbol -> array of timestamp counts
		this.windowMs = 24 * 60 * 60 * 1000 // 24hr rolling baseline
		this.lastMessageIds = new Map() // symbol -> max message id
		this.concurrency = stocktwitsConfig.concurrency || 6
	}

	recordVolumeAndCheckSpike(symbol, currentVolume) {
		const now = Date.now()
		if (!this.history.has(symbol)) {
			this.history.set(symbol, [])
		}
		const records = this.history.get(symbol)
		records.push({ time: now, count: currentVolume })
		const cutoff = now - this.windowMs
		while (records.length > 0 && records[0].time < cutoff) {
			records.shift()
		}
		if (records.length < 3) return { isSpike: false, ratio: 1.0 }
		const counts = records.map(function(r) { return r.count }).sort(function(a, b) { return a - b })
		const mid = Math.floor(counts.length / 2)
		const median = counts.length % 2 !== 0 ? counts[mid] : (counts[mid - 1] + counts[mid]) / 2
		if (median === 0) return { isSpike: false, ratio: 1.0 }
		const ratio = currentVolume / median
		return { isSpike: ratio >= 3.0, ratio: ratio }
	}

	async fetchArticles(options = {}) {
		const leafTopics = options.leafTopics || []
		if (!Array.isArray(leafTopics) || leafTopics.length === 0) return []
		const db = options.db || null
		const targetSymbols = []
		for (const topic of leafTopics) {
			const sources = resolveTopicSources(topic, db)
			if (!sources.some(function(s) { return typeof s === "string" && (s === "stocktwits" || s.startsWith("stocktwits:") || s.includes("stocktwits.com")) })) {
				continue
			}
			const tickers = Array.isArray(topic?.meta?.tickers) ? topic.meta.tickers : []
			for (const t of tickers) {
				const upper = t.toUpperCase()
				if (!targetSymbols.includes(upper)) targetSymbols.push(upper)
			}
		}
		if (targetSymbols.length === 0) return []
		const symbols = targetSymbols
		const isBackfill = options.isBackfill === true || (options.lookbackMs && options.lookbackMs > 3600000)
		const lookbackMs = options.lookbackMs || options.windowMs || 0
		const cutoff = lookbackMs > 0 ? (Date.now() - lookbackMs) : 0
		const articles = []
		const batch = this.createBatchContext()
		const queue = new Queue({
			concurrency: this.concurrency,
			autostart: false
		})
		for (const symbol of symbols) {
			queue.push(async function() {
				let lastId = this.lastMessageIds.get(symbol)
				if (!lastId && db?.kv && !isBackfill) {
					lastId = db.kv.get(`stocktwits_lastId_${symbol}`, null)
					if (lastId) this.lastMessageIds.set(symbol, lastId)
				}
				const sinceParam = (lastId && !isBackfill) ? `?since=${encodeURIComponent(lastId)}` : ""
				let maxCursor = null
				const maxPages = isBackfill ? 8 : 1
				for (let page = 0; page < maxPages; page++) {
					const pageParam = maxCursor ? `?max=${encodeURIComponent(maxCursor)}` : sinceParam
					const baseUrl = `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol.toUpperCase())}.json`
					const url = `${baseUrl}${pageParam}`
					try {
						const { notModified, status, response: res } = await this.fetchWithConditionalCache(url, {
							headers: { "User-Agent": this.userAgent }
						})
						if (notModified) {
							if (db?.feeds) db.feeds.recordFetchResult(baseUrl, { source_id: "StockTwits", status: 304, newItems: 0 })
							break
						}
						if (!res || !res.ok) {
							const httpStatus = res?.status || status || 0
							const statusText = res?.statusText || "Unknown"
							const errMsg = `HTTP ${httpStatus} (${statusText})`
							console.error(`[StockTwitsSource] ${errMsg} fetching ${symbol}`)
							if (db?.feeds) db.feeds.recordFetchResult(baseUrl, { source_id: "StockTwits", status: httpStatus, error: errMsg })
							break
						}
						const data = await res.json()
						const messages = data.messages || []
						if (messages.length === 0) break
						const volume = messages.length
						let maxId = lastId || 0
						let minId = null
						let oldestPub = Date.now()
						for (const msg of messages) {
							if (msg.id && typeof msg.id === "number") {
								if (msg.id > maxId) maxId = msg.id
								if (minId === null || msg.id < minId) minId = msg.id
							}
							const msgDate = new Date(msg.created_at).getTime()
							if (msgDate < oldestPub) oldestPub = msgDate
						}
						if (maxId > (lastId || 0) && !isBackfill) {
							this.lastMessageIds.set(symbol, maxId)
							if (db?.kv) db.kv.set(`stocktwits_lastId_${symbol}`, maxId)
						}
						const spikeInfo = this.recordVolumeAndCheckSpike(symbol, volume)
						let foundLink = false
						let newItemCount = 0
						for (const msg of messages) {
							const pubTime = new Date(msg.created_at).getTime()
							if (isBackfill && cutoff > 0 && pubTime < cutoff) continue
							if (msg.links && msg.links.length > 0) {
								const cleanedBody = cleanMessageText(msg.body)
								const author = formatStockTwitsAuthor(msg.user)
								for (let idx = 0; idx < msg.links.length; idx++) {
									const link = msg.links[idx]
									if (isSocialNoiseLink(link)) continue
									const cleanLinkTitle = isUsableLinkTitle(link.title) ? decodeHtmlEntities(link.title).replace(/\s+/g, " ").trim() : ""
									const headline = cleanLinkTitle || deriveBodyHeadline(msg.body)
									if (!headline) continue
									foundLink = true
									const cleanDesc = link.description ? decodeHtmlEntities(link.description).trim() : ""
									const contentParts = [cleanedBody]
									if (cleanLinkTitle && !cleanedBody.includes(cleanLinkTitle)) contentParts.push(cleanLinkTitle)
									if (cleanDesc && !cleanedBody.includes(cleanDesc) && cleanDesc !== cleanLinkTitle) contentParts.push(cleanDesc)
									const linkSourceName = (link.source && typeof link.source.name === "string" && link.source.name.trim()) ? link.source.name.trim() : ""
									const sourceLabel = linkSourceName ? `StockTwits (via ${linkSourceName})` : "StockTwits"
									const art = {
										id: msg.links.length > 1 ? `stocktwits_${msg.id}_${idx}` : `stocktwits_${msg.id}`,
										url: link.url || link.expanded_url,
										title: `[StockTwits: ${symbol}] ${headline}`,
										content: contentParts.filter(Boolean).join("\n"),
										source: sourceLabel,
										author: author,
										published_at: pubTime,
										is_chatter_spike: spikeInfo.isSpike,
										chatter_ratio: spikeInfo.ratio,
										sources: ["stocktwits", `stocktwits:${symbol.toLowerCase()}`],
										source_instance: baseUrl,
										source_template: "https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json",
										raw: author ? { ...msg, author: author } : msg
									}
									if (this.isDuplicate(art, db, batch)) continue
									newItemCount++
									articles.push(art)
								}
							}
						}
						if (spikeInfo.isSpike && !foundLink && !isBackfill) {
							const timeBucket = Math.floor(Date.now() / (15 * 60 * 1000))
							const spikeArt = {
								id: `stocktwits_spike_${symbol}_${timeBucket}`,
								url: `https://stocktwits.com/symbol/${symbol}`,
								title: `[Social Spike: ${symbol}] Message volume spike detected (${spikeInfo.ratio.toFixed(1)}x median)`,
								content: `Social chatter volume for ${symbol} spiked to ${volume} messages in sample window (${spikeInfo.ratio.toFixed(1)}x baseline median).`,
								source: "StockTwits",
								published_at: Date.now(),
								is_chatter_spike: true,
								chatter_ratio: spikeInfo.ratio,
								sources: ["stocktwits", `stocktwits:${symbol.toLowerCase()}`],
								source_instance: baseUrl,
								source_template: "https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json",
								raw: { symbol, volume, ratio: spikeInfo.ratio }
							}
							if (!this.isDuplicate(spikeArt, db, batch)) {
								newItemCount++
								articles.push(spikeArt)
							}
						}
						if (db?.feeds) db.feeds.recordFetchResult(baseUrl, { source_id: "StockTwits", status: 200, newItems: newItemCount })
						if (minId && cutoff > 0 && oldestPub > cutoff) {
							maxCursor = minId
						} else {
							break
						}
					} catch (err) {
						console.error(`[StockTwitsSource] Error fetching ${symbol}:`, err.message)
						if (db?.feeds) db.feeds.recordFetchResult(baseUrl, { source_id: "StockTwits", status: 0, error: err.message })
						break
					}
				}
			}.bind(this))
		}
		await queue.start()
		return articles
	}
}
