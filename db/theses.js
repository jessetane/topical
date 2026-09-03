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
		CREATE TABLE IF NOT EXISTS theses (
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			score REAL NOT NULL,
			confidence REAL NOT NULL,
			score_at_last_synthesis REAL,
			score_at_last_shift REAL,
			thesis_summary TEXT,
			top_drivers TEXT,
			factor_attribution TEXT,
			last_article_id TEXT,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, topic_id)
		);
	`)
}

export function hydrate (row) {
	if (!row) return null
	const out = { ...row }
	try { out.top_drivers = JSON.parse(row.top_drivers || "[]") } catch (e) { out.top_drivers = [] }
	try { out.factor_attribution = row.factor_attribution ? JSON.parse(row.factor_attribution) : null } catch (e) { out.factor_attribution = null }
	return out
}

export function createTheses (db) {
	init(db)
	return {
		normalizeKey: normalizeKey,
		hydrate: hydrate,
		upsert: function(thesis) { return upsert(db, thesis) },
		updateScoreAtLastSynthesis: function(topicId, ownerId, score) { return updateScoreAtLastSynthesis(db, topicId, ownerId, score) },
		updateScoreAtLastShift: function(topicId, ownerId, score) { return updateScoreAtLastShift(db, topicId, ownerId, score) },
		get: function(topicId, ownerId) { return get(db, topicId, ownerId) },
		list: function() { return list(db) },
		deleteThesis: function(topicId, ownerId) { return deleteThesis(db, topicId, ownerId) }
	}
}

export function upsert (db, thesis) {
	const rawKey = thesis.topic_id || thesis.id || thesis.symbol
	const parsed = normalizeKey(rawKey, thesis.owner_id)
	const topDriversStr = Array.isArray(thesis.top_drivers) ? JSON.stringify(thesis.top_drivers) : (thesis.top_drivers || "[]")
	const factorAttrStr = typeof thesis.factor_attribution === "object" ? JSON.stringify(thesis.factor_attribution) : (thesis.factor_attribution || null)
	const now = thesis.updated_at || Date.now()

	db.prepare(`
		INSERT INTO theses (topic_id, owner_id, score, confidence, score_at_last_synthesis, score_at_last_shift, thesis_summary, top_drivers, factor_attribution, last_article_id, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id, topic_id) DO UPDATE SET
			score = excluded.score,
			confidence = excluded.confidence,
			score_at_last_synthesis = coalesce(excluded.score_at_last_synthesis, theses.score_at_last_synthesis),
			score_at_last_shift = coalesce(excluded.score_at_last_shift, theses.score_at_last_shift),
			thesis_summary = excluded.thesis_summary,
			top_drivers = excluded.top_drivers,
			factor_attribution = excluded.factor_attribution,
			last_article_id = excluded.last_article_id,
			updated_at = excluded.updated_at
	`).run(
		parsed.id,
		parsed.owner_id,
		thesis.score,
		thesis.confidence,
		thesis.score_at_last_synthesis !== undefined ? thesis.score_at_last_synthesis : null,
		thesis.score_at_last_shift !== undefined ? thesis.score_at_last_shift : null,
		thesis.thesis_summary || "",
		topDriversStr,
		factorAttrStr,
		thesis.last_article_id || null,
		now
	)
}

export function updateScoreAtLastSynthesis (db, topicId, ownerId = DEFAULT_OWNER, score) {
	const parsed = normalizeKey(topicId, ownerId)
	db.prepare("UPDATE theses SET score_at_last_synthesis = ? WHERE owner_id = ? AND topic_id = ?").run(score, parsed.owner_id, parsed.id)
}

export function updateScoreAtLastShift (db, topicId, ownerId = DEFAULT_OWNER, score) {
	const parsed = normalizeKey(topicId, ownerId)
	db.prepare("UPDATE theses SET score_at_last_shift = ? WHERE owner_id = ? AND topic_id = ?").run(score, parsed.owner_id, parsed.id)
}

export function get (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	const row = db.prepare("SELECT * FROM theses WHERE owner_id = ? AND topic_id = ?").get(parsed.owner_id, parsed.id)
	return hydrate(row)
}

export function list (db) {
	const rows = db.prepare("SELECT * FROM theses ORDER BY updated_at DESC").all()
	return rows.map(hydrate)
}

export function deleteThesis (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = normalizeKey(topicId, ownerId)
	return db.prepare("DELETE FROM theses WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
}
