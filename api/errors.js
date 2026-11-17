import { hasCapability, isAdmin, isPaid } from "../db/users.js"
import { resolveTopicRef, resolveTargetUserId } from "../resolver.js"
import { DEFAULT_OWNER } from "../topic.js"
import { parseBooleanOption } from "../db/options.js"

export {
	createError,
	requireAuthActor,
	hasCapability,
	isAdmin,
	isPaid,
	resolveListScope,
	resolveAccessibleTopic,
	resolveAccessibleTopics
}

function createError (message, status = 400) {
	const err = new Error(message)
	err.isUser = true
	err.status = status
	err.statusCode = status
	err.code = status
	return err
}

function requireAuthActor (actor) {
	if (!actor || (!actor.userId && !actor.id && !actor.isAdmin)) {
		throw createError("Authentication required", 401)
	}
	return {
		...actor,
		userId: actor.userId !== undefined ? actor.userId : (actor.id || "")
	}
}

function resolveListScope ({ actor, db, all, owner_id, allowAnonymous = false } = {}) {
	if (!allowAnonymous && (!actor || (!actor.userId && !actor.id && !actor.isAdmin))) {
		throw createError("Unauthorized. Please provide a valid auth token or sign in first.", 401)
	}
	const actorId = actor ? (actor.userId !== undefined ? actor.userId : (actor.id || "")) : ""
	const actorIsAdmin = Boolean(actor && (actor.isAdmin || hasCapability(actor, "admin")))
	const isAll = parseBooleanOption(all, false, "all")
	if (isAll && !actorIsAdmin) {
		throw createError("Forbidden: Listing objects for all users is restricted to admin users.", 403)
	}
	const hasOwnerFilter = owner_id !== undefined && owner_id !== null && String(owner_id).trim() !== ""
	if (hasOwnerFilter && !actorIsAdmin && (!actor || (owner_id !== actorId && owner_id !== actor.username))) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	const targetOwner = hasOwnerFilter ? resolveTargetUserId(owner_id, db) : null
	if (targetOwner && targetOwner !== actorId && !actorIsAdmin) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	return { isAdmin: actorIsAdmin, isAll, targetOwner, actorId }
}

function resolveAccessibleTopic (rawRef, actor, db, { requireExists = false, excludeTemplates = false } = {}) {
	const ref = typeof rawRef === "string" ? rawRef.trim() : ""
	const parsed = ref ? resolveTopicRef(ref, actor, db) : null
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${rawRef}`, 400)
	}
	const foundTopic = db?.topics ? db.topics.get(parsed.id, parsed.owner_id) : null
	if (requireExists && (!foundTopic || (excludeTemplates && foundTopic.is_template))) {
		throw createError(`Topic not found: ${rawRef}`, 404)
	}
	const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || Boolean(actor && parsed.owner_id === actor.id) || hasCapability(actor, "admin")
	if (!isAllowed) {
		throw createError(`Forbidden: Access to private topic denied: ${rawRef}`, 403)
	}
	return { parsed, topic: foundTopic }
}

function resolveAccessibleTopics (topicsParam, actor, db, options = { requireExists: true, excludeTemplates: true }) {
	const hasParam = topicsParam !== undefined && topicsParam !== null && (Array.isArray(topicsParam) || (typeof topicsParam === "string" ? topicsParam.trim() !== "" : true))
	if (!hasParam) return null
	if (typeof topicsParam !== "string" && !Array.isArray(topicsParam)) {
		throw createError("topics must be a comma-separated string of topic references.", 400)
	}
	const rawList = Array.isArray(topicsParam)
		? topicsParam.map(function (s) { return String(s).trim() }).filter(Boolean)
		: topicsParam.split(",").map(function (s) { return s.trim() }).filter(Boolean)
	if (rawList.length === 0) {
		throw createError("topics parameter must contain at least one topic reference.", 400)
	}
	const resolved = []
	for (const ref of rawList) {
		resolved.push(resolveAccessibleTopic(ref, actor, db, options))
	}
	return resolved
}


