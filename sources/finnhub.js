import { BaseSource } from "./base.js"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"
import { resolveTopicSources } from "../resolver.js"

export class TokenBucket {
	constructor(maxTokens = 30, refillIntervalMs = 60000, minIntervalMs = 250) {
		this.maxTokens = maxTokens
		this.tokens = maxTokens
		this.refillIntervalMs = refillIntervalMs
		this.minIntervalMs = minIntervalMs
		this.lastRefill = Date.now()
		this.lastConsume = 0
	}

	refill() {
		const now = Date.now()
		const elapsed = now - this.lastRefill
		if (elapsed >= this.refillIntervalMs) {
			this.tokens = this.maxTokens
			this.lastRefill = now
		}
	}

	async consume() {
		const now = Date.now()
		const elapsedSinceLast = now - this.lastConsume
		if (elapsedSinceLast < this.minIntervalMs) {
			await new Promise(function(resolve) { setTimeout(resolve, this.minIntervalMs - elapsedSinceLast) }.bind(this))
		}
		this.refill()
		if (this.tokens <= 0) {
			const waitMs = this.refillIntervalMs - (Date.now() - this.lastRefill)
			if (waitMs > 0) {
				await new Promise(function(resolve) { setTimeout(resolve, waitMs) })
			}
			this.refill()
		}
		this.tokens--
		this.lastConsume = Date.now()
	}
}

export class FinnhubSource extends BaseSource {
	constructor(apiKey = process.env.FINNHUB_API_KEY) {
		super("Finnhub")
		this.apiKey = apiKey
		this.bucket = new TokenBucket(30, 60000, 250)
		this.lastMinId = 0
		this.lastCompanyFetchTimes = new Map() // ticker -> timestamp
	}

