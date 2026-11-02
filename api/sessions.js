import * as defaultDb from "../db/index.js"
import { setCookie } from "../util.js"
import { resolveTargetUserId } from "../resolver.js"

function requireAuthActor (actor) {
	if (!actor || (!actor.userId && !actor.id && !actor.isAdmin)) {
		const err = new Error("Authentication required")
		err.status = 401
		throw err
	}
	return {
		...actor,
		userId: actor.userId !== undefined ? actor.userId : (actor.id || "")
	}
}

export function list ({ db = defaultDb, actor, scope, all, owner_id, user_id, owner, user } = {}) {
	const authActor = requireAuthActor(actor)
	const isAll = Boolean(scope === "all" || all === true || all === "true")
	const rawTargetOwner = owner_id || user_id || owner || user
	const targetOwner = resolveTargetUserId(rawTargetOwner, db)
	const isAdmin = Boolean(authActor.isAdmin || (Array.isArray(authActor.capabilities) && authActor.capabilities.includes("admin")))
	if ((isAll || (targetOwner && targetOwner !== authActor.userId)) && !isAdmin) {
		const err = new Error("Forbidden: Listing sessions for other users is restricted to admin users.")
		err.status = 403
		throw err
	}
	let rawSessions
	if (isAdmin && (isAll || !authActor.userId)) {
		rawSessions = db.sessions.listSessions(null, { all: true })
	} else if (isAdmin && targetOwner) {
		rawSessions = db.sessions.listSessions(targetOwner)
	} else {
		rawSessions = db.sessions.listSessions(authActor.userId)
	}
	const mapped = rawSessions.map(function (s) {
		return {
			...s,
			current: Boolean((authActor.sessionId && s.id === authActor.sessionId) || (authActor.token && (s.token === authActor.token || s.id === authActor.token)))
		}
	})
	return {
		user: authActor.userId ? db.users.get(authActor.userId) : { id: "admin", username: "admin", capabilities: ["admin", "paid"] },
		sessions: mapped
	}
}

export function revoke ({ db = defaultDb, actor, res, id, session_id } = {}) {
	const authActor = requireAuthActor(actor)
	const targetId = id || session_id || authActor.sessionId || authActor.token
	if (!targetId) {
		if (res) {
			setCookie(res, "session_id", "", { maxAge: 0, path: "/" })
		}
		return { ok: true, deleted: null }
	}
	const info = authActor.isAdmin && !authActor.userId
		? db.sessions.deleteSession(targetId)
		: db.sessions.deleteSession(targetId, authActor.userId)
	if (res && (targetId === authActor.sessionId || targetId === authActor.token)) {
		setCookie(res, "session_id", "", { maxAge: 0, path: "/" })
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

export function revokeOthers ({ db = defaultDb, actor } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
		return { ok: true, revoked_count: 0 }
	}
	const currentId = authActor.sessionId || authActor.token || null
	const info = db.sessions.deleteOtherSessions(authActor.userId, currentId)
	return {
		ok: true,
		revoked_count: info ? info.changes : 0
	}
}
