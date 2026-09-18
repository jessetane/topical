import { createError, hasCapability, isPaid } from "./errors.js"
import { validateAndQualifyWatchlistTopics } from "../resolver.js"
import { toQualifiedTopicId, isScoredTopic } from "../topic.js"
import { handleWatchlistCreate, handleWatchlistUpdate } from "../notify.js"

export {
	list,
	get,
	create,
	update,
	deleteWatchlist,
	toolDefinitions
}

function list ({ db, actor, all, all_users, allUsers, user, user_id, userId, owner, owner_id, ownerId } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	const isAdmin = hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true" || all_users === true || all_users === "true" || allUsers === true || allUsers === "true")
	const targetUser = (user || user_id || userId || owner || owner_id || ownerId) || undefined
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing objects for all users is restricted to admin users.", 403)
	}
	if (targetUser && targetUser !== actor.id && !isAdmin) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	let lists
	if (isAdmin && isAll) {
		lists = db.watchlists.list ? db.watchlists.list() : db.watchlists.listForUser(actor.id)
	} else if (isAdmin && targetUser) {
		lists = db.watchlists.listForUser(targetUser)
	} else {
		lists = db.watchlists.listForUser(actor.id)
	}
	const allStates = db.topicState ? db.topicState.list() : []
	const stateMap = new Map()
	for (const st of allStates) {
		stateMap.set(toQualifiedTopicId({ id: st.topic_id, owner_id: st.owner_id }), st)
	}
	const allTopics = db.topics ? db.topics.list() : []
	const topicMap = new Map()
	for (const t of allTopics) {
		topicMap.set(toQualifiedTopicId(t), t)
		topicMap.set(t.id, t)
	}
	return lists.map(function (listObj) {
		const enrichedTopics = (listObj.topics || []).map(function (item) {
			const normalized = db.watchlists.normalizeTopicItem(item, listObj.triggers)
			if (!normalized) return item
			const top = topicMap.get(normalized.topic)
			if (top && !isScoredTopic(top)) {
				return normalized
			}
			const st = stateMap.get(normalized.topic)
			return {
				...normalized,
				score: st ? st.score : 0.0,
				confidence: st ? st.confidence : 0.0,
				thesis: st ? st.thesis : null
			}
		})
		return { ...listObj, topics: enrichedTopics }
	})
}

function get ({ db, actor, id } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	if (!id) {
		throw createError("Watchlist ID is required.", 400)
	}
	const item = db.watchlists.get(id)
	if (!item || (item.user_id !== actor.id && !hasCapability(actor, "admin"))) {
		throw createError("Watchlist not found.", 404)
	}
	return item
}

function create ({ db, engine, actor, data = {}, appName = "" } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	const topics = data.topics !== undefined ? validateAndQualifyWatchlistTopics(data.topics, actor, db) : []
	let created
	try {
		created = db.watchlists.create({
			user_id: actor.id,
			name: data.name,
			topics: topics,
			triggers: data.triggers,
			destinations: data.destinations,
			delivery: data.delivery,
			emails: data.emails,
			channels: data.channels,
			webhook_url: data.webhook_url,
			min_delta: data.min_delta,
			min_confidence: data.min_confidence,
			debounce_ms: data.debounce_ms,
			is_active: data.is_active !== undefined ? data.is_active : true
		})
	} catch (err) {
		throw createError(err.message, 400)
	}
	if (engine && typeof engine.reloadWatchlists === "function") {
		engine.reloadWatchlists().catch(function (err) {
			console.error("[Watchlist] Engine reloadWatchlists error:", err.message)
		})
	}
	handleWatchlistCreate(created, { db, appName }).catch(function (err) {
		console.error("[Watchlist] Welcome email error:", err.message)
	})
	return created
}

