import * as defaultDb from "../db/index.js"
import { initiateChallenge, timingSafeEqualOtp, generateOtp, dispatchChallengeNotification, maskIdentifier } from "./auth.js"

function requireAuthActor (actor) {
	if (!actor || (!actor.userId && !actor.id && !actor.isAdmin)) {
		const err = new Error("Authentication required")
		err.status = 401
		throw err
	}
	return {
		...actor,
		userId: actor.userId !== undefined ? actor.userId : (actor.id || "")
	}
}

export function getAccount ({ db = defaultDb, actor } = {}) {
	const authActor = requireAuthActor(actor)
	if (authActor.isAdmin && !authActor.userId) {
		return {
			id: "admin",
			username: "admin",
			email: null,
			required_factors: 1,
			capabilities: ["admin", "paid"],
			identities: []
		}
	}
	const user = db.users.get(authActor.userId)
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

export function updateProfile ({ db = defaultDb, actor, username } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
		const err = new Error("Cannot update profile for synthetic admin session")
		err.status = 400
		throw err
	}
	try {
		const updated = db.users.updateProfile(authActor.userId, { username })
		return {
			...updated,
			identities: db.users.listIdentities(authActor.userId)
		}
	} catch (err) {
		err.status = err.status || 400
		throw err
	}
}

export function updateSecurity ({ db = defaultDb, actor, required_factors } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
		const err = new Error("Cannot update security settings for synthetic admin session")
		err.status = 400
		throw err
	}
	try {
		const updated = db.users.updateSecuritySettings(authActor.userId, { required_factors })
		return {
			...updated,
			identities: db.users.listIdentities(authActor.userId)
		}
	} catch (err) {
		err.status = err.status || 400
		throw err
	}
}

export function listIdentities ({ db = defaultDb, actor } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) return { identities: [] }
	return {
		identities: db.users.listIdentities(authActor.userId)
	}
}

export async function requestIdentityLink ({ db = defaultDb, actor, authProviders, appName, appUrl, notifier, userAgent, ip, identifier, channel, provider } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
		const err = new Error("User account required to link identity")
		err.status = 400
		throw err
	}
	return initiateChallenge({
		db,
		authProviders,
		appName,
		appUrl,
		notifier,
		userAgent,
		ip,
		identifier,
		channel: channel || provider,
		userIdToLink: authActor.userId
	})
}

export async function verifyIdentityLink ({ db = defaultDb, actor, appName, appUrl, notifier, id, session_id, code, factor_id, merge = false } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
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
	const row = db.sessions.getRaw(challengeId)
	if (!row || row.type !== "challenge" || (row.expires_at && row.expires_at <= nowIso)) {
		if (row) db.sessions.deleteChallenge(challengeId)
		const err = new Error("Challenge not found or expired")
		err.status = 404
		throw err
	}
	let meta = {}
	let verifiedList = []
	try { meta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { meta = {} }
	try { verifiedList = row.verified_identities ? JSON.parse(row.verified_identities) : [] } catch (e) { verifiedList = [] }
	if (!meta.user_id_to_link || meta.user_id_to_link !== authActor.userId) {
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
		db.sessions.updateChallenge(challengeId, { meta })
		await dispatchChallengeNotification({ appName, appUrl, notifier }, {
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
				db.sessions.deleteChallenge(challengeId)
			} else {
				db.sessions.updateChallenge(challengeId, { meta })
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
			db.sessions.updateChallenge(challengeId, { verified_identities: verifiedList })
		}
	}
	const primaryFactor = meta.primary_factor || verifiedList[0] || activeFactor
	try {
		const updatedUser = db.users.ensureUserAndIdentity(primaryFactor.provider, primaryFactor.identifier, authActor.userId)
		db.sessions.deleteChallenge(challengeId)
		return {
			status: "linked",
			user: updatedUser,
			identities: db.users.listIdentities(authActor.userId)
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
				db.sessions.updateChallenge(challengeId, {
					verified_identities: verifiedList,
					meta
				})
				const mfaErr = new Error("Target account requires multi-factor authentication; verify remaining factors before merging")
				mfaErr.status = 403
				mfaErr.code = "MFA_REQUIRED"
				mfaErr.required_factors = requiredFactors
				mfaErr.verified_count = verifiedSourceCount
				mfaErr.available_factors = remaining
				throw mfaErr
			}
			const mergedUser = db.users.mergeUsers(err.existingUserId, authActor.userId)
			db.sessions.deleteChallenge(challengeId)
			return {
				status: "merged",
				merged_from: err.existingUserId,
				user: mergedUser,
				identities: db.users.listIdentities(authActor.userId)
			}
		}
		err.status = err.status || 400
		throw err
	}
}

export function unlinkIdentity ({ db = defaultDb, actor, identityId, id } = {}) {
	const authActor = requireAuthActor(actor)
	const targetId = identityId || id
	if (!targetId) {
		const err = new Error("identityId is required")
		err.status = 400
		throw err
	}
	try {
		const deleted = db.users.unlinkIdentity(authActor.userId, targetId)
		if (!deleted) {
			const err = new Error("Identity not found")
			err.status = 404
			throw err
		}
		return {
			ok: true,
			deleted: targetId,
			identities: db.users.listIdentities(authActor.userId)
		}
	} catch (err) {
		err.status = err.status || 400
		throw err
	}
}

export function updateIdentity ({ db = defaultDb, actor, identityId, id, is_contact, is_profile, config } = {}) {
	const authActor = requireAuthActor(actor)
	const targetId = identityId || id
	if (!targetId) {
		const err = new Error("identityId is required")
		err.status = 400
		throw err
	}
	const updated = db.users.updateIdentity(authActor.userId, targetId, { is_contact, is_profile, config })
	if (!updated) {
		const err = new Error("Identity not found")
		err.status = 404
		throw err
	}
	return {
		identity: updated,
		identities: db.users.listIdentities(authActor.userId)
	}
}
