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
	constructor(name, options = {}) {
		this.name = name
		this.fetchTimeoutMs = options.fetchTimeoutMs || 15000
		this.slowFetchMs = options.slowFetchMs !== undefined ? options.slowFetchMs : 3000
		this.httpCache = new BoundedCache(1000) // url -> { etag, lastModified, lastFetchedAt }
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
