import { parseTopicId, parseTopicRef, toQualifiedTopicId, parseDependencies, computeDynamicHalfLifeMs, decayLeafState, isScoredTopic, isCompositeTopic, resolveEffectiveTopic, DECAY_LOOKBACK_WINDOW_MS, DEFAULT_OWNER } from "../topic.js"
import { get as getTopic, list as listTopics } from "./topics.js"
import { getWindowShiftStats, getAllWindowShiftStats } from "./logs.js"
import { resolveTopicRef } from "../resolver.js"
import { calculateTier1Rollup, deriveRegimeMetricsFromAttribution } from "../composite.js"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS topic_state (
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			score REAL NOT NULL DEFAULT 0.0,
			confidence REAL NOT NULL DEFAULT 0.0,
			score_at_last_synthesis REAL,
			synthesized_at INTEGER,
			score_at_last_shift REAL,
			thesis TEXT,
			top_drivers TEXT,
			factor_attribution TEXT,
			last_article_id TEXT,
			last_routed_seq INTEGER NOT NULL DEFAULT 0,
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
	out.last_routed_seq = Number(row.last_routed_seq || 0)
	if (out.factor_attribution && typeof out.factor_attribution === "object") {
		const regime = deriveRegimeMetricsFromAttribution(out.factor_attribution, out.score)
		if (regime) {
			out.gross_score = regime.gross_score
			out.conflict = regime.conflict
			out.dispersion = regime.dispersion
		}
	}
	return out
}

export function createTopicState (db, bundleRef = null) {
	init(db)
	let bundle = bundleRef || { topics: { get: function(id, ownerId) { return getTopic(db, id, ownerId) } } }
	return {
		setDb: function(b) { bundle = b },
		hydrate: hydrate,
		resolveHalfLifeMs: function(topic, refTime) { return resolveTopicHalfLifeMs(db, topic, refTime) },
		upsert: function(state) { return upsert(db, state) },
		updateScoreAtLastSynthesis: function(topicId, ownerId, score) { return updateScoreAtLastSynthesis(db, topicId, ownerId, score) },
		updateScoreAtLastShift: function(topicId, ownerId, score) { return updateScoreAtLastShift(db, topicId, ownerId, score) },
		updateLastRoutedSeq: function(topicId, ownerId, seq) { return updateLastRoutedSeq(db, topicId, ownerId, seq) },
		setLastRoutedSeq: function(topicId, ownerId, seq) { return setLastRoutedSeq(db, topicId, ownerId, seq) },
		get: function(topicId, ownerId, options) { return get(db, topicId, ownerId, options, bundle) },
		list: function(options) { return list(db, options, bundle) },
		delete: function(topicId, ownerId) { return deleteState(db, topicId, ownerId) }
	}
}

export function upsert (db, state) {
	const rawKey = state.topic_id || state.id
	const parsed = parseTopicRef(rawKey, state.owner_id)
	const topDriversStr = Array.isArray(state.top_drivers) ? JSON.stringify(state.top_drivers) : (state.top_drivers || "[]")
	const factorAttrStr = typeof state.factor_attribution === "object" ? JSON.stringify(state.factor_attribution) : (state.factor_attribution || null)
	const now = state.updated_at || Date.now()
	const lastRoutedSeq = state.last_routed_seq !== undefined && state.last_routed_seq !== null ? Number(state.last_routed_seq) : null
	const hasSynthesisScore = Object.prototype.hasOwnProperty.call(state, "score_at_last_synthesis") ? 1 : 0
	const hasSynthesizedAt = Object.prototype.hasOwnProperty.call(state, "synthesized_at") ? 1 : 0
	const synthesizedAtVal = hasSynthesizedAt ? (state.synthesized_at ?? null) : null
	const hasShiftScore = Object.prototype.hasOwnProperty.call(state, "score_at_last_shift") ? 1 : 0
	db.prepare(`
		INSERT INTO topic_state (topic_id, owner_id, score, confidence, score_at_last_synthesis, synthesized_at, score_at_last_shift, thesis, top_drivers, factor_attribution, last_article_id, last_routed_seq, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, coalesce(?, 0), ?)
		ON CONFLICT(owner_id, topic_id) DO UPDATE SET
			score = excluded.score,
			confidence = excluded.confidence,
			score_at_last_synthesis = CASE WHEN ? = 1 THEN excluded.score_at_last_synthesis ELSE coalesce(excluded.score_at_last_synthesis, topic_state.score_at_last_synthesis) END,
			synthesized_at = CASE WHEN ? = 1 THEN excluded.synthesized_at WHEN ? = 1 AND excluded.score_at_last_synthesis IS NULL THEN NULL ELSE topic_state.synthesized_at END,
			score_at_last_shift = CASE WHEN ? = 1 THEN excluded.score_at_last_shift ELSE coalesce(excluded.score_at_last_shift, topic_state.score_at_last_shift) END,
			thesis = excluded.thesis,
			top_drivers = excluded.top_drivers,
			factor_attribution = excluded.factor_attribution,
			last_article_id = excluded.last_article_id,
			last_routed_seq = MAX(coalesce(?, 0), coalesce(topic_state.last_routed_seq, 0)),
			updated_at = excluded.updated_at
	`).run(
		parsed.id,
		parsed.owner_id,
		state.score !== undefined ? Number(state.score) : 0.0,
		state.confidence !== undefined ? Number(state.confidence) : 0.0,
		state.score_at_last_synthesis !== undefined ? state.score_at_last_synthesis : null,
		synthesizedAtVal,
		state.score_at_last_shift !== undefined ? state.score_at_last_shift : null,
		state.thesis || "",
		topDriversStr,
		factorAttrStr,
		state.last_article_id || null,
		lastRoutedSeq,
		now,
		hasSynthesisScore,
		hasSynthesizedAt,
		hasSynthesisScore,
		hasShiftScore,
		lastRoutedSeq
	)
}

