import { createError, hasCapability } from "./errors.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, isCompositeTopic, resolveEffectiveTopic, DEFAULT_OWNER } from "../topic.js"
import { resolveTopicRef } from "../resolver.js"
import { calculateTier1Rollup, buildConstituentStateMap } from "../composite.js"

const KEEPALIVE_INTERVAL_MS = 20000
const MIN_HEARTBEAT_SEC = 1
const MAX_HEARTBEAT_SEC = 300
const MAX_REPLAY_BATCH = 500

function stripAttributionProse (factorAttribution) {
	if (!factorAttribution || typeof factorAttribution !== "object") return undefined
	const compact = {}
	for (const [k, v] of Object.entries(factorAttribution)) {
		if (!v || typeof v !== "object") continue
		const entry = {
			score: Number(v.score || 0),
			confidence: v.confidence !== undefined ? Number(v.confidence) : undefined,
			norm_weight: v.norm_weight !== undefined ? Number(v.norm_weight) : undefined,
			contribution: v.contribution !== undefined ? Number(v.contribution) : undefined,
			evaluated: v.evaluated !== undefined ? Boolean(v.evaluated) : undefined
		}
		compact[k] = entry
	}
	return compact
}

function buildCompactTopicSnapshot (topic, effective, st, stateMap, db, includeProse) {
	const parsed = parseTopicId(topic)
	const qk = toQualifiedTopicId(parsed)
	const composite = isCompositeTopic(effective)
	let score = st ? Number(st.score || 0) : 0.0
	let confidence = st ? Number(st.confidence || 0) : 0.0
	let grossScore = st && st.gross_score !== undefined ? st.gross_score : (composite ? 0.0 : undefined)
	let conflict = st && st.conflict !== undefined ? st.conflict : (composite ? 0.0 : undefined)
	let dispersion = st && st.dispersion !== undefined ? st.dispersion : (composite ? 0.0 : undefined)
	let factorAttr = st ? st.factor_attribution : null
	if (!st && composite) {
		const constituentMap = buildConstituentStateMap(effective, stateMap, db)
		const rollup = calculateTier1Rollup(effective, constituentMap)
		if (rollup && rollup.coverage_ratio > 0) {
			score = rollup.score
			confidence = rollup.confidence
			grossScore = rollup.gross_score
			conflict = rollup.conflict
			dispersion = rollup.dispersion
			factorAttr = rollup.factor_attribution
		}
	}
	const snap = {
		topic: qk,
		score,
		confidence,
		updated_at: st ? st.updated_at : (topic.updated_at || null)
	}
	if (composite || grossScore !== undefined) {
		snap.gross_score = grossScore !== undefined ? grossScore : 0.0
		snap.conflict = conflict !== undefined ? conflict : 0.0
		snap.dispersion = dispersion !== undefined ? dispersion : 0.0
	}
	if (includeProse) {
		snap.thesis = st ? (st.thesis || "") : ""
		snap.top_drivers = st && Array.isArray(st.top_drivers) ? st.top_drivers : []
		if (factorAttr) snap.factor_attribution = factorAttr
	}
	return snap
}

function computeSubscribedSnapshot (subscribedEntries, db, includeProse) {
	const allStates = db.topicState ? db.topicState.list() : []
	const stateMap = new Map()
	for (const st of allStates) {
		stateMap.set(toQualifiedTopicId({ id: st.topic_id, owner_id: st.owner_id }), st)
	}
	const snapshots = []
	for (const entry of subscribedEntries) {
		const st = stateMap.get(entry.qk) || null
		snapshots.push(buildCompactTopicSnapshot(entry.topic, entry.effective, st, stateMap, db, includeProse))
	}
	return snapshots
}

