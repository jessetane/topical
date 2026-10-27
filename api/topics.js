import { createError, hasCapability, isPaid } from "./errors.js"
import { parseTopicId, toQualifiedTopicId, formatTopic, validateTopicDefinition, isScoredTopic, DEFAULT_OWNER, listTemplates as listTemplatesUtil, getTemplate as getTemplateUtil } from "../topic.js"
import { resolveTopicRef, validateAndQualifyDependencies } from "../resolver.js"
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

function list ({ db, actor, all, all_users, allUsers, owner, owner_id, ownerId, user, user_id, userId } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token or sign in first.", 401)
	}
	const isAdmin = hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true" || all_users === true || all_users === "true" || allUsers === true || allUsers === "true")
	const targetOwner = (owner || owner_id || ownerId || user || user_id || userId) || undefined
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing objects for all users is restricted to admin users.", 403)
	}
	if (targetOwner && targetOwner !== actor.id && !isAdmin) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	let allTopics
	if (isAdmin && isAll) {
		allTopics = db.topics.list()
	} else if (isAdmin && targetOwner) {
		allTopics = db.topics.list({ owner_id: targetOwner })
	} else {
		allTopics = db.topics.list({ owner_id: actor.id })
	}
	const allStates = db.topicState ? db.topicState.list() : []
	const stateMap = new Map()
	for (const st of allStates) {
		stateMap.set(toQualifiedTopicId({ id: st.topic_id, owner_id: st.owner_id }), st)
	}
	const ownerUsernameMap = new Map()
	if (db.users && typeof db.users.list === "function") {
		for (const u of db.users.list()) {
			if (u && u.id && u.username) {
				ownerUsernameMap.set(u.id, u.username)
			}
		}
	}
	const results = allTopics.map(function (t) {
		const st = stateMap.get(toQualifiedTopicId(t))
		let score = st ? st.score : 0.0
		let conf = st ? st.confidence : 0.0
		if (!st && isCompositeTopic(t)) {
			const rollup = calculateTier1Rollup(t, stateMap)
			if (rollup && rollup.coverage_ratio > 0) {
				score = rollup.score
				conf = rollup.confidence
			}
		}
		return {
			...t,
			score: score,
			confidence: conf,
			updated_at: st ? st.updated_at : t.updated_at
		}
	})
	return results.map(function (t) {
		const formatted = formatTopic(t)
		if (formatted && formatted.owner_id) {
			const uname = ownerUsernameMap.get(formatted.owner_id) || (db.users && typeof db.users.get === "function" ? db.users.get(formatted.owner_id)?.username : null)
			if (uname) formatted.owner_username = uname
		}
		return formatted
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
	const isAllowed = Boolean(foundTopic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === actor.id || hasCapability(actor, "admin")
	if (!isAllowed) {
		throw createError(`Forbidden: Access to private topic denied: ${targetRef}`, 403)
	}
	if (include === "state") {
		const state = db.topicState ? db.topicState.get(parsed.id, parsed.owner_id) : null
		const finalState = (state && !isScoredTopic(foundTopic)) ? null : state
		const formatted = formatTopic(foundTopic)
		if (formatted && formatted.owner_id && db.users && typeof db.users.get === "function") {
			const ownerUser = db.users.get(formatted.owner_id)
			if (ownerUser && ownerUser.username) formatted.owner_username = ownerUser.username
		}
		return { topic: formatted, ...(finalState ? { state: finalState } : {}) }
	}
	const formatted = formatTopic(foundTopic)
	if (formatted && formatted.owner_id && db.users && typeof db.users.get === "function") {
		const ownerUser = db.users.get(formatted.owner_id)
		if (ownerUser && ownerUser.username) formatted.owner_username = ownerUser.username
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
	if (foundTopic && !isScoredTopic(foundTopic)) {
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
		if (foundTopic && isCompositeTopic(foundTopic)) {
			const allStates = db.topicState ? db.topicState.list() : []
			const stateMap = new Map()
			for (const st of allStates) {
				stateMap.set(toQualifiedTopicId({ id: st.topic_id, owner_id: st.owner_id }), st)
			}
			const rollup = calculateTier1Rollup(foundTopic, stateMap)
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
					updated_at: foundTopic?.updated_at || Date.now()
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
			thesis: "",
			top_drivers: [],
			factor_attribution: null,
			last_article_id: null,
			updated_at: foundTopic?.updated_at || Date.now()
		}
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
		const rawOwner = String(data.owner_id).trim()
		const ownerUser = db.users ? (db.users.getByUsername(rawOwner) || db.users.get(rawOwner)) : null
		targetOwner = ownerUser ? ownerUser.id : rawOwner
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
	const rawDependencies = (typeof data.dependencies === "object" && data.dependencies !== null) ? data.dependencies : {}
	let dependencies = rawDependencies
	try {
		dependencies = validateAndQualifyDependencies(rawDependencies, actor, db, { id: topicId, owner_id: targetOwner })
	} catch (err) {
		throw createError(`Failed to create topic: ${err.message}`, 400)
	}
	const config = (typeof data.config === "object" && data.config !== null) ? data.config : {}
	const isPublic = data.is_public ? 1 : 0
	let routing = data.routing !== undefined ? data.routing : null
	let analysis = data.analysis !== undefined ? data.analysis : null
	let synthesis = data.synthesis !== undefined ? data.synthesis : null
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
		routing: routing,
		analysis: analysis,
		synthesis: synthesis,
		match: data.match,
		score_delta: data.score_delta,
		score_formula: data.score_formula,
		extract: data.extract,
		decay: data.decay,
		max_words: data.max_words,
		dependencies: dependencies,
		config: config,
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
	const createdFormatted = formatTopic(resultTopic)
	if (createdFormatted && createdFormatted.owner_id && db.users && typeof db.users.get === "function") {
		const ownerUser = db.users.get(createdFormatted.owner_id)
		if (ownerUser && ownerUser.username) createdFormatted.owner_username = ownerUser.username
	}
	return createdFormatted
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
		routing: data.routing !== undefined ? data.routing : existing.routing,
		analysis: data.analysis !== undefined ? data.analysis : existing.analysis,
		synthesis: data.synthesis !== undefined ? data.synthesis : existing.synthesis,
		match: data.match,
		score_delta: data.score_delta,
		score_formula: data.score_formula,
		extract: data.extract,
		decay: data.decay,
		max_words: data.max_words,
		dependencies: dependencies,
		config: data.config !== undefined ? data.config : existing.config,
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
	const createdFormatted = formatTopic(resultTopic)
	if (createdFormatted && createdFormatted.owner_id && db.users && typeof db.users.get === "function") {
		const ownerUser = db.users.get(createdFormatted.owner_id)
		if (ownerUser && ownerUser.username) createdFormatted.owner_username = ownerUser.username
	}
	return createdFormatted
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