export function updateLastRoutedSeq (db, topicId, ownerId = DEFAULT_OWNER, seq = 0) {
	const parsed = parseTopicRef(topicId, ownerId)
	const numSeq = Number(seq) || 0
	const now = Date.now()
	db.prepare(`
		INSERT INTO topic_state (topic_id, owner_id, score, confidence, thesis, top_drivers, last_routed_seq, updated_at)
		VALUES (?, ?, 0.0, 0.0, '', '[]', ?, ?)
		ON CONFLICT(owner_id, topic_id) DO UPDATE SET
			last_routed_seq = MAX(excluded.last_routed_seq, coalesce(topic_state.last_routed_seq, 0))
	`).run(parsed.id, parsed.owner_id, numSeq, now)
}

export function setLastRoutedSeq (db, topicId, ownerId = DEFAULT_OWNER, seq = 0) {
	const parsed = parseTopicRef(topicId, ownerId)
	const numSeq = Number(seq) || 0
	const now = Date.now()
	db.prepare(`
		INSERT INTO topic_state (topic_id, owner_id, score, confidence, thesis, top_drivers, last_routed_seq, updated_at)
		VALUES (?, ?, 0.0, 0.0, '', '[]', ?, ?)
		ON CONFLICT(owner_id, topic_id) DO UPDATE SET
			last_routed_seq = excluded.last_routed_seq
	`).run(parsed.id, parsed.owner_id, numSeq, now)
}

export function updateScoreAtLastSynthesis (db, topicId, ownerId = DEFAULT_OWNER, score) {
	const parsed = parseTopicRef(topicId, ownerId)
	db.prepare("UPDATE topic_state SET score_at_last_synthesis = ? WHERE owner_id = ? AND topic_id = ?").run(score, parsed.owner_id, parsed.id)
}

export function updateScoreAtLastShift (db, topicId, ownerId = DEFAULT_OWNER, score) {
	const parsed = parseTopicRef(topicId, ownerId)
	db.prepare("UPDATE topic_state SET score_at_last_shift = ? WHERE owner_id = ? AND topic_id = ?").run(score, parsed.owner_id, parsed.id)
}

export function resolveTopicHalfLifeMs (db, topic, refTime = Date.now(), statsMap = null) {
	if (!topic) return null
	const validRefTime = typeof refTime === "number" && !isNaN(refTime) && refTime > 0 ? refTime : Date.now()
	let stats = null
	if (statsMap instanceof Map) {
		const qk = toQualifiedTopicId({ id: topic.id, owner_id: topic.owner_id ?? DEFAULT_OWNER })
		stats = statsMap.get(qk) || { count: 0, lastShiftAt: null }
	} else {
		stats = getWindowShiftStats(db, topic.id, topic.owner_id ?? DEFAULT_OWNER, validRefTime - DECAY_LOOKBACK_WINDOW_MS, validRefTime)
	}
	const silenceMs = stats.lastShiftAt ? Math.max(0, validRefTime - stats.lastShiftAt) : 0
	return computeDynamicHalfLifeMs(stats.count, silenceMs)
}

