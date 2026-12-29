import { createHash } from "node:crypto"
import { DEFAULT_MAX_INTERVAL_MS } from "../db/feeds.js"

export function matchSource(url, sources) {
	if (typeof url !== "string" || !Array.isArray(sources)) return null
	const trimmed = url.trim()
	if (!trimmed) return null
	for (const source of sources) {
		if (source && typeof source.matchesUrl === "function" && source.matchesUrl(trimmed)) {
			return source
		}
	}
	return null
}

export class BoundedCache {
	constructor(maxSize = 1000) {
		this.maxSize = maxSize
		this.cache = new Map()
	}
	has(key) {
		return this.cache.has(key)
	}
	get(key) {
		if (!this.cache.has(key)) return undefined
		const val = this.cache.get(key)
		this.cache.delete(key)
		this.cache.set(key, val)
		return val
	}
	set(key, val) {
		if (this.cache.has(key)) {
			this.cache.delete(key)
		} else if (this.cache.size >= this.maxSize) {
			const firstKey = this.cache.keys().next().value
			this.cache.delete(firstKey)
		}
		this.cache.set(key, val)
	}
}

export class BaseSource {
	static sourceId = null
	static allowDomainMatch = true
	static scheduled = true

	static matchesUrl() {
		return false
	}

	constructor(name, options = {}) {
		this.name = name
		this.sourceId = options.sourceId || this.constructor.sourceId || name
		this.maxAgeMs = options.maxAgeMs || 24 * 60 * 60 * 1000
		this.fetchTimeoutMs = options.fetchTimeoutMs || 15000
		this.slowFetchMs = options.slowFetchMs !== undefined ? options.slowFetchMs : 3000
		this.httpCache = new BoundedCache(1000) // url -> { etag, lastModified, lastFetchedAt }
	}

	get allowDomainMatch() {
		return this.constructor.allowDomainMatch !== false
	}

	get scheduled() {
		return this.constructor.scheduled !== false
	}

	matchesUrl(url) {
		return this.constructor.matchesUrl(url)
	}

	prepareDueSpecs(specs = [], options = {}) {
		const db = options.db || null
		const now = options.now || Date.now()
		const forceFetch = Boolean(options.forceFetch)
		const respectSchedule = Boolean(options.respectSchedule)
		const effectiveMaxAge = options.maxAgeMs || (respectSchedule ? this.maxAgeMs : (options.lookbackMs || this.maxAgeMs))
		const cutoff = now - effectiveMaxAge
		const isLiveScheduledPoll = Boolean(respectSchedule && !forceFetch && !options.maxAgeMs && db?.feeds)
		const dueSpecs = []
		for (const spec of specs) {
			const row = (db?.feeds && typeof db.feeds.get === "function") ? db.feeds.get(spec.url) : null
			const lastFetchedAt = row?.last_fetched_at || null
			const maxIntervalMs = Number(row?.max_interval_ms || spec.maxIntervalMs || DEFAULT_MAX_INTERVAL_MS)
			const watermarkAt = isLiveScheduledPoll
				? (Number(row?.watermark_at) || ((!row || !row.last_fetched_at) ? (now - Math.min(effectiveMaxAge, 2 * maxIntervalMs)) : 0))
				: 0
			if (respectSchedule && !forceFetch && row && row.last_fetched_at && row.next_fetch_at > now) {
				continue
			}
			if (row && !this.httpCache.has(spec.url) && (row.etag || row.last_modified)) {
				this.httpCache.set(spec.url, {
					etag: row.etag || null,
					lastModified: row.last_modified || null,
					lastFetchedAt: row.last_fetched_at || now
				})
			}
			dueSpecs.push({ ...spec, lastFetchedAt, maxIntervalMs, watermarkAt })
		}
		return { dueSpecs, now, cutoff, effectiveMaxAge, isLiveScheduledPoll }
	}

	async fetchArticles(options = {}) {
		throw new Error("fetchArticles must be implemented by concrete feed source")
	}

	createBatchContext() {
		return { seenIds: new Set(), seenUrls: new Set() }
	}

