import { createError, resolveListScope, resolveAccessibleTopics } from "./errors.js"
import { parseTopicId, toQualifiedTopicId, isScoredTopic, isCompositeTopic, resolveEffectiveTopic } from "../topic.js"
import { calculateTier1Rollup, buildConstituentStateMap } from "../composite.js"
import { formatShift, formatFactorAttribution } from "./shifts.js"
import { parseIntOption, parseNumberOption, parseIncludeOption, parseFieldsOption } from "../db/options.js"

const KEEPALIVE_INTERVAL_MS = 20000
const MIN_HEARTBEAT_SEC = 1
const MAX_HEARTBEAT_SEC = 300
const MAX_REPLAY_BATCH = 500

function buildTopicSnapshot (topic, effective, st, stateMap, db, includeDetails) {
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
	if (includeDetails) {
		snap.thesis = st ? (st.thesis || "") : ""
		snap.top_drivers = st && Array.isArray(st.top_drivers) ? st.top_drivers : []
		if (factorAttr) snap.factor_attribution = formatFactorAttribution(factorAttr)
	}
	return snap
}

function computeSubscribedSnapshot (subscribedEntries, db, includeDetails) {
	const allStates = db.topicState ? db.topicState.list() : []
	const stateMap = new Map()
	for (const st of allStates) {
		stateMap.set(toQualifiedTopicId({ id: st.topic_id, owner_id: st.owner_id }), st)
	}
	const snapshots = []
	for (const entry of subscribedEntries) {
		const st = stateMap.get(entry.qk) || null
		snapshots.push(buildTopicSnapshot(entry.topic, entry.effective, st, stateMap, db, includeDetails))
	}
	return snapshots
}

function resolveSubscribedTopics (db, actor, rawTopicsParam, isAdmin, isAll, actorId) {
	const resolvedEntries = resolveAccessibleTopics(rawTopicsParam, actor, db)
	const entries = []
	const seen = new Set()
	if (!resolvedEntries) {
		const visibleTopics = (isAdmin && isAll)
			? db.topics.list({ is_template: false })
			: db.topics.list({ is_template: false, owner_id: actorId })
		for (const topic of visibleTopics) {
			if (!topic || topic.is_template) continue
			const effective = resolveEffectiveTopic(topic, db) || topic
			if (!isScoredTopic(effective, db)) continue
			const qk = toQualifiedTopicId(topic)
			if (seen.has(qk)) continue
			seen.add(qk)
			entries.push({ qk, parsed: { id: topic.id, owner_id: topic.owner_id }, topic, effective })
		}
		return { entries, map: new Map(entries.map(function (e) { return [e.qk, e] })) }
	}
	for (const { parsed, topic: foundTopic } of resolvedEntries) {
		const qk = toQualifiedTopicId(parsed)
		if (seen.has(qk)) continue
		seen.add(qk)
		const effective = resolveEffectiveTopic(foundTopic, db) || foundTopic
		entries.push({ qk, parsed, topic: foundTopic, effective })
	}
	return { entries, map: new Map(entries.map(function (e) { return [e.qk, e] })) }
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

export function stream ({ db, engine, actor, req, res, topics, after_id, heartbeat, include, fields, min_delta, all } = {}) {
	const { isAdmin, isAll, actorId } = resolveListScope({ actor, db, all })
	if (!req || !res || typeof res.writeHead !== "function") {
		throw createError("GET /api/sse requires a streaming HTTP connection.", 400)
	}
	const includeSet = parseIncludeOption(include, ["article", "state"])
	const includeArticle = includeSet.has("article")
	const includeSnapshotDetails = includeSet.has("state")
	const fieldsTree = parseFieldsOption(fields)
	const shiftFormatOpts = { includeArticle, fields: fieldsTree }
	const headerLastId = req && req.headers ? (req.headers["last-event-id"] || req.headers["Last-Event-ID"]) : undefined
	const rawAfter = (after_id !== undefined && after_id !== null && after_id !== "") ? after_id : headerLastId
	const parsedAfterId = parseIntOption(rawAfter, null, "after_id / Last-Event-ID")
	if (parsedAfterId !== null && parsedAfterId < 0) {
		throw createError("after_id / Last-Event-ID must be a non-negative integer log ID.", 400)
	}
	const parsedHb = parseNumberOption(heartbeat, 0, "heartbeat")
	if (parsedHb < 0) {
		throw createError("heartbeat must be a non-negative number of seconds.", 400)
	}
	const heartbeatSec = parsedHb > 0 ? Math.min(MAX_HEARTBEAT_SEC, Math.max(MIN_HEARTBEAT_SEC, Math.round(parsedHb))) : 0
	const rawMinDelta = parseNumberOption(min_delta, 0, "min_delta")
	const parsedMinDelta = Math.abs(rawMinDelta)
	const sub = resolveSubscribedTopics(db, actor, topics, isAdmin, isAll, actorId)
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
	function emitLiveShift (ev, seqId) {
		if (!ev) return
		if (seqId && seqId <= highWaterId) return
		if (seqId && seqId > highWaterId) highWaterId = seqId
		writeSseFrame(res, "shift", ev, seqId)
	}
	function onAnalyzed (event) {
		const detail = event && event.detail
		if (!detail) return
		const qk = detail.topic || toQualifiedTopicId({ id: detail.topic_id, owner_id: detail.owner_id })
		if (!matchesSubscription(qk, detail.score_delta, detail.attribution_shift)) return
		const seqId = Number(detail.id ?? detail.log_id ?? 0) || null
		const formatted = formatShift(detail, shiftFormatOpts)
		if (!formatted) return
		if (!ready) {
			bufferedLive.push({ ev: formatted, seqId })
			return
		}
		emitLiveShift(formatted, seqId)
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
	const snapshotMaxId = Math.max(highWaterId, getMaxLogId(db))
	if (parsedAfterId !== null && sub.entries.length > 0) {
		let cursor = parsedAfterId
		const topicRefs = sub.entries.map(function (e) { return e.parsed })
		while (!res.writableEnded && !res.destroyed) {
			const batch = db.logs.getShifts(null, null, MAX_REPLAY_BATCH, {
				afterId: cursor,
				untilId: snapshotMaxId,
				minDelta: parsedMinDelta > 0 ? parsedMinDelta : null,
				topics: topicRefs,
				isAdmin: true,
				includeArticle,
				fields: fieldsTree
			})
			if (batch.length === 0) break
			for (const row of batch) {
				if (row.id > snapshotMaxId) break
				const ev = formatShift(row, shiftFormatOpts)
				cursor = row.id
				if (row.id > highWaterId) highWaterId = row.id
				writeSseFrame(res, "shift", ev, row.id)
			}
			if (batch.length < MAX_REPLAY_BATCH || cursor >= snapshotMaxId) break
		}
	}
	const snapshotTopics = computeSubscribedSnapshot(sub.entries, db, includeSnapshotDetails)
	writeSseFrame(res, "snapshot", {
		last_event_id: snapshotMaxId,
		timestamp: Date.now(),
		topics: snapshotTopics
	})
	if (snapshotMaxId > highWaterId) {
		highWaterId = snapshotMaxId
	}
	ready = true
	for (const pending of bufferedLive) {
		emitLiveShift(pending.ev, pending.seqId)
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