function buildDecayContext (db, rows, options = {}, bundle = null) {
	const now = typeof options?.now === "number" && !isNaN(options.now) ? options.now : Date.now()
	const topicMap = new Map()
	for (const t of listTopics(db)) {
		topicMap.set(toQualifiedTopicId(t), t)
	}
	const statsMap = getAllWindowShiftStats(db, now - DECAY_LOOKBACK_WINDOW_MS, now)
	const rawStateMap = new Map()
	const hydratedList = []
	for (const row of rows) {
		const hydrated = hydrate(row)
		const qk = toQualifiedTopicId({ id: hydrated.topic_id, owner_id: hydrated.owner_id })
		rawStateMap.set(qk, hydrated)
		hydratedList.push({ qk, hydrated })
	}
	const cachedBundle = {
		...(bundle || {}),
		topics: {
			get: function(id, ownerId = DEFAULT_OWNER) {
				const p = parseTopicRef(id, ownerId)
				return topicMap.get(toQualifiedTopicId(p)) || null
			},
			getPublic: function(id) {
				if (!id) return null
				const trimmed = String(id).trim()
				const pub = topicMap.get(trimmed)
				if (pub && pub.is_public) return pub
				for (const t of topicMap.values()) {
					if (t.id === trimmed && t.is_public) return t
				}
				return null
			}
		}
	}
	const decayedMap = new Map()
	const visiting = new Set()
	const ctx = {
		topicMap,
		statsMap,
		hydratedList,
		bundle: cachedBundle,
		resolveState: function(id, ownerId = DEFAULT_OWNER) {
			const p = parseTopicRef(id, ownerId)
			const qk = toQualifiedTopicId(p)
			if (decayedMap.has(qk)) return decayedMap.get(qk)
			const rawSt = rawStateMap.get(qk)
			if (!rawSt) return null
			if (visiting.has(qk)) return rawSt
			visiting.add(qk)
			const decayed = applyOnDemandDecay(db, rawSt, { ...options, now }, cachedBundle, ctx)
			visiting.delete(qk)
			decayedMap.set(qk, decayed)
			return decayed
		}
	}
	return ctx
}

function applyOnDemandDecay (db, state, options = {}, bundle = null, ctx = null) {
	if (!state || options?.raw === true) return state
	const effectiveBundle = bundle || { topics: { get: function(id, ownerId) { return getTopic(db, id, ownerId) } } }
	const now = typeof options?.now === "number" && !isNaN(options.now) ? options.now : Date.now()
	const updatedAt = typeof state.updated_at === "number" ? state.updated_at : new Date(state.updated_at).getTime()
	const elapsedMs = Math.max(0, now - (updatedAt || now))
	if (elapsedMs <= 0) return state
	const stateQk = toQualifiedTopicId({ id: state.topic_id, owner_id: state.owner_id })
	const rawTopic = ctx?.topicMap ? ctx.topicMap.get(stateQk) : getTopic(db, state.topic_id, state.owner_id)
	const topic = rawTopic ? resolveEffectiveTopic(rawTopic, ctx?.bundle || effectiveBundle) : null
	if (!topic || !isScoredTopic(topic, ctx?.bundle || effectiveBundle)) return state
	if (isCompositeTopic(topic)) {
		const compositeCtx = ctx || buildDecayContext(
			db,
			db.prepare("SELECT * FROM topic_state").all(),
			{ ...options, now },
			effectiveBundle
		)
		const rawDeps = parseDependencies(topic)
		const constituentStateMap = new Map()
		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = resolveTopicRef(depRef, { id: state.owner_id }, compositeCtx.bundle) || parseTopicId(depRef)
			const depQk = toQualifiedTopicId(depParsed)
			const depState = compositeCtx.resolveState(depParsed.id, depParsed.owner_id)
			if (depState) {
				constituentStateMap.set(depQk, depState)
				constituentStateMap.set(depRef, depState)
			}
		}
		const rollup = calculateTier1Rollup(topic, constituentStateMap)
		if (rollup.coverage_ratio > 0) {
			return {
				...state,
				score: rollup.score,
				confidence: rollup.confidence,
				gross_score: rollup.gross_score,
				conflict: rollup.conflict,
				dispersion: rollup.dispersion,
				factor_attribution: rollup.factor_attribution
			}
		}
		return state
	}
	if (typeof state.score !== "number" || state.score === 0) return state
	const halfLifeMs = resolveTopicHalfLifeMs(db, topic, now, ctx?.statsMap || null)
	if (!halfLifeMs) return state
	const decayed = decayLeafState(state.score, state.confidence, elapsedMs, halfLifeMs)
	return {
		...state,
		score: decayed.score,
		confidence: decayed.confidence
	}
}

export function get (db, topicId, ownerId = DEFAULT_OWNER, options = {}, bundle = null) {
	if (ownerId && typeof ownerId === "object") {
		options = ownerId
		ownerId = DEFAULT_OWNER
	}
	const parsed = parseTopicRef(topicId, ownerId)
	const row = db.prepare("SELECT * FROM topic_state WHERE owner_id = ? AND topic_id = ?").get(parsed.owner_id, parsed.id)
	const state = hydrate(row)
	return applyOnDemandDecay(db, state, options, bundle)
}

export function list (db, options = {}, bundle = null) {
	const rows = db.prepare("SELECT * FROM topic_state ORDER BY updated_at DESC").all()
	if (rows.length === 0) return []
	if (options?.raw === true) {
		return rows.map(hydrate)
	}
	const ctx = buildDecayContext(db, rows, options, bundle)
	return ctx.hydratedList.map(function(entry) {
		return ctx.resolveState(entry.hydrated.topic_id, entry.hydrated.owner_id)
	})
}

export function deleteState (db, topicId, ownerId = DEFAULT_OWNER) {
	const parsed = parseTopicRef(topicId, ownerId)
	return db.prepare("DELETE FROM topic_state WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
}