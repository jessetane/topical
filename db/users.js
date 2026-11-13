import crypto from "node:crypto"

export const VALID_CAPABILITIES = ["admin", "paid"]

export function generateUserId () {
	return crypto.randomBytes(12).toString("base64url")
}

export function generateDefaultUsername (id, email = null) {
	if (email && typeof email === "string") {
		const prefix = email.split("@")[0].replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase()
		if (prefix.length >= 2) {
			return prefix.slice(0, 24)
		}
	}
	return "user_" + String(id).replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase()
}

export function validateUsername (username) {
	if (!username || typeof username !== "string") {
		throw new Error("Username is required")
	}
	const trimmed = username.trim()
	if (!/^[a-zA-Z0-9_-]{2,32}$/.test(trimmed)) {
		throw new Error("Invalid username: must be 2-32 alphanumeric, underscore, or hyphen characters")
	}
	return trimmed
}

export function normalizeCapabilities (capabilities) {
	let list = []
	if (Array.isArray(capabilities)) {
		list = capabilities
	} else if (typeof capabilities === "string") {
		try {
			const parsed = JSON.parse(capabilities)
			if (Array.isArray(parsed)) list = parsed
		} catch (e) {
			list = []
		}
	}
	const seen = new Set()
	const valid = []
	for (const cap of list) {
		const normalized = String(cap).trim().toLowerCase()
		if (normalized && !seen.has(normalized)) {
			seen.add(normalized)
			valid.push(normalized)
		}
	}
	return valid
}

export function isAdmin (user) {
	if (!user) return false
	if (Boolean(user.isAdmin)) return true
	const caps = normalizeCapabilities(user.capabilities)
	return caps.includes("admin")
}

export function hasCapability (user, capability) {
	if (!user) return false
	const cap = String(capability || "").trim().toLowerCase()
	if (isAdmin(user)) {
		if (cap === "admin" || cap === "paid") return true
		return true
	}
	const caps = normalizeCapabilities(user.capabilities)
	return caps.includes(cap)
}

