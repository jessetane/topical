import { createError, hasCapability, isPaid } from "./errors.js"
import { resolveTopicRef } from "../resolver.js"
import { DEFAULT_OWNER } from "../topic.js"

export {
	list,
	ingest,
	toolDefinitions
}

function list ({ db, actor, topic, topicRef, limit = 20, offset = 0 } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	const parsedLimit = Math.min(200, Math.max(1, parseInt(limit || "20", 10)))
	const parsedOffset = Math.max(0, parseInt(offset || "0", 10))
	let topicId = null
	let ownerId = null
	const targetTopic = topic || topicRef
	if (targetTopic) {
		const parsed = resolveTopicRef(targetTopic, actor, db)
		const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
		const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || hasCapability(actor, "admin")
		if (!isAllowed) {
			throw createError(`Forbidden: Access to private topic denied: ${targetTopic}`, 403)
		}
		topicId = parsed.id
		ownerId = parsed.owner_id
	}
	return db.articles ? db.articles.getArticles({ topicId, ownerId, limit: parsedLimit, offset: parsedOffset }) : []
}

async function ingest ({ db, engine, actor, article, articles, data } = {}) {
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
			if (!foundSource && (isAdmin || rawSource)) {
				foundSource = db.sources.get(rawSource, "")
			}
			if (!foundSource) {
				const allWithId = db.sources.list ? db.sources.list().filter(function(s) { return s.id === rawSource }) : []
				if (allWithId.length > 0) {
					foundSource = allWithId[0]
				}
			}
			if (!foundSource) {
				throw createError(`Forbidden: Source '${rawSource}' is not registered. Please register the source via create_source before pushing.`, 403)
			}
			if (foundSource.mode !== "push" && !isAdmin) {
				throw createError(`Forbidden: Cannot push to pull-mode source '${rawSource}'. Push ingestion is only supported for sources configured with mode: 'push'.`, 403)
			}
			const isOwner = foundSource.owner_id === actor.id || (foundSource.owner_id === "" && isAdmin) || isAdmin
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
		routedCount = result?.routedCount || (Array.isArray(result) ? result.length : normalizedArticles.length)
	} else if (db.articles) {
		for (const art of normalizedArticles) {
			db.articles.insert(art)
		}
	}
	return { ok: true, count: normalizedArticles.length, routed_count: routedCount }
}

const toolDefinitions = [
	{
		name: "get_articles",
		description: "Get ingested news articles with optional topic routing filter and pagination.",
		inputSchema: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Optional topic symbol or ID to filter by."
				},
				limit: {
					type: "number",
					description: "Maximum number of articles to return (default: 20)."
				},
				offset: {
					type: "number",
					description: "Pagination offset (default: 0)."
				}
			}
		},
		outputSchema: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "string" },
					title: { type: "string" },
					content: { type: "string" },
					url: { type: "string" },
					source: { type: "string" },
					sources: { type: "array", items: { type: "string" } },
					source_instance: { type: ["string", "null"] },
					source_template: { type: ["string", "null"] },
					published_at: { type: "number" },
					ingested_at: { type: "number" }
				}
			}
		}
	},
	{
		name: "ingest_article",
		description: "Ingest a news article or data item into the pipeline for a registered push-mode source.",
		inputSchema: {
			type: "object",
			properties: {
				title: {
					type: "string",
					description: "Article title."
				},
				content: {
					type: "string",
					description: "Article body content / text."
				},
				url: {
					type: "string",
					description: "Original article URL."
				},
				source: {
					type: "string",
					description: "Registered push-mode source ID owned by the user (or platform push source)."
				},
				published_at: {
					type: "number",
					description: "Unix epoch timestamp in milliseconds."
				}
			},
			required: ["title", "source"]
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				count: { type: "number" },
				routed_count: { type: "number" }
			},
			required: ["ok", "count"]
		}
	}
]

