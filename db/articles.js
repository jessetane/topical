import { createHash } from "node:crypto"
import { parseTopicId, DEFAULT_OWNER } from "../topic.js"

export function normalizeKey (id, ownerId) {
	if (!id) throw new Error("Topic ID is required")
	if (ownerId !== undefined && ownerId !== null && !String(id).includes("/")) {
		return parseTopicId(ownerId ? `${ownerId}/${id}` : String(id))
	}
	return parseTopicId(String(id))
}

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS articles (
			id TEXT PRIMARY KEY,
			url TEXT,
			url_hash TEXT UNIQUE,
			fingerprint TEXT,
			title TEXT,
			content TEXT,
			source TEXT,
			author TEXT,
			sources TEXT,
			source_instance TEXT,
			source_template TEXT,
			published_at INTEGER,
			ingested_at INTEGER,
			raw TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_articles_published ON articles(published_at DESC);
		CREATE INDEX IF NOT EXISTS idx_articles_url_hash ON articles(url_hash);
		CREATE INDEX IF NOT EXISTS idx_articles_fingerprint ON articles(fingerprint);
	`)
	const articleCols = db.prepare("PRAGMA table_info(articles)").all().map(function(c) { return c.name })
	if (!articleCols.includes("source_instance")) {
		db.exec("ALTER TABLE articles ADD COLUMN source_instance TEXT;")
	}
	if (!articleCols.includes("source_template")) {
		db.exec("ALTER TABLE articles ADD COLUMN source_template TEXT;")
	}
	if (!articleCols.includes("author")) {
		db.exec("ALTER TABLE articles ADD COLUMN author TEXT;")
	}
	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_articles_source_instance ON articles(source_instance);
		CREATE INDEX IF NOT EXISTS idx_articles_source_template ON articles(source_template);
	`)
}

export function normalizeTitle (title) {
	if (!title) return ""
	return title.replace(/^(\[[^\]]+\]\s*)+/, "").trim()
}

export function computeFingerprint (title, content) {
	const cleanTitle = normalizeTitle(title).toLowerCase()
	const cleanContent = (content || "").trim().slice(0, 200).toLowerCase()
	return createHash("sha256").update(cleanTitle + ":" + cleanContent).digest("hex")
}

export function computeUrlHash (url) {
	if (!url) return null
	return createHash("sha256").update(url.trim()).digest("hex")
}

export function hydrateArticleRow (row) {
	if (!row) return null
	if (row.seq !== undefined) row.seq = Number(row.seq)
	try {
		row.sources = JSON.parse(row.sources || "[]")
	} catch {
		row.sources = []
	}
	try {
		row.raw = row.raw ? (typeof row.raw === "string" ? JSON.parse(row.raw) : row.raw) : {}
	} catch {
		row.raw = {}
	}
	row.author = row.author || row.raw?.author || null
	return row
}

export function createArticles (db) {
	init(db)
	const stmts = {
		findArticleById: db.prepare("SELECT rowid AS seq, id FROM articles WHERE id = ?"),
		findArticleByUrlHash: db.prepare("SELECT rowid AS seq, id FROM articles WHERE url_hash = ?"),
		findArticleByFingerprint: db.prepare("SELECT rowid AS seq, id FROM articles WHERE fingerprint = ?")
	}
	return {
		stmts: stmts,
		normalizeTitle: normalizeTitle,
		computeFingerprint: computeFingerprint,
		computeUrlHash: computeUrlHash,
		insert: function(article) { return insert(db, article) },
		get: function(id) { return get(db, id) },
		getById: function(id) { return get(db, id) },
		getMaxSeq: function() { return getMaxSeq(db) },
		getLatestPublishedAt: function(source) { return getLatestPublishedAt(db, source) },
		updateSources: function(id, sources) { return updateSources(db, id, sources) },
		getArticlesForTopic: function(topicId, ownerId, limit, since, offset) { return getArticlesForTopic(db, topicId, ownerId, limit, since, offset) },
		getArticles: function(limitOrOptions, options) { return getArticles(db, limitOrOptions, options) },
		getRecent: function(limit, options) { return getArticles(db, limit, options) }
	}
}

export function getMaxSeq (db) {
	const row = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS max_seq FROM articles").get()
	return row ? Number(row.max_seq) : 0
}

