import { parseTopicId, parseTopicRef, resolveEffectiveTopic, BURST_LOOKBACK_MS, DEFAULT_OWNER } from "../topic.js"
import { hydrateArticleRow } from "./articles.js"
import { isArticleSourceAllowedForTopic, resolveTopicRef } from "../resolver.js"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			event TEXT NOT NULL,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			article_id TEXT,
			old_score REAL,
			new_score REAL,
			score_delta REAL,
			confidence REAL,
			reason TEXT,
			entities TEXT,
			metadata_json TEXT,
			created_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_logs_article ON logs(article_id);
		CREATE INDEX IF NOT EXISTS idx_logs_topic_created ON logs(owner_id, topic_id, created_at DESC, id DESC);
		CREATE INDEX IF NOT EXISTS idx_logs_topic_event ON logs(owner_id, topic_id, event, created_at DESC, id DESC);
		CREATE INDEX IF NOT EXISTS idx_logs_event_created ON logs(event, created_at DESC, id DESC);
		CREATE INDEX IF NOT EXISTS idx_logs_shifts_created ON logs(created_at DESC, owner_id, topic_id, article_id) WHERE event = 'analyzed' AND score_delta IS NOT NULL AND score_delta != 0;
		CREATE INDEX IF NOT EXISTS idx_logs_created_at ON logs(created_at DESC, id DESC);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_logs_unique_analyzed ON logs(article_id, owner_id, topic_id) WHERE event IN ('analyzed', 'duplicate') AND article_id IS NOT NULL;
	`)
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
	if (out.metadata_json !== undefined && out.metadata_json !== null) {
		try {
			out.metadata_json = typeof out.metadata_json === "string" ? JSON.parse(out.metadata_json) : out.metadata_json
		} catch (e) {
			out.metadata_json = null
		}
	} else {
		out.metadata_json = null
	}
	return out
}

export function createLogs (db, bundleRef = null) {
	init(db)
	let bundle = bundleRef
	return {
		hydrate: hydrate,
		setDb: function(b) { bundle = b },
		insert: function(log) { return insert(db, log) },
		insertBatch: function(logs) { return insertBatch(db, logs) },
		list: function(options) { return list(db, options) },
		getIncompleteArticlesForTopic: function(topic, options) { return getIncompleteArticlesForTopic(db, topic, options, bundle) },
		getMatchedArticlesForTopic: function(topic, options) { return getMatchedArticlesForTopic(db, topic, options) },
		getRecentForTopic: function(topicId, ownerId, limit) { return getRecentForTopic(db, topicId, ownerId, limit) },
		getRecentBurstShifts: function(topicId, ownerId, eventTimeMs, lookbackMs) { return getRecentBurstShifts(db, topicId, ownerId, eventTimeMs, lookbackMs) },
		getMaterialForTopic: function(topicId, ownerId, lookbackMs, limit) { return getMaterialForTopic(db, topicId, ownerId, lookbackMs, limit) },
		getWindowShiftStats: function(topicId, ownerId, sinceMs, untilMs) { return getWindowShiftStats(db, topicId, ownerId, sinceMs, untilMs) },
		getAllWindowShiftStats: function(sinceMs, untilMs) { return getAllWindowShiftStats(db, sinceMs, untilMs) },
		countMatchedArticlesInWindow: function(topicId, ownerId, sinceMs, untilMs) { return countMatchedArticlesInWindow(db, topicId, ownerId, sinceMs, untilMs) },
		has: function(articleId, topicId, ownerId, event) { return hasLog(db, articleId, topicId, ownerId, event) },
		getEntitiesForTopic: function(topicId, ownerId, options) { return getEntitiesForTopic(db, topicId, ownerId, options) },
		getShifts: function(topicId, ownerId, limit, options) { return getShifts(db, topicId, ownerId, limit, options) },
		getBaselineScore: function(topicId, ownerId, cutoffMs) { return getBaselineScore(db, topicId, ownerId, cutoffMs) },
		getScoreHistory: function(topicId, ownerId, sinceTimestamp, limit) { return getScoreHistory(db, topicId, ownerId, sinceTimestamp, limit) },
		getScoreAt: function(topicId, ownerId, cutoffMs) { return getScoreAt(db, topicId, ownerId, cutoffMs) },
		getStateAt: function(topicId, ownerId, cutoffMs) { return getStateAt(db, topicId, ownerId, cutoffMs) },
		getLatestSynthesized: function(topicId, ownerId) { return getLatestSynthesized(db, topicId, ownerId) },
		getLatestRollup: function(topicId, ownerId) { return getLatestRollup(db, topicId, ownerId) },
		updateMetadata: function(logId, metadata) { return updateMetadata(db, logId, metadata) },
		deleteForTopic: function(topicId, ownerId) { return deleteForTopic(db, topicId, ownerId) },
		deleteSince: function(topicId, ownerId, sinceMs) { return deleteSince(db, topicId, ownerId, sinceMs) },
		deleteForArticleTopic: function(articleId, topicId, ownerId, event) { return deleteForArticleTopic(db, articleId, topicId, ownerId, event) },
		deleteFailedForTopic: function(topicId, ownerId) { return deleteFailedForTopic(db, topicId, ownerId) }
	}
}

export function insert (db, log) {
	const rawKey = log.topic_id || log.topic
	const parsed = parseTopicRef(rawKey, log.owner_id)
	const entitiesStr = log.entities !== undefined && log.entities !== null
		? (typeof log.entities === "string" ? log.entities : JSON.stringify(log.entities))
		: null
	const metaStr = log.metadata_json !== undefined && log.metadata_json !== null
		? (typeof log.metadata_json === "string" ? log.metadata_json : JSON.stringify(log.metadata_json))
		: (log.meta_json !== undefined && log.meta_json !== null ? (typeof log.meta_json === "string" ? log.meta_json : JSON.stringify(log.meta_json)) : null)
	const event = log.event || (log.article_id ? "analyzed" : "synthesized")
	const res = db.prepare(`
		INSERT OR REPLACE INTO logs (event, article_id, topic_id, owner_id, old_score, new_score, score_delta, confidence, reason, entities, metadata_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		event,
		log.article_id || null,
		parsed.id,
		parsed.owner_id,
		log.old_score !== undefined ? log.old_score : null,
		log.new_score !== undefined ? log.new_score : null,
		log.score_delta !== undefined ? log.score_delta : null,
		log.confidence !== undefined ? log.confidence : null,
		log.reason || log.summary || null,
		entitiesStr,
		metaStr,
		log.created_at || Date.now()
	)
	return res.lastInsertRowid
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

