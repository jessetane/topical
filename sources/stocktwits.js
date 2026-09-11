import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { resolveTopicSources } from "../resolver.js"
import Queue from "queue"

const socialConfig = loadSourceConfig("social")
export class StockTwitsSource extends BaseSource {
	constructor(userAgent = null) {
		super("StockTwits")
		const currentAppName = process.env.APP_NAME || "App"
		this.userAgent = userAgent || `${currentAppName}Bot/1.0`
		this.history = new Map() // symbol -> array of timestamp counts
		this.windowMs = 24 * 60 * 60 * 1000 // 24hr rolling baseline
		this.defaultSymbols = (socialConfig.stocktwits && socialConfig.stocktwits.symbols) || ["SPY", "QQQ", "AAPL", "NVDA", "TSLA"]
		this.lastMessageIds = new Map() // symbol -> max message id
		this.concurrency = (socialConfig.stocktwits && socialConfig.stocktwits.concurrency) || 6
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
		const targetSymbols = []
		if (Array.isArray(options.symbols)) {
			for (const s of options.symbols) if (!targetSymbols.includes(s)) targetSymbols.push(s)
		}
		if (Array.isArray(options.leafTopics)) {
			for (const topic of options.leafTopics) {
				const sources = resolveTopicSources(topic)
				if (!sources.some(function(s) { return typeof s === "string" && (s === "stocktwits" || s.startsWith("stocktwits:")) })) {
					continue
				}
				const queries = topic.queries_json || {}
				for (const t of queries.tickers || []) {
					const upper = t.toUpperCase()
					if (!targetSymbols.includes(upper)) targetSymbols.push(upper)
				}
			}
		}
		const symbols = targetSymbols.length > 0 ? targetSymbols : this.defaultSymbols
		const store = options.store || null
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
				if (!lastId && store && lookbackMs === 0) {
					lastId = store.getKV(`stocktwits_lastId_${symbol}`, null)
					if (lastId) this.lastMessageIds.set(symbol, lastId)
				}
				const sinceParam = (lastId && lookbackMs === 0) ? `?since=${encodeURIComponent(lastId)}` : ""
				let maxCursor = null
				const maxPages = lookbackMs > 0 ? 8 : 1
				for (let page = 0; page < maxPages; page++) {
					const pageParam = maxCursor ? `?max=${encodeURIComponent(maxCursor)}` : sinceParam
					const url = `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json${pageParam}`
					try {
						const { notModified, status, response: res } = await this.fetchWithConditionalCache(url, {
							headers: { "User-Agent": this.userAgent }
						})
						if (notModified || !res || !res.ok) break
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
						if (maxId > (lastId || 0) && lookbackMs === 0) {
							this.lastMessageIds.set(symbol, maxId)
							if (store) store.setKV(`stocktwits_lastId_${symbol}`, maxId)
						}
						const spikeInfo = this.recordVolumeAndCheckSpike(symbol, volume)
						let foundLink = false
						for (const msg of messages) {
							const pubTime = new Date(msg.created_at).getTime()
							if (cutoff > 0 && pubTime < cutoff) continue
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
										raw_json: msg
									}
									if (this.isDuplicate(art, store, batch)) continue
									articles.push(art)
								}
							}
						}
						if (spikeInfo.isSpike && !foundLink && lookbackMs === 0) {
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
								raw_json: { symbol, volume, ratio: spikeInfo.ratio }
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
						break
					}
				}
			}.bind(this))
		}

		await queue.start()
		return articles
	}
}
