import { createError, resolveListScope, resolveAccessibleTopics } from "./errors.js"
import { toQualifiedTopicId } from "../topic.js"
import { formatArticle } from "../db/articles.js"
import { parseIncludeOption, parseFieldsOption } from "../db/options.js"

export {
	list
}

const ALLOWED_EVENTS = new Set(["all", "analyzed", "synthesized", "duplicate", "error"])

function formatLog (r, includeArticle) {
	const out = {
		id: r.id,
		topic: toQualifiedTopicId({ id: r.topic_id, owner_id: r.owner_id }),
		event: r.event,
		article_id: r.article_id || null,
		score: r.score ?? r.new_score ?? null,
		old_score: r.old_score ?? null,
		score_delta: r.score_delta ?? null,
		confidence: r.confidence ?? null,
		reason: r.reason || null,
		created_at: r.created_at
	}
	if (r.entities !== undefined && r.entities !== null) out.entities = r.entities
	if (includeArticle && r.article) out.article = formatArticle(r.article)
	return out
}

function list ({ db, actor, topics, event, article_id, has_entities, min_delta, since, until, include, fields, fieldsTree: ctxFieldsTree, limit = 50, offset = 0, all, owner_id } = {}) {
	const { isAdmin, isAll, targetOwner, actorId } = resolveListScope({ actor, db, all, owner_id })
	const includeArticle = parseIncludeOption(include, ["article"]).has("article")
	const fieldsTree = ctxFieldsTree !== undefined ? ctxFieldsTree : parseFieldsOption(fields)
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
		includeArticle,
		fields: fieldsTree,
		limit,
		offset,
		userId: actorId,
		isAdmin: Boolean(resolvedTopics || (isAdmin && isAll))
	}
	const rows = db.logs ? db.logs.list(options) : []
	return rows.map(function (r) { return formatLog(r, includeArticle) })
}