export function hasLog (db, articleId, topicId, ownerId = DEFAULT_OWNER, event = "analyzed") {
	if (!articleId) return false
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare("SELECT id FROM logs INDEXED BY idx_logs_article WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event = ? LIMIT 1").get(articleId, parsed.owner_id, parsed.id, event)
	return Boolean(row)
}

export function list (db, options = {}) {
	const params = []
	const conditions = []
	if (options.topicId) {
		const parsed = parseTopicRef(options.topicId, options.ownerId)
		conditions.push("l.owner_id = ? AND l.topic_id = ?")
		params.push(parsed.owner_id, parsed.id)
	} else if (options.ownerId !== undefined && options.ownerId !== null) {
		conditions.push("l.owner_id = ?")
		params.push(options.ownerId)
	} else if (!options.isAdmin) {
		const userId = options.userId || ""
		conditions.push("(l.owner_id = '' OR l.owner_id = ? OR t.is_public = 1)")
		params.push(userId)
	}
	if (options.articleId) {
		conditions.push("l.article_id = ?")
		params.push(options.articleId)
	}
	const eventFilter = options.event
	if (eventFilter && eventFilter !== "all") {
		conditions.push("l.event = ?")
		params.push(eventFilter)
	}
	if (options.minDelta !== undefined && options.minDelta !== null) {
		conditions.push("ABS(l.score_delta) >= ?")
		params.push(Math.abs(Number(options.minDelta)))
	}
	if (options.since) {
		conditions.push("l.created_at >= ?")
		params.push(Number(options.since))
	}
	if (options.until) {
		conditions.push("l.created_at <= ?")
		params.push(Number(options.until))
	}
	const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
	const limit = Math.min(200, Math.max(1, parseInt(options.limit || 50, 10)))
	const offset = Math.max(0, parseInt(options.offset || 0, 10))
	params.push(limit, offset)
	const query = `
		SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at, a.ingested_at as article_ingested_at
		FROM logs l
		LEFT JOIN topics t ON l.owner_id = t.owner_id AND l.topic_id = t.id
		LEFT JOIN articles a ON l.article_id = a.id
		${whereClause}
		ORDER BY l.created_at DESC, l.id DESC
		LIMIT ? OFFSET ?
	`
	const rows = db.prepare(query).all(...params)
	return rows.map(function(r) {
		const hydrated = hydrate(r)
		return {
			id: hydrated.id,
			event: hydrated.event,
			article_id: hydrated.article_id || null,
			article_title: hydrated.article_title || null,
			article_source: hydrated.article_source || null,
			article_published_at: hydrated.article_published_at !== undefined && hydrated.article_published_at !== null ? hydrated.article_published_at : null,
			article_ingested_at: hydrated.article_ingested_at !== undefined && hydrated.article_ingested_at !== null ? hydrated.article_ingested_at : null,
			topic_id: hydrated.topic_id,
			owner_id: hydrated.owner_id,
			old_score: hydrated.old_score,
			new_score: hydrated.new_score,
			score_delta: hydrated.score_delta,
			confidence: hydrated.confidence,
			reason: hydrated.reason || "",
			entities: hydrated.entities,
			metadata_json: hydrated.metadata_json || null,
			created_at: hydrated.created_at
		}
	})
}

