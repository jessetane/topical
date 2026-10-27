import * as defaultDb from "../db/index.js"
import { hasCapability } from "../db/users.js"

function requireAdmin (actor) {
	if (!hasCapability(actor, "admin")) {
		const err = new Error("Forbidden: admin capability required")
		err.status = 403
		throw err
	}
}

function normalizeArgs (arg1 = {}, arg2 = {}) {
	if (arg1 && (arg1.db || arg1.actor || arg1.engine)) {
		const { db, actor, engine, ...rest } = arg1
		return {
			db: db || arg2.db || defaultDb,
			actor: actor || arg2.actor || null,
			params: { ...rest, ...(arg1.data || {}), ...(arg2 || {}) }
		}
	}
	return {
		db: arg2.db || defaultDb,
		actor: arg2.actor || null,
		params: arg1 || {}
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

export function list (arg1 = {}, arg2 = {}) {
	const { db, actor } = normalizeArgs(arg1, arg2)
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	requireAdmin(actor)
	return db.users.list()
}

export function get (arg1 = {}, arg2 = {}) {
	const { db, actor, params } = normalizeArgs(arg1, arg2)
	const target = params.id || params.userId || params.email || params.username
	if (!target) {
		if (!actor || (!actor.userId && !actor.id && !actor.isAdmin)) {
			const err = new Error("Unauthorized: authentication required")
			err.status = 401
			throw err
		}
		if (actor.isAdmin && !actor.userId && !actor.id) {
			return {
				id: "admin",
				username: "admin",
				email: null,
				display_name: "Administrator",
				required_factors: 1,
				capabilities: ["admin", "paid"],
				created: null
			}
		}
		const selfUser = db.users.get(actor.userId || actor.id)
		if (!selfUser) {
			const err = new Error("User not found")
			err.status = 404
			throw err
		}
		return selfUser
	}
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	const selfId = actor.userId || actor.id
	if (!hasCapability(actor, "admin") && selfId !== target && actor.email !== target && actor.username !== target) {
		const err = new Error("Forbidden: admin capability required to inspect other users")
		err.status = 403
		throw err
	}
	const user = resolveUserLookup(db, target)
	if (!user) {
		const err = new Error(`User '${target}' not found`)
		err.status = 404
		throw err
	}
	return user
}

export function update (arg1 = {}, arg2 = {}) {
	const { db, actor, params } = normalizeArgs(arg1, arg2)
	if (!actor || (!actor.userId && !actor.id && !actor.isAdmin)) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	const selfId = actor.userId || actor.id
	const target = params.id || params.userId || params.email || selfId
	if (!target) {
		const err = new Error("Missing target user ID")
		err.status = 400
		throw err
	}
	const user = resolveUserLookup(db, target)
	if (!user) {
		const err = new Error(`User '${target}' not found`)
		err.status = 404
		throw err
	}
	if (!hasCapability(actor, "admin") && selfId !== user.id) {
		const err = new Error("Forbidden: cannot update another user's profile")
		err.status = 403
		throw err
	}
	if (params.username === undefined && params.display_name === undefined) {
		const err = new Error("Missing 'username' or 'display_name' field to update")
		err.status = 400
		throw err
	}
	try {
		return db.users.updateProfile(user.id, {
			username: params.username,
			display_name: params.display_name
		})
	} catch (e) {
		const err = new Error(e.message)
		err.status = 400
		throw err
	}
}

export function grantCapability (arg1 = {}, arg2 = {}) {
	const { db, actor, params } = normalizeArgs(arg1, arg2)
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	requireAdmin(actor)
	const target = params.id || params.userId || params.email || params.username
	const capability = params.capability
	if (!target || !capability) {
		const err = new Error("Both user ('id', 'email', or 'username') and 'capability' are required")
		err.status = 400
		throw err
	}
	let user = resolveUserLookup(db, target)
	if (!user && String(target).includes("@")) {
		user = db.users.findOrCreateByEmail(String(target))
	}
	if (!user) {
		const err = new Error(`User '${target}' not found`)
		err.status = 404
		throw err
	}
	try {
		return db.users.grantCapability(user.id, capability)
	} catch (e) {
		const err = new Error(e.message)
		err.status = 400
		throw err
	}
}

export function revokeCapability (arg1 = {}, arg2 = {}) {
	const { db, actor, params } = normalizeArgs(arg1, arg2)
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	requireAdmin(actor)
	const target = params.id || params.userId || params.email || params.username
	const capability = params.capability
	if (!target || !capability) {
		const err = new Error("Both user ('id', 'email', or 'username') and 'capability' are required")
		err.status = 400
		throw err
	}
	const user = resolveUserLookup(db, target)
	if (!user) {
		const err = new Error(`User '${target}' not found`)
		err.status = 404
		throw err
	}
	try {
		return db.users.revokeCapability(user.id, capability)
	} catch (e) {
		const err = new Error(e.message)
		err.status = 400
		throw err
	}
}

export function setCapabilities (arg1 = {}, arg2 = {}) {
	const { db, actor, params } = normalizeArgs(arg1, arg2)
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	requireAdmin(actor)
	const target = params.id || params.userId || params.email || params.username
	const capabilities = params.capabilities
	if (!target || !Array.isArray(capabilities)) {
		const err = new Error("Both user ('id', 'email', or 'username') and 'capabilities' array are required")
		err.status = 400
		throw err
	}
	let user = resolveUserLookup(db, target)
	if (!user && String(target).includes("@")) {
		user = db.users.findOrCreateByEmail(String(target))
	}
	if (!user) {
		const err = new Error(`User '${target}' not found`)
		err.status = 404
		throw err
	}
	try {
		return db.users.setCapabilities(user.id, capabilities)
	} catch (e) {
		const err = new Error(e.message)
		err.status = 400
		throw err
	}
}
