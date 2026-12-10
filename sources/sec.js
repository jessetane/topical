import { createHash } from "node:crypto"
import { BaseSource } from "./base.js"
import { loadSourceConfig } from "../config.js"
import { decodeHtmlEntities, cleanHtmlText } from "./rss.js"
import { resolveTopicSourceEntries, interpolateTopicTemplate } from "../resolver.js"
import { resolveMaxIntervalMs, DEFAULT_MAX_INTERVAL_MS } from "../db/feeds.js"
import Queue from "queue"

const secConfig = loadSourceConfig("sec")
const CIK_MAP_TTL_MS = 60 * 60 * 1000
const ITEM_LABELS = {
	"1.01": "Entry into a Material Definitive Agreement",
	"1.02": "Termination of a Material Definitive Agreement",
	"1.03": "Bankruptcy or Receivership",
	"2.01": "Completion of Acquisition or Disposition of Assets",
	"2.02": "Results of Operations and Financial Condition",
	"2.03": "Creation of a Direct Financial Obligation",
	"2.04": "Triggering Events That Accelerate or Increase a Direct Financial Obligation",
	"2.05": "Costs Associated with Exit or Disposal Activities",
	"2.06": "Material Impairments",
	"3.01": "Notice of Delisting or Failure to Satisfy a Continued Listing Rule",
	"4.01": "Changes in Registrant's Certifying Accountant",
	"4.02": "Non-Reliance on Previously Issued Financial Statements",
	"5.01": "Changes in Control of Registrant",
	"5.02": "Departure of Directors or Certain Officers; Election of Directors; Appointment of Certain Officers",
	"5.03": "Amendments to Articles of Incorporation or Bylaws",
	"5.07": "Submission of Matters to a Vote of Security Holders",
	"7.01": "Regulation FD Disclosure",
	"8.01": "Other Events",
	"9.01": "Financial Statements and Exhibits"
}

function isDigitsOnly(str) {
	if (!str || typeof str !== "string") return false
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i)
		if (code < 48 || code > 57) return false
	}
	return true
}

export function extractSecSymbolFromUrl(rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return null
	const probe = rawUrl.trim().replaceAll("{", "%7B").replaceAll("}", "%7D")
	try {
		const u = new URL(probe)
		const host = u.hostname.toLowerCase()
		const pathLower = u.pathname.toLowerCase()
		if (host === "data.sec.gov" && pathLower.startsWith("/submissions/cik") && pathLower.endsWith(".json")) {
			const raw = u.pathname.slice("/submissions/cik".length, -5)
			return raw ? decodeURIComponent(raw).trim() : null
		}
		if ((host === "sec.gov" || host === "www.sec.gov") && pathLower === "/cgi-bin/browse-edgar") {
			const cik = u.searchParams.get("CIK") || u.searchParams.get("cik")
			return cik ? decodeURIComponent(cik).trim() : null
		}
	} catch {}
	return null
}

