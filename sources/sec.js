import { BaseSource, BoundedCache } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { resolveTopicSources, extractTopicTickers } from "../resolver.js"
import Queue from "queue"

const secConfig = loadSourceConfig("sec")
export class SecSource extends BaseSource {
	constructor(userAgent = null) {
		super("SEC_EDGAR")
		const currentAppName = process.env.APP_NAME || "App"
		this.userAgent = userAgent || process.env.SEC_USER_AGENT || secConfig.user_agent || `${currentAppName}Bot admin@localhost`
		this.lastFetchTime = 0
		this.minIntervalMs = 10000
		this.watchedForms = secConfig.watched_forms || ["8-K", "10-Q", "10-K", "SC 13D", "6-K"]
	}

	async getTickerMap(store = null) {
		if (this.tickerMapCache) return this.tickerMapCache
		if (globalThis.__secTickerMapCache) {
			this.tickerMapCache = globalThis.__secTickerMapCache
			return this.tickerMapCache
		}
		try {
			const { notModified, status, response: res } = await this.fetchWithConditionalCache("https://www.sec.gov/files/company_tickers.json", {
				headers: { "User-Agent": this.userAgent }
			})
			if (notModified && this.tickerMapCache) return this.tickerMapCache
			if (!res || !res.ok) return null
			const data = await res.json()
			const lruMap = new BoundedCache(500)
			const batchMappings = []
			for (const key of Object.keys(data)) {
				const item = data[key]
				if (item && item.ticker && item.cik_str) {
					const cik = String(item.cik_str).padStart(10, "0")
					const ticker = String(item.ticker).toUpperCase()
					const title = item.title || ""
					batchMappings.push({ cik, ticker, title })
				}
			}
			if (store && typeof store.upsertCikMappingsBatch === "function") {
				store.upsertCikMappingsBatch(batchMappings)
			}
			for (const m of batchMappings.slice(0, 500)) {
				lruMap.set(m.ticker, { cik: m.cik, title: m.title })
			}
			this.tickerMapCache = lruMap
			globalThis.__secTickerMapCache = lruMap
			return lruMap
		} catch (err) {
			console.error("[SecSource] Failed to fetch company tickers JSON:", err.message)
			return null
		}
	}

	async lazyLookupCikForTicker(store, ticker) {
		let cik = store ? store.getCikForTicker(ticker) : null
		if (cik) return cik

		const map = await this.getTickerMap(store)
		if (map && map.get(ticker)) {
			const entry = map.get(ticker)
			if (store) store.upsertCikMapping(entry.cik, ticker, entry.title)
			return entry.cik
		}
		return store ? store.getCikForTicker(ticker) : null
	}

	async ensureWatchedCikMappings(store, targetTickers = []) {
		for (const ticker of targetTickers) {
			if (!store.getCikForTicker(ticker)) {
				await this.lazyLookupCikForTicker(store, ticker)
			}
		}
	}

	parseAtomFeed(atomXml, store, batch = null, cutoff = 0, ticker = null, watchedCikMap = null) {
		const items = []
		const entryRegex = /<entry>([\s\S]*?)<\/entry>/gi
		let match

		while ((match = entryRegex.exec(atomXml)) !== null) {
			const entryBlock = match[1]
			const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(entryBlock)
			const linkMatch = /<link[^>]+href=["']([^"']+)["']/i.exec(entryBlock)
			const summaryMatch = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(entryBlock)
			const updatedMatch = /<updated>([\s\S]*?)<\/updated>/i.exec(entryBlock)

			const rawTitle = titleMatch ? titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1").trim() : ""
			const url = linkMatch ? linkMatch[1].trim() : ""
			const summary = summaryMatch ? summaryMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1").replace(/<[^>]+>/g, "").trim() : ""
			const updatedStr = updatedMatch ? updatedMatch[1].trim() : ""
			const publishedAt = updatedStr ? new Date(updatedStr).getTime() : Date.now()

			if (cutoff > 0 && publishedAt < cutoff) continue

			let matchedTicker = ticker
			if (!matchedTicker && watchedCikMap && watchedCikMap.size > 0) {
				const cikTitleMatch = /\((\d{1,10})\)/.exec(rawTitle)
				const cikUrlMatch = /\/data\/(\d+)\//.exec(url)
				const rawCik = cikTitleMatch ? cikTitleMatch[1] : (cikUrlMatch ? cikUrlMatch[1] : null)
				if (rawCik) {
					const paddedCik = rawCik.padStart(10, "0")
					matchedTicker = watchedCikMap.get(paddedCik) || null
				}
				if (!matchedTicker) continue
			}

			if (rawTitle || url) {
				const finalTitle = matchedTicker && rawTitle ? `[SEC: ${matchedTicker}] ${rawTitle}` : rawTitle
				const originSources = ["sec"]
				const item = {
					id: `sec_${url || rawTitle}`,
					url: url,
					title: finalTitle,
					content: summary || finalTitle,
					source: "SEC_EDGAR",
					published_at: isNaN(publishedAt) ? Date.now() : publishedAt,
					is_sec_filing: true,
					sources: originSources,
					raw_json: { title: rawTitle, url, summary, updatedStr }
				}
				if (!this.isDuplicate(item, store, batch)) items.push(item)
			}
		}
		return items
	}

