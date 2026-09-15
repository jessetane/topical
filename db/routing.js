import { parseTopicId, DEFAULT_OWNER } from "../topic.js"
import { hydrateArticleRow } from "./articles.js"
import { isArticleSourceAllowedForTopic, resolveTopicSources, extractDomainDescriptors } from "../resolver.js"

export function normalizeKey (id, ownerId) {
	if (!id) throw new Error("Topic ID is required")
	if (ownerId !== undefined && ownerId !== null && !String(id).includes("/")) {
		return parseTopicId(ownerId ? `${ownerId}/${id}` : String(id))
	}
	return parseTopicId(String(id))
}

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS routing_logs (
			article_id TEXT NOT NULL,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			matched INTEGER NOT NULL,
			meta_json TEXT,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, topic_id, article_id)
		);
		CREATE INDEX IF NOT EXISTS idx_routing_logs_topic ON routing_logs(owner_id, topic_id, matched, article_id);
	`)
}

export function createRouting (db) {
	init(db)
	return {
		normalizeKey: normalizeKey,
		insert: function(log) { return insert(db, log) },
		insertBatch: function(logs) { return insertBatch(db, logs) },
		get: function(articleId, topicId, ownerId) { return get(db, articleId, topicId, ownerId) },
		getLogs: function(options) { return getLogs(db, options) },
		getIncompleteArticlesForTopic: function(topic, stage, options) { return getIncompleteArticlesForTopic(db, topic, stage, options) },
		getMatchedArticlesForTopic: function(topic, options) { return getMatchedArticlesForTopic(db, topic, options) },
		deleteForTopic: function(topicId, ownerId) { return deleteForTopic(db, topicId, ownerId) }
	}
}

export function insert (db, log) {
	const parsed = normalizeKey(log.topic_id, log.owner_id)
	const metaStr = typeof log.meta_json === "string" ? log.meta_json : JSON.stringify(log.meta_json || {})
	db.prepare(`
		INSERT INTO routing_logs (article_id, topic_id, owner_id, matched, meta_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id, topic_id, article_id) DO UPDATE SET
			matched = excluded.matched,
			meta_json = excluded.meta_json,
			created_at = excluded.created_at
	`).run(
		log.article_id,
		parsed.id,
		parsed.owner_id,
		log.matched ? 1 : 0,
		metaStr,
		log.created_at || Date.now()
	)
}

export function insertBatch (db, logs) {
	if (!logs || logs.length === 0) return
	db.exec("BEGIN")
	try {
		for (const log of logs) {
			insert(db, log)
		}
		db.exec("COMMIT")
	} catch (err) {
		db.exec("ROLLBACK")
		throw err
	}
}

export function get (db, articleId, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare("SELECT * FROM routing_logs WHERE owner_id = ? AND topic_id = ? AND article_id = ?").get(parsed.owner_id, parsed.id, articleId)
	if (row && row.meta_json) {
		try {
			row.meta_json = JSON.parse(row.meta_json)
		} catch (e) {}
	}
	return row || null
}

export function getIncompleteArticlesForTopic (db, topic, stage = "routing", options = {}) {
	const parsed = normalizeKey(topic.id, topic.owner_id)
	const maxArticles = typeof options === "number" ? options : (options.maxArticles || 100)
	const lookbackCutoff = (typeof options === "object" && options.lookbackCutoff !== undefined) ? options.lookbackCutoff : (Date.now() - 7 * 24 * 3600000)
	let raw = []
	if (stage === "routing") {
		const sources = resolveTopicSources(topic, db)
		const params = [parsed.owner_id, parsed.id, lookbackCutoff]
		let sourceClause = ""
		if (sources.length > 0) {
			const sourceConditions = []
			for (const src of sources) {
				if (typeof src !== "string" || !src.trim()) continue
				const s = src.trim().toLowerCase()
				if (s.startsWith("http://") || s.startsWith("https://")) {
					const domains = extractDomainDescriptors(s)
					for (const d of domains) {
						sourceConditions.push("(LOWER(a.url) LIKE ? OR LOWER(a.source) LIKE ? OR LOWER(a.sources) LIKE ?)")
						const term = `%${d}%`
						params.push(term, term, term)
					}
				} else {
					sourceConditions.push("(LOWER(a.source) LIKE ? OR LOWER(a.sources) LIKE ?)")
					const term = `%${s}%`
					params.push(term, term)
				}
			}
			if (sourceConditions.length > 0) {
				sourceClause = `AND (${sourceConditions.join(" OR ")} OR a.source IS NULL OR a.source = '' OR LOWER(a.source) = 'unknown' OR LOWER(a.source) = 'generic' OR LOWER(a.source) LIKE 'test%' OR LOWER(a.source) LIKE 'mock%' OR LOWER(a.source) LIKE 'synth%')`
			}
		}
		params.push(maxArticles)
		raw = db.prepare(`
			SELECT a.* FROM articles a
			LEFT JOIN routing_logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ?
			WHERE a.published_at >= ? AND r.article_id IS NULL
			${sourceClause}
			ORDER BY a.published_at DESC
			LIMIT ?
		`).all(...params)
	} else if (stage === "evaluation") {
		raw = db.prepare(`
			SELECT a.* FROM articles a
			JOIN routing_logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.matched = 1
			LEFT JOIN evaluation_logs e ON a.id = e.article_id AND e.owner_id = ? AND e.topic_id = ?
			WHERE a.published_at >= ? AND e.id IS NULL
			ORDER BY a.published_at DESC
			LIMIT ?
		`).all(parsed.owner_id, parsed.id, parsed.owner_id, parsed.id, lookbackCutoff, maxArticles)
	}
	let articles = raw.map(hydrateArticleRow)
	if (stage === "routing") {
		articles = articles.filter(function(art) {
			return isArticleSourceAllowedForTopic(topic, art, db)
		})
	}
	return articles.reverse()
}

export function getMatchedArticlesForTopic (db, topic, options = {}) {
	const parsed = normalizeKey(topic.id, topic.owner_id)
	const maxArticles = typeof options === "number" ? options : (options.maxArticles || 100)
	const lookbackCutoff = (typeof options === "object" && options.lookbackCutoff !== undefined) ? options.lookbackCutoff : (Date.now() - 3 * 24 * 3600000)
	const raw = db.prepare(`
		SELECT a.* FROM articles a
		JOIN routing_logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.matched = 1
		WHERE a.published_at >= ?
		ORDER BY a.published_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, lookbackCutoff, maxArticles)
	return raw.map(hydrateArticleRow).reverse()
}

