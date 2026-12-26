import { createError, hasCapability, isPaid, resolveListScope, resolveAccessibleTopic } from "./errors.js"
import { parseTopicId, toQualifiedTopicId, formatTopic, validateTopicDefinition, isScoredTopic, isCompositeTopic, resolveEffectiveTopic, resolveOwnerUsername, DEFAULT_OWNER, listTemplates as listTemplatesUtil, getTemplate as getTemplateUtil } from "../topic.js"
import { resolveTopicRef, validateAndQualifyDependencies, validateAndQualifyThemes, resolveTargetUserId, buildOwnerUsernameMap } from "../resolver.js"
import { DAGResolver, resolveActiveWatchlistTopicRefs } from "../dag.js"
import { calculateTier1Rollup, buildConstituentStateMap, formatFactorAttribution } from "../composite.js"
import { parseBooleanOption, parseIntOption, parseNumberOption, parseTimeOption, parseIncludeOption } from "../db/options.js"

const ALLOWED_SORTS = new Set(["id", "score", "delta", "confidence", "updated_at"])
const ALLOWED_ORDERS = new Set(["asc", "desc", "abs"])
const DEFAULT_ORDERS = { id: "asc", score: "desc", delta: "abs", confidence: "desc", updated_at: "desc" }

export {
	list,
	get,
	create,
	update,
	remove,
	backfill,
	listTemplates,
	getTemplate
}

function listTemplates ({ db } = {}) {
	return listTemplatesUtil(db)
}

function getTemplate ({ db, template } = {}) {
	if (!template || typeof template !== "string" || !template.trim()) {
		throw createError("Template ID is required.", 400)
	}
	const result = getTemplateUtil(template.trim(), db)
	if (!result) {
		throw createError(`Invalid topic template: ${template}`, 400)
	}
	return result
}

function formatTopicWithOwner (topic, db, ownerUsernameMap = null) {
	const formatted = formatTopic(topic, db)
	if (formatted && formatted.owner_id) {
		const uname = resolveOwnerUsername(formatted.owner_id, db, ownerUsernameMap)
		if (uname) formatted.owner_username = uname
	}
	return formatted
}

function resolveActiveSet (db, engine = null) {
	const rootWatched = resolveActiveWatchlistTopicRefs(db, engine?.staticTopics || null)
	const resolver = engine?.dagResolver || new DAGResolver()
	return resolver.getActiveTopicSet(rootWatched, db)
}

function formatTopicState (st, isComposite = false, historical = null, active = false) {
	if (!st) return null
	const score = Number(st.score || 0)
	const out = {
		active: Boolean(active),
		score
	}
	if (historical && historical.score !== undefined && historical.score !== null) {
		const oldScore = Number(Number(historical.score).toFixed(4))
		out.old_score = oldScore
		out.score_delta = Math.round((score - oldScore) * 10000) / 10000
	}
	out.confidence = Number(st.confidence || 0)
	if (isComposite || st.gross_score !== undefined) {
		out.gross_score = Number(st.gross_score || 0)
		out.conflict = Number(st.conflict || 0)
		out.dispersion = Number(st.dispersion || 0)
	}
	out.thesis = st.thesis || ""
	out.top_drivers = Array.isArray(st.top_drivers) ? st.top_drivers : []
	if (isComposite) {
		out.factor_attribution = formatFactorAttribution(st.factor_attribution) || {}
	}
	out.last_article_id = st.last_article_id || null
	out.synthesized_at = st.synthesized_at ?? null
	out.updated_at = st.updated_at ?? null
	return out
}

