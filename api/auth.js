import { normalizeEmail, sendMail } from "../util.js"
import { createError, hasCapability } from "./errors.js"

export {
	requestSignin,
	pollSignin,
	verifySession,
	getStatus,
	listSessions,
	deleteSession,
	resolveAuthToken,
	toolDefinitions
}

async function requestSignin ({ db, email, appName = "", appUrl = "http://localhost:8080", ip = null, ua = "API" } = {}) {
	const normalized = normalizeEmail(email)
	if (!normalized) {
		throw createError("Valid email address is required.", 400)
	}
	const session = db.sessions.create({
		identifier: normalized,
		channel: "email",
		ip: ip,
		ua: ua
	})
	try {
		await sendMail({
			to: normalized,
			subject: `Sign in to ${appName || "the platform"}`,
			text: `Click here to finish signing in: ${appUrl}/api/verify/${session.id}`
		})
	} catch (mailErr) {
		console.log(`[Auth] Verification link for ${normalized}: ${appUrl}/api/verify/${session.id}`)
	}
	return {
		status: "pending",
		sessionId: session.id,
		pollUrl: `${appUrl}/api/signin/${session.id}`,
		message: `Verification link sent to: ${normalized}`
	}
}

function pollSignin ({ db, sessionId } = {}) {
	if (!sessionId) {
		throw createError("Session ID is required.", 400)
	}
	const session = db.sessions.get(sessionId)
	if (!session) {
		throw createError("Session not found or expired.", 404)
	}
	if (session.verified) {
		return {
			status: "verified",
			token: session.token,
			email: session.email || session.identifier,
			sessionId: session.id,
			message: "Authentication successful."
		}
	}
	return {
		status: "pending",
		sessionId: session.id,
		message: "Verification still pending. Please click the magic link in your email."
	}
}

function verifySession ({ db, sessionId } = {}) {
	if (!sessionId) {
		throw createError("Session ID is required.", 400)
	}
	const session = db.sessions.get(sessionId)
	if (!session) {
		throw createError("Invalid or expired verification link.", 404)
	}
	let user = db.users.getByEmail(session.identifier)
	if (!user) {
		user = db.users.findOrCreateByEmail(session.identifier)
	}
	db.sessions.verify({ id: session.id, userId: user.id })
	return {
		ok: true,
		token: session.token,
		user: user,
		session: session
	}
}

function getStatus ({ actor } = {}) {
	if (!actor) {
		return {
			authenticated: false,
			mode: "public",
			message: "Unauthenticated. Use request_signin to sign in via magic link."
		}
	}
	return {
		authenticated: true,
		user: {
			id: actor.id,
			email: actor.email,
			capabilities: actor.capabilities || []
		}
	}
}

function listSessions ({ db, actor, all, all_users, allUsers, user, user_id, userId } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	const isAdmin = hasCapability(actor, "admin")
	const isAll = Boolean(all === true || all === "true" || all_users === true || all_users === "true" || allUsers === true || allUsers === "true")
	const targetUser = (user || user_id || userId) || undefined
	if (isAll && !isAdmin) {
		throw createError("Forbidden: Listing sessions for all users is restricted to admin users.", 403)
	}
	if (targetUser && targetUser !== actor.id && !isAdmin) {
		throw createError("Forbidden: Listing sessions for other users is restricted to admin users.", 403)
	}
	if (isAdmin && isAll) {
		return db.sessions ? (db.sessions.listAllVerified ? db.sessions.listAllVerified() : db.sessions.listVerifiedByUserId(actor.id)) : []
	}
	if (isAdmin && targetUser) {
		return db.sessions ? db.sessions.listVerifiedByUserId(targetUser) : []
	}
	return db.sessions ? db.sessions.listVerifiedByUserId(actor.id) : []
}

function deleteSession ({ db, actor, sessionId, id, token } = {}) {
	if (!actor) {
		throw createError("Unauthorized. Please provide a valid auth token.", 401)
	}
	const targetSessionId = sessionId || id
	if (targetSessionId) {
		const existing = db.sessions ? db.sessions.get(targetSessionId) : null
		if (!existing) {
			throw createError("Session not found", 404)
		}
		if (existing.userId !== actor.id && existing.user_id !== actor.id && !hasCapability(actor, "admin")) {
			throw createError("Forbidden: Cannot delete other user's session", 403)
		}
		if (db.sessions && typeof db.sessions.deleteById === "function") {
			db.sessions.deleteById(targetSessionId)
		} else if (db.sessions && typeof db.sessions.delete === "function") {
			db.sessions.delete(targetSessionId)
		}
		return { ok: true, deleted: targetSessionId }
	}
	const targetToken = token || actor.sessionToken
	if (targetToken) {
		const existing = db.sessions ? db.sessions.getByToken(targetToken) : null
		if (existing && existing.userId !== actor.id && existing.user_id !== actor.id && !hasCapability(actor, "admin")) {
			throw createError("Forbidden: Cannot delete other user's session", 403)
		}
		if (db.sessions && typeof db.sessions.deleteByToken === "function") {
			db.sessions.deleteByToken(targetToken)
		}
		return { ok: true, deleted: targetToken }
	}
	throw createError("Session ID or token is required to delete session", 400)
}