function update ({ db, engine, actor, id, data = {}, appName = "" } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!id) {
		throw createError("Watchlist ID is required.", 400)
	}
	const existing = db.watchlists.get(id)
	if (!existing || (existing.user_id !== actor.id && !hasCapability(actor, "admin"))) {
		throw createError("Watchlist not found.", 404)
	}
	const updateData = {}
	if (data.name !== undefined) updateData.name = data.name
	if (data.topics !== undefined) {
		updateData.topics = validateAndQualifyWatchlistTopics(data.topics, actor, db)
	}
	if (data.triggers !== undefined) updateData.triggers = data.triggers
	if (data.destinations !== undefined) updateData.destinations = data.destinations
	if (data.delivery !== undefined) updateData.delivery = data.delivery
	if (data.emails !== undefined) updateData.emails = data.emails
	if (data.email !== undefined && data.emails === undefined) updateData.emails = [data.email]
	if (data.channels !== undefined) updateData.channels = data.channels
	if (data.webhook_url !== undefined) updateData.webhook_url = data.webhook_url
	if (data.min_delta !== undefined) updateData.min_delta = data.min_delta
	if (data.min_confidence !== undefined) updateData.min_confidence = data.min_confidence
	if (data.debounce_ms !== undefined) updateData.debounce_ms = data.debounce_ms
	if (data.is_active !== undefined) updateData.is_active = data.is_active

	let updated
	try {
		updated = db.watchlists.update(id, updateData)
	} catch (err) {
		throw createError(err.message, 400)
	}
	if (engine && typeof engine.reloadWatchlists === "function") {
		engine.reloadWatchlists().catch(function (err) {
			console.error("[Watchlist] Engine reloadWatchlists error:", err.message)
		})
	}
	handleWatchlistUpdate(existing, updated, { db, appName }).catch(function (err) {
		console.error("[Watchlist] Update email error:", err.message)
	})
	return updated
}

function deleteWatchlist ({ db, engine, actor, id } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!id) {
		throw createError("Watchlist ID is required.", 400)
	}
	const existing = db.watchlists.get(id)
	if (!existing || (existing.user_id !== actor.id && !hasCapability(actor, "admin"))) {
		throw createError("Watchlist not found.", 404)
	}
	db.watchlists.delete(id)
	if (engine && typeof engine.reloadWatchlists === "function") {
		engine.reloadWatchlists().catch(function (err) {
			console.error("[Watchlist] Engine reloadWatchlists error:", err.message)
		})
	}
	return { ok: true, deleted: id }
}

