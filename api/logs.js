import { createError, hasCapability } from "./errors.js"
import { resolveTopicRef, resolveTargetUserId } from "../resolver.js"
import { DEFAULT_OWNER } from "../topic.js"

export {
	list,
	getEntities,
	getShifts
}

function list ({ db, actor, topic, topicRef, event, stage, article_id, articleId, min_delta, minDelta, matched, since, until, limit = 50, offset = 0, all, all_users, allUsers, owner, owner_id, ownerId, user, user_id, userId } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	const isAdmin = hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true" || all_users === true || all_users === "true" || allUsers === true || allUsers === "true")
	const rawTargetOwner = (owner || owner_id || ownerId || user || user_id || userId) || undefined
	const targetOwner = resolveTargetUserId(rawTargetOwner, db)
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing objects for all users is restricted to admin users.", 403)
	}
	if (targetOwner && targetOwner !== actor.id && !isAdmin) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	const chosenEvent = event || stage || "all"
	const parsedLimit = Math.min(200, Math.max(1, parseInt(limit || "50", 10)))
	const parsedOffset = Math.max(0, parseInt(offset || "0", 10))
	let effectiveTopicId = null
	let effectiveOwnerId = null
	const targetTopic = topic || topicRef
	if (targetTopic) {
		const parsed = resolveTopicRef(targetTopic, actor, db)
		const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
		const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || isAdmin
		if (!isAllowed) {
			throw createError(`Forbidden: Access to private topic denied: ${targetTopic}`, 403)
		}
		effectiveTopicId = parsed.id
		effectiveOwnerId = parsed.owner_id
	} else if (isAdmin && targetOwner) {
		effectiveOwnerId = targetOwner
	}
	const options = {
		topicId: effectiveTopicId,
		ownerId: effectiveOwnerId,
		event: chosenEvent,
		articleId: article_id || articleId || null,
		minDelta: min_delta !== undefined ? min_delta : (minDelta !== undefined ? minDelta : null),
		matched: matched !== undefined ? matched : null,
		since: since || null,
		until: until || null,
		limit: parsedLimit,
		offset: parsedOffset,
		userId: actor.id,
		isAdmin: isAdmin && isAll
	}
	return db.logs ? db.logs.getLogs(options) : []
}

function getEntities ({ db, actor, topic, topicRef, limit = 20 } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	const targetTopic = topic || topicRef
	if (!targetTopic) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(targetTopic, actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${targetTopic}`, 400)
	}
	const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
	const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || hasCapability(actor, "admin")
	if (!isAllowed) {
		throw createError(`Forbidden. Access to private topic denied: ${targetTopic}`, 403)
	}
	const parsedLimit = Math.min(100, Math.max(1, parseInt(limit || "20", 10)))
	return db.logs ? db.logs.getEntitiesForTopic(parsed.id, parsed.owner_id, { limit: parsedLimit }) : []
}

function getShifts ({ db, actor, topic, topicRef, limit = 20, all, all_users, allUsers, owner, owner_id, ownerId, user, user_id, userId } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Provide Authorization: Bearer <token> or X-API-Key.", 401)
	}
	const isAdmin = hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true" || all_users === true || all_users === "true" || allUsers === true || allUsers === "true")
	const rawTargetOwner = (owner || owner_id || ownerId || user || user_id || userId) || undefined
	const targetOwner = resolveTargetUserId(rawTargetOwner, db)
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing shifts for all users is restricted to admin users.", 403)
	}
	if (targetOwner && targetOwner !== actor.id && !isAdmin) {
		throw createError("Forbidden: Listing shifts for other users is restricted to admin users.", 403)
	}
	const parsedLimit = Math.min(100, Math.max(1, parseInt(limit || "20", 10)))
	const targetTopic = topic || topicRef
	if (targetTopic) {
		const parsed = resolveTopicRef(targetTopic, actor, db)
		if (!parsed || !parsed.id) {
			throw createError(`Invalid topic reference: ${targetTopic}`, 400)
		}
		const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
		const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || isAdmin
		if (!isAllowed) {
			throw createError(`Forbidden. Access to private topic denied: ${targetTopic}`, 403)
		}
		return db.logs ? db.logs.getShifts(parsed.id, parsed.owner_id, parsedLimit) : []
	}
	if (isAdmin && isAll) {
		return db.logs ? db.logs.getShifts(null, null, parsedLimit, { isAdmin: true }) : []
	}
	if (isAdmin && targetOwner) {
		return db.logs ? db.logs.getShifts(null, targetOwner, parsedLimit, { userId: targetOwner, isAdmin: false }) : []
	}
	return db.logs ? db.logs.getShifts(null, null, parsedLimit, { userId: actor.id, isAdmin: false }) : []
}