function resolveTopicRuntimeState (topic, db, stateMap = null) {
	if (!topic) return null
	const effective = resolveEffectiveTopic(topic, db) || topic
	if (!isScoredTopic(effective, db)) return null
	const parsed = parseTopicId(topic)
	const qId = toQualifiedTopicId(parsed)
	let st = stateMap ? stateMap.get(qId) : (db.topicState ? db.topicState.get(parsed.id, parsed.owner_id) : null)
	if (st) return st
	if (isCompositeTopic(effective)) {
		let map = stateMap
		if (!map) {
			const allStates = db.topicState ? db.topicState.list() : []
			map = new Map()
			for (const item of allStates) {
				map.set(toQualifiedTopicId({ id: item.topic_id, owner_id: item.owner_id }), item)
			}
		}
		const constituentMap = buildConstituentStateMap(effective, map, db)
		const rollup = calculateTier1Rollup(effective, constituentMap)
		if (rollup && rollup.coverage_ratio > 0) {
			return {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: rollup.score,
				confidence: rollup.confidence,
				gross_score: rollup.gross_score,
				conflict: rollup.conflict,
				dispersion: rollup.dispersion,
				thesis: "",
				top_drivers: [],
				factor_attribution: rollup.factor_attribution,
				last_article_id: null,
				synthesized_at: null,
				updated_at: topic.updated_at || Date.now()
			}
		}
	}
	const coldCompositeRegime = isCompositeTopic(effective) ? { gross_score: 0.0, conflict: 0.0, dispersion: 0.0 } : {}
	return {
		topic_id: parsed.id,
		owner_id: parsed.owner_id,
		score: 0.0,
		confidence: 0.0,
		...coldCompositeRegime,
		thesis: "",
		top_drivers: [],
		factor_attribution: {},
		last_article_id: null,
		synthesized_at: null,
		updated_at: null
	}
}

function compareTopics (a, b, sortKey, orderKey) {
	if (sortKey === "score") {
		const va = Number(a.state?.score || 0)
		const vb = Number(b.state?.score || 0)
		const diff = orderKey === "abs" ? (Math.abs(vb) - Math.abs(va)) : (orderKey === "asc" ? (va - vb) : (vb - va))
		if (diff !== 0) return diff
	} else if (sortKey === "delta") {
		const va = Number(a.state?.score_delta || 0)
		const vb = Number(b.state?.score_delta || 0)
		const diff = orderKey === "abs" ? (Math.abs(vb) - Math.abs(va)) : (orderKey === "asc" ? (va - vb) : (vb - va))
		if (diff !== 0) return diff
	} else if (sortKey === "confidence") {
		const va = Number(a.state?.confidence || 0)
		const vb = Number(b.state?.confidence || 0)
		const diff = orderKey === "asc" ? (va - vb) : (vb - va)
		if (diff !== 0) return diff
	} else if (sortKey === "updated_at") {
		const va = Number(a.state?.updated_at ?? a.updated_at ?? 0)
		const vb = Number(b.state?.updated_at ?? b.updated_at ?? 0)
		const diff = orderKey === "asc" ? (va - vb) : (vb - va)
		if (diff !== 0) return diff
	}
	const ownerCmp = String(a.owner_id || "").localeCompare(String(b.owner_id || ""))
	if (ownerCmp !== 0) return sortKey === "id" && orderKey === "desc" ? -ownerCmp : ownerCmp
	const idCmp = String(a.id || "").localeCompare(String(b.id || ""))
	return sortKey === "id" && orderKey === "desc" ? -idCmp : idCmp
}

