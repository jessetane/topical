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
			article_id TEXT,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			old_score REAL,
			new_score REAL,
			score_delta REAL,
			significance TEXT,
			reason TEXT,
			entities TEXT,
			created_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_eval_logs_topic ON evaluation_logs(owner_id, topic_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_eval_logs_article ON evaluation_logs(article_id);
	`)
	const evalCols = db.prepare("PRAGMA table_info(evaluation_logs)").all().map(function(c) { return c.name })
	if (evalCols.includes("entities")) {
		db.exec(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_logs_unique ON evaluation_logs(article_id, owner_id, topic_id) WHERE article_id IS NOT NULL;
			CREATE INDEX IF NOT EXISTS idx_eval_logs_shifts ON evaluation_logs(owner_id, topic_id, created_at DESC) WHERE score_delta != 0;
		`)
	}
}

export function hydrate (row) {
	if (!row) return null
	const out = { ...row }
	if (out.entities !== undefined && out.entities !== null) {
		try {
			out.entities = typeof out.entities === "string" ? JSON.parse(out.entities) : out.entities
		} catch (e) {
			out.entities = []
		}
	} else {
		out.entities = null
	}
	if (out.summary === undefined && out.reason) {
		out.summary = out.reason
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
		getEntitiesForTopic: function(topicId, ownerId, options) { return getEntitiesForTopic(db, topicId, ownerId, options) },
		getShifts: function(topicId, ownerId, limit, options) { return getShifts(db, topicId, ownerId, limit, options) },
		getBaselineScore: function(topicId, ownerId, cutoffMs) { return getBaselineScore(db, topicId, ownerId, cutoffMs) },
		getScoreHistory: function(topicId, ownerId, sinceTimestamp, limit) { return getScoreHistory(db, topicId, ownerId, sinceTimestamp, limit) },
		deleteForTopic: function(topicId, ownerId) { return deleteForTopic(db, topicId, ownerId) }
	}
}

export function insert (db, log) {
	const rawKey = log.topic_id || log.symbol || log.topic
	const parsed = normalizeKey(rawKey, log.owner_id)
	const entitiesStr = log.entities !== undefined && log.entities !== null
		? (typeof log.entities === "string" ? log.entities : JSON.stringify(log.entities))
		: null
	const createdAt = log.created_at || Date.now()
	const reason = log.reason || log.summary || ""
	if (log.article_id) {
		return db.prepare(`
			INSERT OR IGNORE INTO evaluation_logs (article_id, topic_id, owner_id, old_score, new_score, score_delta, significance, reason, entities, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			log.article_id,
			parsed.id,
			parsed.owner_id,
			log.old_score,
			log.new_score,
			log.score_delta,
			log.significance || "LOW",
			reason,
			entitiesStr,
			createdAt
		)
	}
	return db.prepare(`
		INSERT INTO evaluation_logs (article_id, topic_id, owner_id, old_score, new_score, score_delta, significance, reason, entities, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		null,
		parsed.id,
		parsed.owner_id,
		log.old_score,
		log.new_score,
		log.score_delta,
		log.significance || "LOW",
		reason,
		entitiesStr,
		createdAt
	)
}

export function getForArticle (db, articleId) {
	return db.prepare("SELECT * FROM evaluation_logs WHERE article_id = ?").all(articleId).map(hydrate)
}

export function getRecentForTopic (db, topicId, ownerId = DEFAULT_OWNER, limit = 3) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare(`
		SELECT e.id, e.article_id, e.topic_id, e.owner_id, e.old_score, e.new_score, e.score_delta, e.significance, e.reason, e.entities, e.created_at,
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
		SELECT e.created_at, e.old_score, e.new_score, e.score_delta, e.significance, e.reason, e.entities,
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

export function getEntitiesForTopic (db, topicId, ownerId = DEFAULT_OWNER, options = {}) {
	const parsed = normalizeKey(topicId, ownerId)
	const limit = options.limit || 50
	const since = options.since || 0
	const rows = db.prepare(`
		SELECT e.id, e.article_id, e.topic_id, e.owner_id, e.entities, e.reason, e.created_at,
		       a.title as article_title, a.source as article_source, a.published_at as article_published_at
		FROM evaluation_logs e
		LEFT JOIN articles a ON e.article_id = a.id
		WHERE e.owner_id = ? AND e.topic_id = ? AND e.entities IS NOT NULL AND e.entities != '[]' AND e.created_at >= ?
		ORDER BY e.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, since, limit)
	return rows.map(hydrate)
}

export function getShifts (db, topicId = null, ownerId = null, limit = 20, options = {}) {
	let rows
	if (topicId) {
		const parsed = normalizeKey(topicId, ownerId)
		rows = db.prepare(`
			SELECT e.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
			FROM evaluation_logs e
			LEFT JOIN articles a ON e.article_id = a.id
			WHERE e.owner_id = ? AND e.topic_id = ? AND e.score_delta != 0
			ORDER BY e.created_at DESC
			LIMIT ?
		`).all(parsed.owner_id, parsed.id, limit)
	} else if (options && options.isAdmin) {
		rows = db.prepare(`
			SELECT e.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
			FROM evaluation_logs e
			LEFT JOIN articles a ON e.article_id = a.id
			WHERE e.score_delta != 0
			ORDER BY e.created_at DESC
			LIMIT ?
		`).all(limit)
	} else {
		const userId = (options && options.userId) || ""
		rows = db.prepare(`
			SELECT e.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
			FROM evaluation_logs e
			LEFT JOIN topics t ON e.owner_id = t.owner_id AND e.topic_id = t.id
			LEFT JOIN articles a ON e.article_id = a.id
			WHERE e.score_delta != 0 AND (e.owner_id = '' OR e.owner_id = ? OR t.is_public = 1)
			ORDER BY e.created_at DESC
			LIMIT ?
		`).all(userId, limit)
	}
	return rows.map(hydrate)
}

export function getBaselineScore (db, topicId, ownerId = DEFAULT_OWNER, cutoffMs = 0) {
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare(`
		SELECT old_score FROM evaluation_logs
		WHERE owner_id = ? AND topic_id = ? AND created_at > ? AND score_delta != 0
		ORDER BY created_at ASC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	return row ? row.old_score : null
}

export function getScoreHistory (db, topicId, ownerId = DEFAULT_OWNER, sinceTimestamp = 0, limit = 500) {
	const parsed = normalizeKey(topicId, ownerId)
	const evals = db.prepare(`
		SELECT e.created_at, e.old_score, e.new_score, e.score_delta, e.significance, e.reason,
		       a.title as article_title
		FROM evaluation_logs e
		LEFT JOIN articles a ON e.article_id = a.id
		WHERE e.owner_id = ? AND e.topic_id = ? AND e.created_at >= ? AND e.score_delta != 0
		ORDER BY e.created_at ASC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, sinceTimestamp, limit)
	const priorEval = sinceTimestamp > 0 ? db.prepare(`
		SELECT new_score FROM evaluation_logs
		WHERE owner_id = ? AND topic_id = ? AND created_at < ? AND score_delta != 0
		ORDER BY created_at DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, sinceTimestamp) : null
	const baselineScore = priorEval ? priorEval.new_score : (evals.length > 0 ? evals[0].old_score : null)
	return {
		topic_id: parsed.id,
		owner_id: parsed.owner_id,
		baseline_score: baselineScore,
		events: evals.map(function(item) {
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
