import { hasCapability, isAdmin, isPaid } from "../db/users.js"
import { resolveTopicRef } from "../resolver.js"
import { DEFAULT_OWNER } from "../topic.js"

export {
	createError,
	hasCapability,
	isAdmin,
	isPaid,
	resolveAccessibleTopic
}

function createError (message, status = 400) {
	const err = new Error(message)
	err.isUser = true
	err.status = status
	err.statusCode = status
	err.code = status
	return err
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