export function getRecentForTopic (db, topicId, ownerId = DEFAULT_OWNER, limit = 5) {
	const parsed = parseTopicRef(topicId, ownerId)
	const rows = db.prepare(`
		SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed'
		ORDER BY l.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, limit)
	return rows.map(hydrate)
}

export function getRecentBurstShifts (db, topicId, ownerId = DEFAULT_OWNER, eventTimeMs = Date.now(), lookbackMs = BURST_LOOKBACK_MS) {
	const parsed = parseTopicRef(topicId, ownerId)
	const refMs = typeof eventTimeMs === "number" && !isNaN(eventTimeMs) ? eventTimeMs : Date.now()
	const winMs = typeof lookbackMs === "number" && !isNaN(lookbackMs) && lookbackMs > 0 ? lookbackMs : BURST_LOOKBACK_MS
	const minCreatedAt = refMs - winMs
	return db.prepare(`
		SELECT MIN(COALESCE(a.published_at, l.created_at), l.created_at) AS time, l.created_at, l.score_delta
		FROM logs l INDEXED BY idx_logs_topic_event
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed'
		  AND l.article_id IS NOT NULL AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND l.created_at >= ?
		  AND ABS(MIN(COALESCE(a.published_at, l.created_at), l.created_at) - ?) <= ?
		ORDER BY l.created_at ASC, l.id ASC
	`).all(parsed.owner_id, parsed.id, minCreatedAt, refMs, winMs)
}

export function getMaterialForTopic (db, topicId, ownerId = DEFAULT_OWNER, lookbackMs = 86400000, limit = 15) {
	const parsed = parseTopicRef(topicId, ownerId)
	const cutoff = Date.now() - lookbackMs
	const rows = db.prepare(`
		SELECT l.*, a.title as article_title, a.content as article_content, a.source as article_source, a.published_at as article_published_at
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed' AND l.created_at >= ? AND ABS(COALESCE(l.score_delta, 0)) >= 0.05
		ORDER BY l.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, cutoff, limit)
	return rows.map(hydrate)
}

export function getWindowShiftStats (db, topicId, ownerId = DEFAULT_OWNER, sinceMs = 0, untilMs = Date.now()) {
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare(`
		SELECT COUNT(DISTINCT COALESCE(l.article_id, 'log_' || l.id)) AS cnt,
		       MAX(COALESCE(a.published_at, l.created_at)) AS last_shift_at
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed'
		  AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND l.created_at >= ?
		  AND COALESCE(a.published_at, l.created_at) >= ? AND COALESCE(a.published_at, l.created_at) <= ?
	`).get(parsed.owner_id, parsed.id, sinceMs, sinceMs, untilMs)
	const count = row && typeof row.cnt === "number" ? row.cnt : 0
	const lastShiftAt = row && typeof row.last_shift_at === "number" ? row.last_shift_at : null
	return { count, lastShiftAt }
}

