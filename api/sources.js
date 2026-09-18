import { createError, hasCapability, isPaid } from "./errors.js"

export {
	list,
	get,
	create,
	update,
	deleteSource,
	toolDefinitions
}

function list ({ db, actor, mode, type, is_public, isPublic, all, all_users, allUsers, owner, owner_id, ownerId, user, user_id, userId } = {}) {
	const isAdmin = actor && hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true" || all_users === true || all_users === "true" || allUsers === true || allUsers === "true")
	const targetOwner = (owner || owner_id || ownerId || user || user_id || userId) || undefined
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing objects for all users is restricted to admin users.", 403)
	}
	if (targetOwner && targetOwner !== (actor ? actor.id : "") && !isAdmin) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	const filter = {}
	const effectiveMode = mode || type
	if (effectiveMode) filter.mode = effectiveMode
	const effectivePublic = is_public !== undefined ? is_public : isPublic
	if (effectivePublic !== undefined) filter.isPublic = effectivePublic
	if (isAdmin && isAll) {
		// No ownerId filter
	} else if (isAdmin && targetOwner) {
		filter.ownerId = targetOwner
		filter.isPublic = true
	} else {
		filter.ownerId = actor ? actor.id : ""
		filter.isPublic = true
	}
	return db.sources ? db.sources.list(filter) : []
}

function get ({ db, actor, id, ownerId, owner, owner_id } = {}) {
	if (!id) {
		throw createError("Source ID is required.", 400)
	}
	const targetOwner = (hasCapability(actor, "admin") && (ownerId !== undefined || owner !== undefined || owner_id !== undefined))
		? (ownerId !== undefined ? ownerId : (owner_id !== undefined ? owner_id : owner))
		: (actor ? actor.id : "")
	let existing = db.sources ? (db.sources.get(id, targetOwner) || (hasCapability(actor, "admin") ? db.sources.get(id, "") : null)) : null
	if (!existing && hasCapability(actor, "admin") && db.sources && typeof db.sources.list === "function") {
		const allSources = db.sources.list()
		const match = allSources.find(function(s) { return s.id === id })
		if (match) existing = match
	}
	if (!existing) {
		throw createError(`Source not found: ${id}`, 404)
	}
	if (!existing.is_public && existing.owner_id !== actor?.id && !hasCapability(actor, "admin")) {
		throw createError("Forbidden: Access denied", 403)
	}
	return existing
}

function create ({ db, actor, data = {}, ownerId } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!data.id || !data.name) {
		throw createError("Source id and name are required.", 400)
	}
	const targetOwner = (hasCapability(actor, "admin") && (ownerId !== undefined || data.owner_id !== undefined))
		? (ownerId !== undefined ? ownerId : data.owner_id)
		: actor.id
	return db.sources.create({
		id: data.id,
		owner_id: targetOwner,
		name: data.name,
		description: data.description || "",
		mode: data.mode || "pull",
		url: data.url || null,
		parameters: data.parameters || null,
		is_public: data.is_public ? 1 : 0
	})
}

function update ({ db, actor, id, data = {}, ownerId } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!id) {
		throw createError("Source ID is required.", 400)
	}
	const existing = db.sources.get(id, actor.id) || (hasCapability(actor, "admin") ? db.sources.get(id, ownerId !== undefined ? ownerId : "") : null)
	if (!existing) {
		throw createError(`Source not found: ${id}`, 404)
	}
	const targetOwner = existing.owner_id
	if (targetOwner !== actor.id && !hasCapability(actor, "admin")) {
		throw createError("Forbidden: Access denied", 403)
	}
	const updateData = {}
	if (data.name !== undefined) updateData.name = data.name
	if (data.description !== undefined) updateData.description = data.description
	if (data.mode !== undefined) updateData.mode = data.mode
	if (data.url !== undefined) updateData.url = data.url
	if (data.parameters !== undefined) updateData.parameters = data.parameters
	if (data.is_public !== undefined) updateData.is_public = data.is_public ? 1 : 0
	const updated = db.sources.update(id, targetOwner, updateData)
	if (!updated) {
		throw createError(`Source not found: ${id}`, 404)
	}
	return updated
}

