import { parseTopicId, DEFAULT_OWNER } from "../topic.js"
import { hydrateArticleRow } from "./articles.js"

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
		getUnroutedArticlesForTopic: function(topic, maxArticles, lookbackCutoff) { return getUnroutedArticlesForTopic(db, topic, maxArticles, lookbackCutoff) },
		getMatchedUnscoredArticlesForTopic: function(topic, maxArticles, lookbackCutoff) { return getMatchedUnscoredArticlesForTopic(db, topic, maxArticles, lookbackCutoff) },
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

export function getUnroutedArticlesForTopic (db, topic, maxArticles = 15, lookbackCutoff = Date.now() - 7 * 24 * 3600000) {
	const parsed = normalizeKey(topic.id, topic.owner_id)
	const raw = db.prepare(`
		SELECT a.* FROM articles a
		LEFT JOIN routing_logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ?
		WHERE a.published_at >= ? AND r.article_id IS NULL
		ORDER BY a.published_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, lookbackCutoff, maxArticles)
	return raw.map(hydrateArticleRow).reverse()
}

export function getMatchedUnscoredArticlesForTopic (db, topic, maxArticles = 15, lookbackCutoff = Date.now() - 7 * 24 * 3600000) {
	const parsed = normalizeKey(topic.id, topic.owner_id)
	const raw = db.prepare(`
		SELECT a.* FROM articles a
		JOIN routing_logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.matched = 1
		LEFT JOIN evaluation_logs e ON a.id = e.article_id AND e.owner_id = ? AND e.topic_id = ?
		WHERE a.published_at >= ? AND e.id IS NULL
		ORDER BY a.published_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, parsed.owner_id, parsed.id, lookbackCutoff, maxArticles)
	return raw.map(hydrateArticleRow).reverse()
}

export function deleteForTopic (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare("DELETE FROM routing_logs WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
}
