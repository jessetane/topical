import { createError, hasCapability, isPaid, resolveAccessibleTopics } from "./errors.js"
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
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account", 403)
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
	const isAdmin = hasCapability(actor, "admin")
	const normalizedArticles = []
	for (const a of rawArticles) {
		const rawSource = a.source ? String(a.source).trim() : ""
		if (!rawSource) {
			throw createError("Article source is required.", 400)
		}
		let sourceUrl = null
		if (db && db.sources) {
			let foundSource = db.sources.get(rawSource, actor.id)
			if (!foundSource) {
				foundSource = db.sources.get(rawSource, "")
			}
			if (!foundSource && typeof db.sources.list === "function") {
				const allWithId = db.sources.list().filter(function (s) { return s.id === rawSource })
				if (allWithId.length === 1) {
					foundSource = allWithId[0]
				} else if (allWithId.length > 1) {
					throw createError(`Forbidden: Ambiguous source '${rawSource}' across multiple owners.`, 403)
				}
			}
			if (!foundSource) {
				throw createError(`Forbidden: Source '${rawSource}' is not registered. Please register the source via POST /api/sources before pushing.`, 403)
			}
			if (foundSource.mode !== "push" && !isAdmin) {
				throw createError(`Forbidden: Cannot push to pull-mode source '${rawSource}'. Push ingestion is only supported for sources configured with mode: 'push'.`, 403)
			}
			const isOwner = foundSource.owner_id === actor.id || isAdmin
			if (!isOwner) {
				throw createError(`Forbidden: Access denied to source '${rawSource}'.`, 403)
			}
			sourceUrl = foundSource.url || null
		}
		const sourceInstance = a.source_instance || sourceUrl || rawSource
		const sourceTemplate = a.source_template || sourceUrl || rawSource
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

