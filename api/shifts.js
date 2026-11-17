import { resolveListScope, resolveAccessibleTopics } from "./errors.js"
import { toQualifiedTopicId } from "../topic.js"
import { parseIncludeOption } from "../db/options.js"

export {
	list,
	formatShift
}

function stripAttributionProse (factorAttribution) {
	if (!factorAttribution || typeof factorAttribution !== "object") return undefined
	const compact = {}
	for (const [k, v] of Object.entries(factorAttribution)) {
		if (!v || typeof v !== "object") continue
		compact[k] = {
			score: Number(v.score || 0),
			confidence: v.confidence !== undefined ? Number(v.confidence) : undefined,
			norm_weight: v.norm_weight !== undefined ? Number(v.norm_weight) : undefined,
			contribution: v.contribution !== undefined ? Number(v.contribution) : undefined,
			evaluated: v.evaluated !== undefined ? Boolean(v.evaluated) : undefined
		}
	}
	return compact
}

function formatShift (src, includeProse) {
	if (!src) return null
	const meta = src.metadata_json && typeof src.metadata_json === "object" ? src.metadata_json : src
	const isRollup = src.event ? src.article_id === null : (src.reason === "Rollup" && !src.result)
	const delta = src.score_delta !== undefined ? src.score_delta : null
	if (!isRollup && !delta) return null
	const rawId = src.id ?? src.log_id
	const out = {
		id: rawId !== undefined && rawId !== null ? Number(rawId) : null,
		topic: src.topic || toQualifiedTopicId({ id: src.topic_id, owner_id: src.owner_id }),
		type: isRollup ? "rollup" : "article",
		old_score: src.old_score ?? null,
		new_score: src.new_score ?? null,
		score_delta: delta,
		confidence: src.confidence ?? null,
		created_at: src.created_at || Date.now()
	}
	if (meta.gross_score !== undefined && meta.gross_score !== null) out.gross_score = meta.gross_score
	if (meta.conflict !== undefined && meta.conflict !== null) out.conflict = meta.conflict
	if (meta.dispersion !== undefined && meta.dispersion !== null) out.dispersion = meta.dispersion
	if (meta.attribution_shift !== undefined && meta.attribution_shift !== null) out.attribution_shift = meta.attribution_shift
	if (Array.isArray(meta.trigger_article_ids)) out.trigger_article_ids = meta.trigger_article_ids
	if (meta.burst_factor !== undefined && meta.burst_factor !== null) out.burst_factor = meta.burst_factor
	const art = src.article
	const articleId = !isRollup ? (src.article_id || (art && art.id)) : null
	if (articleId) {
		out.article_id = articleId
		const title = src.article_title || (art && art.title)
		const source = src.article_source || (art && art.source)
		const publishedAt = src.article_published_at || (art && art.published_at)
		if (title) out.article_title = title
		if (source) out.article_source = source
		if (publishedAt) out.article_published_at = publishedAt
	}
	if (includeProse) {
		if (src.reason) out.reason = src.reason
		if (src.entities) out.entities = src.entities
		if (meta.factor_attribution) out.factor_attribution = meta.factor_attribution
	} else if (isRollup && meta.factor_attribution) {
		out.factor_attribution = stripAttributionProse(meta.factor_attribution)
	}
	return out
}

function list ({ db, actor, topics, after_id, min_delta, since, until, include, limit, offset, all, owner_id } = {}) {
	const { isAdmin, isAll, targetOwner, actorId } = resolveListScope({ actor, db, all, owner_id })
	const includeProse = parseIncludeOption(include, ["prose"]).has("prose")
	const queryOpts = {
		offset,
		afterId: after_id,
		minDelta: min_delta,
		since,
		until,
		includeProse,
		maxLimit: includeProse ? 500 : 5000
	}
	const resolvedEntries = resolveAccessibleTopics(topics, actor, db)
	let rows = []
	if (resolvedEntries) {
		const resolvedList = resolvedEntries.map(function (e) { return e.parsed })
		rows = db.logs ? db.logs.getShifts(null, null, limit, { ...queryOpts, topics: resolvedList, isAdmin: true }) : []
	} else if (isAdmin && isAll) {
		rows = db.logs ? db.logs.getShifts(null, null, limit, { ...queryOpts, isAdmin: true }) : []
	} else if (targetOwner) {
		rows = db.logs ? db.logs.getShifts(null, targetOwner, limit, queryOpts) : []
	} else {
		rows = db.logs ? db.logs.getShifts(null, null, limit, { ...queryOpts, userId: actorId, isAdmin: false }) : []
	}
	return rows.map(function (row) {
		return formatShift(row, includeProse)
	})
}