export function isPaid (user) {
	return hasCapability(user, "paid")
}

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			username TEXT UNIQUE NOT NULL,
			email TEXT,
			required_factors INTEGER NOT NULL DEFAULT 1,
			capabilities TEXT NOT NULL DEFAULT '[]',
			created TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE TABLE IF NOT EXISTS user_identities (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			provider TEXT NOT NULL,
			identifier TEXT NOT NULL,
			is_contact INTEGER NOT NULL DEFAULT 0,
			is_profile INTEGER NOT NULL DEFAULT 0,
			verified_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
			config TEXT DEFAULT '{}',
			created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
			UNIQUE(provider, identifier)
		);
		CREATE INDEX IF NOT EXISTS idx_user_identities_user_id ON user_identities(user_id);
		CREATE INDEX IF NOT EXISTS idx_user_identities_lookup ON user_identities(provider, identifier);
		CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
	`)
	const userCols = db.prepare("PRAGMA table_info(users)").all().map(function (c) { return c.name })
	if (userCols.includes("username")) {
		db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);")
	}
}

export function normalizeUser (db, row, preloadedIdentities = null) {
	if (!row) return null
	let primaryEmail = row.email || null
	let primaryIdentifier = row.email || null
	let identities = preloadedIdentities
	if (!identities && db) {
		try {
			identities = db.prepare(`
				SELECT provider, identifier, is_contact, is_profile
				FROM user_identities
				WHERE user_id = ?
				ORDER BY is_profile DESC, is_contact DESC, created_at ASC
			`).all(row.id)
		} catch (e) {
			identities = []
		}
	}
	if (Array.isArray(identities) && identities.length > 0) {
		primaryIdentifier = identities[0].identifier
		const emailIdent = identities.find(function (i) { return i.provider === "email" })
		if (emailIdent) {
			primaryEmail = emailIdent.identifier
		}
	}
	const createdVal = row.created || row.created_at || new Date().toISOString()
	const createdAtVal = row.created_at || row.created || createdVal
	const { display_name: _omit, ...cleanRow } = row
	return {
		...cleanRow,
		email: primaryEmail,
		identifier: primaryIdentifier,
		required_factors: Number(row.required_factors || 1),
		capabilities: normalizeCapabilities(row.capabilities),
		created: createdVal,
		created_at: createdAtVal
	}
}

export function listIdentities (db, userId) {
	const rows = db.prepare(`
		SELECT id, user_id, provider, identifier, is_contact, is_profile, verified_at, config, created_at
		FROM user_identities
		WHERE user_id = ?
		ORDER BY created_at ASC
	`).all(userId)
	return rows.map(function (r) {
		let parsedConfig = {}
		try {
			parsedConfig = r.config ? JSON.parse(r.config) : {}
		} catch (e) {
			parsedConfig = {}
		}
		return {
			...r,
			is_contact: Boolean(r.is_contact),
			is_profile: Boolean(r.is_profile),
			config: parsedConfig
		}
	})
}

export function updateIdentity (db, userId, identityId, { is_contact, is_profile, config }) {
	const existing = db.prepare("SELECT * FROM user_identities WHERE id = ? AND user_id = ?").get(identityId, userId)
	if (!existing) return null
	if (is_contact === false) {
		const err = new Error("Contact cannot be unset directly; set another identity as contact instead")
		err.status = 400
		throw err
	}
	if (is_profile === false) {
		const err = new Error("Profile cannot be unset directly; set another identity as profile instead")
		err.status = 400
		throw err
	}
	db.exec("BEGIN")
	try {
		if (is_contact) {
			db.prepare("UPDATE user_identities SET is_contact = 0 WHERE user_id = ?").run(userId)
			db.prepare("UPDATE user_identities SET is_contact = 1 WHERE id = ? AND user_id = ?").run(identityId, userId)
		}
		if (is_profile) {
			db.prepare("UPDATE user_identities SET is_profile = 0 WHERE user_id = ?").run(userId)
			db.prepare("UPDATE user_identities SET is_profile = 1 WHERE id = ? AND user_id = ?").run(identityId, userId)
			if (existing.provider === "email") {
				db.prepare("UPDATE users SET email = ? WHERE id = ?").run(existing.identifier, userId)
			}
		}
		if (config !== undefined) {
			const configStr = typeof config === "string" ? config : JSON.stringify(config || {})
			db.prepare("UPDATE user_identities SET config = ? WHERE id = ? AND user_id = ?").run(configStr, identityId, userId)
		}
		db.exec("COMMIT")
	} catch (err) {
		db.exec("ROLLBACK")
		throw err
	}
	return listIdentities(db, userId).find(function (i) { return i.id === identityId }) || null
}

export function create (db, { id, email, username, required_factors = 1, capabilities = [] }) {
	const userId = id || generateUserId()
	const normalizedEmail = email ? String(email).trim().toLowerCase() : null
	let finalUsername = username ? validateUsername(username) : generateDefaultUsername(userId, normalizedEmail)
	const existingUsername = db.prepare("SELECT id FROM users WHERE username = ?").get(finalUsername)
	if (existingUsername && existingUsername.id !== userId) {
		if (!username) {
			finalUsername = finalUsername + "_" + crypto.randomBytes(2).toString("hex")
		} else {
			throw new Error(`Username '${finalUsername}' is already taken`)
		}
	}
	const capsJson = JSON.stringify(normalizeCapabilities(capabilities))
	const now = new Date().toISOString()
	const reqFactors = Math.max(1, Number(required_factors) || 1)
	db.prepare(`
		INSERT INTO users (id, username, email, required_factors, capabilities, created, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`).run(userId, finalUsername, normalizedEmail, reqFactors, capsJson, now, now)
	if (normalizedEmail) {
		const identId = crypto.randomUUID()
		db.prepare(`
			INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile, verified_at, created_at)
			VALUES (?, ?, 'email', ?, 1, 1, ?, ?)
			ON CONFLICT(provider, identifier) DO UPDATE SET user_id = excluded.user_id
		`).run(identId, userId, normalizedEmail, now, now)
	}
	return get(db, userId)
}

export function get (db, id) {
	if (!id) return null
	const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id)
	return normalizeUser(db, row)
}

export function getByEmail (db, email) {
	if (!email) return null
	const normalized = String(email).trim().toLowerCase()
	const ident = db.prepare("SELECT user_id FROM user_identities WHERE provider = 'email' AND identifier = ?").get(normalized)
	if (ident) {
		return get(db, ident.user_id)
	}
	const row = db.prepare("SELECT * FROM users WHERE email = ?").get(normalized)
	return normalizeUser(db, row)
}

export function getByUsername (db, username) {
	if (!username) return null
	const row = db.prepare("SELECT * FROM users WHERE username = ?").get(String(username).trim())
	return normalizeUser(db, row)
}

export function getUserByIdentifier (db, provider, identifier) {
	if (!provider || !identifier) return null
	const normalized = provider === "email" ? String(identifier).trim().toLowerCase() : String(identifier).trim()
	const row = db.prepare(`
		SELECT u.*
		FROM users u
		JOIN user_identities ui ON u.id = ui.user_id
		WHERE ui.provider = ? AND ui.identifier = ?
	`).get(provider, normalized)
	if (row) return normalizeUser(db, row)
	if (provider === "email") {
		return getByEmail(db, normalized)
	}
	return null
}

export function ensureUserAndIdentity (db, provider, identifier, userIdToLink = null) {
	const normalized = provider === "email" ? String(identifier).trim().toLowerCase() : String(identifier).trim()
	const existingIdentity = db.prepare("SELECT * FROM user_identities WHERE provider = ? AND identifier = ?").get(provider, normalized)
	const now = new Date().toISOString()
	if (userIdToLink) {
		if (existingIdentity) {
			if (existingIdentity.user_id !== userIdToLink) {
				const err = new Error("Identity is already linked to another user account")
				err.code = "IDENTITY_CONFLICT"
				err.existingUserId = existingIdentity.user_id
				throw err
			}
			return get(db, userIdToLink)
		}
		const hasContact = db.prepare("SELECT 1 FROM user_identities WHERE user_id = ? AND is_contact = 1").get(userIdToLink)
		const hasProfile = db.prepare("SELECT 1 FROM user_identities WHERE user_id = ? AND is_profile = 1").get(userIdToLink)
		const contactFlag = hasContact ? 0 : 1
		const profileFlag = hasProfile ? 0 : 1
		db.prepare(`
			INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile, verified_at, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`).run(crypto.randomUUID(), userIdToLink, provider, normalized, contactFlag, profileFlag, now, now)
		if (provider === "email") {
			db.prepare("UPDATE users SET email = COALESCE(email, ?) WHERE id = ?").run(normalized, userIdToLink)
		}
		return get(db, userIdToLink)
	}
	if (existingIdentity) {
		return get(db, existingIdentity.user_id)
	}
	if (provider === "email") {
		const legacyUser = db.prepare("SELECT * FROM users WHERE email = ?").get(normalized)
		if (legacyUser) {
			db.prepare(`
				INSERT OR IGNORE INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile, verified_at, created_at)
				VALUES (?, ?, 'email', ?, 1, 1, ?, ?)
			`).run(crypto.randomUUID(), legacyUser.id, normalized, now, now)
			return get(db, legacyUser.id)
		}
		return create(db, { email: normalized })
	}
	const newUser = create(db, {})
	db.prepare(`
		INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile, verified_at, created_at)
		VALUES (?, ?, ?, ?, 1, 1, ?, ?)
	`).run(crypto.randomUUID(), newUser.id, provider, normalized, now, now)
	return get(db, newUser.id)
}

export function unlinkIdentity (db, userId, identityId) {
	const user = get(db, userId)
	if (!user) throw new Error("User not found")
	const identities = listIdentities(db, userId)
	const target = identities.find(function (i) { return i.id === identityId })
	if (!target) return false
	const minRequired = Math.max(1, Number(user.required_factors) || 1)
	if (identities.length <= minRequired) {
		throw new Error(`Cannot remove identity: account requires at least ${minRequired} linked authentication factor(s).`)
	}
	const info = db.prepare("DELETE FROM user_identities WHERE id = ? AND user_id = ?").run(identityId, userId)
	if (info.changes > 0) {
		const remaining = db.prepare("SELECT id, provider, identifier, is_contact, is_profile FROM user_identities WHERE user_id = ? ORDER BY created_at ASC").all(userId)
		const remainingSameProvider = remaining.filter(function (i) { return i.provider === target.provider })
		if (remaining.length > 0) {
			if (!remaining.some(function (i) { return i.is_contact })) {
				const fallbackContact = remainingSameProvider[0] || remaining[0]
				db.prepare("UPDATE user_identities SET is_contact = 1 WHERE id = ?").run(fallbackContact.id)
			}
			if (!remaining.some(function (i) { return i.is_profile })) {
				const fallbackProfile = remainingSameProvider[0] || remaining[0]
				db.prepare("UPDATE user_identities SET is_profile = 1 WHERE id = ?").run(fallbackProfile.id)
			}
		}
		if (target.provider === "email") {
			const profileEmail = remainingSameProvider.find(function (i) { return i.is_profile })
			const nextEmail = profileEmail ? profileEmail.identifier : (remainingSameProvider.length > 0 ? remainingSameProvider[0].identifier : null)
			db.prepare("UPDATE users SET email = ? WHERE id = ?").run(nextEmail, userId)
		}
		return true
	}
	return false
}

export function updateSecuritySettings (db, userId, { required_factors }) {
	const user = get(db, userId)
	if (!user) throw new Error("User not found")
	const identities = listIdentities(db, userId)
	const reqFactors = Number(required_factors)
	if (!Number.isInteger(reqFactors) || reqFactors < 1) {
		throw new Error("required_factors must be an integer >= 1")
	}
	if (reqFactors > identities.length) {
		throw new Error(`Cannot require ${reqFactors} factors when only ${identities.length} identities are linked.`)
	}
	db.prepare("UPDATE users SET required_factors = ? WHERE id = ?").run(reqFactors, userId)
	return get(db, userId)
}

export function mergeUsers (db, sourceUserId, targetUserId) {
	if (!sourceUserId || !targetUserId || sourceUserId === targetUserId) {
		throw new Error("Invalid source or target user for merge")
	}
	const sourceUser = get(db, sourceUserId)
	const targetUser = get(db, targetUserId)
	if (!sourceUser || !targetUser) {
		throw new Error("Source or target user not found")
	}
	db.exec("BEGIN")
	try {
		const mergedCaps = normalizeCapabilities([...(targetUser.capabilities || []), ...(sourceUser.capabilities || [])])
		const mergedFactors = Math.max(Number(targetUser.required_factors || 1), Number(sourceUser.required_factors || 1))
		db.prepare("UPDATE users SET capabilities = ?, required_factors = ? WHERE id = ?")
			.run(JSON.stringify(mergedCaps), mergedFactors, targetUserId)
		const targetIdentIds = new Set(db.prepare("SELECT id FROM user_identities WHERE user_id = ?").all(targetUserId).map(function (r) { return r.id }))
		db.prepare(`
			DELETE FROM user_identities
			WHERE user_id = ? AND (provider, identifier) IN (
				SELECT provider, identifier FROM user_identities WHERE user_id = ?
			)
		`).run(sourceUserId, targetUserId)
		db.prepare("UPDATE user_identities SET user_id = ? WHERE user_id = ?").run(targetUserId, sourceUserId)
		const allIdentities = db.prepare("SELECT * FROM user_identities WHERE user_id = ? ORDER BY created_at ASC").all(targetUserId)
		if (allIdentities.length > 0) {
			const contactPicked = allIdentities.find(function (i) { return targetIdentIds.has(i.id) && i.is_contact })
				|| allIdentities.find(function (i) { return i.is_contact })
				|| allIdentities[0]
			const profilePicked = allIdentities.find(function (i) { return targetIdentIds.has(i.id) && i.is_profile })
				|| allIdentities.find(function (i) { return i.is_profile })
				|| allIdentities[0]
			db.prepare("UPDATE user_identities SET is_contact = 0, is_profile = 0 WHERE user_id = ?").run(targetUserId)
			db.prepare("UPDATE user_identities SET is_contact = 1 WHERE id = ?").run(contactPicked.id)
			db.prepare("UPDATE user_identities SET is_profile = 1 WHERE id = ?").run(profilePicked.id)
			const emailPicked = profilePicked.provider === "email"
				? profilePicked
				: allIdentities.find(function (i) { return i.provider === "email" })
			db.prepare("UPDATE users SET email = ? WHERE id = ?").run(emailPicked ? emailPicked.identifier : null, targetUserId)
		}
		const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function (t) { return t.name })
		function rewriteTopicRef (ref) {
			if (typeof ref !== "string") return ref
			if (ref.startsWith(`${sourceUserId}/`)) {
				return `${targetUserId}/${ref.slice(sourceUserId.length + 1)}`
			}
			return ref
		}
		if (tables.includes("topics")) {
			if (tables.includes("logs")) {
				db.prepare(`
					DELETE FROM logs
					WHERE owner_id = ? AND topic_id IN (SELECT id FROM topics WHERE owner_id = ?)
				`).run(sourceUserId, targetUserId)
			}
			db.prepare(`
				DELETE FROM topics
				WHERE owner_id = ? AND id IN (SELECT id FROM topics WHERE owner_id = ?)
			`).run(sourceUserId, targetUserId)
			db.prepare("UPDATE topics SET owner_id = ? WHERE owner_id = ?").run(targetUserId, sourceUserId)
			const allTopics = db.prepare("SELECT id, owner_id, dependencies, themes FROM topics").all()
			const updateTopicRefsStmt = db.prepare("UPDATE topics SET dependencies = ?, themes = ? WHERE owner_id = ? AND id = ?")
			for (const t of allTopics) {
				let changed = false
				let nextDepsStr = t.dependencies
				if (t.dependencies) {
					try {
						const parsedDeps = JSON.parse(t.dependencies)
						if (parsedDeps && typeof parsedDeps === "object" && !Array.isArray(parsedDeps)) {
							const rewrittenDeps = {}
							for (const [k, v] of Object.entries(parsedDeps)) {
								const nk = rewriteTopicRef(k)
								if (nk !== k) changed = true
								rewrittenDeps[nk] = v
							}
							if (changed) nextDepsStr = JSON.stringify(rewrittenDeps)
						}
					} catch (e) {}
				}
				let nextThemesStr = t.themes
				if (t.themes) {
					try {
						const parsedThemes = JSON.parse(t.themes)
						if (Array.isArray(parsedThemes)) {
							let themesChanged = false
							const rewrittenThemes = parsedThemes.map(function (th) {
								const nth = rewriteTopicRef(th)
								if (nth !== th) themesChanged = true
								return nth
							})
							if (themesChanged) {
								changed = true
								nextThemesStr = JSON.stringify(Array.from(new Set(rewrittenThemes)))
							}
						}
					} catch (e) {}
				}
				if (changed) {
					updateTopicRefsStmt.run(nextDepsStr, nextThemesStr, t.owner_id, t.id)
				}
			}
		}
		if (tables.includes("topic_state")) {
			db.prepare(`
				DELETE FROM topic_state
				WHERE owner_id = ? AND topic_id IN (SELECT topic_id FROM topic_state WHERE owner_id = ?)
			`).run(sourceUserId, targetUserId)
			db.prepare("UPDATE topic_state SET owner_id = ? WHERE owner_id = ?").run(targetUserId, sourceUserId)
			const allStates = db.prepare("SELECT topic_id, owner_id, factor_attribution FROM topic_state WHERE factor_attribution IS NOT NULL").all()
			const updateStateAttrStmt = db.prepare("UPDATE topic_state SET factor_attribution = ? WHERE owner_id = ? AND topic_id = ?")
			for (const s of allStates) {
				try {
					const parsedAttr = JSON.parse(s.factor_attribution)
					if (parsedAttr && typeof parsedAttr === "object" && !Array.isArray(parsedAttr)) {
						let changed = false
						const rewrittenAttr = {}
						for (const [k, v] of Object.entries(parsedAttr)) {
							const nk = rewriteTopicRef(k)
							if (nk !== k) changed = true
							rewrittenAttr[nk] = v
						}
						if (changed) {
							updateStateAttrStmt.run(JSON.stringify(rewrittenAttr), s.owner_id, s.topic_id)
						}
					}
				} catch (e) {}
			}
		}
		if (tables.includes("logs")) {
			db.prepare(`
				DELETE FROM logs
				WHERE owner_id = ? AND article_id IS NOT NULL AND EXISTS (
					SELECT 1 FROM logs t
					WHERE t.owner_id = ? AND t.article_id = logs.article_id AND t.topic_id = logs.topic_id
					  AND (t.event = logs.event OR (logs.event IN ('analyzed', 'duplicate') AND t.event IN ('analyzed', 'duplicate')))
				)
			`).run(sourceUserId, targetUserId)
			db.prepare("UPDATE logs SET owner_id = ? WHERE owner_id = ?").run(targetUserId, sourceUserId)
		}
		if (tables.includes("sources")) {
			db.prepare(`
				DELETE FROM sources
				WHERE owner_id = ? AND id IN (SELECT id FROM sources WHERE owner_id = ?)
			`).run(sourceUserId, targetUserId)
			db.prepare("UPDATE sources SET owner_id = ? WHERE owner_id = ?").run(targetUserId, sourceUserId)
		}
		if (tables.includes("watchlists")) {
			db.prepare("UPDATE watchlists SET user_id = ? WHERE user_id = ?").run(targetUserId, sourceUserId)
			const allWatchlists = db.prepare("SELECT id, topics, topic_state FROM watchlists").all()
			const updateWlStmt = db.prepare("UPDATE watchlists SET topics = ?, topic_state = ? WHERE id = ?")
			for (const wl of allWatchlists) {
				let nextTopicsStr = wl.topics || "[]"
				let nextTopicStateStr = wl.topic_state || "{}"
				let changed = false
				if (wl.topics) {
					try {
						const parsedTopics = JSON.parse(wl.topics)
						if (Array.isArray(parsedTopics)) {
							let topicsChanged = false
							const rewrittenTopics = parsedTopics.map(function (item) {
								if (typeof item === "string") {
									const nextRef = rewriteTopicRef(item)
									if (nextRef !== item) topicsChanged = true
									return nextRef
								}
								if (item && typeof item === "object") {
									const copy = { ...item }
									if (typeof copy.topic === "string") {
										const nextRef = rewriteTopicRef(copy.topic)
										if (nextRef !== copy.topic) {
											copy.topic = nextRef
											topicsChanged = true
										}
									}
									if (copy.owner_id === sourceUserId) {
										copy.owner_id = targetUserId
										topicsChanged = true
									}
									return copy
								}
								return item
							})
							if (topicsChanged) {
								changed = true
								nextTopicsStr = JSON.stringify(rewrittenTopics)
							}
						}
					} catch (e) {}
				}
				if (wl.topic_state) {
					try {
						const parsedState = JSON.parse(wl.topic_state)
						if (parsedState && typeof parsedState === "object" && !Array.isArray(parsedState)) {
							let stateChanged = false
							const rewrittenState = {}
							for (const [k, v] of Object.entries(parsedState)) {
								const nk = rewriteTopicRef(k)
								if (nk !== k) stateChanged = true
								rewrittenState[nk] = v
							}
							if (stateChanged) {
								changed = true
								nextTopicStateStr = JSON.stringify(rewrittenState)
							}
						}
					} catch (e) {}
				}
				if (changed) {
					updateWlStmt.run(nextTopicsStr, nextTopicStateStr, wl.id)
				}
			}
		}
		if (tables.includes("sessions")) {
			db.prepare("DELETE FROM sessions WHERE user_id = ? AND type = 'challenge'").run(sourceUserId)
			db.prepare("UPDATE sessions SET user_id = ? WHERE user_id = ?").run(targetUserId, sourceUserId)
		}
		db.prepare("DELETE FROM users WHERE id = ?").run(sourceUserId)
		db.exec("COMMIT")
	} catch (err) {
		db.exec("ROLLBACK")
		throw err
	}
	return get(db, targetUserId)
}

export function findOrCreateByEmail (db, email, options = {}) {
	const user = ensureUserAndIdentity(db, "email", email)
	if (options && Array.isArray(options.capabilities) && options.capabilities.length > 0) {
		const merged = normalizeCapabilities([...(user.capabilities || []), ...options.capabilities])
		return setCapabilities(db, user.id, merged)
	}
	return user
}

export function updateProfile (db, userId, { username }) {
	const existing = get(db, userId)
	if (!existing) throw new Error(`User '${userId}' not found`)
	let nextUsername = existing.username
	if (username !== undefined) {
		nextUsername = validateUsername(username)
		const conflict = db.prepare("SELECT id FROM users WHERE username = ? AND id != ?").get(nextUsername, userId)
		if (conflict) {
			throw new Error(`Username '${nextUsername}' is already taken`)
		}
	}
	db.prepare("UPDATE users SET username = ? WHERE id = ?").run(nextUsername, userId)
	return get(db, userId)
}

export function list (db) {
	const rows = db.prepare("SELECT * FROM users ORDER BY created ASC").all()
	const identityMap = new Map()
	try {
		const allIdentities = db.prepare(`
			SELECT user_id, provider, identifier, is_contact, is_profile
			FROM user_identities
			ORDER BY is_profile DESC, is_contact DESC, created_at ASC
		`).all()
		for (const ident of allIdentities) {
			if (!identityMap.has(ident.user_id)) {
				identityMap.set(ident.user_id, [])
			}
			identityMap.get(ident.user_id).push(ident)
		}
	} catch (e) {}
	return rows.map(function (r) {
		return normalizeUser(db, r, identityMap.get(r.id) || [])
	})
}

function resolveUser (db, idOrEmail) {
	if (!idOrEmail) return null
	return get(db, idOrEmail) || getByEmail(db, idOrEmail) || getByUsername(db, idOrEmail)
}

export function setCapabilities (db, idOrEmail, capabilities) {
	const existing = resolveUser(db, idOrEmail)
	if (!existing) throw new Error(`User '${idOrEmail}' not found`)
	const normalized = normalizeCapabilities(capabilities)
	db.prepare("UPDATE users SET capabilities = ? WHERE id = ?").run(JSON.stringify(normalized), existing.id)
	return get(db, existing.id)
}

export function grantCapability (db, idOrEmail, capability) {
	const existing = resolveUser(db, idOrEmail)
	if (!existing) throw new Error(`User '${idOrEmail}' not found`)
	const cap = String(capability || "").trim().toLowerCase()
	if (!cap) {
		throw new Error("Capability is required")
	}
	const caps = new Set(existing.capabilities)
	caps.add(cap)
	return setCapabilities(db, existing.id, Array.from(caps))
}

export function revokeCapability (db, idOrEmail, capability) {
	const existing = resolveUser(db, idOrEmail)
	if (!existing) throw new Error(`User '${idOrEmail}' not found`)
	const cap = String(capability || "").trim().toLowerCase()
	if (!cap) {
		throw new Error("Capability is required")
	}
	const caps = existing.capabilities.filter(function (c) { return c !== cap })
	return setCapabilities(db, existing.id, caps)
}

export function createUsers (db) {
	init(db)
	return {
		create: function (data) { return create(db, data) },
		get: function (id) { return get(db, id) },
		getByEmail: function (email) { return getByEmail(db, email) },
		getByUsername: function (username) { return getByUsername(db, username) },
		getUserByIdentifier: function (provider, identifier) { return getUserByIdentifier(db, provider, identifier) },
		ensureUserAndIdentity: function (provider, identifier, userIdToLink) { return ensureUserAndIdentity(db, provider, identifier, userIdToLink) },
		listIdentities: function (userId) { return listIdentities(db, userId) },
		updateIdentity: function (userId, identityId, data) { return updateIdentity(db, userId, identityId, data) },
		unlinkIdentity: function (userId, identityId) { return unlinkIdentity(db, userId, identityId) },
		updateSecuritySettings: function (userId, data) { return updateSecuritySettings(db, userId, data) },
		mergeUsers: function (sourceUserId, targetUserId) { return mergeUsers(db, sourceUserId, targetUserId) },
		findOrCreateByEmail: function (email, opts) { return findOrCreateByEmail(db, email, opts) },
		updateProfile: function (id, data) { return updateProfile(db, id, data) },
		list: function () { return list(db) },
		setCapabilities: function (id, caps) { return setCapabilities(db, id, caps) },
		grantCapability: function (id, cap) { return grantCapability(db, id, cap) },
		revokeCapability: function (id, cap) { return revokeCapability(db, id, cap) },
		isAdmin,
		isPaid,
		hasCapability,
		validateUsername
	}
}

