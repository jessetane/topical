import { createError, hasCapability } from "./errors.js"
import { resolveTopicRef, resolveTargetUserId } from "../resolver.js"
import { DEFAULT_OWNER } from "../topic.js"

export {
	list,
	getEntities,
	getShifts
}

function list ({ db, actor, topic, event, article_id, min_delta, since, until, limit = 50, offset = 0, all, owner_id } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	const isAdmin = hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true")
	const targetOwner = resolveTargetUserId(owner_id || undefined, db)
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing objects for all users is restricted to admin users.", 403)
	}
	if (targetOwner && targetOwner !== actor.id && !isAdmin) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	const chosenEvent = event || "all"
	const parsedLimit = Math.min(200, Math.max(1, parseInt(limit || "50", 10)))
	const parsedOffset = Math.max(0, parseInt(offset || "0", 10))
	let effectiveTopicId = null
	let effectiveOwnerId = null
	if (topic) {
		const parsed = resolveTopicRef(topic, actor, db)
		const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
		const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || isAdmin
		if (!isAllowed) {
			throw createError(`Forbidden: Access to private topic denied: ${topic}`, 403)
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
		articleId: article_id || null,
		minDelta: min_delta !== undefined ? min_delta : null,
		since: since || null,
		until: until || null,
		limit: parsedLimit,
		offset: parsedOffset,
		userId: actor.id,
		isAdmin: isAdmin && isAll
	}
	return db.logs ? db.logs.list(options) : []
}

function getEntities ({ db, actor, topic, limit = 20 } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!topic) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(topic, actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${topic}`, 400)
	}
	const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
	const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || hasCapability(actor, "admin")
	if (!isAllowed) {
		throw createError(`Forbidden. Access to private topic denied: ${topic}`, 403)
	}
	const parsedLimit = Math.min(100, Math.max(1, parseInt(limit || "20", 10)))
	return db.logs ? db.logs.getEntitiesForTopic(parsed.id, parsed.owner_id, { limit: parsedLimit }) : []
}

function getShifts ({ db, actor, topic, topics, after_id, min_delta, since, until, limit = 20, offset = 0, all, owner_id } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Provide Authorization: Bearer <token> or X-API-Key.", 401)
	}
	const isAdmin = hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true")
	const targetOwner = resolveTargetUserId(owner_id || undefined, db)
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing shifts for all users is restricted to admin users.", 403)
	}
	if (targetOwner && targetOwner !== actor.id && !isAdmin) {
		throw createError("Forbidden: Listing shifts for other users is restricted to admin users.", 403)
	}
	let parsedAfterId = null
	if (after_id !== undefined && after_id !== null && after_id !== "") {
		const numAfter = Number(after_id)
		if (!Number.isInteger(numAfter) || numAfter < 0) {
			throw createError("after_id must be a non-negative integer log ID.", 400)
		}
		parsedAfterId = numAfter
	}
	const maxLimit = parsedAfterId !== null ? 500 : 200
	const parsedLimit = Math.min(maxLimit, Math.max(1, parseInt(limit || "20", 10)))
	const parsedOffset = Math.max(0, parseInt(offset || "0", 10))
	const queryOpts = {
		offset: parsedOffset,
		afterId: parsedAfterId,
		minDelta: min_delta !== undefined ? min_delta : null,
		since: since !== undefined && since !== null && since !== "" ? since : null,
		until: until !== undefined && until !== null && until !== "" ? until : null
	}
	const rawTopicList = Array.isArray(topics)
		? topics
		: (typeof topics === "string" && topics.trim() && topics.trim() !== "*" ? topics.split(",").map(function (s) { return s.trim() }).filter(Boolean) : [])
	if (rawTopicList.length > 0) {
		const resolvedList = []
		for (const ref of rawTopicList) {
			const parsed = resolveTopicRef(ref, actor, db)
			if (!parsed || !parsed.id) {
				throw createError(`Invalid topic reference: ${ref}`, 400)
			}
			const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
			const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || isAdmin
			if (!isAllowed) {
				throw createError(`Forbidden. Access to private topic denied: ${ref}`, 403)
			}
			resolvedList.push(parsed)
		}
		return db.logs ? db.logs.getShifts(null, null, parsedLimit, { ...queryOpts, topics: resolvedList, isAdmin: true }) : []
	}
	if (topic) {
		const parsed = resolveTopicRef(topic, actor, db)
		if (!parsed || !parsed.id) {
			throw createError(`Invalid topic reference: ${topic}`, 400)
		}
		const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
		const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || isAdmin
		if (!isAllowed) {
			throw createError(`Forbidden. Access to private topic denied: ${topic}`, 403)
		}
		return db.logs ? db.logs.getShifts(parsed.id, parsed.owner_id, parsedLimit, queryOpts) : []
	}
	if (isAdmin && isAll) {
		return db.logs ? db.logs.getShifts(null, null, parsedLimit, { ...queryOpts, isAdmin: true }) : []
	}
	if (isAdmin && targetOwner) {
		return db.logs ? db.logs.getShifts(null, targetOwner, parsedLimit, queryOpts) : []
	}
	return db.logs ? db.logs.getShifts(null, null, parsedLimit, { ...queryOpts, userId: actor.id, isAdmin: false }) : []
}

