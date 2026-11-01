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
	constructor(apiKey = process.env.FINNHUB_API_KEY, appName = null, options = {}) {
		super("Finnhub")
		if (appName && typeof appName === "object") {
			options = appName
			appName = null
		}
		this.apiKey = apiKey
		this.bucket = new TokenBucket(30, 60000, 250)
		this.lastMinId = 0
		this.companyCooldownMs = options.companyCooldownMs ?? 180000
		this.maxLiveTickersPerCycle = options.maxLiveTickersPerCycle ?? 5
		this.lastCompanyFetchAt = new Map()
		this.lastCompanyPublishedAt = new Map()
		this.tickerCursor = 0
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
		const isBackfill = options.isBackfill === true || Boolean(options.lookbackMs && options.lookbackMs > 3600000)
		const lookbackMs = options.lookbackMs || options.windowMs || 0
		const cutoff = lookbackMs > 0 ? (Date.now() - lookbackMs) : 0
		if (store && this.lastMinId === 0 && !isBackfill) {
			this.lastMinId = store.getKV("finnhub_lastMinId", 0)
		}
		const articles = []
		const batch = this.createBatchContext()
		let rateLimited = false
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
				} else if (status === 429) {
					console.warn("[FinnhubSource] Finnhub rate limit exceeded (429).")
					if (store?.recordSourceError) store.recordSourceError(url, "Finnhub", 429, "Rate limit exceeded (429)")
					else if (store?.sourceHealth) store.sourceHealth.recordError(url, "Finnhub", 429, "Rate limit exceeded (429)")
					rateLimited = true
				} else if (res && res.ok) {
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
		if (hasCompanySubscribedTopic && !rateLimited && targetTickers.length > 0) {
			const now = Date.now()
			const todayStr = new Date(now).toISOString().split("T")[0]
			const effectiveWindowMs = isBackfill && lookbackMs > 0 ? lookbackMs : 86400000
			const defaultFromStr = new Date(now - effectiveWindowMs).toISOString().split("T")[0]
			let tickersToPoll = []
			if (isBackfill || options.forceFetch) {
				const maxTickers = options.maxTickers || targetTickers.length
				tickersToPoll = targetTickers.slice(0, maxTickers)
			} else {
				const maxPerCycle = options.maxLiveTickersPerCycle ?? this.maxLiveTickersPerCycle ?? 5
				const cooldownMs = options.companyCooldownMs ?? this.companyCooldownMs ?? 180000
				const n = targetTickers.length
				let checked = 0
				while (checked < n && tickersToPoll.length < maxPerCycle) {
					const idx = (this.tickerCursor + checked) % n
					const candidate = targetTickers[idx]
					const lastFetch = this.lastCompanyFetchAt.get(candidate) || 0
					if (now - lastFetch >= cooldownMs) {
						tickersToPoll.push(candidate)
					}
					checked++
				}
				this.tickerCursor = (this.tickerCursor + checked) % n
			}
			for (const ticker of tickersToPoll) {
				await this.bucket.consume()
				if (!isBackfill && !options.forceFetch) {
					this.lastCompanyFetchAt.set(ticker, Date.now())
				}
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
							let lastSeenPub = this.lastCompanyPublishedAt.get(ticker) || 0
							if (!lastSeenPub && store && !isBackfill) {
								lastSeenPub = store.getKV("finnhub_company_lastPub_" + ticker, 0) || 0
								if (lastSeenPub) this.lastCompanyPublishedAt.set(ticker, lastSeenPub)
							}
							const initialLiveCutoff = Date.now() - Math.max(lookbackMs, 24 * 3600000)
							let maxPubTime = lastSeenPub
							for (const item of companyData) {
								const pubTime = item.datetime ? item.datetime * 1000 : Date.now()
								if (isBackfill) {
									if (cutoff > 0 && pubTime < cutoff) continue
								} else if (lastSeenPub > 0) {
									if (pubTime <= lastSeenPub) continue
								} else if (pubTime < initialLiveCutoff) {
									continue
								}
								if (pubTime > maxPubTime) maxPubTime = pubTime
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
							if (!isBackfill && maxPubTime > lastSeenPub) {
								this.lastCompanyPublishedAt.set(ticker, maxPubTime)
								if (store) store.setKV("finnhub_company_lastPub_" + ticker, maxPubTime)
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