function resolveAuthToken ({ db, token, adminKey, appSlugLower = "app" } = {}) {
	if (!token) return null
	const trimmed = String(token).trim()
	if (adminKey && trimmed === adminKey) {
		const adminEmail = `admin@${appSlugLower}.local`
		let adminUser = db?.users?.get("admin") || db?.users?.getByEmail(adminEmail)
		if (!adminUser && db?.users?.create) {
			try {
				adminUser = db.users.create({ id: "admin", email: adminEmail, capabilities: ["admin"] })
			} catch (e) {
				adminUser = db.users.getByEmail(adminEmail)
			}
		}
		return {
			id: adminUser ? adminUser.id : "admin",
			email: adminEmail,
			capabilities: ["admin"]
		}
	}
	const session = db.sessions.getByToken(trimmed)
	if (session && session.verified) {
		const capabilities = Array.isArray(session.user?.capabilities)
			? session.user.capabilities
			: (Array.isArray(session.capabilities) ? session.capabilities : [])
		return {
			id: session.userId,
			email: session.email || session.identifier,
			sessionToken: session.token,
			capabilities: capabilities,
			user: session.user || { id: session.userId, email: session.email, capabilities }
		}
	}
	return null
}

const toolDefinitions = [
	{
		name: "request_signin",
		description: "Send a magic sign-in verification link to the user's email address.",
		inputSchema: {
			type: "object",
			properties: {
				email: {
					type: "string",
					description: "The user's email address."
				}
			},
			required: ["email"]
		},
		outputSchema: {
			type: "object",
			properties: {
				status: { type: "string" },
				sessionId: { type: "string" },
				message: { type: "string" }
			},
			required: ["status", "sessionId"]
		}
	},
	{
		name: "poll_signin",
		description: "Poll or check the status of a pending magic link sign-in request.",
		inputSchema: {
			type: "object",
			properties: {
				sessionId: {
					type: "string",
					description: "The sign-in sessionId returned by request_signin."
				}
			},
			required: ["sessionId"]
		},
		outputSchema: {
			type: "object",
			properties: {
				status: { type: "string" },
				token: { type: "string" },
				email: { type: "string" },
				sessionId: { type: "string" },
				message: { type: "string" }
			},
			required: ["status"]
		}
	},
	{
		name: "auth_status",
		description: "Check the authentication status and active user info for the current session.",
		inputSchema: {
			type: "object",
			properties: {}
		},
		outputSchema: {
			type: "object",
			properties: {
				authenticated: { type: "boolean" },
				user: {
					type: "object",
					properties: {
						id: { type: "string" },
						email: { type: "string" },
						capabilities: { type: "array", items: { type: "string" } }
					}
				},
				mode: { type: "string" },
				message: { type: "string" }
			},
			required: ["authenticated"]
		}
	},
	{
		name: "list_sessions",
		description: "List active verified sessions for the authenticated user.",
		inputSchema: {
			type: "object",
			properties: {
				all: {
					type: "boolean",
					description: "Admin only: List active sessions across all users (default: false)."
				},
				user_id: {
					type: "string",
					description: "Admin only: Filter sessions for a specific user ID."
				}
			}
		},
		outputSchema: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "string" },
					token: { type: "string" },
					channel: { type: "string" },
					identifier: { type: "string" },
					ip: { type: ["string", "null"] },
					ua: { type: ["string", "null"] },
					created: { type: "string" },
					verified: { type: ["string", "null"] }
				},
				required: ["id", "token"]
			}
		}
	},
	{
		name: "delete_session",
		description: "Revoke / delete an active session by session ID or token (defaults to current session).",
		inputSchema: {
			type: "object",
			properties: {
				sessionId: {
					type: "string",
					description: "Optional session ID to revoke."
				},
				token: {
					type: "string",
					description: "Optional session token to revoke."
				}
			}
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				deleted: { type: "string" }
			},
			required: ["ok", "deleted"]
		}
	}
]
