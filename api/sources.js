import { createError, hasCapability, isPaid } from "./errors.js"
import { resolveTargetUserId } from "../resolver.js"

export {
	list,
	get,
	create,
	update,
	remove
}

function list ({ db, actor, mode, is_public, all, owner_id } = {}) {
	const isAdmin = actor && hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true")
	const targetOwner = resolveTargetUserId(owner_id || undefined, db)
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing objects for all users is restricted to admin users.", 403)
	}
	if (targetOwner && targetOwner !== (actor ? actor.id : "") && !isAdmin) {
		throw createError("Forbidden: Listing objects for other users is restricted to admin users.", 403)
	}
	const filter = {}
	if (mode) filter.mode = mode
	if (is_public !== undefined) filter.isPublic = is_public
	if (isAdmin && isAll) {
		// No ownerId filter
	} else if (isAdmin && targetOwner) {
		filter.ownerId = targetOwner
		if (is_public === undefined) filter.isPublic = true
	} else {
		filter.ownerId = actor ? actor.id : ""
		if (is_public === undefined) filter.isPublic = true
	}
	return db.sources ? db.sources.list(filter) : []
}

function resolveSourceForActor (db, actor, id, owner_id) {
	if (!db.sources) return null
	const isAdmin = hasCapability(actor, "admin")
	if (isAdmin && owner_id !== undefined) {
		const targetOwner = resolveTargetUserId(owner_id, db) || ""
		return db.sources.get(id, targetOwner)
	}
	let existing = actor ? db.sources.get(id, actor.id) : null
	if (!existing) {
		existing = db.sources.get(id, "")
	}
	if (!existing && isAdmin && typeof db.sources.list === "function") {
		const matches = db.sources.list().filter(function (s) { return s.id === id })
		if (matches.length === 1) existing = matches[0]
	}
	return existing
}

function get ({ db, actor, id, owner_id } = {}) {
	if (!id) {
		throw createError("Source ID is required.", 400)
	}
	const existing = resolveSourceForActor(db, actor, id, owner_id)
	if (!existing) {
		throw createError(`Source not found: ${id}`, 404)
	}
	if (!existing.is_public && existing.owner_id !== actor?.id && !hasCapability(actor, "admin")) {
		throw createError("Forbidden: Access denied", 403)
	}
	return existing
}

function create ({ db, actor, data = {}, owner_id } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!data.id || !data.name) {
		throw createError("Source id and name are required.", 400)
	}
	const rawOwner = owner_id !== undefined ? owner_id : data.owner_id
	const targetOwner = (hasCapability(actor, "admin") && rawOwner !== undefined)
		? (resolveTargetUserId(rawOwner, db) || "")
		: actor.id
	return db.sources.create({
		id: data.id,
		owner_id: targetOwner,
		name: data.name,
		description: data.description || "",
		mode: data.mode || "pull",
		url: data.url || null,
		parameters: data.parameters || null,
		primary: data.primary,
		max_interval_ms: data.max_interval_ms,
		is_public: data.is_public ? 1 : 0
	})
}

function update ({ db, actor, id, data = {}, owner_id } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!id) {
		throw createError("Source ID is required.", 400)
	}
	const existing = resolveSourceForActor(db, actor, id, owner_id !== undefined ? owner_id : data.owner_id)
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
	if (data.primary !== undefined) updateData.primary = data.primary
	if (data.max_interval_ms !== undefined) updateData.max_interval_ms = data.max_interval_ms
	if (data.is_public !== undefined) updateData.is_public = data.is_public ? 1 : 0
	const updated = db.sources.update(id, targetOwner, updateData)
	if (!updated) {
		throw createError(`Source not found: ${id}`, 404)
	}
	return updated
}

function remove ({ db, actor, id, owner_id } = {}) {
	if (!actor) {
		throw createError("Unauthorized.", 401)
	}
	if (!isPaid(actor)) {
		throw createError("Forbidden: Write operations require a paid account.", 403)
	}
	if (!id) {
		throw createError("Source ID is required.", 400)
	}
	const existing = resolveSourceForActor(db, actor, id, owner_id)
	if (!existing) {
		throw createError(`Source not found: ${id}`, 404)
	}
	if (existing.owner_id !== actor.id && !hasCapability(actor, "admin")) {
		throw createError("Forbidden: Access denied", 403)
	}
	db.sources.delete(id, existing.owner_id)
	return { ok: true, deleted: id }
}

