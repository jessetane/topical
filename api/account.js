import * as defaultDb from "../db/index.js"
import { initiateChallenge } from "./auth.js"

function getDb (ctx) {
	return (ctx && ctx.db) ? ctx.db : defaultDb
}

function getSqlite (ctx) {
	const db = getDb(ctx)
	return db.sqlite || defaultDb.sqlite
}

function requireAuthActor (ctx) {
	const actor = ctx && ctx.actor
	if (!actor || (!actor.userId && !actor.isAdmin)) {
		const err = new Error("Authentication required")
		err.status = 401
		throw err
	}
	return actor
}

export function getAccount (ctx) {
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	if (actor.isAdmin && !actor.userId) {
		return {
			id: "admin",
			username: "admin",
			email: null,
			display_name: "Administrator",
			required_factors: 1,
			capabilities: ["admin", "paid"],
			identities: []
		}
	}
	const user = db.users.get(actor.userId)
	if (!user) {
		const err = new Error("User not found")
		err.status = 404
		throw err
	}
	const identities = db.users.listIdentities(user.id)
	return {
		...user,
		identities
	}
}

export function updateProfile (ctx, { username, display_name }) {
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	if (!actor.userId) {
		const err = new Error("Cannot update profile for synthetic admin session")
		err.status = 400
		throw err
	}
	try {
		const updated = db.users.updateProfile(actor.userId, { username, display_name })
		return {
			...updated,
			identities: db.users.listIdentities(actor.userId)
		}
	} catch (err) {
		err.status = err.status || 400
		throw err
	}
}

export function updateSecurity (ctx, { required_factors }) {
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	if (!actor.userId) {
		const err = new Error("Cannot update security settings for synthetic admin session")
		err.status = 400
		throw err
	}
	try {
		const updated = db.users.updateSecuritySettings(actor.userId, { required_factors })
		return {
			...updated,
			identities: db.users.listIdentities(actor.userId)
		}
	} catch (err) {
		err.status = err.status || 400
		throw err
	}
}

export function listIdentities (ctx) {
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	if (!actor.userId) return { identities: [] }
	return {
		identities: db.users.listIdentities(actor.userId)
	}
}

export async function requestIdentityLink (ctx, { identifier, channel, provider }) {
	const actor = requireAuthActor(ctx)
	if (!actor.userId) {
		const err = new Error("User account required to link identity")
		err.status = 400
		throw err
	}
	return initiateChallenge(ctx, {
		identifier,
		channel: channel || provider,
		userIdToLink: actor.userId
	})
}

export function verifyIdentityLink (ctx, { id, session_id, code, merge = false }) {
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	const sqlite = getSqlite(ctx)
	if (!actor.userId) {
		const err = new Error("User account required to verify identity link")
		err.status = 400
		throw err
	}
	const challengeId = id || session_id
	if (!challengeId || !code) {
		const err = new Error("Challenge id and verification code are required")
		err.status = 400
		throw err
	}
	const nowIso = new Date().toISOString()
	const row = sqlite.prepare("SELECT * FROM sessions WHERE id = ? AND type = 'challenge'").get(challengeId)
	if (!row || (row.expires_at && row.expires_at <= nowIso)) {
		if (row) sqlite.prepare("DELETE FROM sessions WHERE id = ?").run(challengeId)
		const err = new Error("Challenge not found or expired")
		err.status = 404
		throw err
	}
	let meta = {}
	try { meta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { meta = {} }
	if (!meta.code || String(code).trim() !== String(meta.code).trim()) {
		meta.attempts = (meta.attempts || 0) + 1
		if (meta.attempts >= 5) {
			sqlite.prepare("DELETE FROM sessions WHERE id = ?").run(challengeId)
		} else {
			sqlite.prepare("UPDATE sessions SET meta = ? WHERE id = ?").run(JSON.stringify(meta), challengeId)
		}
		const err = new Error("Invalid verification code")
		err.status = 401
		throw err
	}
	const activeFactor = meta.active_factor || { provider: row.channel, identifier: row.identifier }
	try {
		const updatedUser = db.users.ensureUserAndIdentity(activeFactor.provider, activeFactor.identifier, actor.userId)
		sqlite.prepare("DELETE FROM sessions WHERE id = ?").run(challengeId)
		return {
			status: "linked",
			user: updatedUser,
			identities: db.users.listIdentities(actor.userId)
		}
	} catch (err) {
		if (err.code === "IDENTITY_CONFLICT" && err.existingUserId) {
			if (!merge) {
				const conflictErr = new Error("Identity is already linked to another account. Pass merge: true to merge accounts.")
				conflictErr.status = 409
				conflictErr.code = "IDENTITY_CONFLICT"
				conflictErr.conflict = true
				conflictErr.existing_user_id = err.existingUserId
				throw conflictErr
			}
			const mergedUser = db.users.mergeUsers(err.existingUserId, actor.userId)
			sqlite.prepare("DELETE FROM sessions WHERE id = ?").run(challengeId)
			return {
				status: "merged",
				merged_from: err.existingUserId,
				user: mergedUser,
				identities: db.users.listIdentities(actor.userId)
			}
		}
		err.status = err.status || 400
		throw err
	}
}

export function unlinkIdentity (ctx, { identityId, id }) {
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	const targetId = identityId || id
	if (!targetId) {
		const err = new Error("identityId is required")
		err.status = 400
		throw err
	}
	try {
		const deleted = db.users.unlinkIdentity(actor.userId, targetId)
		if (!deleted) {
			const err = new Error("Identity not found")
			err.status = 404
			throw err
		}
		return {
			ok: true,
			deleted: targetId,
			identities: db.users.listIdentities(actor.userId)
		}
	} catch (err) {
		err.status = err.status || 400
		throw err
	}
}

export function updateIdentity (ctx, { identityId, id, is_contact, is_profile, config }) {
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	const targetId = identityId || id
	if (!targetId) {
		const err = new Error("identityId is required")
		err.status = 400
		throw err
	}
	const updated = db.users.updateIdentity(actor.userId, targetId, { is_contact, is_profile, config })
	if (!updated) {
		const err = new Error("Identity not found")
		err.status = 404
		throw err
	}
	return {
		identity: updated,
		identities: db.users.listIdentities(actor.userId)
	}
}
