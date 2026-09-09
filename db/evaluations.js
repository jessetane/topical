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
		CREATE TABLE IF NOT EXISTS evaluation_logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			article_id TEXT NOT NULL,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			old_score REAL,
			new_score REAL,
			score_delta REAL,
			significance TEXT,
			reason TEXT,
			metadata_json TEXT,
			created_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_eval_logs_topic ON evaluation_logs(owner_id, topic_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_eval_logs_article ON evaluation_logs(article_id);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_logs_unique ON evaluation_logs(article_id, owner_id, topic_id);
	`)
	const evalCols = db.prepare("PRAGMA table_info(evaluation_logs)").all().map(function(c) { return c.name })
	if (!evalCols.includes("metadata_json")) {
		db.exec("ALTER TABLE evaluation_logs ADD COLUMN metadata_json TEXT;")
	}
}

export function hydrate (row) {
	if (!row) return null
	const out = { ...row }
	if (out.metadata_json !== undefined && out.metadata_json !== null) {
		try {
			out.metadata_json = typeof out.metadata_json === "string" ? JSON.parse(out.metadata_json) : out.metadata_json
		} catch (e) {
			out.metadata_json = null
		}
	}
	return out
}

export function createEvaluations (db) {
	init(db)
	return {
		normalizeKey: normalizeKey,
		hydrate: hydrate,
		insert: function(log) { return insert(db, log) },
		getForArticle: function(articleId) { return getForArticle(db, articleId) },
		getRecentForTopic: function(topicId, ownerId, limit) { return getRecentForTopic(db, topicId, ownerId, limit) },
		getMaterialForTopic: function(topicId, ownerId, lookbackMs, limit) { return getMaterialForTopic(db, topicId, ownerId, lookbackMs, limit) },
		hasLog: function(articleId, topicId, ownerId) { return hasLog(db, articleId, topicId, ownerId) },
		getScoreHistory: function(topicId, ownerId, sinceTimestamp, limit) { return getScoreHistory(db, topicId, ownerId, sinceTimestamp, limit) },
		deleteForTopic: function(topicId, ownerId) { return deleteForTopic(db, topicId, ownerId) }
	}
}

export function insert (db, log) {
	const rawKey = log.topic_id || log.symbol || log.topic
	const parsed = normalizeKey(rawKey, log.owner_id)
	const metaStr = log.metadata_json !== undefined && log.metadata_json !== null
		? (typeof log.metadata_json === "string" ? log.metadata_json : JSON.stringify(log.metadata_json))
		: null
	db.prepare(`
		INSERT OR IGNORE INTO evaluation_logs (article_id, topic_id, owner_id, old_score, new_score, score_delta, significance, reason, metadata_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		log.article_id,
		parsed.id,
		parsed.owner_id,
		log.old_score,
		log.new_score,
		log.score_delta,
		log.significance || "LOW",
		log.reason || "",
		metaStr,
		log.created_at || Date.now()
	)
}

export function getForArticle (db, articleId) {
	return db.prepare("SELECT * FROM evaluation_logs WHERE article_id = ?").all(articleId).map(hydrate)
}

export function getRecentForTopic (db, topicId, ownerId = DEFAULT_OWNER, limit = 3) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare(`
		SELECT e.article_id, e.topic_id, e.owner_id, e.old_score, e.new_score, e.score_delta, e.significance, e.reason, e.metadata_json, e.created_at,
		       a.title as article_title, a.source as article_source, a.published_at as article_published_at
		FROM evaluation_logs e
		LEFT JOIN articles a ON e.article_id = a.id
		WHERE e.owner_id = ? AND e.topic_id = ?
		ORDER BY e.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, limit).map(hydrate)
}

export function getMaterialForTopic (db, topicId, ownerId = DEFAULT_OWNER, lookbackMs = 1209600000, limit = 20) {
	const parsed = normalizeKey(topicId, ownerId)
	const cutoff = Date.now() - lookbackMs
	return db.prepare(`
		SELECT e.created_at, e.old_score, e.new_score, e.score_delta, e.significance, e.reason, e.metadata_json,
		       a.title as article_title, a.published_at as article_published_at
		FROM evaluation_logs e
		LEFT JOIN articles a ON e.article_id = a.id
		WHERE e.owner_id = ? AND e.topic_id = ? AND e.created_at >= ? AND (e.score_delta != 0 OR e.significance IN ('MODERATE', 'MAJOR', 'CRITICAL', 'HIGH'))
		ORDER BY e.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, cutoff, limit).map(hydrate)
}

export function hasLog (db, articleId, topicId, ownerId = DEFAULT_OWNER) {
	if (!articleId || !topicId) return false
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare("SELECT 1 FROM evaluation_logs WHERE article_id = ? AND owner_id = ? AND topic_id = ? LIMIT 1").get(articleId, parsed.owner_id, parsed.id)
	return !!row
}

export function getScoreHistory (db, topicId, ownerId = DEFAULT_OWNER, sinceTimestamp = 0, limit = 500) {
	const parsed = normalizeKey(topicId, ownerId)
	const evals = db.prepare(`
		SELECT e.created_at, e.old_score, e.new_score, e.score_delta, e.significance, e.reason,
		       a.title as article_title
		FROM evaluation_logs e
		LEFT JOIN articles a ON e.article_id = a.id
		WHERE e.owner_id = ? AND e.topic_id = ? AND e.created_at >= ?
		ORDER BY e.created_at ASC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, sinceTimestamp, limit)

	const shifts = db.prepare(`
		SELECT created_at, old_score, new_score, score_delta, significance, summary as reason,
		       NULL as article_title
		FROM shift_events
		WHERE owner_id = ? AND topic_id = ? AND created_at >= ?
		ORDER BY created_at ASC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, sinceTimestamp, limit)

	const combined = [...evals, ...shifts]
	combined.sort(function(a, b) { return a.created_at - b.created_at })

	const priorEval = sinceTimestamp > 0 ? db.prepare(`
		SELECT new_score FROM evaluation_logs
		WHERE owner_id = ? AND topic_id = ? AND created_at < ?
		ORDER BY created_at DESC LIMIT 1
	`).get(parsed.owner_id, parsed.id, sinceTimestamp) : null

	const baselineScore = priorEval ? priorEval.new_score : (combined.length > 0 ? combined[0].old_score : null)
	return {
		topic_id: parsed.id,
		owner_id: parsed.owner_id,
		baseline_score: baselineScore,
		events: combined.map(function(item) {
			return {
				time: item.created_at,
				score: item.new_score,
				oldScore: item.old_score,
				delta: item.score_delta,
				significance: item.significance,
				reason: item.reason,
				article_title: item.article_title
			}
		})
	}
}

export function deleteForTopic (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare("DELETE FROM evaluation_logs WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
}