const toolDefinitions = [
	{
		name: "list_watchlists",
		description: "List alert watchlists configured for the authenticated user.",
		inputSchema: {
			type: "object",
			properties: {
				all: {
					type: "boolean",
					description: "Admin only: List watchlists across all users in the system (default: false)."
				},
				user_id: {
					type: "string",
					description: "Admin only: Filter watchlists for a specific user ID."
				}
			}
		},
		outputSchema: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "string" },
					user_id: { type: "string" },
					name: { type: "string" },
					is_active: { type: "boolean" },
					topics: { type: "array" },
					triggers: { type: "object" },
					destinations: { type: "object" },
					delivery: { type: "object" },
					created_at: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id", "name"]
			}
		}
	},
	{
		name: "get_watchlist",
		description: "Get an existing watchlist configuration by ID.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The watchlist ID to retrieve."
				}
			},
			required: ["id"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				user_id: { type: "string" },
				name: { type: "string" },
				is_active: { type: "boolean" },
				topics: { type: "array" },
				triggers: { type: "object" },
				destinations: { type: "object" },
				delivery: { type: "object" },
				created_at: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id", "name"]
		}
	},
	{
		name: "create_watchlist",
		description: "Create a new alert watchlist for monitored topics.",
		inputSchema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Name of the watchlist."
				},
				topics: {
					type: "array",
					description: "Array of topic symbols (e.g. ['AAPL', 'alex/NYC_RE_PROJECTS']) or topic objects with custom triggers."
				},
				triggers: {
					type: "object",
					description: "Alert triggers: { min_delta, min_confidence, events }. Valid events are: 'routed' (Stage 1 semantic routing match), 'analyzed' (Stage 2 scoring/entities), 'synthesized' (Stage 3 thesis/composite rollup).",
					properties: {
						min_delta: { type: "number", description: "Minimum absolute score shift required to trigger an alert." },
						min_confidence: { type: "number", description: "Minimum confidence score (0.0 to 1.0) required." },
						events: {
							type: "array",
							items: { type: "string", enum: ["routed", "analyzed", "synthesized"] },
							description: "Pipeline lifecycle events to listen for: 'routed' (Stage 1 routing), 'analyzed' (Stage 2 scoring/entities), 'synthesized' (Stage 3 narrative thesis/composite rollup)."
						}
					}
				},
				destinations: {
					type: "object",
					description: "Alert destinations: { emails: [...], webhooks: [...] }."
				},
				delivery: {
					type: "object",
					description: "Alert delivery settings: { cadence: 'realtime', debounce_ms: 15000 }."
				},
				emails: {
					type: "array",
					items: { type: "string" },
					description: "Email addresses to notify on alerts."
				},
				channels: {
					type: "array",
					items: { type: "string" },
					description: "Alert notification channels (e.g. ['email', 'websocket'])."
				},
				webhook_url: {
					type: "string",
					description: "Optional webhook URL for alert delivery."
				},
				min_delta: {
					type: "number",
					description: "Optional minimum score shift required to trigger an alert."
				},
				min_confidence: {
					type: "number",
					description: "Optional minimum confidence threshold (0.0 to 1.0) required to trigger an alert."
				},
				debounce_ms: {
					type: "integer",
					description: "Optional debounce duration in milliseconds."
				}
			},
			required: ["name"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				user_id: { type: "string" },
				name: { type: "string" },
				is_active: { type: "boolean" },
				topics: { type: "array" },
				triggers: { type: "object" },
				destinations: { type: "object" },
				delivery: { type: "object" },
				created_at: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id", "name"]
		}
	},
	{
		name: "update_watchlist",
		description: "Update an existing alert watchlist.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The watchlist ID to update."
				},
				name: {
					type: "string",
					description: "Optional updated name of the watchlist."
				},
				topics: {
					type: "array",
					description: "Optional updated array of topic symbols or objects."
				},
				triggers: {
					type: "object",
					description: "Optional updated triggers: { min_delta, min_confidence, events }. Valid events are: 'routed' (Stage 1 semantic routing match), 'analyzed' (Stage 2 scoring/entities), 'synthesized' (Stage 3 thesis/composite rollup).",
					properties: {
						min_delta: { type: "number", description: "Minimum absolute score shift required to trigger an alert." },
						min_confidence: { type: "number", description: "Minimum confidence score (0.0 to 1.0) required." },
						events: {
							type: "array",
							items: { type: "string", enum: ["routed", "analyzed", "synthesized"] },
							description: "Pipeline lifecycle events to listen for: 'routed' (Stage 1 routing), 'analyzed' (Stage 2 scoring/entities), 'synthesized' (Stage 3 narrative thesis/composite rollup)."
						}
					}
				},
				destinations: {
					type: "object",
					description: "Optional updated destinations: { emails, webhooks }."
				},
				delivery: {
					type: "object",
					description: "Optional updated delivery: { cadence, debounce_ms }."
				},
				emails: {
					type: "array",
					items: { type: "string" },
					description: "Optional updated array of email addresses to notify."
				},
				channels: {
					type: "array",
					items: { type: "string" },
					description: "Optional updated alert notification channels."
				},
				webhook_url: {
					type: ["string", "null"],
					description: "Optional updated webhook URL."
				},
				min_delta: {
					type: ["number", "null"],
					description: "Optional updated minimum score delta."
				},
				min_confidence: {
					type: ["number", "null"],
					description: "Optional updated minimum confidence threshold."
				},
				debounce_ms: {
					type: "integer",
					description: "Optional updated debounce duration in milliseconds."
				},
				is_active: {
					type: "boolean",
					description: "Optional updated active status."
				}
			},
			required: ["id"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				user_id: { type: "string" },
				name: { type: "string" },
				is_active: { type: "boolean" },
				topics: { type: "array" },
				triggers: { type: "object" },
				destinations: { type: "object" },
				delivery: { type: "object" },
				created_at: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id", "name"]
		}
	},
	{
		name: "delete_watchlist",
		description: "Delete an existing watchlist by ID.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The watchlist ID to delete."
				}
			},
			required: ["id"]
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				deleted: { type: "string" }
			},
			required: ["ok", "deleted"]
		}
	}
]

