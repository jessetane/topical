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

export function list ({ db, actor, scope, all, owner_id, user_id, owner, user } = {}) {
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
		rawSessions = db.sessions.list(null, { all: true })
	} else if (isAdmin && targetOwner) {
		rawSessions = db.sessions.list(targetOwner)
	} else {
		rawSessions = db.sessions.list(authActor.userId)
	}
	const mapped = rawSessions.map(function (s) {
		const isCurrent = Boolean((authActor.sessionId && s.id === authActor.sessionId) || (authActor.token && (s.token === authActor.token || s.id === authActor.token)))
		const { token, ...safe } = s
		return {
			...safe,
			current: isCurrent
		}
	})
	return {
		user: authActor.userId ? db.users.get(authActor.userId) : { id: "admin", username: "admin", capabilities: ["admin", "paid"] },
		sessions: mapped
	}
}

export function create ({ db, actor, res, name, ttl_days, owner_id, user_id, owner, user, userAgent, ip } = {}) {
	const authActor = requireAuthActor(actor)
	const isAdmin = Boolean(authActor.isAdmin || (Array.isArray(authActor.capabilities) && authActor.capabilities.includes("admin")))
	const rawTargetOwner = owner_id || user_id || owner || user
	const targetOwner = resolveTargetUserId(rawTargetOwner, db)
	if (targetOwner && targetOwner !== authActor.userId && !isAdmin) {
		const err = new Error("Forbidden: Creating API tokens for other users is restricted to admin users.")
		err.status = 403
		throw err
	}
	const effectiveUserId = targetOwner || authActor.userId
	if (!effectiveUserId) {
		const err = new Error("Target user account is required to create a bearer API token.")
		err.status = 400
		throw err
	}
	const targetUser = db.users.get(effectiveUserId)
	if (!targetUser) {
		const err = new Error(`User not found: ${effectiveUserId}`)
		err.status = 404
		throw err
	}
	const cleanName = typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : "API Token"
	let ttlDays = null
	if (ttl_days !== undefined && ttl_days !== null && ttl_days !== "") {
		const parsedTtl = Number(ttl_days)
		if (!Number.isFinite(parsedTtl) || parsedTtl < 0 || parsedTtl > 3650) {
			const err = new Error("ttl_days must be a number between 0 and 3650")
			err.status = 400
			throw err
		}
		ttlDays = parsedTtl > 0 ? parsedTtl : null
	}
	const created = db.sessions.create(targetUser.id, {
		type: "bearer",
		name: cleanName,
		client_id: "api",
		user_agent: userAgent || null,
		ip: ip || null,
		ttlDays
	})
	if (res) {
		res.statusCode = 201
	}
	return created
}

export function revoke ({ db, actor, res, id, session_id } = {}) {
	const authActor = requireAuthActor(actor)
	const targetId = id || session_id || authActor.sessionId || authActor.token
	if (!targetId) {
		if (res) {
			setCookie(res, "session_id", "", { maxAge: 0, path: "/" })
		}
		return { ok: true, deleted: null }
	}
	const info = authActor.isAdmin && !authActor.userId
		? db.sessions.delete(targetId)
		: db.sessions.delete(targetId, authActor.userId)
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

export function revokeOthers ({ db, actor, include_tokens } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
		return { ok: true, revoked_count: 0 }
	}
	const currentId = authActor.sessionId || authActor.token || null
	const includeTokens = Boolean(include_tokens === true || include_tokens === "true")
	const info = db.sessions.deleteOthers(authActor.userId, currentId, { includeTokens })
	return {
		ok: true,
		revoked_count: info ? info.changes : 0
	}
}