	async fetchArticles(options = {}) {
		const { category = "general", minId = this.lastMinId || 0, leafTopics = [], symbols = [], store = null } = options
		if (!this.apiKey) {
			console.warn("[FinnhubSource] FINNHUB_API_KEY is not configured in process environment.")
			return []
		}
		const lookbackMs = options.lookbackMs || options.windowMs || 0
		const cutoff = lookbackMs > 0 ? (Date.now() - lookbackMs) : 0
		if (store && this.lastMinId === 0 && lookbackMs === 0) {
			this.lastMinId = store.getKV("finnhub_lastMinId", 0)
			const mapData = store.getKV("finnhub_lastCompanyFetchTimes", [])
			if (Array.isArray(mapData) && this.lastCompanyFetchTimes.size === 0) {
				this.lastCompanyFetchTimes = new Map(mapData)
			}
		}
		await this.bucket.consume()
		const articles = []
		const batch = this.createBatchContext()
		// 1. General market news
		if (store && this.lastMinId === 0 && lookbackMs === 0) {
			this.lastMinId = store.getKV("finnhub_lastMinId", 0)
		}
		const effectiveMinId = (lookbackMs > 0) ? 0 : (typeof minId === "number" ? minId : (this.lastMinId || 0))
		const url = `https://finnhub.io/api/v1/news?category=${encodeURIComponent(category)}&minId=${effectiveMinId}&token=${encodeURIComponent(this.apiKey)}`
		try {
			const { notModified, status, response: res } = await this.fetchWithConditionalCache(url)
			if (status === 429) {
				console.warn("[FinnhubSource] Finnhub rate limit exceeded (429).")
				return []
			}
			if (!notModified && res && res.ok) {
				const rawData = await res.json()
				if (Array.isArray(rawData)) {
					let maxId = effectiveMinId
					for (const item of rawData) {
						if (item.id && typeof item.id === "number" && item.id > maxId) {
							maxId = item.id
						}
						const pubTime = item.datetime ? item.datetime * 1000 : Date.now()
						if (cutoff > 0 && pubTime < cutoff) continue
						const art = {
							id: `finnhub_${item.id}`,
							url: item.url,
							title: item.headline,
							content: item.summary,
							source: item.source || "Finnhub",
							published_at: pubTime,
							raw_json: item
						}
						if (this.isDuplicate(art, store, batch)) continue
						articles.push(art)
					}
					if (maxId > this.lastMinId && lookbackMs === 0) {
						this.lastMinId = maxId
						if (store) store.setKV("finnhub_lastMinId", this.lastMinId)
					}
				}
			} else if (res && !res.ok) {
				const errBody = await res.text().catch(function() { return "" })
				console.error(`[FinnhubSource] General news fetch error: HTTP ${res.status}${errBody ? ` - ${errBody}` : ""}`)
			}
		} catch (err) {
			console.error("[FinnhubSource] General news fetch error:", err.message)
		}
		// 2. Ticker-specific company news for active leaf topics
		const targetTickers = []
		const tickerToTopicId = new Map()
		for (const topic of leafTopics) {
			const sources = resolveTopicSources(topic)
			if (!sources.some(function(s) { return typeof s === "string" && (s === "finnhub" || s.startsWith("finnhub:")) })) {
				continue
			}
			const queries = topic.queries_json || {}
			const tickers = queries.tickers || []
			for (const t of tickers) {
				const upper = t.toUpperCase()
				if (!targetTickers.includes(upper)) targetTickers.push(upper)
				tickerToTopicId.set(upper, toQualifiedTopicId(topic))
			}
		}
		for (const sym of symbols) {
			const upper = sym.toUpperCase()
			if (!targetTickers.includes(upper)) {
				targetTickers.push(upper)
				tickerToTopicId.set(upper, toQualifiedTopicId(upper))
			}
		}
		const todayStr = new Date().toISOString().split("T")[0]
		const yesterdayStr = new Date(Date.now() - 86400000).toISOString().split("T")[0]
		const defaultFromStr = lookbackMs > 0 ? new Date(Date.now() - lookbackMs).toISOString().split("T")[0] : yesterdayStr
		const maxTickers = options.maxTickers || (lookbackMs > 0 ? targetTickers.length : 5)
		for (const ticker of targetTickers.slice(0, maxTickers)) {
			await this.bucket.consume()
			let lastFetchTime = this.lastCompanyFetchTimes.get(ticker)
			if (!lastFetchTime && store && lookbackMs === 0) {
				lastFetchTime = store.getKV(`finnhub_company_fetch_${ticker}`, 0)
				if (lastFetchTime) this.lastCompanyFetchTimes.set(ticker, lastFetchTime)
			}
			const fromDateStr = lookbackMs > 0 ? defaultFromStr : (lastFetchTime && (Date.now() - lastFetchTime < 86400000) ? todayStr : yesterdayStr)
			const companyUrl = `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(ticker)}&from=${fromDateStr}&to=${todayStr}&token=${encodeURIComponent(this.apiKey)}`
			try {
				const { notModified, status, response: res } = await this.fetchWithConditionalCache(companyUrl)
				if (lookbackMs === 0) {
					this.lastCompanyFetchTimes.set(ticker, Date.now())
					if (store) store.setKV(`finnhub_company_fetch_${ticker}`, Date.now())
				}
				if (!notModified && res && res.ok) {
					const companyData = await res.json()
					if (Array.isArray(companyData)) {
						for (const item of companyData) {
							const pubTime = item.datetime ? item.datetime * 1000 : Date.now()
							if (cutoff > 0 && pubTime < cutoff) continue
							const art = {
								id: `finnhub_company_${item.id}`,
								url: item.url,
								title: item.headline,
								content: item.summary,
								source: "Finnhub Company News",
								published_at: pubTime,
								raw_json: item
							}
							if (this.isDuplicate(art, store, batch)) continue
							articles.push(art)
						}
					}
				} else if (status === 429) {
					console.warn(`[FinnhubSource] Rate limit reached while fetching company news for ${ticker}.`)
					break
				} else if (res && !res.ok) {
					const errBody = await res.text().catch(function() { return "" })
					console.error(`[FinnhubSource] Company news fetch error for ${ticker}: HTTP ${res.status}${errBody ? ` - ${errBody}` : ""}`)
				}
			} catch (err) {
				console.error(`[FinnhubSource] Company news fetch error for ${ticker}:`, err.message)
			}
		}
		return articles
	}
}
