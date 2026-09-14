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
			sources TEXT,
			published_at INTEGER,
			ingested_at INTEGER,
			raw TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_articles_published ON articles(published_at DESC);
		CREATE INDEX IF NOT EXISTS idx_articles_url_hash ON articles(url_hash);
		CREATE INDEX IF NOT EXISTS idx_articles_fingerprint ON articles(fingerprint);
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
	return row
}

export function createArticles (db) {
	init(db)
	return {
		normalizeTitle: normalizeTitle,
		computeFingerprint: computeFingerprint,
		computeUrlHash: computeUrlHash,
		insert: function(article) { return insert(db, article) },
		get: function(id) { return get(db, id) },
		getLatestPublishedAt: function(source) { return getLatestPublishedAt(db, source) },
		updateSources: function(id, sources) { return updateSources(db, id, sources) },
		getArticlesForTopic: function(topicId, ownerId, limit, since, offset) { return getArticlesForTopic(db, topicId, ownerId, limit, since, offset) },
		getRecent: function(limit, options) { return getRecent(db, limit, options) }
	}
}

export function insert (db, article) {
	if (article.id) {
		const existingById = db.prepare("SELECT id FROM articles WHERE id = ?").get(article.id)
		if (existingById) return { inserted: false, reason: "duplicate_id", id: existingById.id }
	}
	const urlHash = computeUrlHash(article.url)
	const fingerprint = computeFingerprint(article.title, article.content)
	if (urlHash) {
		const existingByUrl = db.prepare("SELECT id FROM articles WHERE url_hash = ?").get(urlHash)
		if (existingByUrl) return { inserted: false, reason: "duplicate_url", id: existingByUrl.id }
	}
	if (fingerprint) {
		const existingByFp = db.prepare("SELECT id FROM articles WHERE fingerprint = ?").get(fingerprint)
		if (existingByFp) return { inserted: false, reason: "duplicate_fingerprint", id: existingByFp.id }
	}
	const id = article.id || createHash("sha256").update(fingerprint + ":" + (article.published_at || Date.now())).digest("hex").slice(0, 16)
	const now = Date.now()
	const sourcesStr = JSON.stringify(article.sources || [])
	const rawStr = typeof article.raw === "object" ? JSON.stringify(article.raw) : (article.raw || "{}")
	const res = db.prepare(`
		INSERT INTO articles (id, url, url_hash, fingerprint, title, content, source, sources, published_at, ingested_at, raw)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO NOTHING
	`).run(
		id,
		article.url || null,
		urlHash,
		fingerprint,
		article.title || "",
		article.content || "",
		article.source || "unknown",
		sourcesStr,
		article.published_at || now,
		now,
		rawStr
	)
	if (res.changes === 0) {
		return { inserted: false, reason: "duplicate_conflict", id }
	}
	return { inserted: true, id }
}

export function get (db, id) {
	const row = db.prepare("SELECT * FROM articles WHERE id = ?").get(id)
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

export function getArticlesForTopic (db, topicId, ownerId = DEFAULT_OWNER, limit = 50, since = null, offset = 0) {
	const parsed = normalizeKey(topicId, ownerId)
	const lim = Math.min(200, Math.max(1, parseInt(limit || 50, 10)))
	const off = Math.max(0, parseInt(offset || 0, 10))
	let query = `
		SELECT a.*, e.created_at as evaluated_at, e.significance, e.reason, e.score_delta
		FROM articles a
		LEFT JOIN (
			SELECT article_id, created_at, significance, reason, score_delta,
			       ROW_NUMBER() OVER (PARTITION BY article_id ORDER BY created_at DESC) as rn
			FROM evaluation_logs
			WHERE owner_id = ? AND topic_id = ?
		) e ON a.id = e.article_id AND e.rn = 1
		LEFT JOIN routing_logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.matched = 1
		WHERE (r.article_id IS NOT NULL OR e.article_id IS NOT NULL)
	`
	const params = [parsed.owner_id, parsed.id, parsed.owner_id, parsed.id]
	if (since !== null && since !== undefined) {
		query += ` AND COALESCE(e.created_at, r.created_at, a.published_at, a.ingested_at, 0) >= ?`
		params.push(Number(since))
	}
	query += ` ORDER BY COALESCE(e.created_at, r.created_at, a.published_at, a.ingested_at, 0) DESC, a.id DESC LIMIT ? OFFSET ?`
	params.push(lim, off)
	const rows = db.prepare(query).all(...params)
	return rows.map(hydrateArticleRow)
}

export function getRecent (db, limit = 50, options = {}) {
	const lim = Math.min(200, Math.max(1, parseInt(limit || 50, 10)))
	const off = Math.max(0, parseInt((options && options.offset) || 0, 10))
	const rows = db.prepare(`
		SELECT a.*
		FROM articles a
		ORDER BY COALESCE(a.published_at, a.ingested_at, 0) DESC, a.id DESC
		LIMIT ? OFFSET ?
	`).all(lim, off)
	return rows.map(hydrateArticleRow)
}
