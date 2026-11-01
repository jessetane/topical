import { parseTopicId, DEFAULT_OWNER } from "../topic.js"
import { hydrateArticleRow } from "./articles.js"
import { isArticleSourceAllowedForTopic, resolveTopicSources, resolveEffectiveTopic, interpolateTopicTemplate, extractDomainDescriptors } from "../resolver.js"

export function normalizeKey (id, ownerId) {
	if (!id) throw new Error("Topic ID is required")
	if (ownerId !== undefined && ownerId !== null && !String(id).includes("/")) {
		return parseTopicId(ownerId ? `${ownerId}/${id}` : String(id))
	}
	return parseTopicId(String(id))
}

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			event TEXT NOT NULL,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			article_id TEXT,
			matched INTEGER,
			old_score REAL,
			new_score REAL,
			score_delta REAL,
			confidence REAL,
			reason TEXT,
			entities TEXT,
			metadata_json TEXT,
			created_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_logs_topic_event ON logs(owner_id, topic_id, event, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_logs_article ON logs(article_id);
		CREATE INDEX IF NOT EXISTS idx_logs_created_at ON logs(created_at DESC);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_logs_unique_routing ON logs(article_id, owner_id, topic_id) WHERE event = 'routing' AND article_id IS NOT NULL;
		CREATE UNIQUE INDEX IF NOT EXISTS idx_logs_unique_analysis ON logs(article_id, owner_id, topic_id) WHERE event = 'analysis' AND article_id IS NOT NULL;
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
	if (out.matched !== undefined && out.matched !== null) {
		out.matched = Boolean(out.matched)
	}
	return out
}

export function createLogs (db) {
	init(db)
	return {
		normalizeKey: normalizeKey,
		hydrate: hydrate,
		insert: function(log) { return insert(db, log) },
		insertBatch: function(logs) { return insertBatch(db, logs) },
		getLogs: function(options) { return getLogs(db, options) },
		getIncompleteArticlesForTopic: function(topic, stage, options) { return getIncompleteArticlesForTopic(db, topic, stage, options) },
		getMatchedArticlesForTopic: function(topic, options) { return getMatchedArticlesForTopic(db, topic, options) },
		getRecentForTopic: function(topicId, ownerId, limit) { return getRecentForTopic(db, topicId, ownerId, limit) },
		getMaterialForTopic: function(topicId, ownerId, lookbackMs, limit) { return getMaterialForTopic(db, topicId, ownerId, lookbackMs, limit) },
		countMatchedArticlesInWindow: function(topicId, ownerId, sinceMs, untilMs) { return countMatchedArticlesInWindow(db, topicId, ownerId, sinceMs, untilMs) },
		hasLog: function(articleId, topicId, ownerId, event) { return hasLog(db, articleId, topicId, ownerId, event) },
		getEntitiesForTopic: function(topicId, ownerId, options) { return getEntitiesForTopic(db, topicId, ownerId, options) },
		getShifts: function(topicId, ownerId, limit, options) { return getShifts(db, topicId, ownerId, limit, options) },
		getBaselineScore: function(topicId, ownerId, cutoffMs) { return getBaselineScore(db, topicId, ownerId, cutoffMs) },
		getScoreHistory: function(topicId, ownerId, sinceTimestamp, limit) { return getScoreHistory(db, topicId, ownerId, sinceTimestamp, limit) },
		getScoreAt: function(topicId, ownerId, cutoffMs) { return getScoreAt(db, topicId, ownerId, cutoffMs) },
		getStateAt: function(topicId, ownerId, cutoffMs) { return getStateAt(db, topicId, ownerId, cutoffMs) },
		deleteForTopic: function(topicId, ownerId) { return deleteForTopic(db, topicId, ownerId) },
		deleteSince: function(topicId, ownerId, sinceMs) { return deleteSince(db, topicId, ownerId, sinceMs) },
		deleteForArticleTopic: function(articleId, topicId, ownerId, event) { return deleteForArticleTopic(db, articleId, topicId, ownerId, event) },
		deleteFailedForTopic: function(topicId, ownerId) { return deleteFailedForTopic(db, topicId, ownerId) }
	}
}