export function getAllWindowShiftStats (db, sinceMs = 0, untilMs = Date.now()) {
	const rows = db.prepare(`
		SELECT l.owner_id, l.topic_id,
		       COUNT(DISTINCT COALESCE(l.article_id, 'log_' || l.id)) AS cnt,
		       MAX(COALESCE(a.published_at, l.created_at)) AS last_shift_at
		FROM logs l INDEXED BY idx_logs_shifts_created
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.event = 'analyzed'
		  AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND l.created_at >= ?
		  AND COALESCE(a.published_at, l.created_at) >= ? AND COALESCE(a.published_at, l.created_at) <= ?
		GROUP BY l.owner_id, l.topic_id
	`).all(sinceMs, sinceMs, untilMs)
	const statsMap = new Map()
	for (const row of rows) {
		const key = row.owner_id ? `${row.owner_id}/${row.topic_id}` : row.topic_id
		statsMap.set(key, {
			count: typeof row.cnt === "number" ? row.cnt : 0,
			lastShiftAt: typeof row.last_shift_at === "number" ? row.last_shift_at : null
		})
	}
	return statsMap
}

export function countMatchedArticlesInWindow (db, topicId, ownerId = DEFAULT_OWNER, sinceMs = 0, untilMs = Date.now()) {
	return getWindowShiftStats(db, topicId, ownerId, sinceMs, untilMs).count
}

