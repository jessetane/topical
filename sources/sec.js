import { createHash } from "node:crypto"
import { BaseSource } from "./base.js"
import { loadSourceConfig, resolveUserAgent } from "../config.js"
import { decodeHtmlEntities, cleanHtmlText } from "./article_text.js"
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
	static sourceId = "SEC"
	static allowDomainMatch = false

	static matchesUrl(rawUrl) {
		return extractSecSymbolFromUrl(rawUrl) !== null
	}

	constructor(userAgent = null) {
		super("SEC_EDGAR", { sourceId: SecSource.sourceId })
		this.maxAgeMs = 24 * 60 * 60 * 1000
		this.userAgent = resolveUserAgent(userAgent, { envVar: "SEC_USER_AGENT", configValue: secConfig.user_agent })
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
			if (!this.httpCache.has(this.tickersUrl) && (cached.etag || cached.lastModified)) {
				this.httpCache.set(this.tickersUrl, {
					etag: cached.etag || null,
					lastModified: cached.lastModified || null,
					lastFetchedAt: cached.updatedAt || now
				})
			}
			if (cached.updatedAt && (now - cached.updatedAt) < CIK_MAP_TTL_MS) {
				this.cikMapLoadedAt = cached.updatedAt
				return this.tickerToCik
			}
		}
		try {
			const { notModified, response: res } = await this.fetchWithConditionalCache(this.tickersUrl, {
				headers: { "User-Agent": this.userAgent, "Accept": "application/json" },
				bypassCache: force,
				signal: AbortSignal.timeout(this.fetchTimeoutMs || 10000)
			})
			if (notModified) {
				if (this.tickerToCik.size > 0) this.cikMapLoadedAt = now
				return this.tickerToCik
			}
			if (res && res.ok) {
				const body = Buffer.from(await res.arrayBuffer())
				if (this.isUnchangedBody(this.tickersUrl, body, { force })) {
					if (this.tickerToCik.size > 0) this.cikMapLoadedAt = now
					return this.tickerToCik
				}
				const raw = JSON.parse(body.toString("utf8"))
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
					const cachedEntry = this.httpCache.get(this.tickersUrl)
					const etag = cachedEntry?.etag || res.headers?.get?.("etag") || null
					const lastModified = cachedEntry?.lastModified || res.headers?.get?.("last-modified") || null
					if (db?.kv && typeof db.kv.set === "function") {
						db.kv.set("sec_ticker_cik_map", { updatedAt: now, etag, lastModified, map: plainObj })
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

	parseSubmissionsJson(payload, fallbackTicker = null, cutoffMs = 0) {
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
			const acceptStr = recent.acceptanceDateTime?.[i] || recent.filingDate?.[i] || ""
			const parsedPublishedAt = acceptStr ? Date.parse(acceptStr) : NaN
			const publishedAt = Number.isFinite(parsedPublishedAt) ? parsedPublishedAt : Date.now()
			if (cutoffMs > 0 && publishedAt < cutoffMs) continue
			const adshNoDash = adsh.replaceAll("-", "")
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
			const detail = hasItems ? summary : desc
			const titleBase = `${rawForm} - ${detail}`
			const title = entityTicker && !titleBase.toUpperCase().includes(entityTicker)
				? `[SEC: ${entityTicker}] ${titleBase}`
				: titleBase
			const filingDate = String(recent.filingDate?.[i] || "").trim() || new Date(publishedAt).toISOString().slice(0, 10)
			const issuerLabel = entityTicker || `CIK ${cikInt}`
			const contentHeader = filingDate
				? `${issuerLabel} ${rawForm} filed ${filingDate} (${adsh}): ${detail}`
				: `${issuerLabel} ${rawForm} (${adsh}): ${detail}`
			out.push({
				title,
				form: rawForm,
				baseForm,
				url: indexUrl,
				primaryDocUrl,
				summary,
				contentHeader,
				publishedAt
			})
		}
		return out
	}

	async fetchArticles(options = {}) {
		if (!Array.isArray(options.specs)) {
			throw new TypeError("SecSource.fetchArticles requires partitioned options.specs array")
		}
		if (options.specs.length === 0) return []
		const db = options.db || null
		const forceFetch = Boolean(options.forceFetch)
		const batch = this.createBatchContext()
		const articles = []
		const { dueSpecs, now, cutoff, isLiveScheduledPoll } = this.prepareDueSpecs(options.specs, options)
		if (dueSpecs.length === 0) return []
		const specsToFetch = dueSpecs.map(function (spec) {
			return {
				...spec,
				instanceUrl: spec.url,
				symbol: extractSecSymbolFromUrl(spec.url)
			}
		})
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
				if (db?.feeds) db.feeds.recordFetchResult(spec.instanceUrl, { now, source_id: this.sourceId, status: 404, watermark_at: spec.watermarkAt || undefined, error: errMsg })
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
				const hasUnwatermarkedEstablishedSpec = specs.some(function(s) { return !s.watermarkAt && Boolean(s.lastFetchedAt) })
				const minWatermarkAt = (!isLiveScheduledPoll || hasUnwatermarkedEstablishedSpec)
					? 0
					: Math.min(...specs.map(function(s) { return s.watermarkAt || 0 }))
				const specCutoff = minWatermarkAt > 0 ? Math.max(cutoff, minWatermarkAt) : cutoff
				try {
					const { notModified, status, response: res } = await this.fetchWithConditionalCache(submissionsUrl, { headers, bypassCache: forceFetch })
					if (notModified) {
						const cc = res?.headers?.get?.("cache-control") || null
						for (const sp of specs) {
							if (db?.feeds) db.feeds.recordFetchResult(sp.instanceUrl, { now, source_id: this.sourceId, status: 304, newItems: 0, watermark_at: sp.watermarkAt || undefined, cache_control: cc })
						}
						return
					}
					if (!res || !res.ok) {
						const httpStatus = res?.status || status || 0
						const recordErrMsg = `HTTP ${httpStatus} (${res?.statusText || "Unknown"})`
						console.error(`[SecSource] Error fetching [${submissionsUrl}]: ${recordErrMsg}`)
						for (const sp of specs) {
							if (db?.feeds) db.feeds.recordFetchResult(sp.instanceUrl, { now, source_id: this.sourceId, status: httpStatus, watermark_at: sp.watermarkAt || undefined, error: recordErrMsg })
						}
						return
					}
					const body = Buffer.from(await res.arrayBuffer())
					const cachedEntry = this.httpCache.get(submissionsUrl)
					const etag = cachedEntry?.etag || res.headers?.get?.("etag") || null
					const lastModified = cachedEntry?.lastModified || res.headers?.get?.("last-modified") || null
					const cacheControl = res.headers?.get?.("cache-control") || null
					if (this.isUnchangedBody(submissionsUrl, body, { cutoff: specCutoff, force: forceFetch })) {
						for (const sp of specs) {
							if (db?.feeds) db.feeds.recordFetchResult(sp.instanceUrl, { now, source_id: this.sourceId, status: res.status, newItems: 0, watermark_at: sp.watermarkAt || undefined, etag, last_modified: lastModified, cache_control: cacheControl })
						}
						return
					}
					const payload = JSON.parse(body.toString("utf8"))
					const parsedFilings = this.parseSubmissionsJson(payload, primarySpec.symbol, specCutoff)
					const allTemplates = new Set()
					const allInstances = []
					for (const sp of specs) {
						allInstances.push(sp.instanceUrl.toLowerCase())
						for (const t of sp.templates) allTemplates.add(t)
					}
					const primaryTemplate = primarySpec.primaryTemplate || primarySpec.instanceUrl
					const originSources = Array.from(new Set([
						...allInstances,
						submissionsUrl.toLowerCase(),
						"sec.gov",
						...allTemplates
					]))
					let newItemCount = 0
					for (const item of parsedFilings) {
						const art = {
							id: this.hashId(item.url),
							url: item.url,
							title: item.title,
							content: item.contentHeader || item.summary || item.title,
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
					for (const sp of specs) {
						if (etag || lastModified) {
							this.httpCache.set(sp.instanceUrl, { etag, lastModified, lastFetchedAt: now })
						}
						if (db?.feeds) {
							db.feeds.recordFetchResult(sp.instanceUrl, {
								now,
								source_id: this.sourceId,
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
						if (db?.feeds) db.feeds.recordFetchResult(sp.instanceUrl, { now, source_id: this.sourceId, status: 0, watermark_at: sp.watermarkAt || undefined, error: err.message })
					}
				}
			}.bind(this))
		}
		await queue.start()
		return articles
	}
}