function list ({ db, engine, actor, is_template, extends: extendsFilter, include, since, min_delta, min_confidence, sort, order, limit, offset, all, owner_id } = {}) {
	const { isAdmin, isAll, targetOwner, actorId } = resolveListScope({ actor, db, all, owner_id })
	const includeState = parseIncludeOption(include, ["state"]).has("state")
	const parsedIsTemplate = parseBooleanOption(is_template, undefined, "is_template")
	const sinceMs = parseTimeOption(since, "since")
	const minDeltaVal = parseNumberOption(min_delta, null, "min_delta")
	const minConfidenceVal = parseNumberOption(min_confidence, null, "min_confidence")
	const chosenSort = (sort !== undefined && sort !== null && String(sort).trim() !== "") ? String(sort).trim().toLowerCase() : "id"
	if (!ALLOWED_SORTS.has(chosenSort)) {
		throw createError(`sort must be one of: ${Array.from(ALLOWED_SORTS).join(", ")}.`, 400)
	}
	const chosenOrder = (order !== undefined && order !== null && String(order).trim() !== "") ? String(order).trim().toLowerCase() : DEFAULT_ORDERS[chosenSort]
	if (!ALLOWED_ORDERS.has(chosenOrder)) {
		throw createError(`order must be one of: ${Array.from(ALLOWED_ORDERS).join(", ")}.`, 400)
	}
	if (chosenOrder === "abs" && chosenSort !== "score" && chosenSort !== "delta") {
		throw createError("order=abs is only supported with sort=score or sort=delta on /api/topics.", 400)
	}
	if (sinceMs !== null && !includeState) {
		throw createError("since requires include=state on /api/topics.", 400)
	}
	if (minConfidenceVal !== null && !includeState) {
		throw createError("min_confidence requires include=state on /api/topics.", 400)
	}
	if (minDeltaVal !== null && (!includeState || sinceMs === null)) {
		throw createError("min_delta requires include=state and since on /api/topics.", 400)
	}
	if ((chosenSort === "score" || chosenSort === "confidence") && !includeState) {
		throw createError(`sort=${chosenSort} requires include=state on /api/topics.`, 400)
	}
	if (chosenSort === "delta" && (!includeState || sinceMs === null)) {
		throw createError("sort=delta requires include=state and since on /api/topics.", 400)
	}
	const rawLimit = parseIntOption(limit, 500, "limit")
	const parsedLimit = Math.min(500, Math.max(1, rawLimit))
	const parsedOffset = parseIntOption(offset, 0, "offset")
	if (parsedOffset < 0) {
		throw createError("offset must be a non-negative integer.", 400)
	}
	let extendsSet = null
	if (extendsFilter !== undefined && extendsFilter !== null) {
		if (typeof extendsFilter !== "string") {
			throw createError("extends must be a string template name.", 400)
		}
		const trimmedExt = extendsFilter.trim().toLowerCase()
		if (trimmedExt) {
			const parts = trimmedExt.split(",").map(function (s) { return s.trim() }).filter(Boolean)
			if (parts.length === 0) {
				throw createError("extends parameter must contain at least one template name.", 400)
			}
			extendsSet = new Set(parts)
		}
	}
	const listOpts = {}
	if (parsedIsTemplate !== undefined) {
		listOpts.is_template = parsedIsTemplate
	}
	let allTopics
	if (isAdmin && isAll) {
		allTopics = db.topics.list(listOpts)
	} else if (targetOwner) {
		allTopics = db.topics.list({ ...listOpts, owner_id: targetOwner })
	} else {
		allTopics = db.topics.list({ ...listOpts, owner_id: actorId })
	}
	const topicLookup = new Map()
	for (const t of allTopics) {
		topicLookup.set(toQualifiedTopicId(t), t)
	}
	const cachedDb = {
		...db,
		topics: {
			...db.topics,
			get: function (id, ownerId = DEFAULT_OWNER) {
				const parsed = parseTopicId(ownerId ? `${ownerId}/${id}` : String(id))
				const hit = topicLookup.get(toQualifiedTopicId(parsed))
				return hit || db.topics.get(id, ownerId)
			},
			getPublic: function (id) {
				if (!id) return null
				const trimmed = String(id).trim()
				const shared = topicLookup.get(trimmed)
				if (shared && shared.is_public) return shared
				return db.topics.getPublic(id)
			}
		}
	}
	const ownerUsernameMap = buildOwnerUsernameMap(db)
	if (extendsSet) {
		allTopics = allTopics.filter(function (t) {
			const ext = t.extends ? String(t.extends).trim().toLowerCase() : ""
			return extendsSet.has(ext)
		})
	}
	let formattedList
	if (!includeState) {
		formattedList = allTopics.map(function (t) {
			return formatTopicWithOwner(t, cachedDb, ownerUsernameMap)
		})
	} else {
		const activeSet = resolveActiveSet(cachedDb, engine)
		const allStates = db.topicState ? db.topicState.list() : []
		const stateMap = new Map()
		for (const st of allStates) {
			stateMap.set(toQualifiedTopicId({ id: st.topic_id, owner_id: st.owner_id }), st)
		}
		const histMap = (sinceMs !== null && db.topicState?.getStatesAt) ? db.topicState.getStatesAt(sinceMs) : null
		formattedList = []
		for (const t of allTopics) {
			const effective = resolveEffectiveTopic(t, cachedDb) || t
			const qk = toQualifiedTopicId(t)
			const composite = isCompositeTopic(effective)
			const scored = isScoredTopic(effective, cachedDb)
			const rawState = scored ? resolveTopicRuntimeState(t, cachedDb, stateMap) : null
			const histEntry = (scored && histMap) ? (histMap.get(qk) || { score: 0.0, confidence: 0.0 }) : null
			const stateObj = rawState ? formatTopicState({
				...rawState,
				updated_at: rawState.updated_at ?? t.updated_at ?? null
			}, composite, histEntry, activeSet.has(qk)) : undefined
			if (minConfidenceVal !== null && (!stateObj || stateObj.confidence < minConfidenceVal)) continue
			if (minDeltaVal !== null && (!stateObj || Math.abs(stateObj.score_delta) < Math.abs(minDeltaVal))) continue
			const formatted = formatTopicWithOwner({
				...t,
				updated_at: (stateObj && stateObj.updated_at) ? stateObj.updated_at : t.updated_at
			}, cachedDb, ownerUsernameMap)
			if (stateObj) formatted.state = stateObj
			formattedList.push(formatted)
		}
	}
	if (chosenSort !== "id" || chosenOrder !== "asc") {
		formattedList.sort(function (a, b) { return compareTopics(a, b, chosenSort, chosenOrder) })
	}
	return formattedList.slice(parsedOffset, parsedOffset + parsedLimit)
}

