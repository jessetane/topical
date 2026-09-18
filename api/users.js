import { createError, hasCapability } from "./errors.js"

export {
	list,
	get,
	updateUser,
	grantCapability,
	revokeCapability,
	setCapabilities,
	toolDefinitions
}

function list ({ db, actor } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!hasCapability(actor, "admin")) {
		throw createError("Forbidden: User management is restricted to admin users.", 403)
	}
	return db.users.list()
}

function get ({ db, actor, id } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	const targetId = id || actor.id
	const isAdmin = hasCapability(actor, "admin")
	if (!isAdmin && actor.id !== targetId && actor.email !== targetId) {
		throw createError("Forbidden", 403)
	}
	const user = db.users.get(targetId) || db.users.getByEmail(targetId)
	if (!user) {
		throw createError("User not found", 404)
	}
	return user
}

function updateUser ({ db, actor, id, username } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	const targetId = (hasCapability(actor, "admin") && id) ? id : actor.id
	if (id && id !== actor.id && !hasCapability(actor, "admin")) {
		throw createError("Forbidden", 403)
	}
	if (username !== undefined) {
		db.users.updateUsername(targetId, username)
	}
	const user = db.users.get(targetId)
	if (!user) {
		throw createError("User not found", 404)
	}
	return user
}

function grantCapability ({ db, actor, user, capability } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!hasCapability(actor, "admin")) {
		throw createError("Forbidden: Capability management is restricted to admin users.", 403)
	}
	const target = user
	const cap = capability
	if (!target || typeof target !== "string" || !target.trim()) {
		throw createError("User ID or email is required.", 400)
	}
	if (!cap || typeof cap !== "string" || !cap.trim()) {
		throw createError("Capability name is required.", 400)
	}
	const updated = db.users.grantCapability(target.trim(), cap.trim())
	if (!updated) {
		throw createError(`User not found: ${target}`, 404)
	}
	return updated
}

function revokeCapability ({ db, actor, user, capability } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!hasCapability(actor, "admin")) {
		throw createError("Forbidden: Capability management is restricted to admin users.", 403)
	}
	const target = user
	const cap = capability
	if (!target || typeof target !== "string" || !target.trim()) {
		throw createError("User ID or email is required.", 400)
	}
	if (!cap || typeof cap !== "string" || !cap.trim()) {
		throw createError("Capability name is required.", 400)
	}
	const updated = db.users.revokeCapability(target.trim(), cap.trim())
	if (!updated) {
		throw createError(`User not found: ${target}`, 404)
	}
	return updated
}

function setCapabilities ({ db, actor, user, capabilities } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!hasCapability(actor, "admin")) {
		throw createError("Forbidden: Capability management is restricted to admin users.", 403)
	}
	const target = user
	if (!target || typeof target !== "string" || !target.trim()) {
		throw createError("User ID or email is required.", 400)
	}
	if (!Array.isArray(capabilities)) {
		throw createError("Capabilities array is required.", 400)
	}
	const updated = db.users.setCapabilities(target.trim(), capabilities)
	if (!updated) {
		throw createError(`User not found: ${target}`, 404)
	}
	return updated
}

const toolDefinitions = [
	{
		name: "list_users",
		description: "List all registered users and their capabilities (admin only).",
		inputSchema: {
			type: "object",
			properties: {}
		},
		outputSchema: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "string" },
					email: { type: "string" },
					capabilities: { type: "array", items: { type: "string" } },
					created: { type: "string" }
				},
				required: ["id", "email", "capabilities"]
			}
		}
	},
	{
		name: "get_user",
		description: "Get details and capabilities of a user by ID or email (admin or self).",
		inputSchema: {
			type: "object",
			properties: {
				user: {
					type: "string",
					description: "User ID or email address to retrieve."
				}
			},
			required: ["user"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				email: { type: "string" },
				username: { type: ["string", "null"] },
				capabilities: { type: "array", items: { type: "string" } },
				created: { type: "string" }
			},
			required: ["id", "email", "capabilities"]
		}
	},
	{
		name: "update_user",
		description: "Update profile settings for the authenticated user (e.g. username).",
		inputSchema: {
			type: "object",
			properties: {
				username: {
					type: "string",
					description: "New username to set."
				}
			},
			required: ["username"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				email: { type: "string" },
				username: { type: ["string", "null"] },
				capabilities: { type: "array", items: { type: "string" } },
				created: { type: "string" }
			},
			required: ["id", "email", "capabilities"]
		}
	},
	{
		name: "grant_capability",
		description: "Grant a capability (e.g. 'admin') to a user by ID or email (admin only).",
		inputSchema: {
			type: "object",
			properties: {
				user: {
					type: "string",
					description: "User ID or email address to grant capability to."
				},
				capability: {
					type: "string",
					description: "Capability name to grant (e.g. 'admin')."
				}
			},
			required: ["user", "capability"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				email: { type: "string" },
				capabilities: { type: "array", items: { type: "string" } },
				created: { type: "string" }
			},
			required: ["id", "email", "capabilities"]
		}
	},
	{
		name: "revoke_capability",
		description: "Revoke a capability (e.g. 'admin') from a user by ID or email (admin only).",
		inputSchema: {
			type: "object",
			properties: {
				user: {
					type: "string",
					description: "User ID or email address to revoke capability from."
				},
				capability: {
					type: "string",
					description: "Capability name to revoke (e.g. 'admin')."
				}
			},
			required: ["user", "capability"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				email: { type: "string" },
				capabilities: { type: "array", items: { type: "string" } },
				created: { type: "string" }
			},
			required: ["id", "email", "capabilities"]
		}
	},
	{
		name: "set_capabilities",
		description: "Set or replace the full list of capabilities for a user by ID or email (admin only).",
		inputSchema: {
			type: "object",
			properties: {
				user: {
					type: "string",
					description: "User ID or email address."
				},
				capabilities: {
					type: "array",
					items: { type: "string" },
					description: "Array of capability names (e.g. ['admin'])."
				}
			},
			required: ["user", "capabilities"]
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				email: { type: "string" },
				capabilities: { type: "array", items: { type: "string" } },
				created: { type: "string" }
			},
			required: ["id", "email", "capabilities"]
		}
	}
]
