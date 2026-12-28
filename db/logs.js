import { parseTopicId, parseTopicRef, resolveEffectiveTopic, scoreToLatent, BURST_LOOKBACK_MS, DEFAULT_OWNER } from "../topic.js"
import { hydrateArticleRow } from "./articles.js"
import { createBadOptionError, parseIntOption, parseNumberOption, parseBooleanOption, parseTimeOption } from "./options.js"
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
		CREATE INDEX IF NOT EXISTS idx_logs_article_topic_event ON logs(article_id, owner_id, topic_id, event);
		CREATE INDEX IF NOT EXISTS idx_logs_topic_created ON logs(owner_id, topic_id, created_at DESC, id DESC);
		CREATE INDEX IF NOT EXISTS idx_logs_topic_event ON logs(owner_id, topic_id, event, created_at DESC, id DESC);
		CREATE INDEX IF NOT EXISTS idx_logs_event_created ON logs(event, created_at DESC, id DESC);
		CREATE INDEX IF NOT EXISTS idx_logs_shifts_created ON logs(created_at DESC, owner_id, topic_id, article_id) WHERE event = 'analyzed' AND score_delta IS NOT NULL AND score_delta != 0;
		CREATE INDEX IF NOT EXISTS idx_logs_leaf_shifts_topic ON logs(owner_id, topic_id, created_at DESC, id DESC, new_score, confidence, article_id) WHERE event = 'analyzed' AND article_id IS NOT NULL AND score_delta IS NOT NULL AND score_delta != 0;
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
		getMaterialForTopic: function(topicId, ownerId, lookbackMs, limit, minMaterialDelta) { return getMaterialForTopic(db, topicId, ownerId, lookbackMs, limit, minMaterialDelta) },
		getShiftTurnoverSinceSynthesis: function(topicId, ownerId, sinceMs, minMaterialDelta) { return getShiftTurnoverSinceSynthesis(db, topicId, ownerId, sinceMs, minMaterialDelta) },
		getWindowShiftStats: function(topicId, ownerId, sinceMs, untilMs) { return getWindowShiftStats(db, topicId, ownerId, sinceMs, untilMs) },
		getAllWindowShiftStats: function(sinceMs, untilMs) { return getAllWindowShiftStats(db, sinceMs, untilMs) },
		countMatchedArticlesInWindow: function(topicId, ownerId, sinceMs, untilMs) { return countMatchedArticlesInWindow(db, topicId, ownerId, sinceMs, untilMs) },
		get: function(articleId, topicId, ownerId, event) { return getForArticleTopic(db, articleId, topicId, ownerId, event) },
		has: function(articleId, topicId, ownerId, event) { return hasLog(db, articleId, topicId, ownerId, event) },
		getShifts: function(topicId, ownerId, limit, options) { return getShifts(db, topicId, ownerId, limit, options) },
		getBaselineScore: function(topicId, ownerId, cutoffMs) { return getBaselineScore(db, topicId, ownerId, cutoffMs) },
		getScoreAt: function(topicId, ownerId, cutoffMs) { return getScoreAt(db, topicId, ownerId, cutoffMs) },
		reconstructStateBefore: function(topicId, ownerId, cutoffMs) { return reconstructStateBefore(db, topicId, ownerId, cutoffMs) },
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
	const parsed = parseTopicRef(log.topic_id, log.owner_id)
	const entitiesStr = log.entities !== undefined && log.entities !== null
		? (typeof log.entities === "string" ? log.entities : JSON.stringify(log.entities))
		: null
	const metaStr = log.metadata_json !== undefined && log.metadata_json !== null
		? (typeof log.metadata_json === "string" ? log.metadata_json : JSON.stringify(log.metadata_json))
		: null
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
		log.reason || null,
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

/**
 * Fetch the single analyzed/duplicate log row for an article-topic pair using idx_logs_article_topic_event.
 */
