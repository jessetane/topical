import { createError, hasCapability, isPaid } from "./errors.js"
import { parseTopicId, toQualifiedTopicId, formatTopic, validateTopicDefinition, isScoredTopic, DEFAULT_OWNER, listTemplates as listTemplatesUtil, getTemplate as getTemplateUtil } from "../topic.js"
import { resolveTopicRef, resolveEffectiveTopic, validateAndQualifyDependencies, validateAndQualifyThemes, resolveTargetUserId, buildOwnerUsernameMap, resolveOwnerUsername } from "../resolver.js"
import { isCompositeTopic, calculateTier1Rollup } from "../composite.js"

export {
	list,
	get,
	getState,
	create,
	update,
	deleteTopic,
	backfill,
	listTemplates,
	getTemplate
}

function listTemplates ({ db, template, type } = {}) {
	const target = template || type
	if (target && typeof target === "string" && target.trim()) {
		const result = getTemplateUtil(target.trim(), db)
		if (!result) {
			throw createError(`Invalid topic template: ${target}`, 400)
		}
		return result
	}
	return listTemplatesUtil(db)
}

function getTemplate ({ db, template, type } = {}) {
	return listTemplates({ db, template, type })
}

function formatTopicWithOwner (topic, db, ownerUsernameMap = null) {
	const formatted = formatTopic(topic, db)
	if (formatted && formatted.owner_id) {
		const uname = resolveOwnerUsername(formatted.owner_id, db, ownerUsernameMap)
		if (uname) formatted.owner_username = uname
	}
	return formatted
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
		const rollup = calculateTier1Rollup(effective, map)
		if (rollup && rollup.coverage_ratio > 0) {
			return {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: rollup.score,
				confidence: rollup.confidence,
				score_at_last_synthesis: null,
				score_at_last_shift: null,
				thesis: "",
				top_drivers: [],
				factor_attribution: rollup.factor_attribution,
				last_article_id: null,
				updated_at: topic.updated_at || Date.now()
			}
		}
	}
	return {
		topic_id: parsed.id,
		owner_id: parsed.owner_id,
		score: 0.0,
		confidence: 0.0,
		score_at_last_synthesis: null,
		score_at_last_shift: null,
		thesis: "Awaiting sufficient signal data to synthesize thesis.",
		top_drivers: [],
		factor_attribution: {},
		last_article_id: null,
		updated_at: null
	}
}

function list ({ db, actor, is_template, isTemplate, all, all_users, allUsers, owner, owner_id, ownerId, user, user_id, userId } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token or sign in first.", 401)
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
	const rawIsTemplate = is_template !== undefined ? is_template : isTemplate
	const parsedIsTemplate = rawIsTemplate === "true" || rawIsTemplate === true ? true : (rawIsTemplate === "false" || rawIsTemplate === false ? false : undefined)
	const listOpts = {}
	if (parsedIsTemplate !== undefined) {
		listOpts.is_template = parsedIsTemplate
	}
	let allTopics
	if (isAdmin && isAll) {
		allTopics = db.topics.list(listOpts)
	} else if (isAdmin && targetOwner) {
		allTopics = db.topics.list({ ...listOpts, owner_id: targetOwner })
	} else {
		allTopics = db.topics.list({ ...listOpts, owner_id: actor.id })
	}
	const allStates = db.topicState ? db.topicState.list() : []
	const stateMap = new Map()
	for (const st of allStates) {
		stateMap.set(toQualifiedTopicId({ id: st.topic_id, owner_id: st.owner_id }), st)
	}
	const ownerUsernameMap = buildOwnerUsernameMap(db)
	const results = allTopics.map(function (t) {
		const effective = resolveEffectiveTopic(t, db) || t
		const st = stateMap.get(toQualifiedTopicId(t))
		let score = st ? st.score : 0.0
		let conf = st ? st.confidence : 0.0
		if (!st && isCompositeTopic(effective)) {
			const rollup = calculateTier1Rollup(effective, stateMap)
			if (rollup && rollup.coverage_ratio > 0) {
				score = rollup.score
				conf = rollup.confidence
			}
		}
		const stateObj = isScoredTopic(effective, db) ? {
			...(st || {}),
			score: score,
			confidence: conf,
			updated_at: st ? st.updated_at : t.updated_at
		} : undefined
		return {
			...t,
			state: stateObj,
			updated_at: st ? st.updated_at : t.updated_at
		}
	})
	return results.map(function (t) {
		return formatTopicWithOwner(t, db, ownerUsernameMap)
	})
}

