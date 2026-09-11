import { randomUUID } from "node:crypto"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"

export const MAX_TOPICS_PER_WATCHLIST = 100

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS watchlists (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			name TEXT NOT NULL,
			topics TEXT NOT NULL DEFAULT '[]',
			emails TEXT NOT NULL DEFAULT '[]',
			channels TEXT NOT NULL DEFAULT '["email"]',
			webhook_url TEXT,
			min_delta REAL,
			min_confidence REAL,
			debounce_ms INTEGER NOT NULL DEFAULT 15000,
			is_active INTEGER NOT NULL DEFAULT 1,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		);
		CREATE INDEX IF NOT EXISTS idx_watchlists_user ON watchlists(user_id, is_active);
	`)
}

export function normalizeTopicItem (item, defaultMinDelta = null, defaultMinConfidence = null) {
	if (!item) return null
	if (typeof item === "string") {
		const parsed = parseTopicId(item)
		return {
			topic: toQualifiedTopicId(parsed),
			id: parsed.id,
			owner_id: parsed.owner_id,
			min_delta: defaultMinDelta,
			min_confidence: defaultMinConfidence
		}
	}
	if (typeof item === "object" && item.topic) {
		const parsed = parseTopicId(item.topic)
		const itemDelta = (item.min_delta !== undefined && item.min_delta !== null) ? Number(item.min_delta) : defaultMinDelta
		const itemConf = (item.min_confidence !== undefined && item.min_confidence !== null) ? Number(item.min_confidence) : defaultMinConfidence
		return {
			topic: toQualifiedTopicId(parsed),
			id: parsed.id,
			owner_id: parsed.owner_id,
			min_delta: itemDelta,
			min_confidence: itemConf
		}
	}
	return null
}

export function hydrate (row) {
	if (!row) return null
	const out = { ...row }
	try { out.topics = JSON.parse(row.topics || "[]") } catch (e) { out.topics = [] }
	try { out.emails = JSON.parse(row.emails || "[]") } catch (e) { out.emails = [] }
	try { out.channels = JSON.parse(row.channels || "[]") } catch (e) { out.channels = ["email"] }
	out.is_active = out.is_active === 1
	out.min_delta = row.min_delta !== null && row.min_delta !== undefined ? Number(row.min_delta) : null
	out.min_confidence = row.min_confidence !== null && row.min_confidence !== undefined ? Number(row.min_confidence) : null
	out.debounce_ms = Number(out.debounce_ms)
	return out
}

export function createWatchlists (db) {
	init(db)
	return {
		create: function(data) { return create(db, data) },
		get: function(id) { return get(db, id) },
		update: function(id, data) { return update(db, id, data) },
		delete: function(id) { return deleteWatchlist(db, id) },
		listForUser: function(userId) { return listForUser(db, userId) },
		listActive: function() { return listActive(db) },
		removeTopicFromAll: function(topicRef) { return removeTopicFromAll(db, topicRef) },
		normalizeTopicItem: normalizeTopicItem
	}
}

export function create (db, data) {
	if (!data.user_id) throw new Error("user_id is required")
	if (!data.name || !data.name.trim()) throw new Error("Watchlist name is required")

	const rawTopics = Array.isArray(data.topics) ? data.topics : []
	if (rawTopics.length > MAX_TOPICS_PER_WATCHLIST) {
		throw new Error(`Watchlist exceeds maximum allowed topics (${MAX_TOPICS_PER_WATCHLIST})`)
	}

	const id = data.id || randomUUID()
	const now = Date.now()
	const topicsStr = JSON.stringify(rawTopics)
	const emailsStr = Array.isArray(data.emails) ? JSON.stringify(data.emails) : (data.email ? JSON.stringify([data.email]) : "[]")
	const channelsStr = Array.isArray(data.channels) ? JSON.stringify(data.channels) : JSON.stringify(["email"])
	const minDelta = (data.min_delta !== undefined && data.min_delta !== null) ? Number(data.min_delta) : null
	const minConfidence = (data.min_confidence !== undefined && data.min_confidence !== null) ? Number(data.min_confidence) : null
	const debounceMs = data.debounce_ms !== undefined ? Number(data.debounce_ms) : 15000
	const webhookUrl = data.webhook_url || null
	const isActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1

	db.prepare(`
		INSERT INTO watchlists (id, user_id, name, topics, emails, channels, webhook_url, min_delta, min_confidence, debounce_ms, is_active, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		id,
		data.user_id,
		data.name.trim(),
		topicsStr,
		emailsStr,
		channelsStr,
		webhookUrl,
		minDelta,
		minConfidence,
		debounceMs,
		isActive,
		now,
		now
	)

	return get(db, id)
}