export function getForArticleTopic (db, articleId, topicId, ownerId = DEFAULT_OWNER, event = "analyzed") {
	if (!articleId) return null
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare("SELECT * FROM logs INDEXED BY idx_logs_article_topic_event WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event = ? LIMIT 1").get(articleId, parsed.owner_id, parsed.id, event)
	return hydrate(row)
}

export function hasLog (db, articleId, topicId, ownerId = DEFAULT_OWNER, event = "analyzed") {
	if (!articleId) return false
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare("SELECT id FROM logs INDEXED BY idx_logs_article_topic_event WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event = ? LIMIT 1").get(articleId, parsed.owner_id, parsed.id, event)
	return Boolean(row)
}

export function list (db, options = {}) {
	const minDeltaVal = parseNumberOption(options.minDelta, null, "min_delta")
	const sinceVal = parseTimeOption(options.since, "since")
	const untilVal = parseTimeOption(options.until, "until")
	const hasEntities = parseBooleanOption(options.hasEntities, false, "has_entities")
	const rawLimit = parseIntOption(options.limit, 50, "limit")
	const limit = Math.min(200, Math.max(1, rawLimit))
	const rawOffset = parseIntOption(options.offset, 0, "offset")
	if (rawOffset < 0) {
		throw createBadOptionError("offset must be a non-negative integer.")
	}
	const offset = rawOffset
	const params = []
	const conditions = []
	if (Array.isArray(options.topics) && options.topics.length > 0) {
		const orClauses = []
		for (const item of options.topics) {
			const parsed = parseTopicRef(item.id || item, item.owner_id !== undefined ? item.owner_id : options.ownerId)
			orClauses.push("(l.owner_id = ? AND l.topic_id = ?)")
			params.push(parsed.owner_id, parsed.id)
		}
		conditions.push(`(${orClauses.join(" OR ")})`)
	} else if (options.topicId) {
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
	if (hasEntities) {
		conditions.push("l.entities IS NOT NULL AND l.entities != '[]'")
	}
	const eventFilter = options.event
	if (eventFilter && eventFilter !== "all") {
		conditions.push("l.event = ?")
		params.push(eventFilter)
	}
	if (minDeltaVal !== null) {
		conditions.push("ABS(l.score_delta) >= ?")
		params.push(Math.abs(minDeltaVal))
	}
	if (sinceVal !== null) {
		conditions.push("l.created_at >= ?")
		params.push(sinceVal)
	}
	if (untilVal !== null) {
		conditions.push("l.created_at <= ?")
		params.push(untilVal)
	}
	const includeArticle = Boolean(options.includeArticle)
	const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
	params.push(limit, offset)
	const fieldsMap = options.fields instanceof Map ? options.fields : null
	const needReason = !fieldsMap || fieldsMap.has("reason")
	const needEntities = !fieldsMap || fieldsMap.has("entities") || hasEntities
	const needMeta = !fieldsMap || fieldsMap.has("metadata_json")
	const logCols = [
		"l.id", "l.event", "l.topic_id", "l.owner_id", "l.article_id",
		"l.old_score", "l.new_score", "l.score_delta", "l.confidence", "l.created_at"
	]
	if (needReason) logCols.push("l.reason")
	if (needEntities) logCols.push("l.entities")
	if (needMeta) logCols.push("l.metadata_json")
	let articleCols = ""
	if (includeArticle) {
		const subArt = fieldsMap ? fieldsMap.get("article") : true
		const needArtContent = !subArt || subArt === true || (subArt instanceof Map && subArt.has("content"))
		articleCols = needArtContent
			? ", a.url AS article_url, a.title AS article_title, a.content AS article_content, a.source AS article_source, a.author AS article_author, a.published_at AS article_published_at, a.ingested_at AS article_ingested_at"
			: ", a.url AS article_url, a.title AS article_title, a.source AS article_source, a.author AS article_author, a.published_at AS article_published_at, a.ingested_at AS article_ingested_at"
	}
	const query = `
		SELECT ${logCols.join(", ")}${articleCols}
		FROM logs l
		LEFT JOIN topics t ON l.owner_id = t.owner_id AND l.topic_id = t.id
		${includeArticle ? "LEFT JOIN articles a ON l.article_id = a.id" : ""}
		${whereClause}
		ORDER BY l.created_at DESC, l.id DESC
		LIMIT ? OFFSET ?
	`
	const rows = db.prepare(query).all(...params)
	return rows.map(function(r) {
		const hydrated = hydrate(r)
		const out = {
			id: hydrated.id,
			event: hydrated.event,
			article_id: hydrated.article_id || null,
			topic_id: hydrated.topic_id,
			owner_id: hydrated.owner_id,
			old_score: hydrated.old_score,
			new_score: hydrated.new_score,
			score_delta: hydrated.score_delta,
			confidence: hydrated.confidence,
			reason: hydrated.reason || null,
			entities: hydrated.entities,
			metadata_json: hydrated.metadata_json || null,
			created_at: hydrated.created_at
		}
		if (includeArticle && hydrated.article_id && (hydrated.article_title !== undefined || hydrated.article_source !== undefined || hydrated.article_published_at !== undefined)) {
			out.article = {
				id: hydrated.article_id,
				url: hydrated.article_url || null,
				title: hydrated.article_title || "",
				content: hydrated.article_content !== undefined ? hydrated.article_content : "",
				source: hydrated.article_source || "unknown",
				author: hydrated.article_author || null,
				published_at: hydrated.article_published_at !== undefined && hydrated.article_published_at !== null ? Number(hydrated.article_published_at) : null,
				ingested_at: hydrated.article_ingested_at !== undefined && hydrated.article_ingested_at !== null ? Number(hydrated.article_ingested_at) : null
			}
		}
		return out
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
		SELECT l.article_id, MIN(COALESCE(a.published_at, l.created_at), l.created_at) AS time, l.created_at, l.score_delta
		FROM logs l INDEXED BY idx_logs_topic_event
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed'
		  AND l.article_id IS NOT NULL AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND l.created_at >= ?
		  AND ABS(MIN(COALESCE(a.published_at, l.created_at), l.created_at) - ?) <= ?
		ORDER BY l.created_at ASC, l.id ASC
	`).all(parsed.owner_id, parsed.id, minCreatedAt, refMs, winMs)
}

function getLatentShiftDelta (oldScore, newScore) {
	return Math.abs(scoreToLatent(Number(newScore)) - scoreToLatent(Number(oldScore)))
}

export function getMaterialForTopic (db, topicId, ownerId = DEFAULT_OWNER, lookbackMs = 86400000, limit = 15, minMaterialDelta = 0.05) {
	if (limit <= 0) return []
	const parsed = parseTopicRef(topicId, ownerId)
	const cutoff = Date.now() - lookbackMs
	const matMin = typeof minMaterialDelta === "number" && !isNaN(minMaterialDelta) ? Math.abs(minMaterialDelta) : 0.05
	const scanStmt = db.prepare(`
		SELECT l.id, l.old_score, l.new_score
		FROM logs l
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed'
		  AND l.article_id IS NOT NULL AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND l.old_score IS NOT NULL AND l.new_score IS NOT NULL
		  AND l.created_at >= ?
		ORDER BY l.created_at DESC, l.id DESC
	`)
	const ids = []
	for (const row of scanStmt.iterate(parsed.owner_id, parsed.id, cutoff)) {
		if (getLatentShiftDelta(row.old_score, row.new_score) < matMin) continue
		ids.push(row.id)
		if (ids.length >= limit) break
	}
	if (ids.length === 0) return []
	const placeholders = ids.map(function() { return "?" }).join(", ")
	const rows = db.prepare(`
		SELECT l.*, a.title as article_title, a.content as article_content, a.source as article_source, a.published_at as article_published_at
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.id IN (${placeholders})
		ORDER BY l.created_at DESC, l.id DESC
	`).all(...ids)
	return rows.map(hydrate)
}

export function getShiftTurnoverSinceSynthesis (db, topicId, ownerId = DEFAULT_OWNER, sinceMs = null, minMaterialDelta = 0.05) {
	const parsed = parseTopicRef(topicId, ownerId)
	const latestSynth = getLatestSynthesized(db, parsed.id, parsed.owner_id)
	const cutoff = sinceMs !== null && sinceMs !== undefined && !isNaN(Number(sinceMs))
		? Number(sinceMs)
		: (latestSynth?.created_at ?? null)
	if (cutoff === null) {
		return { turnover: 0, materialCount: 0, shiftCount: 0 }
	}
	const matMin = typeof minMaterialDelta === "number" && !isNaN(minMaterialDelta) ? Math.abs(minMaterialDelta) : 0.05
	const useLogIdTiebreak = Boolean(latestSynth && latestSynth.created_at === cutoff && latestSynth.id)
	const afterClause = useLogIdTiebreak
		? "l.created_at >= ? AND (l.created_at > ? OR l.id > ?)"
		: "l.created_at > ?"
	const params = useLogIdTiebreak
		? [parsed.owner_id, parsed.id, cutoff, cutoff, latestSynth.id]
		: [parsed.owner_id, parsed.id, cutoff]
	const rows = db.prepare(`
		SELECT l.old_score, l.new_score
		FROM logs l
		WHERE l.owner_id = ? AND l.topic_id = ?
		  AND l.event = 'analyzed' AND l.article_id IS NOT NULL
		  AND l.score_delta IS NOT NULL AND l.score_delta != 0
		  AND l.old_score IS NOT NULL AND l.new_score IS NOT NULL
		  AND ${afterClause}
	`).all(...params)
	let turnover = 0
	let materialCount = 0
	for (const row of rows) {
		const latentDelta = getLatentShiftDelta(row.old_score, row.new_score)
		turnover += latentDelta
		if (latentDelta >= matMin) materialCount++
	}
	return {
		turnover: Math.round(turnover * 10000) / 10000,
		materialCount,
		shiftCount: rows.length
	}
}

function hasIndex (db, name) {
	return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name))
}

export function getWindowShiftStats (db, topicId, ownerId = DEFAULT_OWNER, sinceMs = 0, untilMs = Date.now()) {
	const parsed = parseTopicRef(topicId, ownerId)
	const artHint = hasIndex(db, "idx_articles_id_pub") ? " INDEXED BY idx_articles_id_pub" : ""
	const row = db.prepare(`
		SELECT COUNT(DISTINCT COALESCE(l.article_id, 'log_' || l.id)) AS cnt,
		       MAX(COALESCE(a.published_at, l.created_at)) AS last_shift_at
		FROM logs l
		LEFT JOIN articles a${artHint} ON l.article_id = a.id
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
	const artHint = hasIndex(db, "idx_articles_id_pub") ? " INDEXED BY idx_articles_id_pub" : ""
	const rows = db.prepare(`
		SELECT l.owner_id, l.topic_id,
		       COUNT(DISTINCT COALESCE(l.article_id, 'log_' || l.id)) AS cnt,
		       MAX(COALESCE(a.published_at, l.created_at)) AS last_shift_at
		FROM logs l INDEXED BY idx_logs_shifts_created
		LEFT JOIN articles a${artHint} ON l.article_id = a.id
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

export function getShifts (db, topicId = null, ownerId = null, limit = 20, options = {}) {
	const afterIdVal = parseIntOption(options?.afterId, null, "after_id")
	if (afterIdVal !== null && afterIdVal < 0) {
		throw createBadOptionError("after_id must be a non-negative integer log ID.")
	}
	const hasAfterId = afterIdVal !== null
	const untilIdVal = parseIntOption(options?.untilId, null, "until_id")
	const minDeltaVal = parseNumberOption(options?.minDelta, null, "min_delta")
	const sinceVal = parseTimeOption(options?.since, "since")
	const untilVal = parseTimeOption(options?.until, "until")
	const includeArticle = Boolean(options?.includeArticle)
	const fieldsMap = options?.fields instanceof Map ? options.fields : null
	const subArt = fieldsMap ? fieldsMap.get("article") : true
	const needArtContent = includeArticle && Boolean(subArt && (subArt === true || (subArt instanceof Map && subArt.has("content"))))
	const defaultMaxLimit = needArtContent ? 500 : 5000
	const maxLimit = Number.isInteger(options?.maxLimit) && options.maxLimit > 0 ? options.maxLimit : defaultMaxLimit
	const rawLimit = parseIntOption(limit, 20, "limit")
	const parsedLimit = Math.min(maxLimit, Math.max(1, rawLimit))
	const rawOffset = parseIntOption(options?.offset, 0, "offset")
	if (rawOffset < 0) {
		throw createBadOptionError("offset must be a non-negative integer.")
	}
	const offset = rawOffset
	const targetOwnerId = (ownerId !== null && ownerId !== undefined) ? ownerId : ((options && options.ownerId !== undefined) ? options.ownerId : null)
	const baseConditions = ["l.score_delta IS NOT NULL", "(l.score_delta != 0 OR (l.event = 'analyzed' AND l.article_id IS NULL))"]
	const baseParams = []
	if (hasAfterId) {
		baseConditions.push("l.id > ?")
		baseParams.push(afterIdVal)
	}
	if (untilIdVal !== null) {
		baseConditions.push("l.id <= ?")
		baseParams.push(untilIdVal)
	}
	if (minDeltaVal !== null) {
		const absMin = Math.abs(minDeltaVal)
		baseConditions.push("(ABS(l.score_delta) >= ? OR (l.event = 'analyzed' AND l.article_id IS NULL AND COALESCE(CAST(json_extract(l.metadata_json, '$.attribution_shift') AS REAL), 0) >= ?))")
		baseParams.push(absMin, absMin * 2)
	}
	if (sinceVal !== null) {
		baseConditions.push("l.created_at >= ?")
		baseParams.push(sinceVal)
	}
	if (untilVal !== null) {
		baseConditions.push("l.created_at <= ?")
		baseParams.push(untilVal)
	}
	const uniqueTopics = []
	if (Array.isArray(options?.topics) && options.topics.length > 0) {
		const seenTopics = new Set()
		for (const item of options.topics) {
			const parsed = parseTopicRef(item.id || item, item.owner_id !== undefined ? item.owner_id : targetOwnerId)
			const key = `${parsed.owner_id}\0${parsed.id}`
			if (seenTopics.has(key)) continue
			seenTopics.add(key)
			uniqueTopics.push(parsed)
		}
	}
	const usePerTopicUnion = !hasAfterId && uniqueTopics.length > 1 && uniqueTopics.length <= 100
	const orderClause = hasAfterId ? "ORDER BY l.id ASC" : "ORDER BY l.created_at DESC, l.id DESC"
	const needReason = !fieldsMap || fieldsMap.has("reason")
	const needEntities = !fieldsMap || fieldsMap.has("entities")
	const needMeta = !fieldsMap || fieldsMap.has("gross_score") || fieldsMap.has("conflict") || fieldsMap.has("dispersion") || fieldsMap.has("attribution_shift") || fieldsMap.has("trigger_article_ids") || fieldsMap.has("burst_factor") || fieldsMap.has("age_factor") || fieldsMap.has("factor_attribution")
	const logCols = [
		"l.id", "l.event", "l.topic_id", "l.owner_id", "l.article_id",
		"l.old_score", "l.new_score", "l.score_delta", "l.confidence", "l.created_at"
	]
	if (needReason) logCols.push("l.reason")
	if (needEntities) logCols.push("l.entities")
	if (needMeta) logCols.push("l.metadata_json")
	let articleCols = ""
	let articleJoin = ""
	if (includeArticle && subArt) {
		const artColList = []
		const wantAllArt = subArt === true
		if (wantAllArt || subArt.has("url")) artColList.push("a.url AS article_url")
		if (wantAllArt || subArt.has("title")) artColList.push("a.title AS article_title")
		if (needArtContent) artColList.push("a.content AS article_content")
		if (wantAllArt || subArt.has("source")) artColList.push("a.source AS article_source")
		if (wantAllArt || subArt.has("author")) artColList.push("a.author AS article_author")
		if (wantAllArt || subArt.has("published_at")) artColList.push("a.published_at AS article_published_at")
		if (wantAllArt || subArt.has("ingested_at")) artColList.push("a.ingested_at AS article_ingested_at")
		if (artColList.length === 0) artColList.push("a.published_at AS article_published_at")
		articleCols = `, ${artColList.join(", ")}`
		articleJoin = "LEFT JOIN articles a ON l.article_id = a.id"
	}
	let rows
	if (usePerTopicUnion) {
		const perTopicLimit = parsedLimit + offset
		const sharedWhere = baseConditions.join(" AND ")
		const branches = []
		const unionParams = []
		for (const parsed of uniqueTopics) {
			branches.push(`SELECT id FROM (SELECT l.id FROM logs l WHERE l.owner_id = ? AND l.topic_id = ? AND ${sharedWhere} ORDER BY l.created_at DESC, l.id DESC LIMIT ?)`)
			unionParams.push(parsed.owner_id, parsed.id, ...baseParams, perTopicLimit)
		}
		unionParams.push(parsedLimit, offset)
		rows = db.prepare(`
			SELECT ${logCols.join(", ")}${articleCols}
			FROM (${branches.join(" UNION ALL ")}) c
			JOIN logs l ON l.id = c.id
			${articleJoin}
			ORDER BY l.created_at DESC, l.id DESC
			LIMIT ? OFFSET ?
		`).all(...unionParams)
	} else {
		const conditions = [...baseConditions]
		const params = [...baseParams]
		let joinTopics = false
		if (uniqueTopics.length > 0) {
			const orClauses = []
			for (const parsed of uniqueTopics) {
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
		params.push(parsedLimit, offset)
		rows = db.prepare(`
			SELECT ${logCols.join(", ")}${articleCols}
			FROM logs l
			${joinTopics ? "LEFT JOIN topics t ON l.owner_id = t.owner_id AND l.topic_id = t.id" : ""}
			${articleJoin}
			WHERE ${conditions.join(" AND ")}
			${orderClause}
			LIMIT ? OFFSET ?
		`).all(...params)
	}
	return rows.map(function (row) {
		const h = hydrate(row)
		if (includeArticle && subArt && h.article_id) {
			h.article = {
				id: h.article_id,
				url: h.article_url || null,
				title: h.article_title || "",
				content: h.article_content !== undefined ? h.article_content : "",
				source: h.article_source || "unknown",
				author: h.article_author || null,
				published_at: h.article_published_at !== undefined && h.article_published_at !== null ? Number(h.article_published_at) : null,
				ingested_at: h.article_ingested_at !== undefined && h.article_ingested_at !== null ? Number(h.article_ingested_at) : null
			}
		}
		return h
	})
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

export function reconstructStateBefore (db, topicId, ownerId = DEFAULT_OWNER, cutoffMs = Date.now()) {
	const parsed = parseTopicRef(topicId, ownerId)
	const scoreRow = db.prepare(`
		SELECT l.new_score, l.confidence, l.article_id,
		       COALESCE(CAST(json_extract(l.metadata_json, '$.anchor_at') AS INTEGER), a.published_at, l.created_at) AS effective_at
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
	const usePublishedIndex = !ignoreWatermark && lastRoutedSeq <= 0
	const fromClause = usePublishedIndex ? "FROM articles a INDEXED BY idx_articles_published" : "FROM articles a"
	const seqPredicate = usePublishedIndex ? "" : "a.rowid > ? AND "
	const orderClause = ignoreWatermark ? "ORDER BY a.published_at DESC" : "ORDER BY a.rowid ASC"
	const params = usePublishedIndex
		? [parsed.owner_id, parsed.id, lookbackCutoff]
		: [parsed.owner_id, parsed.id, lastRoutedSeq, lookbackCutoff]
	const candidates = db.prepare(`
		SELECT a.rowid AS seq, a.id, a.url, a.sources, a.source_instance, a.source_template, a.published_at
		${fromClause}
		LEFT JOIN logs r INDEXED BY idx_logs_article_topic_event ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.event IN ('analyzed', 'duplicate', 'error')
		WHERE ${seqPredicate}a.published_at >= ? AND r.id IS NULL
		${orderClause}
	`).all(...params)
	if (candidates.length === 0) return []
	const chunkSize = 500
	const subscriptionIndex = (typeof options === "object" && options.subscriptionIndex) ? options.subscriptionIndex : null
	const sourceTypes = subscriptionIndex ? subscriptionIndex.sourceTypes : undefined
	const hasMatchStage1 = Boolean(subscriptionIndex && typeof subscriptionIndex.matchStage1 === "function")
	const selected = []
	for (let i = 0; i < candidates.length && selected.length < maxArticles; i += chunkSize) {
		const chunk = candidates.slice(i, i + chunkSize)
		const themeMatchedIds = new Set()
		if (parsedThemes.length > 0) {
			const idChunk = chunk.map(function(c) { return c.id })
			const placeholders = idChunk.map(function() { return "?" }).join(", ")
			const themeStmt = db.prepare(`
				SELECT DISTINCT l.article_id
				FROM logs l INDEXED BY idx_logs_article_topic_event
				WHERE l.article_id IN (${placeholders}) AND l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed'
			`)
			for (const pt of parsedThemes) {
				const rows = themeStmt.all(...idChunk, pt.owner_id, pt.id)
				for (const r of rows) {
					if (r.article_id) themeMatchedIds.add(r.article_id)
				}
			}
		}
		for (const cand of chunk) {
			try {
				cand.sources = JSON.parse(cand.sources || "[]")
			} catch {
				cand.sources = []
			}
			let allowed = themeMatchedIds.has(cand.id) || isArticleSourceAllowedForTopic(effective, cand, bundle, sourceTypes)
			if (!allowed && hasMatchStage1) {
				const s1 = subscriptionIndex.matchStage1(cand)
				allowed = s1.some(function(entry) { return entry.id === parsed.id && (entry.owner_id || "") === parsed.owner_id })
			}
			if (allowed) {
				selected.push(cand)
				if (selected.length >= maxArticles) break
			}
		}
	}
	if (selected.length === 0) return []
	if (ignoreWatermark) selected.reverse()
	const fullById = new Map()
	for (let i = 0; i < selected.length; i += chunkSize) {
		const idChunk = selected.slice(i, i + chunkSize).map(function(c) { return c.id })
		const placeholders = idChunk.map(function() { return "?" }).join(", ")
		const fullRows = db.prepare(`SELECT rowid AS seq, * FROM articles WHERE id IN (${placeholders})`).all(...idChunk)
		for (const row of fullRows) {
			const hydrated = hydrateArticleRow(row)
			if (hydrated && hydrated.id) fullById.set(hydrated.id, hydrated)
		}
	}
	return selected.map(function(c) { return fullById.get(c.id) }).filter(Boolean)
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