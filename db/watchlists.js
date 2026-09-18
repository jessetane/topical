import { randomUUID } from "node:crypto"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"

export const MAX_TOPICS_PER_WATCHLIST = 100
export const VALID_WATCHLIST_EVENTS = new Set(["routed", "analyzed", "synthesized"])

export function validateWatchlistEvents (events) {
	if (events === undefined || events === null) return
	if (!Array.isArray(events)) {
		throw new Error("Watchlist events must be an array of strings")
	}
	for (const e of events) {
		if (typeof e !== "string" || !VALID_WATCHLIST_EVENTS.has(e.trim())) {
			throw new Error(`Invalid watchlist event: "${e}". Valid events are: 'routed', 'analyzed', 'synthesized'.`)
		}
	}
}

export function filterValidWatchlistEvents (events) {
	if (!Array.isArray(events)) return []
	return events.filter(function (e) {
		return typeof e === "string" && VALID_WATCHLIST_EVENTS.has(e.trim())
	})
}

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS watchlists (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			name TEXT NOT NULL,
			is_active INTEGER NOT NULL DEFAULT 1,
			topics TEXT NOT NULL DEFAULT '[]',
			triggers TEXT NOT NULL DEFAULT '{}',
			destinations TEXT NOT NULL DEFAULT '{}',
			delivery TEXT NOT NULL DEFAULT '{}',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		);
		CREATE INDEX IF NOT EXISTS idx_watchlists_user ON watchlists(user_id, is_active);
	`)
}

export function normalizeTopicItem (item, defaultTriggers = {}) {
	if (!item) return null
	const defMinDelta = defaultTriggers.min_delta !== undefined ? defaultTriggers.min_delta : 0
	const defMinConf = defaultTriggers.min_confidence !== undefined ? defaultTriggers.min_confidence : 0
	const filteredDef = filterValidWatchlistEvents(defaultTriggers.events)
	const defEvents = filteredDef.length > 0 ? filteredDef : ["analyzed", "synthesized"]
	if (typeof item === "string") {
		const parsed = parseTopicId(item)
		return {
			topic: toQualifiedTopicId(parsed),
			id: parsed.id,
			owner_id: parsed.owner_id,
			triggers: {
				min_delta: defMinDelta,
				min_confidence: defMinConf,
				events: defEvents
			}
		}
	}
	if (typeof item === "object" && item.topic) {
		const parsed = parseTopicId(item.topic)
		const trig = item.triggers || {}
		const rawItemEvents = trig.events !== undefined && trig.events !== null
			? trig.events
			: (item.events !== undefined && item.events !== null ? item.events : null)
		const filteredItemEvents = rawItemEvents !== null ? filterValidWatchlistEvents(rawItemEvents) : null
		const itemDelta = trig.min_delta !== undefined && trig.min_delta !== null
			? Number(trig.min_delta)
			: (item.min_delta !== undefined && item.min_delta !== null ? Number(item.min_delta) : defMinDelta)
		const itemConf = trig.min_confidence !== undefined && trig.min_confidence !== null
			? Number(trig.min_confidence)
			: (item.min_confidence !== undefined && item.min_confidence !== null ? Number(item.min_confidence) : defMinConf)
		const itemEvents = (filteredItemEvents && filteredItemEvents.length > 0) ? filteredItemEvents : defEvents
		return {
			topic: toQualifiedTopicId(parsed),
			id: parsed.id,
			owner_id: parsed.owner_id,
			triggers: {
				min_delta: itemDelta,
				min_confidence: itemConf,
				events: itemEvents
			}
		}
	}
	return null
}

export function hydrate (row) {
	if (!row) return null
	const out = { ...row }
	try { out.topics = JSON.parse(row.topics || "[]") } catch (e) { out.topics = [] }
	try { out.triggers = JSON.parse(row.triggers || "{}") } catch (e) { out.triggers = {} }
	try { out.destinations = JSON.parse(row.destinations || "{}") } catch (e) { out.destinations = {} }
	try { out.delivery = JSON.parse(row.delivery || "{}") } catch (e) { out.delivery = {} }
	out.is_active = out.is_active === 1
	const validEvents = filterValidWatchlistEvents(out.triggers.events)
	out.triggers = {
		min_delta: out.triggers.min_delta !== undefined && out.triggers.min_delta !== null ? Number(out.triggers.min_delta) : 0,
		min_confidence: out.triggers.min_confidence !== undefined && out.triggers.min_confidence !== null ? Number(out.triggers.min_confidence) : 0,
		events: validEvents.length > 0 ? validEvents : ["analyzed", "synthesized"]
	}
	out.destinations = {
		emails: Array.isArray(out.destinations.emails) ? out.destinations.emails : [],
		webhooks: Array.isArray(out.destinations.webhooks) ? out.destinations.webhooks : []
	}
	out.delivery = {
		cadence: out.delivery.cadence || "realtime",
		debounce_ms: out.delivery.debounce_ms !== undefined ? Number(out.delivery.debounce_ms) : 15000
	}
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
		list: function(filter) { return list(db, filter) },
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

	if (data.delivery && data.delivery.cadence && data.delivery.cadence !== "realtime") {
		throw new Error(`Cadence "${data.delivery.cadence}" is not supported. Only "realtime" cadence is supported.`)
	}

	const id = data.id || randomUUID()
	const now = Date.now()
	const topicsStr = JSON.stringify(rawTopics)

	const rawTrig = data.triggers || {}
	if (rawTrig.events !== undefined && rawTrig.events !== null) {
		validateWatchlistEvents(rawTrig.events)
	} else if (data.events !== undefined && data.events !== null) {
		validateWatchlistEvents(data.events)
	}
	if (rawTopics.length > 0) {
		for (const item of rawTopics) {
			if (item && typeof item === "object") {
				if (item.triggers?.events !== undefined && item.triggers?.events !== null) {
					validateWatchlistEvents(item.triggers.events)
				} else if (item.events !== undefined && item.events !== null) {
					validateWatchlistEvents(item.events)
				}
			}
		}
	}
	const triggers = {
		min_delta: rawTrig.min_delta !== undefined && rawTrig.min_delta !== null
			? Number(rawTrig.min_delta)
			: (data.min_delta !== undefined && data.min_delta !== null ? Number(data.min_delta) : 0),
		min_confidence: rawTrig.min_confidence !== undefined && rawTrig.min_confidence !== null
			? Number(rawTrig.min_confidence)
			: (data.min_confidence !== undefined && data.min_confidence !== null ? Number(data.min_confidence) : 0),
		events: Array.isArray(rawTrig.events)
			? rawTrig.events
			: (Array.isArray(data.events) ? data.events : ["analyzed", "synthesized"])
	}
	const triggersStr = JSON.stringify(triggers)
	const rawDest = data.destinations || {}
	const destinations = {
		emails: Array.isArray(rawDest.emails)
			? rawDest.emails
			: (Array.isArray(data.emails) ? data.emails : []),
		webhooks: Array.isArray(rawDest.webhooks)
			? rawDest.webhooks
			: (data.webhook_url ? [data.webhook_url] : (Array.isArray(data.webhooks) ? data.webhooks : []))
	}
	const destinationsStr = JSON.stringify(destinations)
	const rawDeliv = data.delivery || {}
	const delivery = {
		cadence: rawDeliv.cadence || data.cadence || "realtime",
		debounce_ms: rawDeliv.debounce_ms !== undefined && rawDeliv.debounce_ms !== null
			? Number(rawDeliv.debounce_ms)
			: (data.debounce_ms !== undefined && data.debounce_ms !== null ? Number(data.debounce_ms) : 15000)
	}
	const deliveryStr = JSON.stringify(delivery)
	const isActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1
	db.prepare(`
		INSERT INTO watchlists (id, user_id, name, is_active, topics, triggers, destinations, delivery, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		id,
		data.user_id,
		data.name.trim(),
		isActive,
		topicsStr,
		triggersStr,
		destinationsStr,
		deliveryStr,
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
	if (data.delivery && data.delivery.cadence && data.delivery.cadence !== "realtime") {
		throw new Error(`Cadence "${data.delivery.cadence}" is not supported. Only "realtime" cadence is supported.`)
	}
	if (data.cadence && data.cadence !== "realtime") {
		throw new Error(`Cadence "${data.cadence}" is not supported. Only "realtime" cadence is supported.`)
	}
	const rawTrig = data.triggers || {}
	if (rawTrig.events !== undefined && rawTrig.events !== null) {
		validateWatchlistEvents(rawTrig.events)
	} else if (data.events !== undefined && data.events !== null) {
		validateWatchlistEvents(data.events)
	}
	if (data.topics !== undefined && Array.isArray(data.topics)) {
		for (const item of data.topics) {
			if (item && typeof item === "object") {
				if (item.triggers?.events !== undefined && item.triggers?.events !== null) {
					validateWatchlistEvents(item.triggers.events)
				} else if (item.events !== undefined && item.events !== null) {
					validateWatchlistEvents(item.events)
				}
			}
		}
	}
	const triggers = {
		min_delta: rawTrig.min_delta !== undefined && rawTrig.min_delta !== null
			? Number(rawTrig.min_delta)
			: (data.min_delta !== undefined && data.min_delta !== null ? Number(data.min_delta) : existing.triggers.min_delta),
		min_confidence: rawTrig.min_confidence !== undefined && rawTrig.min_confidence !== null
			? Number(rawTrig.min_confidence)
			: (data.min_confidence !== undefined && data.min_confidence !== null ? Number(data.min_confidence) : existing.triggers.min_confidence),
		events: Array.isArray(rawTrig.events)
			? rawTrig.events
			: (Array.isArray(data.events) ? data.events : existing.triggers.events)
	}
	const triggersStr = JSON.stringify(triggers)
	const rawDest = data.destinations || {}
	const destinations = {
		emails: Array.isArray(rawDest.emails)
			? rawDest.emails
			: (Array.isArray(data.emails) ? data.emails : existing.destinations.emails),
		webhooks: Array.isArray(rawDest.webhooks)
			? rawDest.webhooks
			: (data.webhook_url ? [data.webhook_url] : (Array.isArray(data.webhooks) ? data.webhooks : existing.destinations.webhooks))
	}
	const destinationsStr = JSON.stringify(destinations)
	const rawDeliv = data.delivery || {}
	const delivery = {
		cadence: rawDeliv.cadence || data.cadence || existing.delivery.cadence,
		debounce_ms: rawDeliv.debounce_ms !== undefined && rawDeliv.debounce_ms !== null
			? Number(rawDeliv.debounce_ms)
			: (data.debounce_ms !== undefined && data.debounce_ms !== null ? Number(data.debounce_ms) : existing.delivery.debounce_ms)
	}
	const deliveryStr = JSON.stringify(delivery)
	const isActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : (existing.is_active ? 1 : 0)
	const now = Date.now()

	db.prepare(`
		UPDATE watchlists SET
			name = ?,
			is_active = ?,
			topics = ?,
			triggers = ?,
			destinations = ?,
			delivery = ?,
			updated_at = ?
		WHERE id = ?
	`).run(
		name,
		isActive,
		topicsStr,
		triggersStr,
		destinationsStr,
		deliveryStr,
		now,
		id
	)

	return get(db, id)
}

export function deleteWatchlist (db, id) {
	const res = db.prepare("DELETE FROM watchlists WHERE id = ?").run(id)
	return res.changes > 0
}

export function list (db, filter = {}) {
	let query = "SELECT * FROM watchlists WHERE 1=1"
	const params = []
	if (filter.userId !== undefined && filter.userId !== null) {
		query += " AND user_id = ?"
		params.push(filter.userId)
	}
	if (filter.isActive !== undefined) {
		query += " AND is_active = ?"
		params.push(filter.isActive ? 1 : 0)
	}
	query += " ORDER BY created_at ASC"
	const rows = db.prepare(query).all(...params)
	return rows.map(hydrate)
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
			return normalizeTopicItem(t, hydrated.triggers)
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
