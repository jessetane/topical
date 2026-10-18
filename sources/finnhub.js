import { BaseSource } from "./base.js"
import { resolveTopicSources, extractTopicTickers } from "../resolver.js"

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
		this.refill()
		while (this.tokens <= 0) {
			await new Promise(function(r) { setTimeout(r, 500) })
			this.refill()
		}
		const now = Date.now()
		const elapsed = now - this.lastConsume
		if (elapsed < this.minIntervalMs) {
			const waitMs = this.minIntervalMs - elapsed
			await new Promise(function(r) { setTimeout(r, waitMs) })
		}
		this.tokens--
		this.lastConsume = Date.now()
	}
}

export class FinnhubSource extends BaseSource {
	constructor(apiKey = process.env.FINNHUB_API_KEY, appName = null) {
		super("Finnhub")
		this.apiKey = apiKey
		this.bucket = new TokenBucket(30, 60000, 250)
		this.lastMinId = 0
	}

	async fetchArticles(options = {}) {
		const { category = "general", store = null } = options
		const leafTopics = options.leafTopics || []
		if (!this.apiKey) {
			console.warn("[FinnhubSource] FINNHUB_API_KEY is not configured in process environment.")
			return []
		}
		if (!Array.isArray(leafTopics) || leafTopics.length === 0) {
			return []
		}
		let hasGeneralSubscribedTopic = false
		let hasCompanySubscribedTopic = false
		const targetTickers = []
		for (const topic of leafTopics) {
			const sources = resolveTopicSources(topic, store || store?.bundle || store?.db || null)
			let topicHasGeneral = false
			let topicHasCompany = false
			for (const s of sources) {
				if (typeof s === "string") {
					if (s === "finnhub_general" || s === "finnhub" || s.startsWith("finnhub_general:") || s.startsWith("finnhub:") || s.includes("news?category=")) {
						hasGeneralSubscribedTopic = true
						topicHasGeneral = true
					}
					if (s === "finnhub_company" || s === "finnhub" || s.startsWith("finnhub_company:") || s.startsWith("finnhub:") || s.includes("company-news")) {
						hasCompanySubscribedTopic = true
						topicHasCompany = true
					}
				}
			}
			if (topicHasGeneral || topicHasCompany) {
				const tickers = extractTopicTickers(topic)
				for (const t of tickers) {
					const upper = t.toUpperCase()
					if (!targetTickers.includes(upper)) targetTickers.push(upper)
				}
			}
		}
		if (!hasGeneralSubscribedTopic && !hasCompanySubscribedTopic) {
			return []
		}
		const isBackfill = options.isBackfill === true || (options.lookbackMs && options.lookbackMs > 3600000)
		const lookbackMs = options.lookbackMs || options.windowMs || 0
		const cutoff = lookbackMs > 0 ? (Date.now() - lookbackMs) : 0
		if (store && this.lastMinId === 0 && !isBackfill) {
			this.lastMinId = store.getKV("finnhub_lastMinId", 0)
		}
		const articles = []
		const batch = this.createBatchContext()
		// 1. General market news firehose (1 request per poll cycle)
		if (hasGeneralSubscribedTopic) {
			await this.bucket.consume()
			const explicitMinId = typeof options.minId === "number" ? options.minId : null
			const effectiveMinId = isBackfill ? 0 : (explicitMinId !== null ? explicitMinId : (this.lastMinId || 0))
			const url = `https://finnhub.io/api/v1/news?category=${encodeURIComponent(category)}&minId=${effectiveMinId}&token=${encodeURIComponent(this.apiKey)}`
			try {
				const { notModified, status, response: res } = await this.fetchWithConditionalCache(url)
				if (notModified) {
					if (store?.recordSourceSuccess) store.recordSourceSuccess(url, "Finnhub")
					else if (store?.sourceHealth) store.sourceHealth.recordSuccess(url, "Finnhub")
					return []
				}
				if (status === 429) {
					console.warn("[FinnhubSource] Finnhub rate limit exceeded (429).")
					if (store?.recordSourceError) store.recordSourceError(url, "Finnhub", 429, "Rate limit exceeded (429)")
					else if (store?.sourceHealth) store.sourceHealth.recordError(url, "Finnhub", 429, "Rate limit exceeded (429)")
					return []
				}
				if (res && res.ok) {
					if (store?.recordSourceSuccess) store.recordSourceSuccess(url, "Finnhub")
					else if (store?.sourceHealth) store.sourceHealth.recordSuccess(url, "Finnhub")
					const rawData = await res.json()
					if (Array.isArray(rawData)) {
						let maxId = effectiveMinId
						for (const item of rawData) {
							if (item.id && typeof item.id === "number" && item.id > maxId) {
								maxId = item.id
							}
							const pubTime = item.datetime ? item.datetime * 1000 : Date.now()
							if (isBackfill && cutoff > 0 && pubTime < cutoff) continue
							const sourceName = item.source && item.source !== "Finnhub"
								? `Finnhub News (${item.source})`
								: "Finnhub News"
							const art = {
								id: `finnhub_${item.id}`,
								url: item.url,
								title: item.headline,
								content: item.summary,
								source: sourceName,
								published_at: pubTime,
								sources: ["finnhub_general", "finnhub"],
								source_instance: "https://finnhub.io/api/v1/news?category=general",
								source_template: "https://finnhub.io/api/v1/news?category=general",
								raw: item
							}
							if (this.isDuplicate(art, store, batch)) continue
							articles.push(art)
						}
						if (maxId > this.lastMinId && !isBackfill) {
							this.lastMinId = maxId
							if (store) store.setKV("finnhub_lastMinId", this.lastMinId)
						}
					}
				} else if (res && !res.ok) {
					const errBody = await res.text().catch(function() { return "" })
					console.error(`[FinnhubSource] General news fetch error: HTTP ${res.status}${errBody ? ` - ${errBody}` : ""}`)
					if (store?.recordSourceError) store.recordSourceError(url, "Finnhub", res.status, `HTTP ${res.status}${errBody ? ` - ${errBody}` : ""}`)
					else if (store?.sourceHealth) store.sourceHealth.recordError(url, "Finnhub", res.status, `HTTP ${res.status}${errBody ? ` - ${errBody}` : ""}`)
				}
			} catch (err) {
				console.error("[FinnhubSource] General news fetch error:", err.message)
				if (store?.recordSourceError) store.recordSourceError(url, "Finnhub", 0, err.message)
				else if (store?.sourceHealth) store.sourceHealth.recordError(url, "Finnhub", 0, err.message)
			}
		}
		// 2. Targeted per-ticker historical company news (only on historical backfill with targetTickers)
		if (hasCompanySubscribedTopic && isBackfill && lookbackMs > 0 && targetTickers.length > 0) {
			const todayStr = new Date().toISOString().split("T")[0]
			const defaultFromStr = new Date(Date.now() - lookbackMs).toISOString().split("T")[0]
			const maxTickers = options.maxTickers || targetTickers.length
			for (const ticker of targetTickers.slice(0, maxTickers)) {
				await this.bucket.consume()
				const companyUrl = `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(ticker)}&from=${defaultFromStr}&to=${todayStr}&token=${encodeURIComponent(this.apiKey)}`
				try {
					const { notModified, status, response: res } = await this.fetchWithConditionalCache(companyUrl)
					if (notModified) {
						if (store?.recordSourceSuccess) store.recordSourceSuccess(companyUrl, "Finnhub")
						else if (store?.sourceHealth) store.sourceHealth.recordSuccess(companyUrl, "Finnhub")
					} else if (res && res.ok) {
						if (store?.recordSourceSuccess) store.recordSourceSuccess(companyUrl, "Finnhub")
						else if (store?.sourceHealth) store.sourceHealth.recordSuccess(companyUrl, "Finnhub")
						const companyData = await res.json()
						if (Array.isArray(companyData)) {
							for (const item of companyData) {
								const pubTime = item.datetime ? item.datetime * 1000 : Date.now()
								if (cutoff > 0 && pubTime < cutoff) continue
								const compSourceName = item.source && item.source !== "Finnhub"
									? `Finnhub Company News (${item.source})`
									: "Finnhub Company News"
								const art = {
									id: `finnhub_company_${item.id}`,
									url: item.url,
									title: item.headline,
									content: item.summary,
									source: compSourceName,
									published_at: pubTime,
									sources: ["finnhub_company", "finnhub", `finnhub:${ticker.toLowerCase()}`],
									source_instance: `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(ticker.toUpperCase())}`,
									source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
									raw: item
								}
								if (this.isDuplicate(art, store, batch)) continue
								articles.push(art)
							}
						}
					} else if (status === 429) {
						console.warn(`[FinnhubSource] Rate limit reached while fetching company news for ${ticker}.`)
						if (store?.recordSourceError) store.recordSourceError(companyUrl, "Finnhub", 429, "Rate limit exceeded (429)")
						else if (store?.sourceHealth) store.sourceHealth.recordError(companyUrl, "Finnhub", 429, "Rate limit exceeded (429)")
						break
					} else if (res && !res.ok) {
						const errBody = await res.text().catch(function() { return "" })
						console.error(`[FinnhubSource] Company news fetch error for ${ticker}: HTTP ${res.status}${errBody ? ` - ${errBody}` : ""}`)
						if (store?.recordSourceError) store.recordSourceError(companyUrl, "Finnhub", res.status, `HTTP ${res.status}${errBody ? ` - ${errBody}` : ""}`)
						else if (store?.sourceHealth) store.sourceHealth.recordError(companyUrl, "Finnhub", res.status, `HTTP ${res.status}${errBody ? ` - ${errBody}` : ""}`)
					}
				} catch (err) {
					console.error(`[FinnhubSource] Company news fetch error for ${ticker}:`, err.message)
					if (store?.recordSourceError) store.recordSourceError(companyUrl, "Finnhub", 0, err.message)
					else if (store?.sourceHealth) store.sourceHealth.recordError(companyUrl, "Finnhub", 0, err.message)
				}
			}
		}
		return articles
	}
}