export function isSecSubmissionsSourceUrl(rawUrl) {
	return extractSecSymbolFromUrl(rawUrl) !== null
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

const FORM_LABELS = {
	"10-K": "Annual report",
	"10-Q": "Quarterly report",
	"6-K": "Report of foreign private issuer",
	"SC 13D": "Beneficial ownership report"
}

function defaultFormLabel(form) {
	const raw = String(form || "").trim().toUpperCase()
	const isAmended = raw.endsWith("/A")
	const base = isAmended ? raw.slice(0, -2).trim() : raw
	const label = FORM_LABELS[raw] || FORM_LABELS[base] || "Current report"
	return isAmended ? `${label} (amendment)` : label
}

export function formatSecItemsSummary(form, rawItems) {
	const fallback = `${form} - ${defaultFormLabel(form)}`
	if (!rawItems) return fallback
	const list = Array.isArray(rawItems)
		? rawItems.map(function(x) { return String(x).trim() }).filter(Boolean)
		: String(rawItems).split(",").map(function(x) { return x.trim() }).filter(Boolean)
	if (list.length === 0) return fallback
	const parts = list.map(function(code) {
		const label = ITEM_LABELS[code]
		return label ? `Item ${code}: ${label}` : `Item ${code}`
	})
	return parts.join("; ")
}

export class SecSource extends BaseSource {
	constructor(userAgent = null) {
		super("SEC_EDGAR")
		this.maxAgeMs = 24 * 60 * 60 * 1000
		const currentAppName = process.env.APP_NAME || "Topical"
		this.userAgent = userAgent || process.env.SEC_USER_AGENT || secConfig.user_agent || `${currentAppName}/1.0 (admin@example.com)`
		this.tickersUrl = secConfig.company_tickers_url || "https://www.sec.gov/files/company_tickers.json"
		this.watchedForms = new Set(
			(Array.isArray(secConfig.watched_forms) && secConfig.watched_forms.length > 0 ? secConfig.watched_forms : ["8-K", "10-Q", "10-K", "SC 13D", "6-K"])
				.map(function(f) { return String(f).trim().toUpperCase() })
		)
		this.snippetForms = new Set(["8-K", "6-K", "SC 13D"])
		this.concurrency = 6
		this.tickerToCik = new Map()
		this.cikMapLoadedAt = 0
	}

	hashId(input) {
		return "rss_" + createHash("sha256").update(input).digest("hex").slice(0, 16)
	}

	async ensureTickerMap(db = null, force = false) {
		const now = Date.now()
		if (!force && this.tickerToCik.size > 0 && (now - this.cikMapLoadedAt) < CIK_MAP_TTL_MS) {
			return this.tickerToCik
		}
		const cached = (!force && db?.kv && typeof db.kv.get === "function") ? db.kv.get("sec_ticker_cik_map", null) : null
		if (cached && typeof cached === "object" && cached.map) {
			if (this.tickerToCik.size === 0) {
				for (const [k, v] of Object.entries(cached.map)) {
					this.tickerToCik.set(k, v)
				}
			}
			if (cached.updatedAt && (now - cached.updatedAt) < CIK_MAP_TTL_MS) {
				this.cikMapLoadedAt = cached.updatedAt
				return this.tickerToCik
			}
		}
		try {
			const res = await fetch(this.tickersUrl, {
				headers: { "User-Agent": this.userAgent, "Accept": "application/json" },
				signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000)
			})
			if (res && res.ok) {
				const raw = await res.json()
				const entries = Array.isArray(raw) ? raw : Object.values(raw || {})
				const plainObj = {}
				for (const entry of entries) {
					if (!entry || !entry.ticker || entry.cik_str === undefined || entry.cik_str === null) continue
					const digits = String(entry.cik_str).trim()
					if (!digits || !isDigitsOnly(digits)) continue
					const cik10 = digits.padStart(10, "0")
					const sym = String(entry.ticker).trim().toUpperCase()
					if (!sym) continue
					this.tickerToCik.set(sym, cik10)
					plainObj[sym] = cik10
					const underscored = sym.replaceAll("-", "_")
					if (underscored !== sym) {
						this.tickerToCik.set(underscored, cik10)
						plainObj[underscored] = cik10
					}
				}
				if (this.tickerToCik.size > 0) {
					this.cikMapLoadedAt = now
					if (db?.kv && typeof db.kv.set === "function") {
						db.kv.set("sec_ticker_cik_map", { updatedAt: now, map: plainObj })
					}
				}
			}
		} catch (err) {
			console.warn(`[SecSource] Failed to load SEC company_tickers.json: ${err.message}`)
		}
		return this.tickerToCik
	}

	resolveCik10(symbol) {
		if (!symbol) return null
		const raw = String(symbol).trim().toUpperCase()
		if (isDigitsOnly(raw)) return raw.padStart(10, "0")
		return this.tickerToCik.get(raw) || this.tickerToCik.get(raw.replaceAll("_", "-")) || this.tickerToCik.get(raw.replaceAll("-", "_")) || null
	}

	async fetchFilingSnippet(indexUrl, primaryDocUrlHint = null) {
		const headers = { "User-Agent": this.userAgent, "Accept": "text/html,application/xhtml+xml,text/plain" }
		try {
			let primaryDocUrl = primaryDocUrlHint || null
			let exhibitDocUrl = null
			if (indexUrl) {
				const idxRes = await fetch(indexUrl, { headers, signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000) })
				if (idxRes && idxRes.ok) {
					const idxHtml = await idxRes.text()
					if (idxHtml && idxHtml.toLowerCase().includes("<table")) {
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
							let cleanHref = hrefMatch[1].trim()
							if (cleanHref.toLowerCase().startsWith("/ix?doc=")) {
								cleanHref = cleanHref.slice(8).trim()
							}
							const hrefLower = cleanHref.toLowerCase()
							if (!hrefLower.endsWith(".htm") && !hrefLower.endsWith(".html") && !hrefLower.endsWith(".txt")) continue
							const docType = (cells[3] || cells[1] || "").trim().toUpperCase()
							const sizeDigits = cells[4] ? cells[4].replaceAll(",", "").trim() : ""
							const sizeBytes = sizeDigits && isDigitsOnly(sizeDigits) ? parseInt(sizeDigits, 10) : 0
							if (sizeBytes > 1500000) continue
							let fullUrl
							try {
								fullUrl = new URL(cleanHref, indexUrl).toString()
							} catch {
								continue
							}
							const baseDocType = docType.endsWith("/A") ? docType.slice(0, -2).trim() : docType
							if (!primaryDocUrl && this.snippetForms.has(baseDocType)) {
								primaryDocUrl = fullUrl
							} else if (!exhibitDocUrl && (docType === "EX-99.1" || docType.startsWith("EX-99.1 ")) && sizeBytes <= 1000000) {
								exhibitDocUrl = fullUrl
							}
						}
					}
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
			if (exhibitDocUrl) {
				const exRes = await fetch(exhibitDocUrl, { headers, signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000) })
				if (exRes && exRes.ok) {
					const exHtml = await exRes.text()
					const exText = extractSecDocumentText(exHtml, false, 1500)
					if (exText) snippets.push(`Exhibit 99.1: ${exText}`)
				}
			}
			return snippets.join("\n\n")
		} catch (err) {
			console.warn(`[SecSource] SEC filing body fetch skipped for [${indexUrl}]: ${err.message}`)
			return ""
		}
	}

	parseSubmissionsJson(payload, fallbackTicker = null) {
		if (!payload || typeof payload !== "object") return []
		const recent = payload.filings?.recent
		if (!recent || !Array.isArray(recent.accessionNumber)) return []
		const cikRaw = String(payload.cik || "").trim()
		if (!cikRaw || !isDigitsOnly(cikRaw)) return []
		const cikInt = String(Number(cikRaw))
		const entityTicker = (Array.isArray(payload.tickers) && payload.tickers.length > 0 && payload.tickers[0])
			? String(payload.tickers[0]).toUpperCase()
			: (fallbackTicker && !isDigitsOnly(fallbackTicker) ? String(fallbackTicker).toUpperCase() : null)
		const out = []
		const count = recent.accessionNumber.length
		for (let i = 0; i < count; i++) {
			const rawForm = String(recent.form?.[i] || "").trim().toUpperCase()
			if (!rawForm) continue
			const baseForm = rawForm.endsWith("/A") ? rawForm.slice(0, -2).trim() : rawForm
			if (!this.watchedForms.has(rawForm) && !this.watchedForms.has(baseForm)) continue
			const adsh = String(recent.accessionNumber[i] || "").trim()
			if (!adsh) continue
			const adshNoDash = adsh.replaceAll("-", "")
			const acceptStr = recent.acceptanceDateTime?.[i] || recent.filingDate?.[i] || ""
			const publishedAt = acceptStr ? Date.parse(acceptStr) : NaN
			const indexUrl = `https://www.sec.gov/Archives/edgar/data/${cikInt}/${adshNoDash}/${adsh}-index.htm`
			const primaryDoc = String(recent.primaryDocument?.[i] || "").trim()
			const docLower = primaryDoc.toLowerCase()
			const primaryDocUrl = (primaryDoc && (docLower.endsWith(".htm") || docLower.endsWith(".html") || docLower.endsWith(".txt")))
				? `https://www.sec.gov/Archives/edgar/data/${cikInt}/${adshNoDash}/${primaryDoc}`
				: null
			const rawItems = recent.items?.[i]
			const hasItems = Array.isArray(rawItems) ? rawItems.length > 0 : Boolean(rawItems && String(rawItems).trim())
			const summary = formatSecItemsSummary(rawForm, rawItems)
			const desc = recent.primaryDocDescription?.[i] && recent.primaryDocDescription[i].toUpperCase() !== rawForm ? recent.primaryDocDescription[i] : defaultFormLabel(rawForm)
			const titleBase = hasItems ? `${rawForm} - ${summary}` : `${rawForm} - ${desc}`
			const title = entityTicker && !titleBase.toUpperCase().includes(entityTicker)
				? `[SEC: ${entityTicker}] ${titleBase}`
				: titleBase
			out.push({
				title,
				form: rawForm,
				baseForm,
				url: indexUrl,
				primaryDocUrl,
				summary,
				publishedAt: Number.isFinite(publishedAt) ? publishedAt : Date.now()
			})
		}
		return out
	}

	async fetchArticles(options = {}) {
		const leafTopics = options.leafTopics || []
		if (!Array.isArray(leafTopics) || leafTopics.length === 0) return []
		const db = options.db || null
		const now = Date.now()
		const effectiveMaxAge = options.maxAgeMs || (options.respectSchedule ? this.maxAgeMs : (options.lookbackMs || this.maxAgeMs))
		const cutoff = now - effectiveMaxAge
		const batch = this.createBatchContext()
		const articles = []
		const instanceMap = new Map()
		for (const topic of leafTopics) {
			const entries = resolveTopicSourceEntries(topic, db)
			for (const entry of entries) {
				const rawUrl = entry?.url ? String(entry.url).trim() : ""
				if (!isSecSubmissionsSourceUrl(rawUrl)) continue
				const entryMaxMs = resolveMaxIntervalMs(entry)
				const expanded = interpolateTopicTemplate(rawUrl, topic)
				for (const concreteUrl of expanded) {
					if (!concreteUrl) continue
					let spec = instanceMap.get(concreteUrl)
					if (!spec) {
						spec = {
							instanceUrl: concreteUrl,
							symbol: extractSecSymbolFromUrl(concreteUrl),
							maxIntervalMs: entryMaxMs,
							templates: new Set()
						}
						instanceMap.set(concreteUrl, spec)
					} else if (entryMaxMs < spec.maxIntervalMs) {
						spec.maxIntervalMs = entryMaxMs
					}
					spec.templates.add(rawUrl.toLowerCase())
				}
			}
		}
		if (instanceMap.size === 0) return []
		const allInstanceUrls = Array.from(instanceMap.keys())
		const forceFetch = Boolean(options.forceFetch)
		const respectSchedule = Boolean(options.respectSchedule)
		if (db?.feeds && typeof db.feeds.syncUrls === "function") {
			db.feeds.syncUrls(
				Array.from(instanceMap.values()).map(function(s) { return { url: s.instanceUrl, maxIntervalMs: s.maxIntervalMs } }),
				"SEC"
			)
		}
		if (respectSchedule && !forceFetch && db?.feeds && typeof db.feeds.pruneOrphans === "function") {
			db.feeds.pruneOrphans(allInstanceUrls, ["SEC"])
		}
		const isLiveScheduledPoll = Boolean(respectSchedule && !forceFetch && !options.maxAgeMs && db?.feeds)
		const specsToFetch = []
		for (const spec of instanceMap.values()) {
			const row = (db?.feeds && typeof db.feeds.get === "function") ? db.feeds.get(spec.instanceUrl) : null
			spec.lastFetchedAt = row?.last_fetched_at || null
			spec.maxIntervalMs = Number(row?.max_interval_ms || spec.maxIntervalMs || DEFAULT_MAX_INTERVAL_MS)
			spec.watermarkAt = isLiveScheduledPoll
				? (Number(row?.watermark_at) || ((!row || !row.last_fetched_at) ? (now - Math.min(effectiveMaxAge, 2 * spec.maxIntervalMs)) : 0))
				: 0
			if (row && !this.httpCache.has(spec.instanceUrl) && (row.etag || row.last_modified)) {
				this.httpCache.set(spec.instanceUrl, {
					etag: row.etag || null,
					lastModified: row.last_modified || null,
					lastFetchedAt: row.last_fetched_at || now
				})
			}
			if (respectSchedule && !forceFetch && row && row.last_fetched_at && row.next_fetch_at > now) {
				continue
			}
			specsToFetch.push(spec)
		}
		if (specsToFetch.length === 0) return []
		const needsTickerResolution = specsToFetch.some(function(s) { return s.symbol && !isDigitsOnly(s.symbol) })
		if (needsTickerResolution) {
			await this.ensureTickerMap(db)
		}
		const fetchByCikUrl = new Map()
		let refreshedTickerMap = false
		for (const spec of specsToFetch) {
			let cik10 = this.resolveCik10(spec.symbol)
			if (!cik10 && !refreshedTickerMap && spec.symbol && !isDigitsOnly(spec.symbol) && (now - this.cikMapLoadedAt) > 60000) {
				refreshedTickerMap = true
				await this.ensureTickerMap(db, true)
				cik10 = this.resolveCik10(spec.symbol)
			}
			if (!cik10) {
				const errMsg = `Unresolved SEC ticker/CIK: ${spec.symbol || spec.instanceUrl}`
				console.warn(`[SecSource] ${errMsg}`)
				if (db?.feeds) db.feeds.recordFetchResult(spec.instanceUrl, { now, source_id: "SEC", status: 404, watermark_at: spec.watermarkAt || undefined, error: errMsg })
				continue
			}
			const submissionsUrl = `https://data.sec.gov/submissions/CIK${cik10}.json`
			if (!fetchByCikUrl.has(submissionsUrl)) {
				fetchByCikUrl.set(submissionsUrl, [])
			}
			fetchByCikUrl.get(submissionsUrl).push(spec)
		}
		const queue = new Queue({ concurrency: this.concurrency, autostart: false })
		for (const [submissionsUrl, specs] of fetchByCikUrl.entries()) {
			queue.push(async function() {
				const primarySpec = specs[0]
				if (!this.httpCache.has(submissionsUrl) && this.httpCache.has(primarySpec.instanceUrl)) {
					this.httpCache.set(submissionsUrl, this.httpCache.get(primarySpec.instanceUrl))
				}
				const headers = { "User-Agent": this.userAgent, "Accept": "application/json" }
				try {
					const { notModified, status, response: res } = await this.fetchWithConditionalCache(submissionsUrl, { headers, bypassCache: forceFetch })
					if (notModified) {
						const cc = res?.headers?.get?.("cache-control") || null
						for (const sp of specs) {
							if (db?.feeds) db.feeds.recordFetchResult(sp.instanceUrl, { now, source_id: "SEC", status: 304, newItems: 0, watermark_at: sp.watermarkAt || undefined, cache_control: cc })
						}
						return
					}
					if (!res || !res.ok) {
						const httpStatus = res?.status || status || 0
						const recordErrMsg = `HTTP ${httpStatus} (${res?.statusText || "Unknown"})`
						console.error(`[SecSource] Error fetching [${submissionsUrl}]: ${recordErrMsg}`)
						for (const sp of specs) {
							if (db?.feeds) db.feeds.recordFetchResult(sp.instanceUrl, { now, source_id: "SEC", status: httpStatus, watermark_at: sp.watermarkAt || undefined, error: recordErrMsg })
						}
						return
					}
					const payload = await res.json()
					const parsedFilings = this.parseSubmissionsJson(payload, primarySpec.symbol)
					const allTemplates = new Set()
					const allInstances = []
					for (const sp of specs) {
						allInstances.push(sp.instanceUrl.toLowerCase())
						for (const t of sp.templates) allTemplates.add(t)
					}
					let primaryTemplate = primarySpec.instanceUrl
					for (const t of primarySpec.templates) {
						if (t.startsWith("http://") || t.startsWith("https://")) {
							primaryTemplate = t
							break
						}
					}
					const originSources = Array.from(new Set([
						...allInstances,
						submissionsUrl.toLowerCase(),
						"sec.gov",
						...allTemplates
					]))
					let newItemCount = 0
					const hasUnwatermarkedEstablishedSpec = specs.some(function(s) { return !s.watermarkAt && Boolean(s.lastFetchedAt) })
					const minWatermarkAt = (!isLiveScheduledPoll || hasUnwatermarkedEstablishedSpec)
						? 0
						: Math.min(...specs.map(function(s) { return s.watermarkAt || 0 }))
					const specCutoff = minWatermarkAt > 0 ? Math.max(cutoff, minWatermarkAt) : cutoff
					for (const item of parsedFilings) {
						if (item.publishedAt < specCutoff) continue
						const art = {
							id: this.hashId(item.url),
							url: item.url,
							title: item.title,
							content: item.summary || item.title,
							source: "SEC EDGAR",
							published_at: item.publishedAt,
							sources: originSources,
							source_instance: primarySpec.instanceUrl,
							source_template: primaryTemplate,
							raw: item
						}
						if (this.isDuplicate(art, db, batch)) continue
						if (this.snippetForms.has(item.baseForm)) {
							const snippet = await this.fetchFilingSnippet(item.url, item.primaryDocUrl)
							if (snippet) {
								art.content = `${art.content}\n\n${snippet}`
							}
						}
						newItemCount++
						articles.push(art)
					}
					const cachedEntry = this.httpCache.get(submissionsUrl)
					const etag = cachedEntry?.etag || res.headers?.get?.("etag") || null
					const lastModified = cachedEntry?.lastModified || res.headers?.get?.("last-modified") || null
					const cacheControl = res.headers?.get?.("cache-control") || null
					for (const sp of specs) {
						if (etag || lastModified) {
							this.httpCache.set(sp.instanceUrl, { etag, lastModified, lastFetchedAt: now })
						}
						if (db?.feeds) {
							db.feeds.recordFetchResult(sp.instanceUrl, {
								now,
								source_id: "SEC",
								status: 200,
								newItems: newItemCount,
								watermark_at: sp.watermarkAt || undefined,
								etag,
								last_modified: lastModified,
								cache_control: cacheControl
							})
						}
					}
				} catch (err) {
					console.error(`[SecSource] Exception fetching [${submissionsUrl}]:`, err.stack || err.message)
					for (const sp of specs) {
						if (db?.feeds) db.feeds.recordFetchResult(sp.instanceUrl, { now, source_id: "SEC", status: 0, watermark_at: sp.watermarkAt || undefined, error: err.message })
					}
				}
			}.bind(this))
		}
		await queue.start()
		return articles
	}
}