function attachFormattedState (rawState, effectiveTopic, parsed, formatted, db, sinceMs, isActive) {
	const histEntry = (rawState && sinceMs !== null && db.topicState?.getStateAt)
		? db.topicState.getStateAt(parsed.id, parsed.owner_id, sinceMs)
		: null
	const stateObj = rawState ? formatTopicState(rawState, isCompositeTopic(effectiveTopic), histEntry, isActive) : null
	return stateObj ? { ...formatted, state: stateObj } : formatted
}

async function synthesizeAndAttachState (foundTopic, effectiveTopic, parsed, formatted, engine, db, sinceMs, isActive) {
	const synthState = await engine.ensureTopicSynthesized(toQualifiedTopicId(parsed))
	return attachFormattedState(synthState || resolveTopicRuntimeState(foundTopic, db), effectiveTopic, parsed, formatted, db, sinceMs, isActive)
}

function get ({ db, engine, actor, topic, include, since } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token or sign in first.", 401)
	}
	if (!topic || typeof topic !== "string" || !topic.trim()) {
		throw createError("Topic reference is required.", 400)
	}
	const includeSet = parseIncludeOption(include, ["state"])
	const includeState = includeSet.has("state")
	const sinceMs = parseTimeOption(since, "since")
	if (sinceMs !== null && !includeState) {
		throw createError("since requires include=state on /api/topics/:topic.", 400)
	}
	const { parsed, topic: foundTopic } = resolveAccessibleTopic(topic, actor, db, { requireExists: true })
	const formatted = formatTopicWithOwner(foundTopic, db)
	if (includeState) {
		const effectiveTopic = resolveEffectiveTopic(foundTopic, db) || foundTopic
		const scored = isScoredTopic(effectiveTopic, db)
		const isActive = scored ? resolveActiveSet(db, engine).has(toQualifiedTopicId(parsed)) : false
		if (scored && engine && typeof engine.ensureTopicSynthesized === "function" && engine.engineConfig?.lazy_synthesis) {
			return synthesizeAndAttachState(foundTopic, effectiveTopic, parsed, formatted, engine, db, sinceMs, isActive)
		}
		return attachFormattedState(resolveTopicRuntimeState(foundTopic, db), effectiveTopic, parsed, formatted, db, sinceMs, isActive)
	}
	return formatted
}

