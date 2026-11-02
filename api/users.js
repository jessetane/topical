import * as defaultDb from "../db/index.js"
import { hasCapability } from "../db/users.js"

function requireAdmin (actor) {
	if (!hasCapability(actor, "admin")) {
		const err = new Error("Forbidden: admin capability required")
		err.status = 403
		throw err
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

export function list ({ db = defaultDb, actor } = {}) {
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	requireAdmin(actor)
	return db.users.list()
}

export function get ({ db = defaultDb, actor, id, email, username } = {}) {
	const target = id || email || username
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

export function update ({ db = defaultDb, actor, id, email, username, data } = {}) {
	if (!actor || (!actor.userId && !actor.id && !actor.isAdmin)) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	const selfId = actor.userId || actor.id
	const target = id || email || data?.id || data?.email || selfId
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
	const nextUsername = username !== undefined ? username : data?.username
	if (nextUsername === undefined) {
		const err = new Error("Missing 'username' field to update")
		err.status = 400
		throw err
	}
	try {
		return db.users.updateProfile(user.id, {
			username: nextUsername
		})
	} catch (e) {
		const err = new Error(e.message)
		err.status = 400
		throw err
	}
}

export function grantCapability ({ db = defaultDb, actor, id, email, username, capability } = {}) {
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	requireAdmin(actor)
	const target = id || email || username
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

export function revokeCapability ({ db = defaultDb, actor, id, email, username, capability } = {}) {
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	requireAdmin(actor)
	const target = id || email || username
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

export function setCapabilities ({ db = defaultDb, actor, id, email, username, capabilities } = {}) {
	if (!actor) {
		const err = new Error("Unauthorized: authentication required")
		err.status = 401
		throw err
	}
	requireAdmin(actor)
	const target = id || email || username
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