export function getEntitiesForTopic (db, topicId, ownerId = DEFAULT_OWNER, options = {}) {
	const parsed = parseTopicRef(topicId, ownerId)
	const limit = options.limit || 50
	const since = options.since || 0
	const rows = db.prepare(`
		SELECT l.id, l.article_id, l.topic_id, l.owner_id, l.entities, l.reason, l.created_at,
		       a.title as article_title, a.source as article_source, a.published_at as article_published_at
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.entities IS NOT NULL AND l.entities != '[]' AND l.created_at >= ?
		ORDER BY l.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, since, limit)
	return rows.map(hydrate)
}

export function getShifts (db, topicId = null, ownerId = null, limit = 20, options = {}) {
	const hasAfterId = options?.afterId !== undefined && options?.afterId !== null && options?.afterId !== ""
	const maxLimit = hasAfterId ? 500 : 200
	const parsedLimit = Math.min(maxLimit, Math.max(1, parseInt(limit || 20, 10)))
	const offset = Math.max(0, parseInt(options?.offset || 0, 10))
	const targetOwnerId = (ownerId !== null && ownerId !== undefined) ? ownerId : ((options && options.ownerId !== undefined) ? options.ownerId : null)
	const conditions = ["l.score_delta IS NOT NULL", "(l.score_delta != 0 OR (l.event = 'analyzed' AND l.article_id IS NULL))"]
	const params = []
	let joinTopics = false
	if (Array.isArray(options?.topics) && options.topics.length > 0) {
		const orClauses = []
		for (const item of options.topics) {
			const parsed = parseTopicRef(item.id || item, item.owner_id !== undefined ? item.owner_id : targetOwnerId)
			orClauses.push("(l.owner_id = ? AND l.topic_id = ?)")
			params.push(parsed.owner_id, parsed.id)
		}
		conditions.push(`(${orClauses.join(" OR ")})`)
	} else if (topicId) {
		const parsed = parseTopicRef(topicId, targetOwnerId)
		conditions.push("l.owner_id = ? AND l.topic_id = ?")
		params.push(parsed.owner_id, parsed.id)
	} else if (targetOwnerId !== null) {
		conditions.push("l.owner_id = ?")
		params.push(targetOwnerId)
	} else if (!options || !options.isAdmin) {
		const userId = (options && options.userId) || ""
		joinTopics = true
		conditions.push("(l.owner_id = '' OR l.owner_id = ? OR t.is_public = 1)")
		params.push(userId)
	}
	if (hasAfterId) {
		conditions.push("l.id > ?")
		params.push(Number(options.afterId))
	}
	if (options?.untilId !== undefined && options?.untilId !== null && options?.untilId !== "") {
		conditions.push("l.id <= ?")
		params.push(Number(options.untilId))
	}
	if (options?.minDelta !== undefined && options?.minDelta !== null) {
		const absMin = Math.abs(Number(options.minDelta))
		conditions.push("(ABS(l.score_delta) >= ? OR (l.event = 'analyzed' AND l.article_id IS NULL AND COALESCE(CAST(json_extract(l.metadata_json, '$.attribution_shift') AS REAL), 0) >= ?))")
		params.push(absMin, absMin * 2)
	}
	if (options?.since !== undefined && options?.since !== null) {
		conditions.push("l.created_at >= ?")
		params.push(Number(options.since))
	}
	if (options?.until !== undefined && options?.until !== null) {
		conditions.push("l.created_at <= ?")
		params.push(Number(options.until))
	}
	params.push(parsedLimit, offset)
	const orderClause = hasAfterId ? "ORDER BY l.id ASC" : "ORDER BY l.created_at DESC, l.id DESC"
	const rows = db.prepare(`
		SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at, a.ingested_at as article_ingested_at
		FROM logs l
		${joinTopics ? "LEFT JOIN topics t ON l.owner_id = t.owner_id AND l.topic_id = t.id" : ""}
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE ${conditions.join(" AND ")}
		${orderClause}
		LIMIT ? OFFSET ?
	`).all(...params)
	return rows.map(hydrate)
}

export function getBaselineScore (db, topicId, ownerId = DEFAULT_OWNER, cutoffMs = 0) {
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare(`
		SELECT old_score FROM logs
		WHERE owner_id = ? AND topic_id = ? AND created_at > ? AND score_delta IS NOT NULL AND score_delta != 0
		ORDER BY created_at ASC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	return row ? row.old_score : null
}

export function getScoreHistory (db, topicId, ownerId = DEFAULT_OWNER, sinceTimestamp = 0, limit = 500) {
	const parsed = parseTopicRef(topicId, ownerId)
	const evals = db.prepare(`
		SELECT l.created_at, l.old_score, l.new_score, l.score_delta, l.reason,
		       a.title as article_title
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.created_at >= ? AND l.score_delta IS NOT NULL AND l.score_delta != 0
		ORDER BY l.created_at ASC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, sinceTimestamp, limit)
	const priorEval = sinceTimestamp > 0 ? db.prepare(`
		SELECT new_score FROM logs
		WHERE owner_id = ? AND topic_id = ? AND created_at < ? AND score_delta IS NOT NULL AND score_delta != 0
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
				reason: item.reason,
				article_title: item.article_title
			}
		})
	}
}

export function getScoreAt (db, topicId, ownerId = DEFAULT_OWNER, cutoffMs = Date.now()) {
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare(`
		SELECT l.new_score
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed' AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND COALESCE(a.published_at, l.created_at) < ?
		ORDER BY COALESCE(a.published_at, l.created_at) DESC, l.id DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	return row ? row.new_score : null
}

export function getLatestSynthesized (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare(`
		SELECT * FROM logs
		WHERE owner_id = ? AND topic_id = ? AND event = 'synthesized'
		ORDER BY created_at DESC, id DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id)
	return hydrate(row)
}