async function create ({ db, engine, actor, data = {} } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	const rawId = (data.id || "").trim()
	if (!rawId) {
		throw createError("Topic ID is required.", 400)
	}
	let targetOwner = actor.id
	let topicId = rawId
	if (rawId.startsWith("~/") || rawId.startsWith("~")) {
		topicId = rawId.startsWith("~/") ? rawId.slice(2).trim() : rawId.slice(1).trim()
		targetOwner = actor.id
	} else if (rawId.includes("/")) {
		const resolved = resolveTopicRef(rawId, actor, db)
		topicId = resolved ? resolved.id : parseTopicId(rawId).id
		targetOwner = resolved ? resolved.owner_id : parseTopicId(rawId).owner_id
	} else if (data.owner_id !== undefined && data.owner_id !== null && String(data.owner_id).trim() !== "") {
		targetOwner = resolveTargetUserId(data.owner_id, db)
	} else if (data.owner_id === "") {
		targetOwner = ""
	}
	if (targetOwner !== actor.id && !hasCapability(actor, "admin")) {
		throw createError(`Forbidden: Cannot create topic under namespace '${targetOwner}'.`, 403)
	}
	const extendsRef = data.extends || null
	if (extendsRef && !getTemplateUtil(extendsRef, db)) {
		throw createError(`Invalid template reference: ${extendsRef}`, 400)
	}
	const sources = Array.isArray(data.sources) ? data.sources : null
	let themes = null
	if (Array.isArray(data.themes)) {
		try {
			themes = validateAndQualifyThemes(data.themes, actor, db, { id: topicId, owner_id: targetOwner })
		} catch (err) {
			throw createError(`Failed to create topic: ${err.message}`, 400)
		}
	}
	const rawDependencies = (typeof data.dependencies === "object" && data.dependencies !== null) ? data.dependencies : {}
	let dependencies = rawDependencies
	try {
		dependencies = validateAndQualifyDependencies(rawDependencies, actor, db, { id: topicId, owner_id: targetOwner })
	} catch (err) {
		throw createError(`Failed to create topic: ${err.message}`, 400)
	}
	const isPublic = data.is_public ? 1 : 0
	const meta = (data.meta && typeof data.meta === "object") ? data.meta : {}
	const topicDef = {
		id: topicId,
		owner_id: targetOwner,
		name: data.name || topicId,
		description: data.description || "",
		extends: extendsRef,
		is_template: data.is_template ? 1 : 0,
		is_public: isPublic,
		meta: meta,
		sources: sources,
		themes: themes,
		match: data.match,
		score: data.score,
		score_formula: data.score_formula,
		extract: data.extract,
		synthesize: data.synthesize,
		dependencies: dependencies,
		updated_at: Date.now()
	}
	try {
		validateTopicDefinition(topicDef, db)
	} catch (err) {
		throw createError(`Failed to create topic: ${err.message}`, 400)
	}
	const resultTopic = db.topics.upsert(topicDef)
	if (engine && typeof engine.invalidateSubscriptions === "function") {
		engine.invalidateSubscriptions()
	}
	return formatTopicWithOwner(resultTopic, db)
}

