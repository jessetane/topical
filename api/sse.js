import { createError, resolveListScope, resolveAccessibleTopics } from "./errors.js"
import { toQualifiedTopicId, isScoredTopic, resolveEffectiveTopic } from "../topic.js"
import { formatShift } from "./shifts.js"
import { parseIntOption, parseNumberOption, parseIncludeOption, parseFieldsOption } from "../db/options.js"

const KEEPALIVE_INTERVAL_MS = 20000
const MAX_REPLAY_BATCH = 500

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
			entries.push({ qk, parsed: { id: topic.id, owner_id: topic.owner_id } })
		}
		return { entries, set: seen }
	}
	for (const { parsed } of resolvedEntries) {
		const qk = toQualifiedTopicId(parsed)
		if (seen.has(qk)) continue
		seen.add(qk)
		entries.push({ qk, parsed })
	}
	return { entries, set: seen }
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

export function stream ({ db, engine, actor, req, res, topics, after_id, include, fields, fieldsTree: ctxFieldsTree, min_delta, all } = {}) {
	const { isAdmin, isAll, actorId } = resolveListScope({ actor, db, all })
	if (!req || !res || typeof res.writeHead !== "function") {
		throw createError("GET /api/sse requires a streaming HTTP connection.", 400)
	}
	const includeArticle = parseIncludeOption(include, ["article"]).has("article")
	const fieldsTree = ctxFieldsTree !== undefined ? ctxFieldsTree : parseFieldsOption(fields)
	const shiftFormatOpts = { includeArticle, fields: fieldsTree }
	const headerLastId = req && req.headers ? (req.headers["last-event-id"] || req.headers["Last-Event-ID"]) : undefined
	const rawAfter = (after_id !== undefined && after_id !== null && after_id !== "") ? after_id : headerLastId
	const parsedAfterId = parseIntOption(rawAfter, null, "after_id / Last-Event-ID")
	if (parsedAfterId !== null && parsedAfterId < 0) {
		throw createError("after_id / Last-Event-ID must be a non-negative integer log ID.", 400)
	}
	const rawMinDelta = parseNumberOption(min_delta, 0, "min_delta")
	const parsedMinDelta = Math.abs(rawMinDelta)
	const sub = resolveSubscribedTopics(db, actor, topics, isAdmin, isAll, actorId)
	let ready = false
	let highWaterId = getMaxLogId(db)
	const bufferedLive = []
	function matchesSubscription (qk, delta, attributionShift) {
		if (!sub.set.has(qk)) return false
		if (parsedMinDelta > 0) {
			const absD = Math.abs(Number(delta || 0))
			const rot = Number(attributionShift || 0)
			if (absD < parsedMinDelta && rot < parsedMinDelta * 2) return false
		}
		return true
	}
	function resolveLiveDetail (detail) {
		if (!includeArticle || detail.article || !detail.article_id || !db.articles?.get) return detail
		const art = db.articles.get(detail.article_id)
		return art ? { ...detail, article: art } : detail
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
		const formatted = formatShift(resolveLiveDetail(detail), shiftFormatOpts)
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
	res.write(": keepalive\n\n")
	const replayMaxId = Math.max(highWaterId, getMaxLogId(db))
	if (parsedAfterId !== null && sub.entries.length > 0) {
		let cursor = parsedAfterId
		const topicRefs = sub.entries.map(function (e) { return e.parsed })
		while (!res.writableEnded && !res.destroyed) {
			const batch = db.logs.getShifts(null, null, MAX_REPLAY_BATCH, {
				afterId: cursor,
				untilId: replayMaxId,
				minDelta: parsedMinDelta > 0 ? parsedMinDelta : null,
				topics: topicRefs,
				isAdmin: true,
				includeArticle,
				fields: fieldsTree
			})
			if (batch.length === 0) break
			for (const row of batch) {
				if (row.id > replayMaxId) break
				const ev = formatShift(row, shiftFormatOpts)
				cursor = row.id
				if (row.id > highWaterId) highWaterId = row.id
				writeSseFrame(res, "shift", ev, row.id)
			}
			if (batch.length < MAX_REPLAY_BATCH || cursor >= replayMaxId) break
		}
	}
	if (replayMaxId > highWaterId) {
		highWaterId = replayMaxId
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
	let cleanedUp = false
	function cleanup () {
		if (cleanedUp) return
		cleanedUp = true
		clearInterval(keepaliveTimer)
		if (engine && typeof engine.removeEventListener === "function") {
			engine.removeEventListener("analyzed", onAnalyzed)
		}
	}
	req.on("close", cleanup)
	res.on("close", cleanup)
	res.on("error", cleanup)
	return null
}