	async fetchArticles(options = {}) {
		const { store = null } = options
		const leafTopics = options.leafTopics || []
		if (!Array.isArray(leafTopics) || leafTopics.length === 0) {
			return []
		}
		const lookbackMs = options.lookbackMs || options.windowMs || 0
		const cutoff = lookbackMs > 0 ? (Date.now() - lookbackMs) : 0
		const batch = this.createBatchContext()
		const articles = []
		const tickersToEnsure = []
		for (const topic of leafTopics) {
			const sources = resolveTopicSources(topic)
			if (!sources.some(function(s) { return typeof s === "string" && (s === "sec" || s.startsWith("sec:")) })) {
				continue
			}
			const tickers = extractTopicTickers(topic)
			for (const t of tickers) {
				const upper = t.toUpperCase()
				if (!tickersToEnsure.includes(upper)) tickersToEnsure.push(upper)
			}
		}
		if (tickersToEnsure.length === 0) {
			return []
		}

		if (store && tickersToEnsure.length > 0) {
			await this.ensureWatchedCikMappings(store, tickersToEnsure)
		}

		const now = Date.now()
		const timeSinceLast = now - this.lastFetchTime
		if (timeSinceLast < this.minIntervalMs) {
			await new Promise(function(resolve) {
				setTimeout(resolve, this.minIntervalMs - timeSinceLast)
			}.bind(this))
		}
		this.lastFetchTime = Date.now()

		if (lookbackMs > 0 && tickersToEnsure.length > 0 && store) {
			const cikQueue = new Queue({ concurrency: 5, autostart: false })
			for (const ticker of tickersToEnsure) {
				const cik = store.getCikForTicker(ticker)
				if (!cik) continue
				const companyUrl = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(cik)}&type=8-K&count=40&output=atom`
				cikQueue.push(async function() {
					try {
						const { notModified, status, response: res } = await this.fetchWithConditionalCache(companyUrl, {
							headers: {
								"User-Agent": this.userAgent,
								"Accept": "application/atom+xml, application/xml, text/xml"
							}
						})
						if (notModified) {
							if (store?.recordSourceSuccess) store.recordSourceSuccess(companyUrl, "SEC")
							else if (store?.sourceHealth) store.sourceHealth.recordSuccess(companyUrl, "SEC")
							return
						}
						if (!res || !res.ok) {
							const httpStatus = res?.status || status || 0
							const statusText = res?.statusText || "Unknown"
							console.error(`[SecSource] HTTP error fetching company filings for CIK ${cik}: HTTP ${httpStatus} (${statusText})`)
							if (store?.recordSourceError) store.recordSourceError(companyUrl, "SEC", httpStatus, `HTTP ${httpStatus} (${statusText})`)
							else if (store?.sourceHealth) store.sourceHealth.recordError(companyUrl, "SEC", httpStatus, `HTTP ${httpStatus} (${statusText})`)
							return
						}
						if (store?.recordSourceSuccess) store.recordSourceSuccess(companyUrl, "SEC")
						else if (store?.sourceHealth) store.sourceHealth.recordSuccess(companyUrl, "SEC")
						const xmlText = await res.text()
						const parsed = this.parseAtomFeed(xmlText, store, batch, cutoff, ticker)
						for (const art of parsed) articles.push(art)
					} catch (err) {
						console.error(`[SecSource] Fetch error for CIK ${cik} (${ticker}):`, err.message)
						if (store?.recordSourceError) store.recordSourceError(companyUrl, "SEC", 0, err.message)
						else if (store?.sourceHealth) store.sourceHealth.recordError(companyUrl, "SEC", 0, err.message)
					}
				}.bind(this))
			}
			await cikQueue.start()
		} else {
			const watchedCikMap = new Map()
			if (store && tickersToEnsure.length > 0) {
				for (const ticker of tickersToEnsure) {
					const cik = store.getCikForTicker(ticker)
					if (cik) watchedCikMap.set(cik, ticker)
				}
			}
			const url = "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K&company=&datea=&dateb=&owner=include&start=0&count=100&output=atom"
			try {
				const { notModified, status, response: res } = await this.fetchWithConditionalCache(url, {
					headers: {
						"User-Agent": this.userAgent,
						"Accept": "application/atom+xml, application/xml, text/xml"
					}
				})
				if (notModified) {
					if (store?.recordSourceSuccess) store.recordSourceSuccess(url, "SEC")
					else if (store?.sourceHealth) store.sourceHealth.recordSuccess(url, "SEC")
				} else if (res && res.ok) {
					if (store?.recordSourceSuccess) store.recordSourceSuccess(url, "SEC")
					else if (store?.sourceHealth) store.sourceHealth.recordSuccess(url, "SEC")
					const xmlText = await res.text()
					const generalArticles = this.parseAtomFeed(xmlText, store, batch, cutoff, null, watchedCikMap)
					for (const art of generalArticles) articles.push(art)
				} else {
					const httpStatus = res?.status || status || 0
					const statusText = res?.statusText || "Unknown"
					console.error(`[SecSource] HTTP error ${httpStatus}: ${statusText}`)
					if (store?.recordSourceError) store.recordSourceError(url, "SEC", httpStatus, `HTTP ${httpStatus} (${statusText})`)
					else if (store?.sourceHealth) store.sourceHealth.recordError(url, "SEC", httpStatus, `HTTP ${httpStatus} (${statusText})`)
				}
			} catch (err) {
				console.error("[SecSource] Fetch error:", err.message)
				if (store?.recordSourceError) store.recordSourceError(url, "SEC", 0, err.message)
				else if (store?.sourceHealth) store.sourceHealth.recordError(url, "SEC", 0, err.message)
			}
		}

		return articles
	}
}
