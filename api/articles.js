import { createError, hasCapability, resolveAccessibleTopics } from "./errors.js"
import { formatArticle } from "../db/articles.js"
import { parseFieldsOption } from "../db/options.js"

export {
	list,
	create
}

function list ({ db, actor, q, topics, source, since, until, sort, fields, fieldsTree: ctxFieldsTree, limit = 20, offset = 0 } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	const fieldsTree = ctxFieldsTree !== undefined ? ctxFieldsTree : parseFieldsOption(fields)
	const resolvedEntries = resolveAccessibleTopics(topics, actor, db)
	const resolvedTopics = resolvedEntries ? resolvedEntries.map(function (e) { return e.parsed }) : null
	const rows = db.articles ? db.articles.list({
		q: q !== undefined && q !== null ? String(q) : null,
		topics: resolvedTopics,
		source: typeof source === "string" ? source.trim() : null,
		since,
		until,
		sort,
		fields: fieldsTree,
		limit,
		offset,
		defaultLimit: 20
	}) : []
	return rows.map(formatArticle)
}

async function create ({ db, engine, actor, article, articles, data } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!hasCapability(actor, "admin")) {
		throw createError("Forbidden: admin capability required", 403)
	}
	let rawArticles = []
	const payload = data !== undefined ? data : (articles !== undefined ? articles : article)
	if (Array.isArray(payload)) {
		rawArticles = payload
	} else if (payload && payload.items && Array.isArray(payload.items)) {
		rawArticles = payload.items.map(function(item) {
			return {
				id: item.id,
				title: item.title,
				content: item.content_text || item.content_html || item.content || item.summary || "",
				url: item.url || item.external_url || "",
				source: payload.title || "json_feed",
				published_at: item.date_published ? new Date(item.date_published).getTime() : Date.now()
			}
		})
	} else if (payload && payload.specversion && payload.data) {
		rawArticles = Array.isArray(payload.data) ? payload.data : [payload.data]
	} else if (payload && typeof payload === "object" && payload.title) {
		rawArticles = [payload]
	}
	if (rawArticles.length === 0) {
		throw createError("No articles found in payload", 400)
	}
	const normalizedArticles = []
	for (const a of rawArticles) {
		const rawSource = a.source ? String(a.source).trim() : ""
		if (!rawSource) {
			throw createError("Article source is required.", 400)
		}
		const sourceInstance = a.source_instance || rawSource
		const sourceTemplate = a.source_template || rawSource
		normalizedArticles.push({
			id: a.id || `art_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
			title: a.title || "",
			content: a.content || a.body || "",
			url: a.url || "",
			source: rawSource,
			source_instance: sourceInstance,
			source_template: sourceTemplate,
			published_at: a.published_at ? Number(a.published_at) : Date.now()
		})
	}
	let routedCount = 0
	if (engine && typeof engine.ingestArticles === "function") {
		const result = await engine.ingestArticles(normalizedArticles)
		routedCount = typeof result?.ingested === "number" ? result.ingested : (Array.isArray(result) ? result.length : normalizedArticles.length)
	} else if (db.articles) {
		for (const art of normalizedArticles) {
			db.articles.insert(art)
		}
	}
	return { ok: true, count: normalizedArticles.length, routed_count: routedCount }
}

