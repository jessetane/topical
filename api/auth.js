import crypto from "node:crypto"
import * as defaultDb from "../db/index.js"
import { normalizeEmail, normalizePhone, sendMail, sendSms, setCookie, getCookies } from "../util.js"

export function getConfiguredAuthProviders (ctx = {}) {
	if (Array.isArray(ctx.authProviders) && ctx.authProviders.length > 0) {
		return ctx.authProviders.map(function (p) { return String(p).trim().toLowerCase() }).filter(Boolean)
	}
	if (typeof ctx.authProviders === "string" && ctx.authProviders.trim()) {
		return ctx.authProviders.split(",").map(function (p) { return p.trim().toLowerCase() }).filter(Boolean)
	}
	const raw = process.env.AUTH_PROVIDERS || "email"
	return raw.split(",").map(function (p) { return p.trim().toLowerCase() }).filter(Boolean)
}

export function detectProvider (identifier) {
	if (!identifier || typeof identifier !== "string") return null
	const trimmed = identifier.trim()
	if (trimmed.includes("@")) {
		const email = normalizeEmail(trimmed)
		return email ? { provider: "email", identifier: email } : null
	}
	const phone = normalizePhone(trimmed)
	if (phone) {
		return { provider: "phone", identifier: phone }
	}
	return null
}

export function maskIdentifier (provider, identifier) {
	if (!identifier) return ""
	if (provider === "email") {
		const [local, domain] = identifier.split("@")
		if (!domain) return identifier
		if (local.length <= 2) return `${local[0] || "*"}***@${domain}`
		return `${local[0]}***${local[local.length - 1]}@${domain}`
	}
	if (provider === "phone") {
		if (identifier.length <= 4) return "****"
		return `***-***-${identifier.slice(-4)}`
	}
	return identifier
}

export function generateOtp () {
	return String(crypto.randomInt(100000, 1000000))
}

export function timingSafeEqualOtp (submittedCode, expectedCode) {
	if (!submittedCode || !expectedCode) return false
	const strA = String(submittedCode).trim()
	const strB = String(expectedCode).trim()
	const bufA = Buffer.from(strA)
	const bufB = Buffer.from(strB)
	if (bufA.byteLength !== bufB.byteLength) return false
	return crypto.timingSafeEqual(bufA, bufB)
}

export function sanitizeReturnTo (returnTo) {
	if (!returnTo || typeof returnTo !== "string") return null
	const trimmed = returnTo.trim()
	if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null
	return trimmed
}

export async function dispatchChallengeNotification (ctx, { provider, identifier, code, sessionId, returnTo = null, isLink = false }) {
	const appName = ctx.appName || process.env.APP_NAME || "Topical"
	const appUrl = (ctx.appUrl || process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "")
	let magicUrl = `${appUrl}/auth?id=${encodeURIComponent(sessionId)}&code=${encodeURIComponent(code)}`
	if (returnTo) {
		magicUrl += `&return_to=${encodeURIComponent(returnTo)}`
	}
	if (ctx.notifier && typeof ctx.notifier.sendChallenge === "function") {
		await ctx.notifier.sendChallenge({ provider, identifier, code, sessionId, magicUrl, returnTo, isLink, appName, appUrl })
		return
	}
	if (ctx.notifier && typeof ctx.notifier.sendMagicLink === "function" && provider === "email") {
		await ctx.notifier.sendMagicLink({ to: identifier, email: identifier, code, sessionId, url: magicUrl, verifyUrl: magicUrl, returnTo, appName, appUrl })
		return
	}
	if (provider === "email") {
		if (!process.env.MAILGUN_DOMAIN || !process.env.MAILGUN_API_KEY) {
			console.log(`[AUTH EMAIL DEV] To: ${identifier} | Code: ${code} | Link: ${magicUrl}`)
			return
		}
		const subject = isLink ? `Verify identity on ${appName}: ${code}` : `Sign in to ${appName}: ${code}`
		const text = `Your ${appName} verification code is: ${code}\n\nOr click to verify:\n${magicUrl}\n`
		await sendMail({ to: identifier, subject, text, appName })
		return
	}
	if (provider === "phone") {
		const body = `Your ${appName} verification code is ${code}`
		await sendSms({ to: identifier, body })
	}
}

function getDb (ctx) {
	return (ctx && ctx.db) ? ctx.db : defaultDb
}

function getSqlite (ctx) {
	const db = getDb(ctx)
	return db.sqlite || defaultDb.sqlite
}