function deleteSource ({ db, actor, id, ownerId } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!id) {
		throw createError("Source ID is required.", 400)
	}
	const targetOwner = (hasCapability(actor, "admin") && ownerId !== undefined) ? ownerId : actor.id
	const existing = db.sources.get(id, targetOwner)
	if (!existing) {
		throw createError(`Source not found: ${id}`, 404)
	}
	db.sources.delete(id, targetOwner)
	return { ok: true, deleted: id }
}

const toolDefinitions = [
	{
		name: "list_sources",
		description: "List configured news/data ingestion sources.",
		inputSchema: {
			type: "object",
			properties: {
				mode: {
					type: "string",
					description: "Optional source mode filter (e.g. 'pull', 'push')."
				},
				is_public: {
					type: "boolean",
					description: "Optional filter for public sources."
				},
				all: {
					type: "boolean",
					description: "Admin only: List sources across all users (default: false)."
				},
				owner_id: {
					type: "string",
					description: "Admin only: Filter sources owned by a specific user."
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
					mode: { type: "string" },
					url: { type: "string" },
					parameters: { type: "object" },
					is_public: { type: "boolean" },
					created_at: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id", "name", "mode"]
			}
		}
	},
	{
		name: "get_source",
		description: "Get an ingestion source configuration by ID.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The source ID to retrieve."
				},
				owner_id: {
					type: "string",
					description: "Optional owner ID filter (admin only)."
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
				mode: { type: "string" },
				url: { type: ["string", "null"] },
				parameters: { type: ["object", "null"] },
				is_public: { type: "boolean" },
				created_at: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id", "name", "mode"]
		}
	},
	{
		name: "create_source",
		description: "Register a stateful ingestion source (e.g. push webhooks, authenticated APIs, or reusable named feeds). NOTE: For standard public RSS/Atom feeds, you do NOT need to create a source entity here; you can provide raw feed URLs directly in topic 'sources' arrays.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "Unique source identifier (e.g. 'custom_webhook', 'finnhub', 'reuters_connect')."
				},
				name: {
					type: "string",
					description: "Display name for the source."
				},
				description: {
					type: "string",
					description: "Optional description of the source."
				},
				mode: {
					type: "string",
					description: "Source mode: 'pull' (polled API/feed) or 'push' (webhook/realtime ingest). Default: 'pull'."
				},
				url: {
					type: "string",
					description: "Optional source endpoint or base URL."
				},
				parameters: {
					type: "object",
					description: "Optional configuration parameters (e.g. headers, API keys, poll intervals)."
				},
				is_public: {
					type: "boolean",
					description: "Whether the source is shared across all users (default: false)."
				}
			},
			required: ["id", "name"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				owner_id: { type: "string" },
				name: { type: "string" },
				description: { type: "string" },
				mode: { type: "string" },
				url: { type: "string" },
				parameters: { type: "object" },
				is_public: { type: "boolean" },
				created_at: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id", "name", "mode"]
		}
	},
	{
		name: "update_source",
		description: "Update an existing registered ingestion source configuration.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The source ID to update."
				},
				name: {
					type: "string",
					description: "Optional updated display name."
				},
				description: {
					type: "string",
					description: "Optional updated description."
				},
				mode: {
					type: "string",
					description: "Optional updated source mode ('pull' or 'push')."
				},
				url: {
					type: ["string", "null"],
					description: "Optional updated source URL."
				},
				parameters: {
					type: "object",
					description: "Optional updated parameters."
				},
				is_public: {
					type: "boolean",
					description: "Optional updated visibility setting."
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
				mode: { type: "string" },
				url: { type: ["string", "null"] },
				parameters: { type: ["object", "null"] },
				is_public: { type: "boolean" },
				created_at: { type: "number" },
				updated_at: { type: "number" }
			},
			required: ["id", "name", "mode"]
		}
	},
	{
		name: "delete_source",
		description: "Delete an ingestion source configuration by ID.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "The source ID to delete."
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