function formatLogRowAsShiftEvent (row, includeProse) {
	const qk = toQualifiedTopicId({ id: row.topic_id, owner_id: row.owner_id })
	const meta = row.metadata_json && typeof row.metadata_json === "object" ? row.metadata_json : null
	const isRollup = row.article_id === null && row.event === "analyzed"
	const out = {
		id: Number(row.id),
		topic: qk,
		type: isRollup ? "rollup" : "article",
		old_score: row.old_score,
		new_score: row.new_score,
		score_delta: row.score_delta,
		confidence: row.confidence,
		created_at: row.created_at
	}
	if (meta) {
		if (meta.gross_score !== undefined) out.gross_score = meta.gross_score
		if (meta.conflict !== undefined) out.conflict = meta.conflict
		if (meta.dispersion !== undefined) out.dispersion = meta.dispersion
		if (meta.attribution_shift !== undefined) out.attribution_shift = meta.attribution_shift
		if (Array.isArray(meta.trigger_article_ids)) out.trigger_article_ids = meta.trigger_article_ids
		if (meta.burst_factor !== undefined) out.burst_factor = meta.burst_factor
	}
	if (row.article_id) {
		out.article_id = row.article_id
		if (row.article_title) out.article_title = row.article_title
		if (row.article_source) out.article_source = row.article_source
		if (row.article_published_at) out.article_published_at = row.article_published_at
	}
	if (includeProse) {
		if (row.reason) out.reason = row.reason
		if (row.entities) out.entities = row.entities
		if (meta && meta.factor_attribution) out.factor_attribution = meta.factor_attribution
	} else if (isRollup && meta && meta.factor_attribution) {
		out.factor_attribution = stripAttributionProse(meta.factor_attribution)
	}
	return out
}

function formatLiveAnalyzedAsShiftEvent (detail, includeProse) {
	if (!detail) return null
	const delta = detail.score_delta
	const isRollup = detail.reason === "Rollup" && !detail.result
	if (!isRollup && (delta === undefined || delta === null || delta === 0)) {
		if (!includeProse) return null
	}
	const qk = detail.topic || toQualifiedTopicId({ id: detail.topic_id, owner_id: detail.owner_id })
	const out = {
		id: detail.id || detail.log_id || null,
		topic: qk,
		type: isRollup ? "rollup" : "article",
		old_score: detail.old_score !== undefined ? detail.old_score : null,
		new_score: detail.new_score !== undefined ? detail.new_score : null,
		score_delta: delta !== undefined ? delta : null,
		confidence: detail.confidence !== undefined ? detail.confidence : null,
		created_at: detail.created_at || Date.now()
	}
	if (detail.gross_score !== undefined) out.gross_score = detail.gross_score
	if (detail.conflict !== undefined) out.conflict = detail.conflict
	if (detail.dispersion !== undefined) out.dispersion = detail.dispersion
	if (detail.attribution_shift !== undefined) out.attribution_shift = detail.attribution_shift
	if (Array.isArray(detail.trigger_article_ids)) out.trigger_article_ids = detail.trigger_article_ids
	if (detail.article && detail.article.id) {
		out.article_id = detail.article.id
		if (detail.article.title) out.article_title = detail.article.title
		if (detail.article.source) out.article_source = detail.article.source
		if (detail.article.published_at) out.article_published_at = detail.article.published_at
	}
	if (includeProse) {
		if (detail.reason) out.reason = detail.reason
		if (detail.entities) out.entities = detail.entities
		if (detail.factor_attribution) out.factor_attribution = detail.factor_attribution
	} else if (isRollup && detail.factor_attribution) {
		out.factor_attribution = stripAttributionProse(detail.factor_attribution)
	}
	return out
}