export async function initiateChallenge (ctx, { identifier, channel, return_to = null, userIdToLink = null }) {
	const sqlite = getSqlite(ctx)
	const db = getDb(ctx)
	const enabledProviders = getConfiguredAuthProviders(ctx)
	const detected = detectProvider(identifier)
	if (!detected) {
		const err = new Error("Invalid email address or phone number")
		err.status = 400
		throw err
	}
	const provider = channel ? String(channel).toLowerCase() : detected.provider
	if (!enabledProviders.includes(provider)) {
		const err = new Error(`Authentication provider '${provider}' is not enabled. Enabled providers: ${enabledProviders.join(", ")}`)
		err.status = 400
		throw err
	}
	const normId = detected.identifier
	const code = generateOtp()
	const sessionId = crypto.randomBytes(24).toString("hex")
	const now = new Date()
	const nowIso = now.toISOString()
	const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString()
	const existingUser = db.users.getUserByIdentifier(provider, normId)
	const safeReturnTo = sanitizeReturnTo(return_to)
	const meta = {
		code,
		attempts: 0,
		active_factor: { provider, identifier: normId },
		user_id_to_link: userIdToLink || null,
		return_to: safeReturnTo
	}
	sqlite.prepare(`
		INSERT INTO sessions (id, user_id, token, type, channel, identifier, verified_identities, meta, user_agent, ua, ip, created, created_at, expires_at)
		VALUES (?, ?, ?, 'challenge', ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?)
	`).run(
		sessionId,
		existingUser ? existingUser.id : (userIdToLink || null),
		sessionId,
		provider,
		normId,
		JSON.stringify(meta),
		ctx.userAgent || null,
		ctx.userAgent || null,
		ctx.ip || null,
		nowIso,
		nowIso,
		expiresAt
	)
	await dispatchChallengeNotification(ctx, { provider, identifier: normId, code, sessionId, returnTo: safeReturnTo, isLink: Boolean(userIdToLink) })
	return {
		id: sessionId,
		session_id: sessionId,
		status: "pending",
		provider,
		identifier: maskIdentifier(provider, normId),
		return_to: safeReturnTo || undefined,
		expires_at: expiresAt,
		dev_code: process.env.NODE_ENV === "test" || !process.env.MAILGUN_API_KEY ? code : undefined
	}
}