export function getLatestRollup (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare(`
		SELECT * FROM logs
		WHERE owner_id = ? AND topic_id = ? AND event = 'analyzed' AND article_id IS NULL
		ORDER BY created_at DESC, id DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id)
	return hydrate(row)
}

export function updateMetadata (db, logId, metadata) {
	if (!logId) return null
	const metaStr = metadata !== undefined && metadata !== null
		? (typeof metadata === "string" ? metadata : JSON.stringify(metadata))
		: null
	return db.prepare("UPDATE logs SET metadata_json = ? WHERE id = ?").run(metaStr, logId)
}

export function getStateAt (db, topicId, ownerId = DEFAULT_OWNER, cutoffMs = Date.now()) {
	const parsed = parseTopicRef(topicId, ownerId)
	const scoreRow = db.prepare(`
		SELECT l.new_score, l.confidence, l.article_id, COALESCE(a.published_at, l.created_at) AS effective_at
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed' AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND COALESCE(a.published_at, l.created_at) < ?
		ORDER BY COALESCE(a.published_at, l.created_at) DESC, l.id DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	const artRow = db.prepare(`
		SELECT l.article_id
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.article_id IS NOT NULL AND l.event = 'analyzed'
		  AND COALESCE(a.published_at, l.created_at) < ?
		ORDER BY COALESCE(a.published_at, l.created_at) DESC, l.id DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	const synthRow = db.prepare(`
		SELECT new_score, confidence, metadata_json, created_at FROM logs
		WHERE owner_id = ? AND topic_id = ? AND created_at < ? AND event = 'synthesized'
		ORDER BY created_at DESC, id DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	let synthMeta = null
	if (synthRow && synthRow.metadata_json) {
		try {
			synthMeta = typeof synthRow.metadata_json === "string" ? JSON.parse(synthRow.metadata_json) : synthRow.metadata_json
		} catch (e) {
			synthMeta = null
		}
	}
	const hasScore = scoreRow && scoreRow.new_score !== null && scoreRow.new_score !== undefined
	const score = hasScore ? Number(scoreRow.new_score) : 0.0
	const confidence = scoreRow && scoreRow.confidence !== null && scoreRow.confidence !== undefined ? Number(scoreRow.confidence) : (synthRow && synthRow.confidence !== null && synthRow.confidence !== undefined ? Number(synthRow.confidence) : 0.0)
	const scoreAtLastShift = hasScore ? score : null
	const lastArticleId = scoreRow?.article_id || artRow?.article_id || null
	const scoreAtLastSynthesis = synthRow && synthRow.new_score !== null && synthRow.new_score !== undefined ? Number(synthRow.new_score) : null
	const synthesizedAt = synthRow?.created_at || null
	const thesis = synthMeta?.thesis || ""
	const topDrivers = Array.isArray(synthMeta?.top_drivers) ? synthMeta.top_drivers : []
	const factorAttribution = synthMeta?.factor_attribution || null
	const updatedAt = scoreRow?.effective_at || synthRow?.created_at || cutoffMs
	return {
		topic_id: parsed.id,
		owner_id: parsed.owner_id,
		score: score,
		confidence: confidence,
		score_at_last_synthesis: scoreAtLastSynthesis,
		synthesized_at: synthesizedAt,
		score_at_last_shift: scoreAtLastShift,
		thesis: thesis,
		top_drivers: topDrivers,
		factor_attribution: factorAttribution,
		last_article_id: lastArticleId,
		updated_at: updatedAt
	}
}

export function getIncompleteArticlesForTopic (db, topic, options = {}, bundle = null) {
	const parsed = parseTopicRef(topic.id, topic.owner_id)
	const maxArticles = typeof options === "number" ? options : (options.maxArticles || 100)
	const lookbackCutoff = (typeof options === "object" && options.lookbackCutoff !== undefined) ? options.lookbackCutoff : (Date.now() - 7 * 24 * 3600000)
	const ignoreWatermark = Boolean(typeof options === "object" && options.ignoreWatermark)
	const effective = resolveEffectiveTopic(topic, bundle) || topic
	const rawThemes = Array.isArray(effective.themes) ? effective.themes : []
	const ownerCtx = effective.owner_id ? { id: effective.owner_id } : null
	const parsedThemes = rawThemes.filter(function(th) { return typeof th === "string" && th.trim() }).map(function(th) {
		return resolveTopicRef(th.trim(), ownerCtx, bundle) || parseTopicId(th.trim())
	})
	const stateRow = db.prepare("SELECT last_routed_seq FROM topic_state WHERE owner_id = ? AND topic_id = ?").get(parsed.owner_id, parsed.id)
	const lastRoutedSeq = (!ignoreWatermark && stateRow && stateRow.last_routed_seq) ? Number(stateRow.last_routed_seq) : 0
	const orderClause = ignoreWatermark ? "ORDER BY a.published_at DESC" : "ORDER BY a.rowid ASC"
	const raw = db.prepare(`
		SELECT a.rowid AS seq, a.* FROM articles a
		LEFT JOIN logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.event IN ('analyzed', 'duplicate', 'error')
		WHERE a.rowid > ? AND a.published_at >= ? AND r.id IS NULL
		${orderClause}
	`).all(parsed.owner_id, parsed.id, lastRoutedSeq, lookbackCutoff)
	let articles = raw.map(hydrateArticleRow)
	const themeMatchedArticleIds = new Set()
	if (parsedThemes.length > 0 && articles.length > 0) {
		const themeStmt = db.prepare(`
			SELECT l.article_id
			FROM logs l
			LEFT JOIN articles a ON a.id = l.article_id
			WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed' AND l.article_id IS NOT NULL
			  AND COALESCE(a.published_at, l.created_at) >= ?
		`)
		for (const pt of parsedThemes) {
			const rows = themeStmt.all(pt.owner_id, pt.id, lookbackCutoff)
			for (const r of rows) {
				if (r.article_id) themeMatchedArticleIds.add(r.article_id)
			}
		}
	}
	const subscriptionIndex = (typeof options === "object" && options.subscriptionIndex) ? options.subscriptionIndex : null
	const isSubscribedTheme = Boolean(typeof options === "object" && options.isSubscribedTheme)
	articles = articles.filter(function(art) {
		if (themeMatchedArticleIds.has(art.id) || isArticleSourceAllowedForTopic(effective, art, bundle)) return true
		if (subscriptionIndex && typeof subscriptionIndex.matchStage1 === "function") {
			const s1 = subscriptionIndex.matchStage1(art)
			return s1.some(function(cand) { return cand.id === parsed.id && (cand.owner_id || "") === parsed.owner_id })
		}
		return isSubscribedTheme
	})
	if (ignoreWatermark) {
		return articles.slice(0, maxArticles).reverse()
	}
	return articles.slice(0, maxArticles)
}

export function getMatchedArticlesForTopic (db, topic, options = {}) {
	const parsed = parseTopicRef(topic.id, topic.owner_id)
	const maxArticles = typeof options === "number" ? options : (options.maxArticles || 100)
	const lookbackCutoff = (typeof options === "object" && options.lookbackCutoff !== undefined) ? options.lookbackCutoff : (Date.now() - 3 * 24 * 3600000)
	const raw = db.prepare(`
		SELECT a.rowid AS seq, a.* FROM articles a
		JOIN logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.event = 'analyzed'
		WHERE a.published_at >= ?
		ORDER BY a.published_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, lookbackCutoff, maxArticles)
	return raw.map(hydrateArticleRow).reverse()
}

export function deleteForTopic (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = parseTopicRef(topicId, ownerId)
	return db.prepare("DELETE FROM logs WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
}

export function deleteSince (db, topicId, ownerId = DEFAULT_OWNER, sinceMs = 0) {
	const parsed = parseTopicRef(topicId, ownerId)
	return db.prepare(`
		DELETE FROM logs
		WHERE owner_id = ? AND topic_id = ?
		  AND COALESCE((SELECT a.published_at FROM articles a WHERE a.id = logs.article_id), logs.created_at) >= ?
	`).run(parsed.owner_id, parsed.id, sinceMs)
}

export function deleteForArticleTopic (db, articleId, topicId, ownerId = DEFAULT_OWNER, event = null) {
	const parsed = parseTopicRef(topicId, ownerId)
	if (event) {
		return db.prepare("DELETE FROM logs WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event = ?").run(articleId, parsed.owner_id, parsed.id, event)
	}
	return db.prepare("DELETE FROM logs WHERE article_id = ? AND owner_id = ? AND topic_id = ?").run(articleId, parsed.owner_id, parsed.id)
}

export function deleteFailedForTopic (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = parseTopicRef(topicId, ownerId)
	return db.prepare("DELETE FROM logs WHERE owner_id = ? AND topic_id = ? AND event = 'error'").run(parsed.owner_id, parsed.id)
}