async function update ({ db, engine, actor, topic, data = {} } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	const targetRef = topic || data.topic
	if (!targetRef || typeof targetRef !== "string" || !targetRef.trim()) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(targetRef.trim(), actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${targetRef}`, 400)
	}
	if (parsed.owner_id !== actor.id && !hasCapability(actor, "admin")) {
		throw createError(`Forbidden: Access to topic denied: ${targetRef}`, 403)
	}
	const existing = db.topics.get(parsed.id, parsed.owner_id)
	if (!existing) {
		throw createError(`Topic not found: ${targetRef}`, 404)
	}
	const extendsRef = data.extends !== undefined ? data.extends : existing.extends
	if (extendsRef && !getTemplateUtil(extendsRef, db)) {
		throw createError(`Invalid template reference: ${extendsRef}`, 400)
	}
	const meta = data.meta !== undefined ? (typeof data.meta === "object" ? data.meta : {}) : (existing.meta || {})
	const rawDependencies = data.dependencies !== undefined ? data.dependencies : existing.dependencies
	let dependencies = (typeof rawDependencies === "object" && rawDependencies !== null) ? rawDependencies : {}
	if (data.dependencies !== undefined && typeof data.dependencies === "object" && data.dependencies !== null) {
		try {
			dependencies = validateAndQualifyDependencies(data.dependencies, actor, db, { id: parsed.id, owner_id: parsed.owner_id })
		} catch (err) {
			throw createError(`Failed to update topic: ${err.message}`, 400)
		}
	}
	let themes = existing.themes
	if (data.themes !== undefined) {
		if (Array.isArray(data.themes)) {
			try {
				themes = validateAndQualifyThemes(data.themes, actor, db, { id: parsed.id, owner_id: parsed.owner_id })
			} catch (err) {
				throw createError(`Failed to update topic: ${err.message}`, 400)
			}
		} else {
			themes = null
		}
	}
	const topicDef = {
		id: parsed.id,
		owner_id: parsed.owner_id,
		name: data.name !== undefined ? data.name : existing.name,
		description: data.description !== undefined ? data.description : existing.description,
		extends: extendsRef,
		is_template: data.is_template !== undefined ? (data.is_template ? 1 : 0) : (existing.is_template ? 1 : 0),
		is_public: data.is_public !== undefined ? (data.is_public ? 1 : 0) : (existing.is_public ? 1 : 0),
		meta: meta,
		sources: data.sources !== undefined ? (Array.isArray(data.sources) ? data.sources : null) : existing.sources,
		themes: themes,
		match: data.match !== undefined ? data.match : existing.match,
		score: data.score !== undefined ? data.score : existing.score,
		score_formula: data.score_formula !== undefined ? data.score_formula : existing.score_formula,
		extract: data.extract !== undefined ? data.extract : existing.extract,
		synthesize: data.synthesize !== undefined ? data.synthesize : existing.synthesize,
		dependencies: dependencies,
		updated_at: Date.now()
	}
	try {
		validateTopicDefinition(topicDef, db)
	} catch (err) {
		throw createError(`Failed to update topic: ${err.message}`, 400)
	}
	const resultTopic = db.topics.upsert(topicDef)
	if (engine && typeof engine.invalidateSubscriptions === "function") {
		engine.invalidateSubscriptions()
	}
	return formatTopicWithOwner(resultTopic, db)
}

async function remove ({ db, engine, actor, topic, force } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!topic || typeof topic !== "string" || !topic.trim()) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(topic.trim(), actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${topic}`, 400)
	}
	if (parsed.owner_id !== actor.id && !hasCapability(actor, "admin")) {
		throw createError(`Forbidden: Access to delete topic denied: ${topic}`, 403)
	}
	const existing = db.topics.get(parsed.id, parsed.owner_id)
	if (!existing) {
		throw createError(`Topic not found: ${topic}`, 404)
	}
	db.topics.delete(parsed.id, parsed.owner_id, { force: parseBooleanOption(force, false, "force") })
	if (engine && typeof engine.invalidateSubscriptions === "function") {
		engine.invalidateSubscriptions()
	}
	return { ok: true, deleted: toQualifiedTopicId(parsed) }
}

async function backfill ({ db, engine, actor, topic, duration = "3d", fetch_feeds, max_articles, notify = false } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!topic || typeof topic !== "string" || !topic.trim()) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(topic.trim(), actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${topic}`, 400)
	}
	const existing = db.topics.get(parsed.id, parsed.owner_id)
	if (!existing) {
		throw createError(`Topic not found: ${topic}`, 404)
	}
	const isOwner = parsed.owner_id === actor.id
	const isAdmin = hasCapability(actor, "admin")
	if (parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === "") {
		if (!isAdmin) {
			throw createError("Forbidden: Only admins can backfill shared/public topics.", 403)
		}
	} else if (!isOwner && !isAdmin) {
		throw createError(`Forbidden: Access to private topic denied: ${topic}`, 403)
	}
	const resolvedFetchFeeds = parseBooleanOption(fetch_feeds, true, "fetch_feeds")
	const rawMaxArticles = parseIntOption(max_articles, 100, "max_articles")
	const resolvedMaxArticles = Math.min(100, Math.max(1, rawMaxArticles))
	const shouldNotify = parseBooleanOption(notify, false, "notify")
	if (engine && typeof engine.backfillTopic === "function") {
		const qk = toQualifiedTopicId(parsed)
		const bfRes = await engine.backfillTopic(qk, {
			duration: duration,
			fetchFeeds: resolvedFetchFeeds,
			maxArticles: resolvedMaxArticles,
			notify: shouldNotify
		})
		if (bfRes && bfRes.state) {
			const effectiveTopic = resolveEffectiveTopic(existing, db) || existing
			if (isScoredTopic(effectiveTopic, db)) {
				bfRes.state = formatTopicState(bfRes.state, isCompositeTopic(effectiveTopic), null, resolveActiveSet(db, engine).has(qk))
			} else {
				bfRes.state = null
			}
		}
		return bfRes
	}
	throw createError("Engine backfill is unavailable in standalone mode.", 503)
}