export function get (db, id) {
	const row = db.prepare("SELECT * FROM watchlists WHERE id = ?").get(id)
	return hydrate(row)
}

export function update (db, id, data) {
	const existing = get(db, id)
	if (!existing) return null

	const name = data.name !== undefined ? data.name.trim() : existing.name
	if (data.name !== undefined && !name) {
		throw new Error("Watchlist name cannot be empty")
	}
	let topicsStr = JSON.stringify(existing.topics)
	if (data.topics !== undefined) {
		if (Array.isArray(data.topics) && data.topics.length > MAX_TOPICS_PER_WATCHLIST) {
			throw new Error(`Watchlist exceeds maximum allowed topics (${MAX_TOPICS_PER_WATCHLIST})`)
		}
		topicsStr = JSON.stringify(Array.isArray(data.topics) ? data.topics : [])
	}

	let emailsStr = JSON.stringify(existing.emails)
	if (data.emails !== undefined) {
		emailsStr = JSON.stringify(Array.isArray(data.emails) ? data.emails : (data.emails ? [data.emails] : []))
	} else if (data.email !== undefined) {
		emailsStr = JSON.stringify(data.email ? [data.email] : [])
	}

	let channelsStr = JSON.stringify(existing.channels)
	if (data.channels !== undefined) {
		channelsStr = JSON.stringify(Array.isArray(data.channels) ? data.channels : (data.channels ? [data.channels] : ["email"]))
	}

	const webhookUrl = data.webhook_url !== undefined ? data.webhook_url : existing.webhook_url
	const minDelta = data.min_delta !== undefined ? (data.min_delta !== null ? Number(data.min_delta) : null) : existing.min_delta
	const minConfidence = data.min_confidence !== undefined ? (data.min_confidence !== null ? Number(data.min_confidence) : null) : existing.min_confidence
	const debounceMs = data.debounce_ms !== undefined ? Number(data.debounce_ms) : existing.debounce_ms
	const isActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : (existing.is_active ? 1 : 0)
	const now = Date.now()

	db.prepare(`
		UPDATE watchlists SET
			name = ?,
			topics = ?,
			emails = ?,
			channels = ?,
			webhook_url = ?,
			min_delta = ?,
			min_confidence = ?,
			debounce_ms = ?,
			is_active = ?,
			updated_at = ?
		WHERE id = ?
	`).run(
		name,
		topicsStr,
		emailsStr,
		channelsStr,
		webhookUrl,
		minDelta,
		minConfidence,
		debounceMs,
		isActive,
		now,
		id
	)

	return get(db, id)
}

export function deleteWatchlist (db, id) {
	const res = db.prepare("DELETE FROM watchlists WHERE id = ?").run(id)
	return res.changes > 0
}

export function listForUser (db, userId) {
	const rows = db.prepare("SELECT * FROM watchlists WHERE user_id = ? ORDER BY created_at ASC").all(userId)
	return rows.map(hydrate)
}

export function listActive (db) {
	const rows = db.prepare("SELECT * FROM watchlists WHERE is_active = 1").all()
	return rows.map(function(row) {
		const hydrated = hydrate(row)
		hydrated.normalized_topics = hydrated.topics.map(function(t) {
			return normalizeTopicItem(t, hydrated.min_delta, hydrated.min_confidence)
		}).filter(Boolean)
		return hydrated
	})
}

export function removeTopicFromAll (db, topicRef) {
	if (!topicRef) return []
	const parsed = parseTopicId(topicRef)
	const qualified = toQualifiedTopicId(parsed)
	const allRows = db.prepare("SELECT * FROM watchlists").all()
	const modifiedIds = []
	for (const row of allRows) {
		const hydrated = hydrate(row)
		const originalLen = hydrated.topics.length
		const remaining = hydrated.topics.filter(function(item) {
			try {
				const itemParsed = parseTopicId(typeof item === "object" ? item.topic : item)
				const itemQualified = toQualifiedTopicId(itemParsed)
				return itemQualified !== qualified && itemParsed.id !== parsed.id
			} catch (e) {
				return true
			}
		})
		if (remaining.length !== originalLen) {
			update(db, row.id, { topics: remaining })
			modifiedIds.push(row.id)
		}
	}
	return modifiedIds
}