export function insert (db, log) {
	const rawKey = log.topic_id || log.symbol || log.topic
	const parsed = normalizeKey(rawKey, log.owner_id)
	const entitiesStr = log.entities !== undefined && log.entities !== null
		? (typeof log.entities === "string" ? log.entities : JSON.stringify(log.entities))
		: null
	const metaStr = log.metadata_json !== undefined && log.metadata_json !== null
		? (typeof log.metadata_json === "string" ? log.metadata_json : JSON.stringify(log.metadata_json))
		: (log.meta_json !== undefined && log.meta_json !== null ? (typeof log.meta_json === "string" ? log.meta_json : JSON.stringify(log.meta_json)) : null)
	const event = log.event || (log.article_id ? "analysis" : "synthesis")
	const matchedVal = log.matched !== undefined && log.matched !== null ? (log.matched ? 1 : 0) : null
	const res = db.prepare(`
		INSERT INTO logs (event, article_id, topic_id, owner_id, matched, old_score, new_score, score_delta, confidence, reason, entities, metadata_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		event,
		log.article_id || null,
		parsed.id,
		parsed.owner_id,
		matchedVal,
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

export function hasLog (db, articleId, topicId, ownerId = DEFAULT_OWNER, event = "analysis") {
	if (!articleId) return false
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare("SELECT id FROM logs WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event = ? LIMIT 1").get(articleId, parsed.owner_id, parsed.id, event)
	return Boolean(row)
}

export function getLogs (db, options = {}) {
	const params = []
	const conditions = []
	if (options.topicId) {
		const parsed = normalizeKey(options.topicId, options.ownerId)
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
	const eventFilter = options.event || options.stage
	if (eventFilter && eventFilter !== "all") {
		conditions.push("l.event = ?")
		params.push(eventFilter)
	}
	if (options.minDelta !== undefined && options.minDelta !== null) {
		conditions.push("ABS(l.score_delta) >= ?")
		params.push(Math.abs(Number(options.minDelta)))
	}
	if (options.matched !== undefined && options.matched !== null) {
		conditions.push("l.matched = ?")
		params.push(options.matched ? 1 : 0)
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
		SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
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
			topic_id: hydrated.topic_id,
			owner_id: hydrated.owner_id,
			matched: hydrated.matched !== undefined ? hydrated.matched : null,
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
	const parsed = normalizeKey(topicId, ownerId)
	const rows = db.prepare(`
		SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analysis'
		ORDER BY l.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, limit)
	return rows.map(hydrate)
}

