import { initiateChallenge, timingSafeEqualOtp, generateOtp, dispatchChallengeNotification, maskIdentifier } from "./auth.js"
import { createError, requireAuthActor } from "./errors.js"

export function get ({ db, actor } = {}) {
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
		throw createError("User not found", 404)
	}
	const identities = db.users.listIdentities(user.id)
	return {
		...user,
		identities
	}
}

export function update ({ db, actor, username, required_factors } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
		throw createError("Cannot update account for synthetic admin session", 400)
	}
	if (username === undefined && required_factors === undefined) {
		throw createError("At least one of 'username' or 'required_factors' is required", 400)
	}
	try {
		let updated = null
		if (username !== undefined) {
			updated = db.users.updateProfile(authActor.userId, { username })
		}
		if (required_factors !== undefined) {
			updated = db.users.updateSecuritySettings(authActor.userId, { required_factors })
		}
		return {
			...(updated || db.users.get(authActor.userId)),
			identities: db.users.listIdentities(authActor.userId)
		}
	} catch (err) {
		err.status = err.status || 400
		throw err
	}
}

export function listIdentities ({ db, actor } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) return []
	return db.users.listIdentities(authActor.userId)
}

export async function requestIdentityLink ({ db, actor, authProviders, appName, appUrl, notifier, userAgent, ip, identifier, channel } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
		throw createError("User account required to link identity", 400)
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
		channel,
		userIdToLink: authActor.userId
	})
}

export async function verifyIdentityLink ({ db, actor, appName, appUrl, notifier, id, code, factor_id, merge = false } = {}) {
	const authActor = requireAuthActor(actor)
	if (!authActor.userId) {
		throw createError("User account required to verify identity link", 400)
	}
	if (!id) {
		throw createError("Challenge id is required", 400)
	}
	const nowIso = new Date().toISOString()
	const row = db.sessions.getRaw(id)
	if (!row || row.type !== "challenge" || (row.expires_at && row.expires_at <= nowIso)) {
		if (row) db.sessions.deleteChallenge(id)
		throw createError("Challenge not found or expired", 404)
	}
	const meta = row.meta ? JSON.parse(row.meta) : {}
	const verifiedList = row.verified_identities ? JSON.parse(row.verified_identities) : []
	if (!meta.user_id_to_link || meta.user_id_to_link !== authActor.userId) {
		throw createError("Challenge does not belong to current user", 403)
	}
	if (factor_id && !code) {
		const sourceUserId = meta.conflict_user_id || row.user_id
		const sourceIdentities = sourceUserId ? db.users.listIdentities(sourceUserId) : []
		const target = sourceIdentities.find(function (i) { return i.id === factor_id })
		if (!target) {
			throw createError("Selected authentication factor not found", 404)
		}
		const newCode = generateOtp()
		meta.code = newCode
		meta.attempts = 0
		meta.active_factor = { provider: target.provider, identifier: target.identifier }
		db.sessions.updateChallenge(id, { meta })
		await dispatchChallengeNotification({ appName, appUrl, notifier }, {
			provider: target.provider,
			identifier: target.identifier,
			code: newCode,
			sessionId: id,
			isLink: true
		})
		return {
			id,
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
			throw createError("Challenge id and verification code are required", 400)
		}
		if (!timingSafeEqualOtp(code, meta.code)) {
			meta.attempts = (meta.attempts || 0) + 1
			if (meta.attempts >= 5) {
				db.sessions.deleteChallenge(id)
			} else {
				db.sessions.updateChallenge(id, { meta })
			}
			throw createError("Invalid verification code", 401)
		}
		if (!alreadyVerifiedActive) {
			verifiedList.push({
				provider: activeFactor.provider,
				identifier: activeFactor.identifier,
				verified_at: nowIso
			})
			db.sessions.updateChallenge(id, { verified_identities: verifiedList })
		}
	}
	const primaryFactor = meta.primary_factor || verifiedList[0] || activeFactor
	try {
		const updatedUser = db.users.ensureUserAndIdentity(primaryFactor.provider, primaryFactor.identifier, authActor.userId)
		db.sessions.deleteChallenge(id)
		return {
			status: "linked",
			user: updatedUser,
			identities: db.users.listIdentities(authActor.userId)
		}
	} catch (err) {
		if (err.code === "IDENTITY_CONFLICT" && err.existingUserId) {
			if (!merge) {
				const conflictErr = createError("Identity is already linked to another account. Pass merge: true to merge accounts.", 409)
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
				db.sessions.updateChallenge(id, {
					verified_identities: verifiedList,
					meta
				})
				const mfaErr = createError("Target account requires multi-factor authentication; verify remaining factors before merging", 403)
				mfaErr.code = "MFA_REQUIRED"
				mfaErr.required_factors = requiredFactors
				mfaErr.verified_count = verifiedSourceCount
				mfaErr.available_factors = remaining
				throw mfaErr
			}
			const mergedUser = db.users.mergeUsers(err.existingUserId, authActor.userId)
			db.sessions.deleteChallenge(id)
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

export function unlinkIdentity ({ db, actor, identityId } = {}) {
	const authActor = requireAuthActor(actor)
	if (!identityId) {
		throw createError("identityId is required", 400)
	}
	try {
		const deleted = db.users.unlinkIdentity(authActor.userId, identityId)
		if (!deleted) {
			throw createError("Identity not found", 404)
		}
		return {
			ok: true,
			deleted: identityId,
			identities: db.users.listIdentities(authActor.userId)
		}
	} catch (err) {
		err.status = err.status || 400
		throw err
	}
}

export function updateIdentity ({ db, actor, identityId, is_contact, is_profile, config } = {}) {
	const authActor = requireAuthActor(actor)
	if (!identityId) {
		throw createError("identityId is required", 400)
	}
	const updated = db.users.updateIdentity(authActor.userId, identityId, { is_contact, is_profile, config })
	if (!updated) {
		throw createError("Identity not found", 404)
	}
	return {
		identity: updated,
		identities: db.users.listIdentities(authActor.userId)
	}
}
