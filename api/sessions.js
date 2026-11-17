import { setCookie } from "../util.js"
import { resolveTargetUserId } from "../resolver.js"
import { parseBooleanOption } from "../db/options.js"
import { createError, requireAuthActor, resolveListScope } from "./errors.js"

export function list ({ db, actor, all, owner_id } = {}) {
	const authActor = requireAuthActor(actor)
	const { isAdmin, isAll, targetOwner } = resolveListScope({ actor: authActor, db, all, owner_id })
	let rawSessions
	if (isAdmin && (isAll || !authActor.userId)) {
		rawSessions = db.sessions.list(null, { all: true })
	} else if (targetOwner) {
		rawSessions = db.sessions.list(targetOwner)
	} else {
		rawSessions = db.sessions.list(authActor.userId)
	}
	return rawSessions.map(function (s) {
		const isCurrent = Boolean((authActor.sessionId && s.id === authActor.sessionId) || (authActor.token && (s.token === authActor.token || s.id === authActor.token)))
		const { token, ...safe } = s
		return {
			...safe,
			current: isCurrent
		}
	})
}

export function create ({ db, actor, res, name, ttl_days, owner_id, userAgent, ip } = {}) {
	const authActor = requireAuthActor(actor)
	const isAdmin = Boolean(authActor.isAdmin || (Array.isArray(authActor.capabilities) && authActor.capabilities.includes("admin")))
	const hasOwnerFilter = owner_id !== undefined && owner_id !== null && String(owner_id).trim() !== ""
	if (hasOwnerFilter && !isAdmin && owner_id !== authActor.userId && owner_id !== authActor.username) {
		throw createError("Forbidden: Creating API tokens for other users is restricted to admin users.", 403)
	}
	const targetOwner = hasOwnerFilter ? resolveTargetUserId(owner_id, db) : null
	if (targetOwner && targetOwner !== authActor.userId && !isAdmin) {
		throw createError("Forbidden: Creating API tokens for other users is restricted to admin users.", 403)
	}
	const effectiveUserId = targetOwner || authActor.userId
	if (!effectiveUserId) {
		throw createError("Target user account is required to create a bearer API token.", 400)
	}
	const targetUser = db.users.get(effectiveUserId)
	if (!targetUser) {
		throw createError(`User not found: ${effectiveUserId}`, 404)
	}
	const cleanName = typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : "API Token"
	let ttlDays = null
	if (ttl_days !== undefined && ttl_days !== null && ttl_days !== "") {
		const parsedTtl = Number(ttl_days)
		if (!Number.isFinite(parsedTtl) || parsedTtl < 0 || parsedTtl > 3650) {
			throw createError("ttl_days must be a number between 0 and 3650", 400)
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

export function revoke ({ db, actor, res, id, others, include_tokens } = {}) {
	const authActor = requireAuthActor(actor)
	const revokeOthersFlag = parseBooleanOption(others, false, "others")
	if (revokeOthersFlag) {
		if (!authActor.userId) {
			return { ok: true, revoked_count: 0 }
		}
		const currentId = authActor.sessionId || authActor.token || null
		const includeTokens = parseBooleanOption(include_tokens, false, "include_tokens")
		const info = db.sessions.deleteOthers(authActor.userId, currentId, { includeTokens })
		return {
			ok: true,
			revoked_count: info ? info.changes : 0
		}
	}
	const targetId = id || authActor.sessionId || authActor.token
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
	if (!id) {
		return { ok: true, deleted: targetId }
	}
	if (!info || info.changes === 0) {
		throw createError("Session not found", 404)
	}
	return { ok: true, deleted: targetId }
}