function resolveSubscribedTopics (db, actor, rawTopicsParam) {
	const isAdmin = hasCapability(actor, "admin")
	const isWildcard = !rawTopicsParam || rawTopicsParam === "*" || (typeof rawTopicsParam === "string" && rawTopicsParam.trim() === "*")
	const entries = []
	const seen = new Set()
	if (isWildcard) {
		const visibleTopics = isAdmin ? db.topics.list({ is_template: false }) : db.topics.list({ is_template: false, owner_id: actor.id })
		for (const topic of visibleTopics) {
			if (!topic || topic.is_template) continue
			const effective = resolveEffectiveTopic(topic, db) || topic
			if (!isScoredTopic(effective, db)) continue
			const qk = toQualifiedTopicId(topic)
			if (seen.has(qk)) continue
			seen.add(qk)
			entries.push({ qk, parsed: { id: topic.id, owner_id: topic.owner_id }, topic, effective })
		}
		return { isWildcard: true, entries, map: new Map(entries.map(function (e) { return [e.qk, e] })) }
	}
	const refs = Array.isArray(rawTopicsParam)
		? rawTopicsParam
		: String(rawTopicsParam).split(",").map(function (s) { return s.trim() }).filter(Boolean)
	if (refs.length === 0) {
		throw createError("topics parameter must contain at least one topic reference or '*'.", 400)
	}
	for (const ref of refs) {
		const parsed = resolveTopicRef(ref, actor, db)
		if (!parsed || !parsed.id) {
			throw createError(`Invalid topic reference: ${ref}`, 400)
		}
		const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
		if (!foundTopic || foundTopic.is_template) {
			throw createError(`Topic not found: ${ref}`, 404)
		}
		const isAllowed = Boolean(foundTopic.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || isAdmin
		if (!isAllowed) {
			throw createError(`Forbidden. Access to private topic denied: ${ref}`, 403)
		}
		const qk = toQualifiedTopicId(parsed)
		if (seen.has(qk)) continue
		seen.add(qk)
		const effective = resolveEffectiveTopic(foundTopic, db) || foundTopic
		entries.push({ qk, parsed, topic: foundTopic, effective })
	}
	return { isWildcard: false, entries, map: new Map(entries.map(function (e) { return [e.qk, e] })) }
}

function getMaxLogId (db) {
	const row = db.sqlite.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM logs").get()
	return Number(row ? row.max_id : 0)
}

function writeSseFrame (res, eventName, data, id = null) {
	if (res.writableEnded || res.destroyed) return
	let out = ""
	if (id !== null && id !== undefined) {
		out += `id: ${id}\n`
	}
	if (eventName) {
		out += `event: ${eventName}\n`
	}
	out += `data: ${JSON.stringify(data)}\n\n`
	res.write(out)
}

export function streamEvents ({ db, engine, actor, req, res, topics, after_id, heartbeat, include_prose, min_delta } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Provide Authorization: Bearer <token> or X-API-Key.", 401)
	}
	const includeProse = Boolean(include_prose === true || include_prose === "true" || include_prose === "1")
	const headerLastId = req && req.headers ? (req.headers["last-event-id"] || req.headers["Last-Event-ID"]) : undefined
	const rawAfter = (after_id !== undefined && after_id !== null && after_id !== "") ? after_id : headerLastId
	let parsedAfterId = null
	if (rawAfter !== undefined && rawAfter !== null && String(rawAfter).trim() !== "") {
		const numAfter = Number(rawAfter)
		if (!Number.isInteger(numAfter) || numAfter < 0) {
			throw createError("after_id / Last-Event-ID must be a non-negative integer log ID.", 400)
		}
		parsedAfterId = numAfter
	}
	let heartbeatSec = 0
	if (heartbeat !== undefined && heartbeat !== null && heartbeat !== "") {
		const parsedHb = Number(heartbeat)
		if (!Number.isFinite(parsedHb) || parsedHb < 0) {
			throw createError("heartbeat must be a non-negative number of seconds.", 400)
		}
		if (parsedHb > 0) {
			heartbeatSec = Math.min(MAX_HEARTBEAT_SEC, Math.max(MIN_HEARTBEAT_SEC, Math.round(parsedHb)))
		}
	}
	const parsedMinDelta = (min_delta !== undefined && min_delta !== null && min_delta !== "") ? Math.abs(Number(min_delta)) : 0
	const sub = resolveSubscribedTopics(db, actor, topics)
	const isHttpGetStream = Boolean(req && res && req.method === "GET" && !String(req.url || "").startsWith("/mcp"))
	if (!isHttpGetStream) {
		const maxLogId = getMaxLogId(db)
		const snapshotTopics = computeSubscribedSnapshot(sub.entries, db, includeProse)
		const replayShifts = parsedAfterId !== null && sub.entries.length > 0
			? db.logs.getShifts(null, null, MAX_REPLAY_BATCH, {
				afterId: parsedAfterId,
				minDelta: parsedMinDelta > 0 ? parsedMinDelta : null,
				topics: sub.entries.map(function (e) { return e.parsed }),
				isAdmin: true
			}).map(function (r) { return formatLogRowAsShiftEvent(r, includeProse) })
			: []
		const lastId = replayShifts.length > 0 ? replayShifts[replayShifts.length - 1].id : maxLogId
		return {
			last_event_id: lastId,
			topics: snapshotTopics,
			shifts: replayShifts
		}
	}
	let ready = false
	let highWaterId = getMaxLogId(db)
	const bufferedLive = []
	function matchesSubscription (qk, delta, attributionShift) {
		if (!sub.map.has(qk)) return false
		if (parsedMinDelta > 0) {
			const absD = Math.abs(Number(delta || 0))
			const rot = Number(attributionShift || 0)
			if (absD < parsedMinDelta && rot < parsedMinDelta * 2) return false
		}
		return true
	}
	function emitLiveShift (ev) {
		if (!ev) return
		if (ev.id && ev.id <= highWaterId) return
		if (ev.id && ev.id > highWaterId) highWaterId = ev.id
		writeSseFrame(res, "shift", ev, ev.id)
	}
	function onAnalyzed (event) {
		const detail = event && event.detail
		if (!detail) return
		const qk = detail.topic || toQualifiedTopicId({ id: detail.topic_id, owner_id: detail.owner_id })
		if (!matchesSubscription(qk, detail.score_delta, detail.attribution_shift)) return
		const formatted = formatLiveAnalyzedAsShiftEvent(detail, includeProse)
		if (!formatted) return
		if (!ready) {
			bufferedLive.push(formatted)
			return
		}
		emitLiveShift(formatted)
	}
	if (engine && typeof engine.addEventListener === "function") {
		engine.addEventListener("analyzed", onAnalyzed)
	}
	if (req.socket && typeof req.socket.setNoDelay === "function") {
		req.socket.setNoDelay(true)
	}
	if (req.socket && typeof req.socket.setTimeout === "function") {
		req.socket.setTimeout(0)
	}
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache, no-transform",
		"Connection": "keep-alive",
		"X-Accel-Buffering": "no"
	})
	if (typeof res.flushHeaders === "function") {
		res.flushHeaders()
	}
	const snapshotTopics = computeSubscribedSnapshot(sub.entries, db, includeProse)
	const snapshotMaxId = Math.max(highWaterId, getMaxLogId(db))
	writeSseFrame(res, "snapshot", {
		last_event_id: snapshotMaxId,
		timestamp: Date.now(),
		topics: snapshotTopics
	})
	if (parsedAfterId !== null && sub.entries.length > 0) {
		let cursor = parsedAfterId
		const topicRefs = sub.entries.map(function (e) { return e.parsed })
		while (!res.writableEnded && !res.destroyed) {
			const batch = db.logs.getShifts(null, null, MAX_REPLAY_BATCH, {
				afterId: cursor,
				untilId: snapshotMaxId,
				minDelta: parsedMinDelta > 0 ? parsedMinDelta : null,
				topics: topicRefs,
				isAdmin: true
			})
			if (batch.length === 0) break
			for (const row of batch) {
				if (row.id > snapshotMaxId) break
				const ev = formatLogRowAsShiftEvent(row, includeProse)
				cursor = ev.id
				if (ev.id > highWaterId) highWaterId = ev.id
				writeSseFrame(res, "shift", ev, ev.id)
			}
			if (batch.length < MAX_REPLAY_BATCH || cursor >= snapshotMaxId) break
		}
	}
	if (snapshotMaxId > highWaterId) {
		highWaterId = snapshotMaxId
	}
	ready = true
	for (const pending of bufferedLive) {
		emitLiveShift(pending)
	}
	bufferedLive.length = 0
	const keepaliveTimer = setInterval(function () {
		if (res.writableEnded || res.destroyed) return
		res.write(": keepalive\n\n")
	}, KEEPALIVE_INTERVAL_MS)
	if (typeof keepaliveTimer.unref === "function") keepaliveTimer.unref()
	let heartbeatTimer = null
	if (heartbeatSec > 0) {
		heartbeatTimer = setInterval(function () {
			if (res.writableEnded || res.destroyed) return
			const decayedTopics = computeSubscribedSnapshot(sub.entries, db, false)
			writeSseFrame(res, "state", {
				last_event_id: highWaterId,
				timestamp: Date.now(),
				topics: decayedTopics
			})
		}, heartbeatSec * 1000)
		if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref()
	}
	let cleanedUp = false
	function cleanup () {
		if (cleanedUp) return
		cleanedUp = true
		clearInterval(keepaliveTimer)
		if (heartbeatTimer) clearInterval(heartbeatTimer)
		if (engine && typeof engine.removeEventListener === "function") {
			engine.removeEventListener("analyzed", onAnalyzed)
		}
	}
	req.on("close", cleanup)
	res.on("close", cleanup)
	res.on("error", cleanup)
	return null
}