	// Conditional HTTP Fetch Helper
	// Injects If-None-Match (ETag) and If-Modified-Since (Last-Modified) headers,
	// short-circuits on HTTP 304 Not Modified, and when hashBody is set also skips
	// unchanged 200 responses via SHA-256 while preserving the real HTTP status
	async fetchWithConditionalCache(url, options = {}) {
		const cached = this.httpCache.get(url)
		const headers = { ...(options.headers || {}) }
		if (cached && !options.bypassCache) {
			if (cached.etag && !headers["If-None-Match"] && !headers["if-none-match"]) {
				headers["If-None-Match"] = cached.etag
			}
			if (cached.lastModified && !headers["If-Modified-Since"] && !headers["if-modified-since"]) {
				headers["If-Modified-Since"] = cached.lastModified
			}
		}
		const { bypassCache = false, hashBody = false, cutoff = 0, ...fetchOpts } = options
		const signal = fetchOpts.signal || AbortSignal.timeout(this.fetchTimeoutMs || 15000)
		const fetchStart = Date.now()
		const res = await fetch(url, { ...fetchOpts, headers, signal })
		const fetchMs = Date.now() - fetchStart
		if (this.slowFetchMs > 0 && fetchMs >= this.slowFetchMs) {
			console.warn(`[${this.name}] Slow fetch (${fetchMs}ms, HTTP ${res.status}): ${url}`)
		}
		if (res.status === 304) {
			if (res.body) await res.arrayBuffer().catch(function () {})
			return { notModified: true, status: 304, body: null, response: res }
		}
		if (res.ok) {
			const etag = res.headers?.get?.("etag") || null
			const lastModified = res.headers?.get?.("last-modified") || null
			const nextEntry = {
				etag: etag || (cached ? cached.etag : null),
				lastModified: lastModified || (cached ? cached.lastModified : null),
				bodyHash: cached?.bodyHash || null,
				bodyCutoff: cached?.bodyCutoff ?? Infinity,
				lastFetchedAt: Date.now()
			}
			if (hashBody) {
				const body = Buffer.from(await res.arrayBuffer())
				const bodyHash = createHash("sha256").update(body).digest("hex")
				const unchanged = !bypassCache && nextEntry.bodyHash === bodyHash && cutoff >= nextEntry.bodyCutoff
				nextEntry.bodyHash = bodyHash
				if (!unchanged) nextEntry.bodyCutoff = cutoff
				this.httpCache.set(url, nextEntry)
				if (unchanged) {
					return { notModified: true, status: res.status, body: null, response: res }
				}
				return { notModified: false, status: res.status, body, response: res }
			}
			if (etag || lastModified) {
				this.httpCache.set(url, nextEntry)
			}
		} else {
			if (res.body) await res.arrayBuffer().catch(function () {})
		}
		return { notModified: false, status: res.status, body: null, response: res }
	}

	// Pre-filter check: returns true if the store already contains this article
	// Sources can call this to skip articles before returning them, avoiding
	// unnecessary insertArticle calls and downstream router/scorer token usage
	isKnownArticle(db, article) {
		if (!db || !article) return false
		const articlesDb = db.articles
		if (article.id && articlesDb.stmts?.findArticleById?.get(article.id)) return true
		if (article.url && typeof articlesDb.computeUrlHash === "function") {
			const urlHash = articlesDb.computeUrlHash(article.url)
			if (urlHash && articlesDb.stmts?.findArticleByUrlHash?.get(urlHash)) return true
		}
		if (typeof articlesDb.computeFingerprint === "function") {
			const fp = articlesDb.computeFingerprint(article.title, article.content)
			if (fp && articlesDb.stmts?.findArticleByFingerprint?.get(fp)) return true
		}
		return false
	}

	// Unified deduplication: checks in-batch context and db persistence
	isDuplicate(article, db = null, batch = null) {
		if (!article) return true
		if (batch) {
			if (article.id && batch.seenIds && batch.seenIds.has(article.id)) return true
			if (article.url && batch.seenUrls && batch.seenUrls.has(article.url)) return true
		}
		if (this.isKnownArticle(db, article)) return true
		if (batch) {
			if (article.id && batch.seenIds) batch.seenIds.add(article.id)
			if (article.url && batch.seenUrls) batch.seenUrls.add(article.url)
		}
		return false
	}
}
