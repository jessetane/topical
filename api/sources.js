import { createError, hasCapability, isPaid } from "./errors.js"
import { resolveTargetUserId } from "../resolver.js"

export {
	list,
	get,
	create,
	update,
	deleteSource
}

function list ({ db, actor, mode, type, is_public, isPublic, all, all_users, allUsers, owner, owner_id, ownerId, user, user_id, userId } = {}) {
	const isAdmin = actor && hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true" || all_users === true || all_users === "true" || allUsers === true || allUsers === "true")
	const rawTargetOwner = (owner || owner_id || ownerId || user || user_id || userId) || undefined
	const targetOwner = resolveTargetUserId(rawTargetOwner, db)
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
	const rawTargetOwner = (hasCapability(actor, "admin") && (ownerId !== undefined || owner !== undefined || owner_id !== undefined))
		? (ownerId !== undefined ? ownerId : (owner_id !== undefined ? owner_id : owner))
		: (actor ? actor.id : "")
	const targetOwner = resolveTargetUserId(rawTargetOwner, db) || ""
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

