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
	getTemplate,
	toolDefinitions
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
	return results.map(function (t) { return formatTopic(t) })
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
		return { topic: formatTopic(foundTopic), ...(finalState ? { state: finalState } : {}) }
	}
	return formatTopic(foundTopic)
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
		const parsed = parseTopicId(rawId)
		topicId = parsed.id
		targetOwner = parsed.owner_id
	} else if (data.owner_id !== undefined) {
		targetOwner = data.owner_id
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
	return formatTopic(resultTopic)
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
	return formatTopic(resultTopic)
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

const toolDefinitions = [
	{
		name: "list_topics",
		description: "List tracked topics, current sentiment scores (-1.0 to +1.0), and confidence metrics.",
		inputSchema: {
			type: "object",
			properties: {
				all: {
					type: "boolean",
					description: "Admin only: List topics across all users in the system (default: false)."
				},
				owner_id: {
					type: "string",
					description: "Admin only: Filter topics for a specific user ID or owner."
				}
			}
		},
		outputSchema: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "string" },
					owner_id: { type: "string" },
					name: { type: "string" },
					description: { type: "string" },
					is_template: { type: "boolean" },
					extends: { type: ["string", "null"] },
					is_public: { type: "boolean" },
					meta: { type: "object" },
					sources: { type: ["array", "null"], items: { type: "string" } },
					routing: { type: ["object", "null"] },
					analysis: { type: ["object", "null"] },
					synthesis: { type: ["object", "null"] },
					dependencies: { type: "object" },
					config: { type: "object" },
					score: { type: "number" },
					confidence: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id"]
			}
		}
	},
	{
		name: "list_templates",
		description: "List supported topic templates and blueprints (e.g. EQUITY, MACRO). Pass an optional 'template' name to inspect a specific archetype.",
		inputSchema: {
			type: "object",
			properties: {
				template: {
					type: "string",
					description: "Optional specific topic template to inspect."
				}
			},
			required: []
		},
		outputSchema: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "string" },
					name: { type: "string" },
					description: { type: "string" },
					is_template: { type: "boolean" },
					meta: { type: "object" },
					sources: { type: "array", items: { type: "string" } },
					routing: { type: "object" },
					analysis: { type: "object" },
					synthesis: { type: "object" }
				},
				required: ["id"]
			}
		}
	},
	{
		name: "create_topic",
		description: "Create a custom topic. Supports concise top-level fields ('id', 'name', 'description', 'extends', 'sources', 'match', 'score_delta', 'score_formula', 'decay', 'extract', 'max_words', 'synthesis', 'dependencies') as well as nested stage configs ('routing', 'analysis', 'synthesis').",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "Unique topic identifier / symbol (e.g. 'NYC_CONSTRUCTION', 'TECH_BASKET')."
				},
				name: {
					type: "string",
					description: "Human-readable display name shown in LLM prompts and UI."
				},
				description: {
					type: "string",
					description: "Summary of what this topic tracks."
				},
				extends: {
					type: "string",
					description: "Optional blueprint template to inherit from (e.g. 'EQUITY', 'MACRO'). When extending a template, supply any expected parameters in 'meta' (inspect via 'list_templates')."
				},
				is_template: {
					type: "boolean",
					description: "Whether this topic acts as a blueprint template (default: false)."
				},
				sources: {
					type: "array",
					items: { type: "string" },
					description: "Array of news/data sources. Required for non-template leaf topics (unless inherited via 'extends'). Can include raw HTTP/HTTPS RSS/Atom feed URLs or registered source IDs ('sec', 'finnhub_general', 'finnhub_company', 'stocktwits')."
				},
				match: {
					type: "string",
					description: "Top-level relevancy matching criteria describing articles that match this topic."
				},
				score_delta: {
					type: "string",
					description: "Top-level qualitative scoring rubric explaining how to calculate numeric score delta (-1.0 to +1.0). Omit for unscored entity-extraction topics."
				},
				score_formula: {
					type: "string",
					description: "Optional deterministic math formula using extracted variables (e.g. '(funding_amount > 10000000 ? 0.3 : 0.1)')."
				},
				decay: {
					type: ["string", "number"],
					description: "Optional score half-life decay duration (e.g. '14d', '24h') or milliseconds."
				},
				extract: {
					type: "object",
					description: "Optional structured schema describing key/value entity fields to extract from matching articles (e.g. { 'project_name': 'string', 'address': 'string' })."
				},
				max_words: {
					type: "number",
					description: "Optional maximum word limit for article content evaluated by the model."
				},
				routing: {
					type: "object",
					description: "Stage 1 semantic triage configuration.",
					properties: {
						match: {
							type: "string",
							description: "Relevancy matching criteria describing articles that should pass Stage 1 (e.g. 'Articles directly reporting on NYC residential architecture and new building permits')."
						},
						threshold: {
							type: "number",
							description: "Minimum semantic similarity / confidence threshold between 0.0 and 1.0 (e.g. 0.40)."
						},
						max_words: {
							type: "number",
							description: "Maximum word limit for article text during routing triage."
						}
					}
				},
				analysis: {
					type: "object",
					description: "Stage 2 stateful analysis, factor scoring, and structured entity extraction configuration.",
					properties: {
						match: {
							type: "string",
							description: "Relevancy criteria for Stage 2. If article does not match this criteria, analysis returns match: false."
						},
						score_delta: {
							type: "string",
							description: "Qualitative scoring rubric explaining how to calculate numeric score delta (-1.0 to +1.0). Do NOT write 'SIGNAL = YES/NO' here; write guidelines for evaluating price/sentiment pressure."
						},
						score_formula: {
							type: "string",
							description: "Optional deterministic math formula using extracted variables (e.g. '(funding_amount > 10000000 ? 0.3 : 0.1)')."
						},
						extract: {
							type: "object",
							description: "Structured schema describing key/value entity fields to extract from matching articles (e.g. { 'project_name': 'string', 'address': 'string' })."
						},
						max_words: {
							type: "number",
							description: "Maximum word limit for article content evaluated by LLM."
						}
					}
				},
				synthesis: {
					type: "object",
					description: "Stage 3 narrative synthesis configuration.",
					properties: {
						prompt: {
							type: "string",
							description: "Directives for synthesizing periodic narrative summaries and active catalysts."
						},
						drift_threshold: {
							type: "number",
							description: "Score deviation threshold before re-triggering narrative synthesis (e.g. 0.10)."
						},
						ttl_ms: {
							type: "number",
							description: "Maximum time in milliseconds before narrative thesis expires and re-synthesizes."
						}
					}
				},
				dependencies: {
					type: "object",
					description: "Constituent topic weights if topic is composite (e.g. {'NVDA': 0.6, 'AAPL': 0.4} or {'~/MY_SUBTOPIC': 0.5}). Unqualified names resolve to platform topics or your topics."
				},
				is_public: {
					type: "boolean",
					description: "Whether topic is visible to other users (default: false)."
				},
				meta: {
					type: "object",
					description: "Optional metadata object containing template parameters or custom attributes (e.g. { tickers: ['AAPL'] })."
				},
				config: {
					type: "object",
					description: "Optional advanced tuning settings."
				}
			},
			required: ["id"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				owner_id: { type: "string" },
				name: { type: "string" },
				description: { type: "string" },
				is_template: { type: "boolean" },
				extends: { type: ["string", "null"] },
				is_public: { type: "boolean" },
				meta: { type: "object" },
				sources: { type: ["array", "null"], items: { type: "string" } },
				routing: { type: ["object", "null"] },
				analysis: { type: ["object", "null"] },
				synthesis: { type: ["object", "null"] },
				dependencies: { type: "object" },
				config: { type: "object" },
				score: { type: "number" },
				confidence: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id"]
		}
	},
	{
		name: "update_topic",
		description: "Update an existing custom topic's configuration, pipeline stages, or templates.",
		inputSchema: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Topic identifier or symbol (e.g. 'NYC_CONSTRUCTION', '~/MY_TOPIC', or 'alice/NYC_CONSTRUCTION')."
				},
				name: {
					type: "string",
					description: "Optional updated human-readable display name."
				},
				description: {
					type: "string",
					description: "Optional updated summary."
				},
				extends: {
					type: "string",
					description: "Optional updated blueprint template to inherit from (e.g. 'EQUITY', 'MACRO')."
				},
				sources: {
					type: "array",
					items: { type: "string" },
					description: "Optional updated array of sources (raw feed URLs or registered source IDs like 'sec', 'finnhub_general', 'finnhub_company', 'stocktwits')."
				},
				match: {
					type: "string",
					description: "Optional updated top-level relevancy matching criteria."
				},
				score_delta: {
					type: "string",
					description: "Optional updated top-level sentiment scoring rubric guidelines."
				},
				score_formula: {
					type: "string",
					description: "Optional updated deterministic calculation formula."
				},
				decay: {
					type: ["string", "number"],
					description: "Optional updated score half-life decay duration (e.g. '14d', '24h')."
				},
				extract: {
					type: "object",
					description: "Optional updated entity extraction JSON schema."
				},
				max_words: {
					type: "number",
					description: "Optional updated max word boundary."
				},
				routing: {
					type: "object",
					description: "Optional updated Stage 1 routing config ({ match, threshold, max_words }).",
					properties: {
						match: { type: "string", description: "Relevance matching criteria." },
						threshold: { type: "number", description: "Minimum relevance threshold (0.0 - 1.0)." },
						max_words: { type: "number", description: "Max word boundary." }
					}
				},
				analysis: {
					type: "object",
					description: "Optional updated Stage 2 analysis config ({ match, score_delta, score_formula, extract, max_words }). Note: Use 'match' for relevancy criteria, 'score_delta' for qualitative scoring rubric (set to null or omit for pure entity extraction).",
					properties: {
						match: { type: "string", description: "Relevancy matching criteria." },
						score_delta: { type: "string", description: "Sentiment scoring rubric guidelines." },
						score_formula: { type: "string", description: "Deterministic calculation formula." },
						extract: { type: "object", description: "Entity extraction JSON schema." },
						max_words: { type: "number", description: "Max word boundary." }
					}
				},
				synthesis: {
					type: "object",
					description: "Optional updated Stage 3 synthesis config ({ prompt, drift_threshold, ttl_ms }).",
					properties: {
						prompt: { type: "string", description: "Synthesis prompt directives." },
						drift_threshold: { type: "number", description: "Drift trigger threshold." },
						ttl_ms: { type: "number", description: "Thesis expiration TTL in ms." }
					}
				},
				dependencies: {
					type: "object",
					description: "Optional updated constituent dependencies if composite (e.g. {'NVDA': 0.6} or {'~/MY_SUBTOPIC': 0.5})."
				},
				is_public: {
					type: "boolean",
					description: "Optional updated visibility setting."
				},
				meta: {
					type: "object",
					description: "Optional updated metadata object containing template parameters or custom attributes (e.g. { tickers: ['AAPL'] })."
				},
				config: {
					type: "object",
					description: "Optional updated extra config settings."
				}
			},
			required: ["topic"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				owner_id: { type: "string" },
				name: { type: "string" },
				description: { type: "string" },
				is_template: { type: "boolean" },
				extends: { type: ["string", "null"] },
				is_public: { type: "boolean" },
				meta: { type: "object" },
				sources: { type: ["array", "null"], items: { type: "string" } },
				routing: { type: ["object", "null"] },
				analysis: { type: ["object", "null"] },
				synthesis: { type: ["object", "null"] },
				dependencies: { type: "object" },
				config: { type: "object" },
				score: { type: "number" },
				confidence: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id"]
		}
	},
	{
		name: "delete_topic",
		description: "Delete a custom topic and its associated narrative thesis.",
		inputSchema: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Topic symbol or ID (e.g. 'NYC_CONSTRUCTION' or 'alice/NYC_CONSTRUCTION')."
				},
				force: {
					type: "boolean",
					description: "Force delete even if referenced in an active watchlist (default: false)."
				}
			},
			required: ["topic"]
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				deleted: { type: "string" }
			},
			required: ["ok", "deleted"]
		}
	},
	{
		name: "backfill_topic",
		description: "Explicitly backfill historical articles and evaluate thesis for a topic (topic owner or admin only).",
		inputSchema: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Topic symbol or ID (e.g. 'ACI' or 'alex/leads') to backfill."
				},
				duration: {
					type: "string",
					description: "Lookback duration (e.g. '24h', '3d', '5d'). Defaults to '3d', max '5d'."
				},
				fetch_feeds: {
					type: "boolean",
					description: "Whether to fetch historical articles from external RSS/SEC/Finnhub feeds (default: true)."
				},
				max_articles: {
					type: "integer",
					description: "Maximum recent articles to evaluate in chronological order (default: 100, max: 100)."
				}
			},
			required: ["topic"]
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				topic: { type: "string" },
				window: { type: "string" },
				total_fetched: { type: "integer" },
				total_inserted: { type: "integer" },
				total_routed: { type: "integer" },
				total_scored: { type: "integer" },
				thesis: { type: ["object", "null"] }
			},
			required: ["ok", "topic"]
		}
	},
	{
		name: "get_topic",
		description: "Get the definition and configuration of a tracked topic (e.g. blueprint template, routing criteria, scoring rubrics, entity extraction schemas, dependencies). Optionally include runtime state by setting include to 'state'.",
		inputSchema: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Topic symbol or ID (e.g. 'SPX', 'NVDA', '~/MY_TOPIC', 'alice/TECH_BASKET')."
				},
				include: {
					type: "string",
					description: "Optional fields to include. Set to 'state' to include runtime state alongside the definition."
				}
			},
			required: ["topic"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				owner_id: { type: "string" },
				name: { type: "string" },
				description: { type: "string" },
				is_template: { type: "boolean" },
				extends: { type: ["string", "null"] },
				is_public: { type: "boolean" },
				meta: { type: "object" },
				sources: { type: ["array", "null"], items: { type: "string" } },
				routing: { type: ["object", "null"] },
				analysis: { type: ["object", "null"] },
				synthesis: { type: ["object", "null"] },
				dependencies: { type: "object" },
				config: { type: "object" },
				score: { type: "number" },
				confidence: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id"]
		}
	},
	{
		name: "get_topic_state",
		description: "Get current topic runtime state including active sentiment score, confidence, narrative thesis summary, top catalysts, and factor attribution for a topic (e.g. SPX, NVDA, AAPL).",
		inputSchema: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Topic symbol or ID (e.g. 'SPX', 'NVDA', '~/MY_TOPIC')."
				}
			},
			required: ["topic"]
		},
		outputSchema: {
			type: "object",
			properties: {
				topic_id: { type: "string" },
				owner_id: { type: "string" },
				score: { type: "number" },
				confidence: { type: "number" },
				score_at_last_synthesis: { type: ["number", "null"] },
				score_at_last_shift: { type: ["number", "null"] },
				thesis: { type: "string" },
				top_drivers: { type: "array", items: { type: "string" } },
				factor_attribution: { type: ["object", "null"] },
				last_article_id: { type: ["string", "null"] },
				updated_at: { type: "number" }
			},
			required: ["topic_id", "score", "confidence"]
		}
	}
]
