import * as defaultDb from "../db/index.js"
import { setCookie } from "../util.js"
import { resolveTargetUserId } from "../resolver.js"

function getDb (ctx) {
	return (ctx && ctx.db) ? ctx.db : defaultDb
}

function requireAuthActor (ctx) {
	const actor = ctx && ctx.actor
	if (!actor || (!actor.userId && !actor.isAdmin)) {
		const err = new Error("Authentication required")
		err.status = 401
		throw err
	}
	return actor
}

function normalizeContext (ctxOrArg = {}, opts = {}) {
	if (ctxOrArg && (ctxOrArg.req || ctxOrArg.res || ctxOrArg.userId !== undefined)) {
		return { ctx: ctxOrArg, params: opts || {} }
	}
	const { db, actor, req, res, ...rest } = ctxOrArg || {}
	const normActor = actor ? {
		...actor,
		id: actor.id !== undefined ? actor.id : actor.userId,
		userId: actor.userId !== undefined ? actor.userId : actor.id
	} : null
	return {
		ctx: { db: db || opts.db || defaultDb, actor: normActor, req, res },
		params: { ...rest, ...(opts || {}) }
	}
}

export function list (ctxOrArg = {}, opts = {}) {
	const { ctx, params } = normalizeContext(ctxOrArg, opts)
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	const isAll = Boolean(params.scope === "all" || params.all === true || params.all === "true" || params.all_users === true || params.allUsers === true)
	const rawTargetOwner = params.owner || params.owner_id || params.ownerId || params.user || params.user_id || params.userId
	const targetOwner = resolveTargetUserId(rawTargetOwner, db)
	const isAdmin = Boolean(actor.isAdmin || (Array.isArray(actor.capabilities) && actor.capabilities.includes("admin")))
	if ((isAll || (targetOwner && targetOwner !== actor.userId)) && !isAdmin) {
		const err = new Error("Forbidden: Listing sessions for other users is restricted to admin users.")
		err.status = 403
		throw err
	}
	let rawSessions
	if (isAdmin && (isAll || !actor.userId)) {
		rawSessions = db.sessions.listSessions(null, { all: true })
	} else if (isAdmin && targetOwner) {
		rawSessions = db.sessions.listSessions(targetOwner)
	} else {
		rawSessions = db.sessions.listSessions(actor.userId)
	}
	const mapped = rawSessions.map(function (s) {
		return {
			...s,
			current: Boolean((actor.sessionId && s.id === actor.sessionId) || (actor.token && (s.token === actor.token || s.id === actor.token)))
		}
	})
	return {
		user: actor.userId ? db.users.get(actor.userId) : { id: "admin", username: "admin", capabilities: ["admin", "paid"] },
		sessions: mapped
	}
}

export function revoke (ctxOrArg = {}, opts = {}) {
	const { ctx, params } = normalizeContext(ctxOrArg, opts)
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	const { id, session_id } = params
	const targetId = id || session_id || actor.sessionId || actor.token
	if (!targetId) {
		if (ctx.res) {
			setCookie(ctx.res, "session_id", "", { maxAge: 0, path: "/" })
		}
		return { ok: true, deleted: null }
	}
	const info = actor.isAdmin && !actor.userId
		? db.sessions.deleteSession(targetId)
		: db.sessions.deleteSession(targetId, actor.userId)
	if (ctx.res && (targetId === actor.sessionId || targetId === actor.token)) {
		setCookie(ctx.res, "session_id", "", { maxAge: 0, path: "/" })
	}
	if (!id && !session_id) {
		return { ok: true, deleted: targetId }
	}
	if (!info || info.changes === 0) {
		const err = new Error("Session not found")
		err.status = 404
		throw err
	}
	return { ok: true, deleted: targetId }
}

export function revokeOthers (ctxOrArg = {}, opts = {}) {
	const { ctx } = normalizeContext(ctxOrArg, opts)
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	if (!actor.userId) {
		return { ok: true, revoked_count: 0 }
	}
	const currentId = actor.sessionId || actor.token || null
	const info = db.sessions.deleteOtherSessions(actor.userId, currentId)
	return {
		ok: true,
		revoked_count: info ? info.changes : 0
	}
}
