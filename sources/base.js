import { resolveTopicSourceEntries, interpolateTopicTemplate, isSourceUri } from "./url.js"
import { resolveMaxIntervalMs, DEFAULT_MAX_INTERVAL_MS } from "../db/feeds.js"

export function matchSource (url, sources) {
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

	static matchesUrl () {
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

	get allowDomainMatch () {
		return this.constructor.allowDomainMatch !== false
	}

	matchesUrl (url) {
		return this.constructor.matchesUrl(url)
	}

	ownsUrl (url, peerSources = null) {
		if (Array.isArray(peerSources) && peerSources.length > 0) {
			const owner = matchSource(url, peerSources)
			return owner === this || owner === this.constructor
		}
		return this.matchesUrl(url)
	}

	collectScheduledFeeds (options = {}) {
		const leafTopics = options.leafTopics || []
		const db = options.db || null
		const now = options.now || Date.now()
		const forceFetch = Boolean(options.forceFetch)
		const respectSchedule = Boolean(options.respectSchedule)
		const effectiveMaxAge = options.maxAgeMs || (respectSchedule ? this.maxAgeMs : (options.lookbackMs || this.maxAgeMs))
		const cutoff = now - effectiveMaxAge
		const isLiveScheduledPoll = Boolean(respectSchedule && !forceFetch && !options.maxAgeMs && db?.feeds)
		const specMap = new Map()
		for (const topic of leafTopics) {
			const entries = resolveTopicSourceEntries(topic, db)
			for (const entry of entries) {
				const rawUrl = entry?.url ? String(entry.url).trim() : ""
				if (!rawUrl || !this.ownsUrl(rawUrl, options.sources)) continue
				const entryMaxMs = resolveMaxIntervalMs(entry)
				const isPlatform = Boolean(entry.isPlatform)
				const expanded = interpolateTopicTemplate(rawUrl, topic)
				for (const concreteUrl of expanded) {
					if (!concreteUrl) continue
					let spec = specMap.get(concreteUrl)
					if (!spec) {
						spec = {
							url: concreteUrl,
							maxIntervalMs: entryMaxMs,
							isPlatform,
							templates: new Set(),
							primaryTemplate: concreteUrl,
							lastFetchedAt: null,
							watermarkAt: 0
						}
						specMap.set(concreteUrl, spec)
					} else {
						if (entryMaxMs < spec.maxIntervalMs) spec.maxIntervalMs = entryMaxMs
						if (isPlatform) spec.isPlatform = true
					}
					spec.templates.add(rawUrl.toLowerCase())
				}
			}
		}
		const allSpecs = Array.from(specMap.values())
		const allUrls = allSpecs.map(function (s) { return s.url })
		for (const spec of allSpecs) {
			for (const tpl of spec.templates) {
				if (isSourceUri(tpl)) {
					spec.primaryTemplate = tpl
					break
				}
			}
		}
		if (db?.feeds && typeof db.feeds.syncUrls === "function" && allSpecs.length > 0) {
			db.feeds.syncUrls(
				allSpecs.map(function (s) { return { url: s.url, maxIntervalMs: s.maxIntervalMs } }),
				this.sourceId
			)
		}
		if (respectSchedule && !forceFetch && db?.feeds && typeof db.feeds.pruneOrphans === "function") {
			db.feeds.pruneOrphans(allUrls, [this.sourceId])
		}
		const dueSpecs = []
		for (const spec of allSpecs) {
			const row = (db?.feeds && typeof db.feeds.get === "function") ? db.feeds.get(spec.url) : null
			spec.lastFetchedAt = row?.last_fetched_at || null
			spec.maxIntervalMs = Number(row?.max_interval_ms || spec.maxIntervalMs || DEFAULT_MAX_INTERVAL_MS)
			spec.watermarkAt = isLiveScheduledPoll
				? (Number(row?.watermark_at) || ((!row || !row.last_fetched_at) ? (now - Math.min(effectiveMaxAge, 2 * spec.maxIntervalMs)) : 0))
				: 0
			if (row && !this.httpCache.has(spec.url) && (row.etag || row.last_modified)) {
				this.httpCache.set(spec.url, {
					etag: row.etag || null,
					lastModified: row.last_modified || null,
					lastFetchedAt: row.last_fetched_at || now
				})
			}
			if (respectSchedule && !forceFetch && row && row.last_fetched_at && row.next_fetch_at > now) {
				continue
			}
			dueSpecs.push(spec)
		}
		return { allSpecs, dueSpecs, now, cutoff, effectiveMaxAge, isLiveScheduledPoll }
	}

	async fetchArticles(options = {}) {
		throw new Error("fetchArticles must be implemented by concrete feed source")
	}

	createBatchContext() {
		return { seenIds: new Set(), seenUrls: new Set() }
	}

	// Conditional HTTP Fetch Helper
	// Injects If-None-Match (ETag) and If-Modified-Since (Last-Modified) headers
	// and cleanly short-circuits on HTTP 304 Not Modified without downloading or parsing payloads
	async fetchWithConditionalCache (url, options = {}) {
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
		const { bypassCache: _bypassCache, ...fetchOpts } = options
		const signal = fetchOpts.signal || AbortSignal.timeout(this.fetchTimeoutMs || 15000)
		const fetchStart = Date.now()
		const res = await fetch(url, { ...fetchOpts, headers, signal })
		const fetchMs = Date.now() - fetchStart
		if (this.slowFetchMs > 0 && fetchMs >= this.slowFetchMs) {
			console.warn(`[${this.name}] Slow fetch (${fetchMs}ms, HTTP ${res.status}): ${url}`)
		}
		if (res.status === 304) {
			if (res.body) await res.arrayBuffer().catch(function () {})
			return { notModified: true, status: 304, response: res }
		}
		if (res.ok) {
			const etag = res.headers?.get?.("etag") || null
			const lastModified = res.headers?.get?.("last-modified") || null
			if (etag || lastModified) {
				this.httpCache.set(url, {
					etag: etag || (cached ? cached.etag : null),
					lastModified: lastModified || (cached ? cached.lastModified : null),
					lastFetchedAt: Date.now()
				})
			}
		} else {
			if (res.body) await res.arrayBuffer().catch(function () {})
		}
		return { notModified: false, status: res.status, response: res }
	}

	// Pre-filter check: returns true if the store already contains this article
	// Sources can call this to skip articles before returning them, avoiding
	// unnecessary insertArticle calls and downstream router/scorer token usage
	isKnownArticle(db, article) {
		if (!db || !article) return false
		const articlesDb = db.articles || db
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