export function insert (db, article) {
	if (article.id) {
		const existingById = db.prepare("SELECT rowid AS seq, id FROM articles WHERE id = ?").get(article.id)
		if (existingById) return { inserted: false, reason: "duplicate_id", id: existingById.id, seq: Number(existingById.seq) }
	}
	const urlHash = computeUrlHash(article.url)
	const fingerprint = computeFingerprint(article.title, article.content)
	if (urlHash) {
		const existingByUrl = db.prepare("SELECT rowid AS seq, id FROM articles WHERE url_hash = ?").get(urlHash)
		if (existingByUrl) return { inserted: false, reason: "duplicate_url", id: existingByUrl.id, seq: Number(existingByUrl.seq) }
	}
	if (fingerprint) {
		const existingByFp = db.prepare("SELECT rowid AS seq, id FROM articles WHERE fingerprint = ?").get(fingerprint)
		if (existingByFp) return { inserted: false, reason: "duplicate_fingerprint", id: existingByFp.id, seq: Number(existingByFp.seq) }
	}
	const id = article.id || createHash("sha256").update(fingerprint + ":" + (article.published_at || Date.now())).digest("hex").slice(0, 16)
	const now = Date.now()
	const rawSources = Array.isArray(article.sources) ? article.sources : (article.sources ? [article.sources] : (article.source ? [article.source] : []))
	const sourcesStr = JSON.stringify(rawSources)
	const rawObj = (article.raw && typeof article.raw === "object") ? { ...article.raw } : {}
	const author = article.author || rawObj.author || null
	if (author && !rawObj.author) rawObj.author = author
	const rawStr = typeof article.raw === "string" ? article.raw : JSON.stringify(rawObj)
	const sourceInstance = article.source_instance || null
	const sourceTemplate = article.source_template || null
	const res = db.prepare(`
		INSERT INTO articles (id, url, url_hash, fingerprint, title, content, source, author, sources, source_instance, source_template, published_at, ingested_at, raw)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO NOTHING
	`).run(
		id,
		article.url || null,
		urlHash,
		fingerprint,
		article.title || "",
		article.content || "",
		article.source || "unknown",
		author,
		sourcesStr,
		sourceInstance,
		sourceTemplate,
		article.published_at || now,
		now,
		rawStr
	)
	if (res.changes === 0) {
		return { inserted: false, reason: "duplicate_conflict", id, seq: 0 }
	}
	return { inserted: true, id, seq: Number(res.lastInsertRowid) }
}

export function get (db, id) {
	const row = db.prepare("SELECT rowid AS seq, * FROM articles WHERE id = ?").get(id)
	return hydrateArticleRow(row)
}

export function getLatestPublishedAt (db, source = null) {
	if (source) {
		const row = db.prepare("SELECT MAX(published_at) as max_pub FROM articles WHERE source = ?").get(source)
		return row ? row.max_pub : null
	}
	const row = db.prepare("SELECT MAX(published_at) as max_pub FROM articles").get()
	return row ? row.max_pub : null
}

export function updateSources (db, id, sources) {
	if (!id || !Array.isArray(sources)) return
	const str = JSON.stringify(sources)
	db.prepare("UPDATE articles SET sources = ? WHERE id = ?").run(str, id)
}

export function getArticles (db, limitOrOptions = 50, options = {}) {
	let opts = options
	let lim = 50
	if (typeof limitOrOptions === "number") {
		lim = limitOrOptions
		opts = options || {}
	} else if (limitOrOptions && typeof limitOrOptions === "object") {
		lim = limitOrOptions.limit || 50
		opts = limitOrOptions
	}
	const limit = Math.min(200, Math.max(1, parseInt(lim || 50, 10)))
	const offset = Math.max(0, parseInt(opts.offset || 0, 10))
	const since = opts.since !== undefined && opts.since !== null ? Number(opts.since) : null
	if (opts.topicId || opts.topic) {
		const rawTopic = opts.topicId || opts.topic
		const parsed = normalizeKey(rawTopic, opts.ownerId)
		let query = `
			SELECT DISTINCT a.rowid AS seq, a.*
			FROM articles a
			JOIN logs l ON a.id = l.article_id AND l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed'
		`
		const params = [parsed.owner_id, parsed.id]
		if (since !== null) {
			query += ` AND COALESCE(a.ingested_at, a.published_at, 0) >= ?`
			params.push(since)
		}
		query += ` ORDER BY COALESCE(a.ingested_at, a.published_at, 0) DESC, a.id DESC LIMIT ? OFFSET ?`
		params.push(limit, offset)
		const rows = db.prepare(query).all(...params)
		return rows.map(hydrateArticleRow)
	}
	let query = `
		SELECT a.rowid AS seq, a.*
		FROM articles a
	`
	const params = []
	if (since !== null) {
		query += ` WHERE COALESCE(a.ingested_at, a.published_at, 0) >= ?`
		params.push(since)
	}
	query += ` ORDER BY COALESCE(a.ingested_at, a.published_at, 0) DESC, a.id DESC LIMIT ? OFFSET ?`
	params.push(limit, offset)
	const rows = db.prepare(query).all(...params)
	return rows.map(hydrateArticleRow)
}

export function getArticlesForTopic (db, topicId, ownerId = DEFAULT_OWNER, limit = 50, since = null, offset = 0) {
	return getArticles(db, { topicId, ownerId, limit, since, offset })
}

export function getRecent (db, limit = 50, options = {}) {
	return getArticles(db, { ...options, limit })
}