export function getMaterialForTopic (db, topicId, ownerId = DEFAULT_OWNER, lookbackMs = 86400000, limit = 15) {
	const parsed = normalizeKey(topicId, ownerId)
	const cutoff = Date.now() - lookbackMs
	const rows = db.prepare(`
		SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analysis' AND l.created_at >= ? AND ABS(COALESCE(l.score_delta, 0)) >= 0.05
		ORDER BY l.created_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, cutoff, limit)
	return rows.map(hydrate)
}

export function countMatchedArticlesInWindow (db, topicId, ownerId = DEFAULT_OWNER, sinceMs = 0, untilMs = Date.now()) {
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare(`
		SELECT COUNT(DISTINCT COALESCE(l.article_id, 'log_' || l.id)) AS cnt
		FROM logs l
		LEFT JOIN articles a ON l.article_id = a.id
		WHERE l.owner_id = ? AND l.topic_id = ? AND l.matched = 1 AND l.event IN ('routing', 'analysis')
		  AND COALESCE(a.published_at, l.created_at) >= ? AND COALESCE(a.published_at, l.created_at) <= ?
	`).get(parsed.owner_id, parsed.id, sinceMs, untilMs)
	return row && typeof row.cnt === "number" ? row.cnt : 0
}

export function getEntitiesForTopic (db, topicId, ownerId = DEFAULT_OWNER, options = {}) {
	const parsed = normalizeKey(topicId, ownerId)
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
	let rows
	if (topicId) {
		const parsed = normalizeKey(topicId, ownerId)
		rows = db.prepare(`
			SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
			FROM logs l
			LEFT JOIN articles a ON l.article_id = a.id
			WHERE l.owner_id = ? AND l.topic_id = ? AND l.score_delta IS NOT NULL AND l.score_delta != 0
			ORDER BY l.created_at DESC
			LIMIT ?
		`).all(parsed.owner_id, parsed.id, limit)
	} else if (options && options.isAdmin) {
		rows = db.prepare(`
			SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
			FROM logs l
			LEFT JOIN articles a ON l.article_id = a.id
			WHERE l.score_delta IS NOT NULL AND l.score_delta != 0
			ORDER BY l.created_at DESC
			LIMIT ?
		`).all(limit)
	} else {
		const userId = (options && options.userId) || ""
		rows = db.prepare(`
			SELECT l.*, a.title as article_title, a.source as article_source, a.published_at as article_published_at
			FROM logs l
			LEFT JOIN topics t ON l.owner_id = t.owner_id AND l.topic_id = t.id
			LEFT JOIN articles a ON l.article_id = a.id
			WHERE l.score_delta IS NOT NULL AND l.score_delta != 0 AND (l.owner_id = '' OR l.owner_id = ? OR t.is_public = 1)
			ORDER BY l.created_at DESC
			LIMIT ?
		`).all(userId, limit)
	}
	return rows.map(hydrate)
}

export function getBaselineScore (db, topicId, ownerId = DEFAULT_OWNER, cutoffMs = 0) {
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare(`
		SELECT old_score FROM logs
		WHERE owner_id = ? AND topic_id = ? AND created_at > ? AND score_delta IS NOT NULL AND score_delta != 0
		ORDER BY created_at ASC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	return row ? row.old_score : null
}

export function getScoreHistory (db, topicId, ownerId = DEFAULT_OWNER, sinceTimestamp = 0, limit = 500) {
	const parsed = normalizeKey(topicId, ownerId)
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
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare(`
		SELECT new_score FROM logs
		WHERE owner_id = ? AND topic_id = ? AND created_at < ? AND score_delta IS NOT NULL
		ORDER BY created_at DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	return row ? row.new_score : null
}

export function getStateAt (db, topicId, ownerId = DEFAULT_OWNER, cutoffMs = Date.now()) {
	const parsed = normalizeKey(topicId, ownerId)
	const scoreRow = db.prepare(`
		SELECT new_score, confidence, article_id, created_at FROM logs
		WHERE owner_id = ? AND topic_id = ? AND created_at < ? AND score_delta IS NOT NULL
		ORDER BY created_at DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	const artRow = db.prepare(`
		SELECT article_id FROM logs
		WHERE owner_id = ? AND topic_id = ? AND created_at < ? AND article_id IS NOT NULL AND (event = 'analysis' OR matched = 1)
		ORDER BY created_at DESC
		LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	const synthRow = db.prepare(`
		SELECT new_score, confidence, metadata_json, created_at FROM logs
		WHERE owner_id = ? AND topic_id = ? AND created_at < ? AND event = 'synthesis'
		ORDER BY created_at DESC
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
	const lastArticleId = artRow?.article_id || null
	const scoreAtLastSynthesis = synthRow && synthRow.new_score !== null && synthRow.new_score !== undefined ? Number(synthRow.new_score) : null
	const thesis = synthMeta?.thesis || ""
	const topDrivers = Array.isArray(synthMeta?.top_drivers) ? synthMeta.top_drivers : []
	const factorAttribution = synthMeta?.factor_attribution || null
	const updatedAt = scoreRow?.created_at || synthRow?.created_at || cutoffMs
	return {
		topic_id: parsed.id,
		owner_id: parsed.owner_id,
		score: score,
		confidence: confidence,
		score_at_last_synthesis: scoreAtLastSynthesis,
		score_at_last_shift: scoreAtLastShift,
		thesis: thesis,
		top_drivers: topDrivers,
		factor_attribution: factorAttribution,
		last_article_id: lastArticleId,
		updated_at: updatedAt
	}
}

export function getIncompleteArticlesForTopic (db, topic, stage = "routing", options = {}) {
	const parsed = normalizeKey(topic.id, topic.owner_id)
	const maxArticles = typeof options === "number" ? options : (options.maxArticles || 100)
	const lookbackCutoff = (typeof options === "object" && options.lookbackCutoff !== undefined) ? options.lookbackCutoff : (Date.now() - 7 * 24 * 3600000)
	let raw = []
	const effective = resolveEffectiveTopic(topic, db) || topic
	const rawThemes = Array.isArray(effective.themes) ? effective.themes : []
	const parsedThemes = rawThemes.filter(function(th) { return typeof th === "string" && th.trim() }).map(function(th) { return parseTopicId(th.trim()) })
	if (stage === "routing") {
		const stateRow = db.prepare("SELECT last_routed_seq FROM topic_state WHERE owner_id = ? AND topic_id = ?").get(parsed.owner_id, parsed.id)
		const lastRoutedSeq = stateRow && stateRow.last_routed_seq ? Number(stateRow.last_routed_seq) : 0
		const sources = resolveTopicSources(effective, db)
		const params = [parsed.owner_id, parsed.id, lastRoutedSeq, lookbackCutoff]
		let sourceClause = ""
		const sourceConditions = []
		if (sources.length > 0) {
			for (const src of sources) {
				if (typeof src !== "string" || !src.trim()) continue
				const isTemplated = src.includes("{")
				const expanded = isTemplated ? interpolateTopicTemplate(src, effective) : [src]
				for (const item of expanded) {
					const s = item.trim().toLowerCase()
					if (!s) continue
					if (isTemplated) {
						sourceConditions.push("LOWER(a.source_instance) = ?")
						params.push(s)
					} else if (s.startsWith("http://") || s.startsWith("https://")) {
						let hasQuery = false
						try { hasQuery = Boolean(new URL(s).search) } catch {}
						if (!hasQuery) {
							const domains = extractDomainDescriptors(s)
							for (const d of domains) {
								sourceConditions.push("(LOWER(a.url) LIKE ? OR LOWER(a.source_instance) LIKE ?)")
								const term = `%${d}%`
								params.push(term, term)
							}
						}
						sourceConditions.push("(LOWER(a.source_template) LIKE ? OR LOWER(a.source_instance) LIKE ? OR LOWER(a.url) LIKE ?)")
						const term = `%${s}%`
						params.push(term, term, term)
					} else {
						sourceConditions.push("(LOWER(a.source_template) LIKE ? OR LOWER(a.source_instance) LIKE ?)")
						const term = `%${s}%`
						params.push(term, term)
					}
				}
			}
		}
		for (const pt of parsedThemes) {
			sourceConditions.push("EXISTS (SELECT 1 FROM logs tl WHERE tl.article_id = a.id AND tl.owner_id = ? AND tl.topic_id = ? AND tl.event IN ('routing', 'analysis') AND tl.matched = 1)")
			params.push(pt.owner_id, pt.id)
		}
		if (sourceConditions.length > 0) {
			sourceClause = `AND (${sourceConditions.join(" OR ")})`
		} else if (sources.length > 0 || parsedThemes.length > 0) {
			return []
		}
		params.push(maxArticles)
		raw = db.prepare(`
			SELECT a.rowid AS seq, a.* FROM articles a
			LEFT JOIN logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.event IN ('routing', 'analysis', 'error')
			WHERE a.rowid > ? AND a.published_at >= ? AND r.id IS NULL
			${sourceClause}
			ORDER BY a.published_at DESC
			LIMIT ?
		`).all(...params)
	} else if (stage === "evaluation" || stage === "analysis") {
		raw = db.prepare(`
			SELECT a.rowid AS seq, a.* FROM articles a
			JOIN logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.event = 'routing' AND r.matched = 1
			LEFT JOIN logs e ON a.id = e.article_id AND e.owner_id = ? AND e.topic_id = ? AND e.event = 'analysis'
			LEFT JOIN logs err ON a.id = err.article_id AND err.owner_id = ? AND err.topic_id = ? AND err.event = 'error'
			WHERE a.published_at >= ? AND e.id IS NULL AND err.id IS NULL
			ORDER BY a.published_at DESC
			LIMIT ?
		`).all(parsed.owner_id, parsed.id, parsed.owner_id, parsed.id, parsed.owner_id, parsed.id, lookbackCutoff, maxArticles)
	}
	let articles = raw.map(hydrateArticleRow)
	if (stage === "routing") {
		const themeMatchedArticleIds = new Set()
		if (parsedThemes.length > 0 && articles.length > 0) {
			const checkStmt = db.prepare("SELECT 1 FROM logs WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event IN ('routing', 'analysis') AND matched = 1 LIMIT 1")
			for (const art of articles) {
				for (const pt of parsedThemes) {
					if (checkStmt.get(art.id, pt.owner_id, pt.id)) {
						themeMatchedArticleIds.add(art.id)
						break
					}
				}
			}
		}
		articles = articles.filter(function(art) {
			return themeMatchedArticleIds.has(art.id) || isArticleSourceAllowedForTopic(effective, art, db)
		})
	}
	return articles.reverse()
}

export function getMatchedArticlesForTopic (db, topic, options = {}) {
	const parsed = normalizeKey(topic.id, topic.owner_id)
	const maxArticles = typeof options === "number" ? options : (options.maxArticles || 100)
	const lookbackCutoff = (typeof options === "object" && options.lookbackCutoff !== undefined) ? options.lookbackCutoff : (Date.now() - 3 * 24 * 3600000)
	const raw = db.prepare(`
		SELECT a.rowid AS seq, a.* FROM articles a
		JOIN logs r ON a.id = r.article_id AND r.owner_id = ? AND r.topic_id = ? AND r.event = 'routing' AND r.matched = 1
		WHERE a.published_at >= ?
		ORDER BY a.published_at DESC
		LIMIT ?
	`).all(parsed.owner_id, parsed.id, lookbackCutoff, maxArticles)
	return raw.map(hydrateArticleRow).reverse()
}

export function deleteForTopic (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare("DELETE FROM logs WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
}

export function deleteSince (db, topicId, ownerId = DEFAULT_OWNER, sinceMs = 0) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare("DELETE FROM logs WHERE owner_id = ? AND topic_id = ? AND created_at >= ? AND event != 'routing'").run(parsed.owner_id, parsed.id, sinceMs)
}

export function deleteForArticleTopic (db, articleId, topicId, ownerId = DEFAULT_OWNER, event = null) {
	const parsed = normalizeKey(topicId, ownerId)
	if (event) {
		return db.prepare("DELETE FROM logs WHERE article_id = ? AND owner_id = ? AND topic_id = ? AND event = ?").run(articleId, parsed.owner_id, parsed.id, event)
	}
	return db.prepare("DELETE FROM logs WHERE article_id = ? AND owner_id = ? AND topic_id = ?").run(articleId, parsed.owner_id, parsed.id)
}

export function deleteFailedForTopic (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare("DELETE FROM logs WHERE owner_id = ? AND topic_id = ? AND event = 'error'").run(parsed.owner_id, parsed.id)
}