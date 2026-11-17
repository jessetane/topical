import { createError, resolveListScope, resolveAccessibleTopics } from "./errors.js"

export {
	list
}

const ALLOWED_EVENTS = new Set(["all", "analyzed", "synthesized", "duplicate", "error"])

function list ({ db, actor, topics, event, article_id, has_entities, min_delta, since, until, limit = 50, offset = 0, all, owner_id } = {}) {
	const { isAdmin, isAll, targetOwner, actorId } = resolveListScope({ actor, db, all, owner_id })
	const chosenEvent = event ? String(event).trim().toLowerCase() : "all"
	if (!ALLOWED_EVENTS.has(chosenEvent)) {
		throw createError(`event must be one of: ${Array.from(ALLOWED_EVENTS).join(", ")}.`, 400)
	}
	const resolvedEntries = resolveAccessibleTopics(topics, actor, db)
	const resolvedTopics = resolvedEntries ? resolvedEntries.map(function (e) { return e.parsed }) : null
	const options = {
		topics: resolvedTopics,
		ownerId: (!resolvedTopics && targetOwner) ? targetOwner : null,
		event: chosenEvent,
		articleId: article_id || null,
		hasEntities: has_entities,
		minDelta: min_delta,
		since,
		until,
		limit,
		offset,
		userId: actorId,
		isAdmin: Boolean(resolvedTopics || (isAdmin && isAll))
	}
	return db.logs ? db.logs.list(options) : []
}