export function inspectChallenge (ctx, { id }) {
	const sqlite = getSqlite(ctx)
	const db = getDb(ctx)
	if (!id) {
		const err = new Error("Challenge id is required")
		err.status = 400
		throw err
	}
	const nowIso = new Date().toISOString()
	const row = sqlite.prepare("SELECT * FROM sessions WHERE id = ? AND type IN ('challenge', 'cookie', 'bearer')").get(id)
	if (!row) {
		const err = new Error("Challenge not found or expired")
		err.status = 404
		throw err
	}
	let meta = {}
	try { meta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { meta = {} }
	if (row.type !== "challenge") {
		const user = row.user_id ? db.users.get(row.user_id) : null
		return {
			id: row.id,
			status: "authenticated",
			verified: true,
			token: row.token || row.id,
			return_to: meta.return_to || undefined,
			user
		}
	}
	if (row.expires_at && row.expires_at <= nowIso) {
		sqlite.prepare("DELETE FROM sessions WHERE id = ?").run(id)
		const err = new Error("Challenge expired")
		err.status = 404
		throw err
	}
	let verifiedIdentities = []
	try { verifiedIdentities = row.verified_identities ? JSON.parse(row.verified_identities) : [] } catch (e) { verifiedIdentities = [] }
	const user = row.user_id ? db.users.get(row.user_id) : null
	const requiredFactors = user ? Math.max(1, Number(user.required_factors) || 1) : 1
	let availableFactors = []
	if (user && verifiedIdentities.length > 0 && verifiedIdentities.length < requiredFactors) {
		const allIdentities = db.users.listIdentities(user.id)
		const verifiedSet = new Set(verifiedIdentities.map(function (v) { return `${v.provider}:${v.identifier}` }))
		availableFactors = allIdentities
			.filter(function (i) { return !verifiedSet.has(`${i.provider}:${i.identifier}`) })
			.map(function (i) {
				return {
					id: i.id,
					provider: i.provider,
					masked: maskIdentifier(i.provider, i.identifier)
				}
			})
	}
	const activeFactor = meta.active_factor || { provider: row.channel, identifier: row.identifier }
	return {
		id: row.id,
		status: verifiedIdentities.length > 0 ? "mfa_required" : "pending",
		verified: false,
		provider: activeFactor.provider,
		identifier: maskIdentifier(activeFactor.provider, activeFactor.identifier),
		verified_count: verifiedIdentities.length,
		required_factors: requiredFactors,
		available_factors: availableFactors,
		return_to: meta.return_to || undefined,
		expires_at: row.expires_at
	}
}

export async function updateOrVerifyChallenge (ctx, { id, code, factor_id }) {
	const sqlite = getSqlite(ctx)
	const db = getDb(ctx)
	if (!id) {
		const err = new Error("Challenge id is required")
		err.status = 400
		throw err
	}
	const nowIso = new Date().toISOString()
	const row = sqlite.prepare("SELECT * FROM sessions WHERE id = ?").get(id)
	if (!row || (row.expires_at && row.expires_at <= nowIso)) {
		if (row) sqlite.prepare("DELETE FROM sessions WHERE id = ?").run(id)
		const err = new Error("Challenge not found or expired")
		err.status = 404
		throw err
	}
	let meta = {}
	try { meta = row.meta ? JSON.parse(row.meta) : {} } catch (e) { meta = {} }
	if (row.type !== "challenge") {
		const user = row.user_id ? db.users.get(row.user_id) : null
		return {
			status: "authenticated",
			verified: true,
			token: row.token || row.id,
			session_id: row.id,
			return_to: meta.return_to || undefined,
			user
		}
	}
	let verifiedIdentities = []
	try { verifiedIdentities = row.verified_identities ? JSON.parse(row.verified_identities) : [] } catch (e) { verifiedIdentities = [] }
	if (factor_id && !code) {
		if (!row.user_id) {
			const err = new Error("Cannot select secondary factor before primary factor is verified")
			err.status = 400
			throw err
		}
		const identities = db.users.listIdentities(row.user_id)
		const target = identities.find(function (i) { return i.id === factor_id })
		if (!target) {
			const err = new Error("Selected authentication factor not found")
			err.status = 404
			throw err
		}
		const newCode = generateOtp()
		meta.code = newCode
		meta.attempts = 0
		meta.active_factor = { provider: target.provider, identifier: target.identifier }
		sqlite.prepare("UPDATE sessions SET channel = ?, identifier = ?, meta = ? WHERE id = ?")
			.run(target.provider, target.identifier, JSON.stringify(meta), id)
		await dispatchChallengeNotification(ctx, {
			provider: target.provider,
			identifier: target.identifier,
			code: newCode,
			sessionId: id,
			returnTo: meta.return_to || null
		})
		return {
			id,
			status: "mfa_required",
			provider: target.provider,
			identifier: maskIdentifier(target.provider, target.identifier),
			return_to: meta.return_to || undefined,
			dev_code: process.env.NODE_ENV === "test" || !process.env.MAILGUN_API_KEY ? newCode : undefined
		}
	}
	if (!code) {
		const err = new Error("Verification code is required")
		err.status = 400
		throw err
	}
	if (!timingSafeEqualOtp(code, meta.code)) {
		meta.attempts = (meta.attempts || 0) + 1
		if (meta.attempts >= 5) {
			sqlite.prepare("DELETE FROM sessions WHERE id = ?").run(id)
			const err = new Error("Too many invalid verification attempts; challenge cancelled")
			err.status = 401
			throw err
		}
		sqlite.prepare("UPDATE sessions SET meta = ? WHERE id = ?").run(JSON.stringify(meta), id)
		const err = new Error("Invalid verification code")
		err.status = 401
		throw err
	}
	const activeFactor = meta.active_factor || { provider: row.channel, identifier: row.identifier }
	const alreadyVerified = verifiedIdentities.some(function (v) {
		return v.provider === activeFactor.provider && v.identifier === activeFactor.identifier
	})
	if (!alreadyVerified) {
		verifiedIdentities.push({
			provider: activeFactor.provider,
			identifier: activeFactor.identifier,
			verified_at: nowIso
		})
	}
	let user = row.user_id ? db.users.get(row.user_id) : db.users.getUserByIdentifier(activeFactor.provider, activeFactor.identifier)
	if (!user) {
		user = db.users.ensureUserAndIdentity(activeFactor.provider, activeFactor.identifier)
	}
	const requiredFactors = Math.max(1, Number(user.required_factors) || 1)
	if (verifiedIdentities.length < requiredFactors) {
		const allIdentities = db.users.listIdentities(user.id)
		const verifiedSet = new Set(verifiedIdentities.map(function (v) { return `${v.provider}:${v.identifier}` }))
		const remaining = allIdentities.filter(function (i) { return !verifiedSet.has(`${i.provider}:${i.identifier}`) })
		if (remaining.length > 0) {
			meta.code = null
			sqlite.prepare("UPDATE sessions SET user_id = ?, verified_identities = ?, meta = ? WHERE id = ?")
				.run(user.id, JSON.stringify(verifiedIdentities), JSON.stringify(meta), id)
			return {
				id,
				status: "mfa_required",
				verified: false,
				verified_count: verifiedIdentities.length,
				required_factors: requiredFactors,
				return_to: meta.return_to || undefined,
				available_factors: remaining.map(function (i) {
					return {
						id: i.id,
						provider: i.provider,
						masked: maskIdentifier(i.provider, i.identifier)
					}
				})
			}
		}
	}
	const sessionExpiresAt = new Date(Date.now() + 30 * 86400 * 1000).toISOString()
	const token = row.token || id
	const returnTo = meta.return_to || undefined
	sqlite.prepare(`
		UPDATE sessions
		SET user_id = ?, token = ?, type = 'cookie', verified = ?, last_active_at = ?, expires_at = ?, verified_identities = ?, meta = '{}'
		WHERE id = ?
	`).run(user.id, token, nowIso, nowIso, sessionExpiresAt, JSON.stringify(verifiedIdentities), id)
	if (ctx.res) {
		setCookie(ctx.res, "session_id", id, { maxAge: 30 * 86400, path: "/", httpOnly: true, sameSite: "Lax" })
	}
	return {
		id,
		session_id: id,
		token,
		status: "authenticated",
		verified: true,
		return_to: returnTo,
		user: db.users.get(user.id)
	}
}

export function cancelChallenge (ctx, { id }) {
	const sqlite = getSqlite(ctx)
	if (!id) {
		const err = new Error("Challenge id is required")
		err.status = 400
		throw err
	}
	sqlite.prepare("DELETE FROM sessions WHERE id = ? AND type = 'challenge'").run(id)
	return { ok: true, deleted: id }
}

export function status (ctx) {
	const db = getDb(ctx)
	const enabledProviders = getConfiguredAuthProviders(ctx)
	const actor = ctx.actor || null
	if (!actor || (!actor.userId && !actor.isAdmin)) {
		return {
			authenticated: false,
			mode: "public",
			user: null,
			providers: enabledProviders
		}
	}
	if (actor.isAdmin && !actor.userId) {
		return {
			authenticated: true,
			isAdmin: true,
			user: {
				id: "admin",
				username: "admin",
				email: null,
				display_name: "Administrator",
				required_factors: 1,
				capabilities: ["admin", "paid"]
			},
			providers: enabledProviders
		}
	}
	const user = db.users.get(actor.userId)
	return {
		authenticated: Boolean(user),
		isAdmin: Boolean(actor.isAdmin || (user && user.capabilities && user.capabilities.includes("admin"))),
		user: user || null,
		session_id: actor.sessionId || null,
		providers: enabledProviders
	}
}

export function resolveActorFromRequest (req, options = {}) {
	const db = options.db || defaultDb
	const adminKey = options.adminKey !== undefined ? options.adminKey : process.env.ADMIN_API_KEY
	const headers = (req && req.headers) || {}
	let rawToken = null
	let sessionCookieId = null
	const authHeader = headers.authorization || headers.Authorization
	if (authHeader && typeof authHeader === "string") {
		const m = authHeader.match(/^Bearer\s+(.+)$/i)
		if (m) rawToken = m[1].trim()
	}
	const cookies = getCookies(req)
	if (cookies.session_id) {
		sessionCookieId = cookies.session_id
	}
	if (!rawToken && headers["x-api-key"]) {
		rawToken = String(headers["x-api-key"]).trim()
	}
	if (adminKey && rawToken && rawToken === adminKey) {
		return {
			id: "",
			userId: "",
			username: "admin",
			email: null,
			isAdmin: true,
			capabilities: ["admin", "paid"],
			token: rawToken,
			sessionId: null
		}
	}
	const lookupToken = rawToken || sessionCookieId
	if (!lookupToken) return null
	const session = db.sessions.getSession(lookupToken)
	if (!session || !session.user_id) return null
	db.sessions.touchSession(session.id)
	const caps = Array.isArray(session.capabilities) ? session.capabilities : []
	const isAdmin = caps.includes("admin")
	return {
		id: session.user_id,
		userId: session.user_id,
		username: session.username || "",
		email: session.email || session.identifier || null,
		display_name: session.display_name || "",
		isAdmin,
		capabilities: caps,
		token: rawToken || session.token || session.id,
		sessionId: session.id
	}
}
