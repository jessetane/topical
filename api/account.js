import * as defaultDb from "../db/index.js"
import { initiateChallenge, timingSafeEqualOtp, generateOtp, dispatchChallengeNotification, maskIdentifier } from "./auth.js"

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

export async function verifyIdentityLink (ctx, { id, session_id, code, factor_id, merge = false }) {
	const actor = requireAuthActor(ctx)
	const db = getDb(ctx)
	const sqlite = getSqlite(ctx)
	if (!actor.userId) {
		const err = new Error("User account required to verify identity link")
		err.status = 400
		throw err
	}
	const challengeId = id || session_id
	if (!challengeId) {
		const err = new Error("Challenge id is required")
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
	let verifiedList = []
	try { meta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { meta = {} }
	try { verifiedList = row.verified_identities ? JSON.parse(row.verified_identities) : [] } catch (e) { verifiedList = [] }
	if (!meta.user_id_to_link || meta.user_id_to_link !== actor.userId) {
		const err = new Error("Challenge does not belong to current user")
		err.status = 403
		throw err
	}
	if (factor_id && !code) {
		const sourceUserId = meta.conflict_user_id || row.user_id
		const sourceIdentities = sourceUserId ? db.users.listIdentities(sourceUserId) : []
		const target = sourceIdentities.find(function (i) { return i.id === factor_id })
		if (!target) {
			const err = new Error("Selected authentication factor not found")
			err.status = 404
			throw err
		}
		const newCode = generateOtp()
		meta.code = newCode
		meta.attempts = 0
		meta.active_factor = { provider: target.provider, identifier: target.identifier }
		sqlite.prepare("UPDATE sessions SET meta = ? WHERE id = ?").run(JSON.stringify(meta), challengeId)
		await dispatchChallengeNotification(ctx, {
			provider: target.provider,
			identifier: target.identifier,
			code: newCode,
			sessionId: challengeId,
			isLink: true
		})
		return {
			id: challengeId,
			status: "mfa_required",
			provider: target.provider,
			identifier: maskIdentifier(target.provider, target.identifier),
			dev_code: process.env.NODE_ENV === "test" || !process.env.MAILGUN_API_KEY ? newCode : undefined
		}
	}
	const activeFactor = meta.active_factor || { provider: row.channel, identifier: row.identifier }
	const alreadyVerifiedActive = verifiedList.some(function (v) {
		if (typeof v === "string") return false
		return v && v.provider === activeFactor.provider && v.identifier === activeFactor.identifier
	})
	if (!alreadyVerifiedActive || code) {
		if (!code) {
			const err = new Error("Challenge id and verification code are required")
			err.status = 400
			throw err
		}
		if (!timingSafeEqualOtp(code, meta.code)) {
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
		if (!alreadyVerifiedActive) {
			verifiedList.push({
				provider: activeFactor.provider,
				identifier: activeFactor.identifier,
				verified_at: nowIso
			})
			sqlite.prepare("UPDATE sessions SET verified_identities = ? WHERE id = ?")
				.run(JSON.stringify(verifiedList), challengeId)
		}
	}
	const primaryFactor = meta.primary_factor || verifiedList[0] || activeFactor
	try {
		const updatedUser = db.users.ensureUserAndIdentity(primaryFactor.provider, primaryFactor.identifier, actor.userId)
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
			const sourceUser = db.users.get(err.existingUserId)
			const sourceIdentities = db.users.listIdentities(err.existingUserId)
			const requiredFactors = Math.min(Number(sourceUser?.required_factors || 1), Math.max(1, sourceIdentities.length))
			const verifiedSourceCount = sourceIdentities.filter(function (si) {
				return verifiedList.some(function (v) {
					return (typeof v === "string" && v === si.id) || (v && v.provider === si.provider && v.identifier === si.identifier)
				})
			}).length
			if (verifiedSourceCount < requiredFactors) {
				const remaining = sourceIdentities
					.filter(function (si) {
						return !verifiedList.some(function (v) {
							return (typeof v === "string" && v === si.id) || (v && v.provider === si.provider && v.identifier === si.identifier)
						})
					})
					.map(function (si) {
						return {
							id: si.id,
							provider: si.provider,
							masked: maskIdentifier(si.provider, si.identifier)
						}
					})
				meta.conflict_user_id = err.existingUserId
				meta.primary_factor = primaryFactor
				sqlite.prepare("UPDATE sessions SET verified_identities = ?, meta = ? WHERE id = ?")
					.run(JSON.stringify(verifiedList), JSON.stringify(meta), challengeId)
				const mfaErr = new Error("Target account requires multi-factor authentication; verify remaining factors before merging")
				mfaErr.status = 403
				mfaErr.code = "MFA_REQUIRED"
				mfaErr.required_factors = requiredFactors
				mfaErr.verified_count = verifiedSourceCount
				mfaErr.available_factors = remaining
				throw mfaErr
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
