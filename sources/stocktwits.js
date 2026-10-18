import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { resolveTopicSources, extractTopicTickers } from "../resolver.js"
import Queue from "queue"

const stocktwitsConfig = loadSourceConfig("stocktwits")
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
		const store = options.store || null
		const targetSymbols = []
		for (const topic of leafTopics) {
			const sources = resolveTopicSources(topic, store || store?.bundle || store?.db || null)
			if (!sources.some(function(s) { return typeof s === "string" && (s === "stocktwits" || s.startsWith("stocktwits:") || s.includes("stocktwits.com")) })) {
				continue
			}
			const tickers = extractTopicTickers(topic)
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
				if (!lastId && store && !isBackfill) {
					lastId = store.getKV(`stocktwits_lastId_${symbol}`, null)
					if (lastId) this.lastMessageIds.set(symbol, lastId)
				}
				const sinceParam = (lastId && !isBackfill) ? `?since=${encodeURIComponent(lastId)}` : ""
				let maxCursor = null
				const maxPages = isBackfill ? 8 : 1
				for (let page = 0; page < maxPages; page++) {
					const pageParam = maxCursor ? `?max=${encodeURIComponent(maxCursor)}` : sinceParam
					const url = `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json${pageParam}`
					try {
						const { notModified, status, response: res } = await this.fetchWithConditionalCache(url, {
							headers: { "User-Agent": this.userAgent }
						})
						if (notModified) {
							if (store?.recordSourceSuccess) store.recordSourceSuccess(`stocktwits:${symbol}`, "StockTwits")
							else if (store?.sourceHealth) store.sourceHealth.recordSuccess(`stocktwits:${symbol}`, "StockTwits")
							break
						}
						if (!res || !res.ok) {
							const httpStatus = res?.status || status || 0
							const statusText = res?.statusText || "Unknown"
							console.error(`[StockTwitsSource] HTTP ${httpStatus} (${statusText}) fetching ${symbol}`)
							if (store?.recordSourceError) store.recordSourceError(`stocktwits:${symbol}`, "StockTwits", httpStatus, `HTTP ${httpStatus} (${statusText})`)
							else if (store?.sourceHealth) store.sourceHealth.recordError(`stocktwits:${symbol}`, "StockTwits", httpStatus, `HTTP ${httpStatus} (${statusText})`)
							break
						}
						if (store?.recordSourceSuccess) store.recordSourceSuccess(`stocktwits:${symbol}`, "StockTwits")
						else if (store?.sourceHealth) store.sourceHealth.recordSuccess(`stocktwits:${symbol}`, "StockTwits")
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
							if (store) store.setKV(`stocktwits_lastId_${symbol}`, maxId)
						}
						const spikeInfo = this.recordVolumeAndCheckSpike(symbol, volume)
						let foundLink = false
						for (const msg of messages) {
							const pubTime = new Date(msg.created_at).getTime()
							if (isBackfill && cutoff > 0 && pubTime < cutoff) continue
							if (msg.links && msg.links.length > 0) {
								for (let idx = 0; idx < msg.links.length; idx++) {
									const link = msg.links[idx]
									foundLink = true
									const art = {
										id: msg.links.length > 1 ? `stocktwits_${msg.id}_${idx}` : `stocktwits_${msg.id}`,
										url: link.url || link.expanded_url,
										title: `[StockTwits: ${symbol}] ${link.title || msg.body.slice(0, 100)}`,
										content: msg.body,
										source: "StockTwits",
										published_at: pubTime,
										is_chatter_spike: spikeInfo.isSpike,
										chatter_ratio: spikeInfo.ratio,
										sources: ["stocktwits", `stocktwits:${symbol.toLowerCase()}`],
										source_instance: `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol.toUpperCase())}.json`,
										source_template: "https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json",
										raw: msg
									}
									if (this.isDuplicate(art, store, batch)) continue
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
								source_instance: `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol.toUpperCase())}.json`,
								source_template: "https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json",
								raw: { symbol, volume, ratio: spikeInfo.ratio }
							}
							if (!this.isDuplicate(spikeArt, store, batch)) articles.push(spikeArt)
						}
						if (minId && cutoff > 0 && oldestPub > cutoff) {
							maxCursor = minId
						} else {
							break
						}
					} catch (err) {
						console.error(`[StockTwitsSource] Error fetching ${symbol}:`, err.message)
						if (store?.recordSourceError) store.recordSourceError(`stocktwits:${symbol}`, "StockTwits", 0, err.message)
						else if (store?.sourceHealth) store.sourceHealth.recordError(`stocktwits:${symbol}`, "StockTwits", 0, err.message)
						break
					}
				}
			}.bind(this))
		}

		await queue.start()
		return articles
	}
}