function get ({ db, actor, topic, topicRef, include } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token or sign in first.", 401)
	}
	const targetRef = topic || topicRef
	if (!targetRef || typeof targetRef !== "string" || !targetRef.trim()) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(targetRef.trim(), actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${targetRef}`, 400)
	}
	const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
	if (!foundTopic) {
		throw createError(`Topic not found: ${targetRef}`, 404)
	}
	const isAllowed = Boolean(foundTopic && foundTopic.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || hasCapability(actor, "admin")
	if (!isAllowed) {
		throw createError(`Forbidden: Access to private topic denied: ${targetRef}`, 403)
	}
	const formatted = formatTopicWithOwner(foundTopic, db)
	if (include === "state") {
		const finalState = resolveTopicRuntimeState(foundTopic, db)
		return { ...formatted, ...(finalState ? { state: finalState } : {}) }
	}
	return formatted
}

function getState ({ db, engine, actor, topic, topicRef } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token or sign in first.", 401)
	}
	const targetRef = topic || topicRef
	if (!targetRef || typeof targetRef !== "string" || !targetRef.trim()) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(targetRef.trim(), actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${targetRef}`, 400)
	}
	const foundTopic = db.topics.get(parsed.id, parsed.owner_id)
	const state = db.topicState ? db.topicState.get(parsed.id, parsed.owner_id) : null
	if (!foundTopic && !state) {
		throw createError(`Topic not found: ${targetRef}`, 404)
	}
	const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || hasCapability(actor, "admin")
	if (!isAllowed) {
		throw createError(`Forbidden: Access to private topic denied: ${targetRef}`, 403)
	}
	const effectiveTopic = foundTopic ? (resolveEffectiveTopic(foundTopic, db) || foundTopic) : null
	if (effectiveTopic && !isScoredTopic(effectiveTopic, db)) {
		return {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: 0.0,
			confidence: 0.0,
			score_at_last_synthesis: null,
			score_at_last_shift: null,
			thesis: "",
			top_drivers: [],
			factor_attribution: null,
			last_article_id: null,
			updated_at: foundTopic.updated_at || Date.now()
		}
	}
	if (engine && typeof engine.ensureTopicSynthesized === "function" && engine.engineConfig?.lazy_synthesis) {
		return engine.ensureTopicSynthesized(toQualifiedTopicId(parsed))
	}
	if (!state) {
		return resolveTopicRuntimeState(foundTopic || { id: parsed.id, owner_id: parsed.owner_id }, db)
	}
	return state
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
	let extendsRef = data.extends || (data.type && data.type !== "CUSTOM" ? data.type : null)
	if (extendsRef && (extendsRef === "CUSTOM" || extendsRef === "custom")) {
		extendsRef = null
	}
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
	let resultTopic
	if (engine && typeof engine.registerTopic === "function") {
		const reg = await engine.registerTopic(topicDef)
		resultTopic = reg.topic
	} else {
		resultTopic = db.topics.upsert(topicDef)
	}
	if (engine && engine.dagResolver?.clearCache) {
		engine.dagResolver.clearCache()
	}
	return formatTopicWithOwner(resultTopic, db)
}

async function update ({ db, engine, actor, topic, topicRef, data = {} } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	const targetRef = topic || topicRef || data.topic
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
	let extendsRef = data.extends !== undefined ? data.extends : (data.type && data.type !== "CUSTOM" ? data.type : existing.extends)
	if (extendsRef && (extendsRef === "CUSTOM" || extendsRef === "custom")) {
		extendsRef = null
	}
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
	let resultTopic
	if (engine && typeof engine.registerTopic === "function") {
		const reg = await engine.registerTopic(topicDef)
		resultTopic = reg.topic
	} else {
		resultTopic = db.topics.upsert(topicDef)
	}
	if (engine && engine.dagResolver?.clearCache) {
		engine.dagResolver.clearCache()
	}
	return formatTopicWithOwner(resultTopic, db)
}

async function deleteTopic ({ db, engine, actor, topic, topicRef, force } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	const targetRef = topic || topicRef
	if (!targetRef || typeof targetRef !== "string" || !targetRef.trim()) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(targetRef.trim(), actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${targetRef}`, 400)
	}
	if (parsed.owner_id !== actor.id && !hasCapability(actor, "admin")) {
		throw createError(`Forbidden: Access to delete topic denied: ${targetRef}`, 403)
	}
	const existing = db.topics.get(parsed.id, parsed.owner_id)
	if (!existing) {
		throw createError(`Topic not found: ${targetRef}`, 404)
	}
	if (engine && typeof engine.deleteTopic === "function") {
		await engine.deleteTopic(toQualifiedTopicId(parsed), { force: !!force })
	} else {
		db.topics.deleteTopic(parsed.id, parsed.owner_id, { force: !!force })
	}
	if (engine && engine.dagResolver?.clearCache) {
		engine.dagResolver.clearCache()
	}
	return { ok: true, deleted: toQualifiedTopicId(parsed) }
}

async function backfill ({ db, engine, actor, topic, topicRef, duration = "3d", fetch_feeds, fetchFeeds, max_articles, maxArticles } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	const targetRef = topic || topicRef
	if (!targetRef || typeof targetRef !== "string" || !targetRef.trim()) {
		throw createError("Topic reference is required.", 400)
	}
	const parsed = resolveTopicRef(targetRef.trim(), actor, db)
	if (!parsed || !parsed.id) {
		throw createError(`Invalid topic reference: ${targetRef}`, 400)
	}
	const existing = db.topics.get(parsed.id, parsed.owner_id)
	if (!existing) {
		throw createError(`Topic not found: ${targetRef}`, 404)
	}
	const isOwner = parsed.owner_id === actor.id
	const isAdmin = hasCapability(actor, "admin")
	if (parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === "") {
		if (!isAdmin) {
			throw createError("Forbidden: Only admins can backfill shared/public topics.", 403)
		}
	} else if (!isOwner && !isAdmin) {
		throw createError(`Forbidden: Access to private topic denied: ${targetRef}`, 403)
	}
	const resolvedFetchFeeds = fetch_feeds !== undefined ? Boolean(fetch_feeds) : (fetchFeeds !== undefined ? Boolean(fetchFeeds) : true)
	const resolvedMaxArticles = Math.min(100, Math.max(1, parseInt(max_articles || maxArticles || "100", 10)))
	if (engine && typeof engine.backfillTopic === "function") {
		return await engine.backfillTopic(toQualifiedTopicId(parsed), {
			duration: duration,
			fetchFeeds: resolvedFetchFeeds,
			maxArticles: resolvedMaxArticles
		})
	}
	throw createError("Engine backfill is unavailable in standalone mode.", 503)
}