export function deleteForTopic (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare("DELETE FROM routing_logs WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
}

export function getLogs (db, options = {}) {
	const params = []
	const conditions = []
	if (options.topicId) {
		const parsed = normalizeKey(options.topicId, options.ownerId)
		conditions.push("r.owner_id = ? AND r.topic_id = ?")
		params.push(parsed.owner_id, parsed.id)
	} else if (options.ownerId !== undefined && options.ownerId !== null) {
		conditions.push("r.owner_id = ?")
		params.push(options.ownerId)
	} else if (!options.isAdmin) {
		const userId = options.userId || ""
		conditions.push("(r.owner_id = '' OR r.owner_id = ? OR t.is_public = 1)")
		params.push(userId)
	}
	if (options.articleId) {
		conditions.push("r.article_id = ?")
		params.push(options.articleId)
	}
	if (options.matched !== undefined && options.matched !== null) {
		conditions.push("r.matched = ?")
		params.push(options.matched ? 1 : 0)
	}
	if (options.since) {
		conditions.push("r.created_at >= ?")
		params.push(Number(options.since))
	}
	if (options.until) {
		conditions.push("r.created_at <= ?")
		params.push(Number(options.until))
	}
	const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
	const limit = Math.min(200, Math.max(1, parseInt(options.limit || 50, 10)))
	const offset = Math.max(0, parseInt(options.offset || 0, 10))
	params.push(limit, offset)
	const query = `
		SELECT r.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
		FROM routing_logs r
		LEFT JOIN topics t ON r.owner_id = t.owner_id AND r.topic_id = t.id
		LEFT JOIN articles a ON r.article_id = a.id
		${whereClause}
		ORDER BY r.created_at DESC
		LIMIT ? OFFSET ?
	`
	const rows = db.prepare(query).all(...params)
	return rows.map(function (row) {
		const out = {
			stage: "routing",
			article_id: row.article_id,
			article_title: row.article_title || null,
			article_source: row.article_source || null,
			topic_id: row.topic_id,
			owner_id: row.owner_id,
			matched: Boolean(row.matched),
			meta: null,
			created_at: row.created_at
		}
		if (row.meta_json) {
			try {
				out.meta = typeof row.meta_json === "string" ? JSON.parse(row.meta_json) : row.meta_json
			} catch (e) {
				out.meta = row.meta_json
			}
		}
		return out
	})
}

