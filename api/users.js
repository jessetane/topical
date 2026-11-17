import { createError, requireAuthActor, hasCapability } from "./errors.js"

function requireAdmin (actor) {
	if (!hasCapability(actor, "admin")) {
		throw createError("Forbidden: admin capability required", 403)
	}
}

function resolveUserLookup (db, idOrEmailOrUsername) {
	if (!idOrEmailOrUsername) return null
	const str = String(idOrEmailOrUsername).trim()
	if (str.includes("@")) {
		return db.users.getByEmail(str)
	}
	return db.users.get(str) || db.users.getByUsername(str)
}

export function list ({ db, actor } = {}) {
	requireAuthActor(actor)
	requireAdmin(actor)
	return db.users.list()
}

export function get ({ db, actor, id } = {}) {
	const authActor = requireAuthActor(actor)
	if (!id) {
		throw createError("Missing target user ID", 400)
	}
	if (!hasCapability(authActor, "admin") && authActor.userId !== id && authActor.email !== id && authActor.username !== id) {
		throw createError("Forbidden: admin capability required to inspect other users", 403)
	}
	const user = resolveUserLookup(db, id)
	if (!user) {
		throw createError(`User '${id}' not found`, 404)
	}
	return user
}

export function update ({ db, actor, id, username, capabilities, data } = {}) {
	const authActor = requireAuthActor(actor)
	const target = id || data?.id
	if (!target) {
		throw createError("Missing target user ID", 400)
	}
	const nextUsername = username !== undefined ? username : data?.username
	const nextCapabilities = capabilities !== undefined ? capabilities : data?.capabilities
	if (nextUsername === undefined && nextCapabilities === undefined) {
		throw createError("At least one of 'username' or 'capabilities' is required", 400)
	}
	if (nextCapabilities !== undefined) {
		requireAdmin(authActor)
		if (!Array.isArray(nextCapabilities)) {
			throw createError("'capabilities' must be an array", 400)
		}
	}
	let user = resolveUserLookup(db, target)
	if (!user && nextCapabilities !== undefined && String(target).includes("@")) {
		user = db.users.findOrCreateByEmail(String(target))
	}
	if (!user) {
		throw createError(`User '${target}' not found`, 404)
	}
	if (!hasCapability(authActor, "admin") && authActor.userId !== user.id) {
		throw createError("Forbidden: cannot update another user's profile", 403)
	}
	try {
		let updated = user
		if (nextUsername !== undefined) {
			updated = db.users.updateProfile(user.id, { username: nextUsername })
		}
		if (nextCapabilities !== undefined) {
			updated = db.users.setCapabilities(user.id, nextCapabilities)
		}
		return updated
	} catch (e) {
		throw createError(e.message, 400)
	}
}
