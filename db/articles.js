import { createHash } from "node:crypto"
import { parseTopicRef, DEFAULT_OWNER } from "../topic.js"
import { createBadOptionError, parseIntOption, parseTimeOption } from "./options.js"

export function initFts (db) {
	const cols = db.prepare("PRAGMA table_info(articles)").all().map(function(c) { return c.name })
	if (!cols.includes("author")) return false
	const hadFts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'articles_fts'").get())
	db.exec(`
		CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
			title,
			content,
			author,
			content='articles',
			content_rowid='rowid',
			tokenize='porter unicode61'
		);
		CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
			INSERT INTO articles_fts(rowid, title, content, author) VALUES (new.rowid, new.title, new.content, new.author);
		END;
		CREATE TRIGGER IF NOT EXISTS articles_ad AFTER DELETE ON articles BEGIN
			INSERT INTO articles_fts(articles_fts, rowid, title, content, author) VALUES ('delete', old.rowid, old.title, old.content, old.author);
		END;
		CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE OF title, content, author ON articles BEGIN
			INSERT INTO articles_fts(articles_fts, rowid, title, content, author) VALUES ('delete', old.rowid, old.title, old.content, old.author);
			INSERT INTO articles_fts(rowid, title, content, author) VALUES (new.rowid, new.title, new.content, new.author);
		END;
	`)
	if (!hadFts) {
		db.exec("INSERT INTO articles_fts(articles_fts) VALUES ('rebuild');")
	}
	return !hadFts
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
		CREATE INDEX IF NOT EXISTS idx_articles_published_id ON articles(published_at DESC, id DESC);
		CREATE INDEX IF NOT EXISTS idx_articles_id_pub ON articles(id, published_at);
		CREATE INDEX IF NOT EXISTS idx_articles_source_lower_pub ON articles(LOWER(source), published_at DESC, id DESC);
		CREATE INDEX IF NOT EXISTS idx_articles_url_hash ON articles(url_hash);
		CREATE INDEX IF NOT EXISTS idx_articles_fingerprint ON articles(fingerprint);
		CREATE INDEX IF NOT EXISTS idx_articles_source_instance ON articles(source_instance);
		CREATE INDEX IF NOT EXISTS idx_articles_source_template ON articles(source_template);
	`)
	initFts(db)
}

export function normalizeTitle (title) {
	if (!title) return ""
	const base = String(title)
		.replace(/^(\[[^\]]+\]\s*)+/, "")
		.trim()
	const cleaned = base
		.replace(/^(?:update|breaking|live|correction)\s*:\s*/i, "")
		.replace(/^[A-Za-z][A-Za-z\s]{1,22}\s+\|\s+/, "")
		.replace(/\s*\((?:live coverage|live updates|live blog)\)\s*$/i, "")
		.replace(/\s+[\-|]\s+[A-Za-z0-9.&'!\u0600-\u06FF]+(?:\s+[A-Za-z0-9.&'!\u0600-\u06FF]+){0,4}$/, "")
		.trim()
	if (!cleaned) return base
	if (cleaned.split(/\s+/).length < 3 && base.split(/\s+/).length >= 3) return base
	return cleaned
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
	if (row.raw !== undefined) {
		try {
			row.raw = row.raw ? (typeof row.raw === "string" ? JSON.parse(row.raw) : row.raw) : {}
		} catch {
			row.raw = {}
		}
		row.author = row.author || row.raw?.author || null
	} else {
		row.author = row.author || null
	}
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
		getMaxSeq: function() { return getMaxSeq(db) },
		getLatestPublishedAt: function(source) { return getLatestPublishedAt(db, source) },
		updateSources: function(id, sources) { return updateSources(db, id, sources) },
		upgradeContent: function(id, content) { return upgradeContent(db, id, content) },
		list: function(limitOrOptions, options) { return list(db, limitOrOptions, options) }
	}
}

export function getMaxSeq (db) {
	const row = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS max_seq FROM articles").get()
	return row ? Number(row.max_seq) : 0
}

export function upgradeContent (db, id, content) {
	if (!id || !content) return false
	const existing = db.prepare("SELECT id, title, content FROM articles WHERE id = ?").get(id)
	if (!existing) return false
	const oldContent = (existing.content || "").trim()
	const newContent = String(content).trim()
	if (oldContent.length >= 1200 || newContent.length <= oldContent.length + 100) return false
	const newFp = computeFingerprint(existing.title, newContent)
	db.prepare("UPDATE articles SET content = ?, fingerprint = ? WHERE id = ?").run(newContent, newFp, existing.id)
	return true
}

function upgradeStubContent (db, existingRow, article) {
	const oldContent = (existingRow?.content || "").trim()
	const newContent = (article?.content || "").trim()
	if (oldContent.length >= 600 || newContent.length <= oldContent.length + 100) return
	const newFp = computeFingerprint(existingRow.title || article.title, newContent)
	const rawObj = (article.raw && typeof article.raw === "object") ? { ...article.raw } : null
	const nextAuthor = article.author || rawObj?.author || null
	if (nextAuthor && rawObj && !rawObj.author) rawObj.author = nextAuthor
	const rawStr = rawObj ? JSON.stringify(rawObj) : (typeof article.raw === "string" ? article.raw : null)
	if (rawStr) {
		db.prepare("UPDATE articles SET content = ?, fingerprint = ?, author = COALESCE(author, ?), raw = ? WHERE id = ?").run(newContent, newFp, nextAuthor, rawStr, existingRow.id)
	} else {
		db.prepare("UPDATE articles SET content = ?, fingerprint = ?, author = COALESCE(author, ?) WHERE id = ?").run(newContent, newFp, nextAuthor, existingRow.id)
	}
}

export function insert (db, article) {
	if (article.id) {
		const existingById = db.prepare("SELECT rowid AS seq, id, title, content FROM articles WHERE id = ?").get(article.id)
		if (existingById) {
			upgradeStubContent(db, existingById, article)
			return { inserted: false, reason: "duplicate_id", id: existingById.id, seq: Number(existingById.seq) }
		}
	}
	const urlHash = computeUrlHash(article.url)
	const fingerprint = computeFingerprint(article.title, article.content)
	if (urlHash) {
		const existingByUrl = db.prepare("SELECT rowid AS seq, id, title, content FROM articles WHERE url_hash = ?").get(urlHash)
		if (existingByUrl) {
			upgradeStubContent(db, existingByUrl, article)
			return { inserted: false, reason: "duplicate_url", id: existingByUrl.id, seq: Number(existingByUrl.seq) }
		}
	}
	if (fingerprint) {
		const existingByFp = db.prepare("SELECT rowid AS seq, id FROM articles WHERE fingerprint = ?").get(fingerprint)
		if (existingByFp) return { inserted: false, reason: "duplicate_fingerprint", id: existingByFp.id, seq: Number(existingByFp.seq) }
	}
	const now = Date.now()
	const rawPub = article.published_at ? (typeof article.published_at === "number" ? article.published_at : new Date(article.published_at).getTime()) : now
	const publishedAt = (!isNaN(rawPub) && rawPub > 0) ? Math.min(rawPub, now) : now
	const id = article.id || createHash("sha256").update(fingerprint + ":" + publishedAt).digest("hex").slice(0, 16)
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
		publishedAt,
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

export function buildFtsQuery (rawQuery) {
	if (rawQuery === undefined || rawQuery === null) return null
	const trimmed = String(rawQuery).replace(/\u0000/g, "").trim()
	if (!trimmed) return null
	const terms = []
	const hasWordChar = /[\p{L}\p{N}]/u
	const tokenRegex = /"([^"]*)"|([^\s"]+)/g
	let match
	while ((match = tokenRegex.exec(trimmed)) !== null) {
		if (match[1] !== undefined) {
			const phrase = match[1].trim()
			if (hasWordChar.test(phrase)) terms.push(`"${phrase}"`)
			continue
		}
		const rawToken = match[2]
		if (!hasWordChar.test(rawToken)) continue
		const isPrefix = rawToken.endsWith("*") && rawToken.length > 1
		const body = isPrefix ? rawToken.slice(0, -1) : rawToken
		if (hasWordChar.test(body)) terms.push(isPrefix ? `"${body}"*` : `"${body}"`)
	}
	return terms.length > 0 ? terms.join(" ") : ""
}

function parseSortOption (val, hasQuery) {
	const fallback = hasQuery ? "relevance" : "recent"
	if (val === undefined || val === null) return fallback
	if (typeof val !== "string") {
		throw createBadOptionError("sort must be 'relevance' or 'recent'.")
	}
	const trimmed = val.trim().toLowerCase()
	if (!trimmed) return fallback
	if (trimmed !== "relevance" && trimmed !== "recent") {
		throw createBadOptionError("sort must be 'relevance' or 'recent'.")
	}
	return trimmed
}

export function formatArticle (src) {
	if (!src) return null
	return {
		id: src.id,
		url: src.url || null,
		title: src.title || "",
		content: src.content !== undefined ? src.content : "",
		source: src.source || "unknown",
		author: src.author || null,
		published_at: src.published_at !== undefined && src.published_at !== null ? Number(src.published_at) : null,
		ingested_at: src.ingested_at !== undefined && src.ingested_at !== null ? Number(src.ingested_at) : null
	}
}

export function list (db, limitOrOptions = 50, options = {}) {
	let opts = {}
	let lim
	if (limitOrOptions && typeof limitOrOptions === "object") {
		opts = limitOrOptions
		lim = opts.limit
	} else {
		opts = options || {}
		lim = limitOrOptions
	}
	const defaultLimit = opts.defaultLimit !== undefined ? opts.defaultLimit : 50
	const rawLimit = parseIntOption(lim, defaultLimit, "limit")
	const limit = Math.min(200, Math.max(1, rawLimit))
	const rawOffset = parseIntOption(opts.offset, 0, "offset")
	if (rawOffset < 0) {
		throw createBadOptionError("offset must be a non-negative integer.")
	}
	const offset = rawOffset
	const since = parseTimeOption(opts.since, "since")
	const until = parseTimeOption(opts.until, "until")
	const source = typeof opts.source === "string" && opts.source.trim() ? opts.source.trim() : null
	const ftsQuery = buildFtsQuery(opts.q)
	const sort = parseSortOption(opts.sort, ftsQuery !== null && ftsQuery !== "")
	if (ftsQuery === "") return []
	const topicItems = Array.isArray(opts.topics) && opts.topics.length > 0
		? opts.topics
		: ((opts.topicId || opts.topic) ? [parseTopicRef(opts.topicId || opts.topic, opts.ownerId)] : [])
	const hasTopic = topicItems.length > 0
	const isMultiTopic = topicItems.length > 1
	const joins = []
	const conditions = []
	const params = []
	let fromClause = "FROM articles a"
	if (ftsQuery !== null) {
		fromClause = "FROM articles_fts"
		joins.push("JOIN articles a ON a.rowid = articles_fts.rowid")
		conditions.push("articles_fts MATCH ?")
		params.push(ftsQuery)
	}
	if (hasTopic) {
		if (isMultiTopic) {
			const orClauses = []
			const existsParams = []
			for (const item of topicItems) {
				const parsed = parseTopicRef(item.id || item, item.owner_id !== undefined ? item.owner_id : opts.ownerId)
				orClauses.push("(l.owner_id = ? AND l.topic_id = ?)")
				existsParams.push(parsed.owner_id, parsed.id)
			}
			conditions.push(`EXISTS (SELECT 1 FROM logs l WHERE l.article_id = a.id AND l.event = 'analyzed' AND (${orClauses.join(" OR ")}))`)
			params.push(...existsParams)
		} else {
			const parsed = parseTopicRef(topicItems[0].id || topicItems[0], topicItems[0].owner_id !== undefined ? topicItems[0].owner_id : opts.ownerId)
			if (ftsQuery !== null) {
				joins.push("JOIN logs l ON l.article_id = a.id")
			} else {
				fromClause = "FROM logs l"
				joins.push("JOIN articles a ON a.id = l.article_id")
			}
			conditions.push("l.owner_id = ?", "l.topic_id = ?", "l.event = 'analyzed'")
			params.push(parsed.owner_id, parsed.id)
		}
	}
	if (source) {
		conditions.push("LOWER(a.source) = LOWER(?)")
		params.push(source)
	}
	if (since !== null) {
		if (hasTopic && !isMultiTopic) {
			conditions.push("l.created_at >= ?", "a.published_at >= ?")
			params.push(since, since)
		} else {
			conditions.push("a.published_at >= ?")
			params.push(since)
		}
	}
	if (until !== null) {
		conditions.push("a.published_at <= ?")
		params.push(until)
	}
	const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
	let orderClause = "ORDER BY a.published_at DESC, a.id DESC"
	if (ftsQuery !== null && sort === "relevance") {
		orderClause = "ORDER BY bm25(articles_fts, 5.0, 1.0, 2.0) ASC, a.published_at DESC, a.id DESC"
	} else if (hasTopic && !isMultiTopic && ftsQuery === null) {
		orderClause = "ORDER BY l.created_at DESC, l.id DESC"
	}
	const fieldsSet = opts.fields instanceof Map ? opts.fields : null
	const needContent = !fieldsSet || fieldsSet.has("content")
	const selectCols = needContent
		? "a.rowid AS seq, a.id, a.url, a.title, a.content, a.source, a.author, a.sources, a.source_instance, a.source_template, a.published_at, a.ingested_at"
		: "a.rowid AS seq, a.id, a.url, a.title, a.source, a.author, a.sources, a.source_instance, a.source_template, a.published_at, a.ingested_at"
	if (ftsQuery !== null && !hasTopic && !source && since === null && until === null && sort === "relevance") {
		const fastQuery = `
			WITH matched AS (
				SELECT rowid, bm25(articles_fts, 5.0, 1.0, 2.0) AS rank
				FROM articles_fts
				WHERE articles_fts MATCH ?
				ORDER BY rank ASC
				LIMIT ? OFFSET ?
			)
			SELECT ${selectCols}
			FROM matched m
			JOIN articles a ON a.rowid = m.rowid
			ORDER BY m.rank ASC, a.published_at DESC, a.id DESC
		`
		const rows = db.prepare(fastQuery).all(ftsQuery, limit, offset)
		return rows.map(hydrateArticleRow)
	}
	const query = `
		SELECT ${selectCols}
		${fromClause}
		${joins.join("\n\t\t")}
		${whereClause}
		${orderClause}
		LIMIT ? OFFSET ?
	`
	params.push(limit, offset)
	const rows = db.prepare(query).all(...params)
	return rows.map(hydrateArticleRow)
}