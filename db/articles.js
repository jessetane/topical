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
			symbols TEXT,
			published_at INTEGER,
			ingested_at INTEGER,
			raw_json TEXT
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

export function createArticles (db) {
	init(db)
	return {
		normalizeTitle: normalizeTitle,
		computeFingerprint: computeFingerprint,
		computeUrlHash: computeUrlHash,
		insert: function(article) { return insert(db, article) },
		get: function(id) { return get(db, id) },
		getLatestPublishedAt: function(source) { return getLatestPublishedAt(db, source) },
		updateSymbols: function(id, symbols) { return updateSymbols(db, id, symbols) },
		getUnevaluatedArticlesForSymbol: function(symbol, limit) { return getUnevaluatedArticlesForSymbol(db, symbol, limit) },
		getArticlesForTopic: function(topicId, ownerId, limit, since) { return getArticlesForTopic(db, topicId, ownerId, limit, since) },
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
	const symbolsStr = Array.isArray(article.symbols) ? JSON.stringify(article.symbols) : (article.symbols || "[]")
	const rawJsonStr = typeof article.raw_json === "object" ? JSON.stringify(article.raw_json) : (article.raw_json || "{}")

	const res = db.prepare(`
		INSERT INTO articles (id, url, url_hash, fingerprint, title, content, source, symbols, published_at, ingested_at, raw_json)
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
		symbolsStr,
		article.published_at || now,
		now,
		rawJsonStr
	)

	if (res.changes === 0) {
		return { inserted: false, reason: "duplicate_conflict", id }
	}

	return { inserted: true, id }
}

export function get (db, id) {
	return db.prepare("SELECT * FROM articles WHERE id = ?").get(id)
}

export function getLatestPublishedAt (db, source = null) {
	if (source) {
		const row = db.prepare("SELECT MAX(published_at) as max_pub FROM articles WHERE source = ?").get(source)
		return row ? row.max_pub : null
	}
	const row = db.prepare("SELECT MAX(published_at) as max_pub FROM articles").get()
	return row ? row.max_pub : null
}

export function updateSymbols (db, id, symbols) {
	if (!id || !Array.isArray(symbols)) return
	const str = JSON.stringify(symbols)
	db.prepare("UPDATE articles SET symbols = ? WHERE id = ?").run(str, id)
}

export function getUnevaluatedArticlesForSymbol (db, symbol, limit = 50) {
	const rows = db.prepare(`
		SELECT a.* FROM articles a
		LEFT JOIN evaluation_logs e ON a.id = e.article_id AND e.topic_id = ?
		WHERE a.symbols LIKE ? AND e.id IS NULL
		ORDER BY a.published_at ASC
		LIMIT ?
	`).all(symbol, `%"${symbol}"%`, limit)
	return rows.map(function(row) {
		try {
			row.symbols = JSON.parse(row.symbols)
		} catch (err) {
			row.symbols = []
		}
		return row
	})
}

export function getArticlesForTopic (db, topicId, ownerId = DEFAULT_OWNER, limit = 50, since = null) {
	const parsed = normalizeKey(topicId, ownerId)
	if (since !== null && since !== undefined) {
		return db.prepare(`
			SELECT a.*, e.created_at as evaluated_at, e.significance, e.reason, e.score_delta
			FROM evaluation_logs e
			JOIN articles a ON e.article_id = a.id
			WHERE e.owner_id = ? AND e.topic_id = ? AND e.created_at >= ?
			ORDER BY e.created_at DESC
			LIMIT ?
		`).all(parsed.owner_id, parsed.id, Number(since), limit)
	}
	return db.prepare(`
		SELECT a.*, e.created_at as evaluated_at, e.significance, e.reason, e.score_delta
		FROM evaluation_logs e
		JOIN articles a ON e.article_id = a.id
		WHERE e.owner_id = ? AND e.topic_id = ?
		ORDER BY e.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, limit)
}

export function getRecent (db, limit = 50, options = {}) {
	let rows
	if (options && (options.userId !== undefined || options.isAdmin !== undefined)) {
		if (options.isAdmin) {
			rows = db.prepare(`
				SELECT a.*, e.created_at as evaluated_at, e.significance, e.reason, e.score_delta, e.topic_id, e.owner_id
				FROM evaluation_logs e
				JOIN articles a ON e.article_id = a.id
				ORDER BY e.created_at DESC
				LIMIT ?
			`).all(limit)
		} else {
			const userId = options.userId || ""
			rows = db.prepare(`
				SELECT a.*, e.created_at as evaluated_at, e.significance, e.reason, e.score_delta, e.topic_id, e.owner_id
				FROM evaluation_logs e
				JOIN articles a ON e.article_id = a.id
				LEFT JOIN topics t ON e.owner_id = t.owner_id AND e.topic_id = t.id
				WHERE e.owner_id = ? OR e.owner_id = ? OR t.is_public = 1
				ORDER BY e.created_at DESC
				LIMIT ?
			`).all(DEFAULT_OWNER, userId, limit)
		}
	} else {
		rows = db.prepare(`
			SELECT a.*, e.created_at as evaluated_at, e.significance, e.reason, e.score_delta, e.topic_id, e.owner_id
			FROM evaluation_logs e
			JOIN articles a ON e.article_id = a.id
			ORDER BY e.created_at DESC
			LIMIT ?
		`).all(limit)
	}
	return rows
}

