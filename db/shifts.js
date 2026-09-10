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
		CREATE TABLE IF NOT EXISTS shift_events (
			id TEXT PRIMARY KEY,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			old_score REAL,
			new_score REAL,
			score_delta REAL,
			significance TEXT,
			summary TEXT,
			trigger_article_ids TEXT,
			created_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_shift_events_topic ON shift_events(owner_id, topic_id, created_at DESC);
	`)
}

export function createShifts (db) {
	init(db)
	return {
		normalizeKey: normalizeKey,
		insert: function(event) { return insert(db, event) },
		getRecent: function(topicId, ownerId, limit, options) { return getRecent(db, topicId, ownerId, limit, options) },
		getBaselineScore: function(topicId, ownerId, cutoffMs) { return getBaselineScore(db, topicId, ownerId, cutoffMs) },
		deleteForTopic: function(topicId, ownerId) { return deleteForTopic(db, topicId, ownerId) }
	}
}

export function insert (db, event) {
	const rawKey = event.topic_id || event.symbol || event.topic
	const parsed = normalizeKey(rawKey, event.owner_id)
	const triggerIds = Array.isArray(event.trigger_article_ids) ? event.trigger_article_ids.slice().sort().join(",") : ""
	const id = event.id || createHash("sha256").update(`${parsed.owner_id}/${parsed.id}:${event.old_score}:${event.new_score}:${triggerIds}`).digest("hex").slice(0, 16)
	const triggerIdsStr = Array.isArray(event.trigger_article_ids) ? JSON.stringify(event.trigger_article_ids) : (event.trigger_article_ids || "[]")

	db.prepare(`
		INSERT INTO shift_events (id, topic_id, owner_id, old_score, new_score, score_delta, significance, summary, trigger_article_ids, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO NOTHING
	`).run(
		id,
		parsed.id,
		parsed.owner_id,
		event.old_score,
		event.new_score,
		event.score_delta,
		event.significance || "LOW",
		event.summary || "",
		triggerIdsStr,
		event.created_at || Date.now()
	)
	return id
}

export function getRecent (db, topicId = null, ownerId = null, limit = 20, options = {}) {
	let rows
	if (topicId) {
		const parsed = normalizeKey(topicId, ownerId)
		rows = db.prepare("SELECT * FROM shift_events WHERE owner_id = ? AND topic_id = ? ORDER BY created_at DESC LIMIT ?").all(parsed.owner_id, parsed.id, limit)
	} else if (options && (options.userId !== undefined || options.isAdmin !== undefined)) {
		if (options.isAdmin) {
			rows = db.prepare("SELECT * FROM shift_events ORDER BY created_at DESC LIMIT ?").all(limit)
		} else {
			const userId = options.userId || ""
			rows = db.prepare(`
				SELECT s.* FROM shift_events s
				LEFT JOIN topics t ON s.owner_id = t.owner_id AND s.topic_id = t.id
				WHERE s.owner_id = ? OR s.owner_id = ? OR t.is_public = 1
				ORDER BY s.created_at DESC LIMIT ?
			`).all(DEFAULT_OWNER, userId, limit)
		}
	} else {
		rows = db.prepare("SELECT * FROM shift_events ORDER BY created_at DESC LIMIT ?").all(limit)
	}
	return rows.map(function(r) {
		if (r.trigger_article_ids) {
			try { r.trigger_article_ids = JSON.parse(r.trigger_article_ids) } catch (e) {}
		}
		return r
	})
}

export function getBaselineScore (db, topicId, ownerId = DEFAULT_OWNER, cutoffMs = 0) {
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare(`
		SELECT old_score FROM shift_events
		WHERE owner_id = ? AND topic_id = ? AND created_at > ?
		ORDER BY created_at ASC LIMIT 1
	`).get(parsed.owner_id, parsed.id, cutoffMs)
	return row ? row.old_score : null
}

export function deleteForTopic (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare("DELETE FROM shift_events WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
}
