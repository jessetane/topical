import { randomUUID } from "node:crypto"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			username TEXT UNIQUE NOT NULL,
			email TEXT UNIQUE NOT NULL,
			capabilities TEXT NOT NULL DEFAULT '[]',
			created TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
	`)
	const cols = db.prepare("PRAGMA table_info(users)").all().map(function(c) { return c.name })
	if (cols.includes("username")) {
		db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);")
	}
}

function parseCapabilities (val) {
	if (Array.isArray(val)) return val
	if (typeof val === "string") {
		try {
			const parsed = JSON.parse(val)
			if (Array.isArray(parsed)) return parsed
		} catch (e) {
			return []
		}
	}
	return []
}

function normalizeUser (user) {
	if (!user) return user
	return {
		...user,
		capabilities: parseCapabilities(user.capabilities)
	}
}

export function sanitizeUsername (str) {
	if (!str) return "user"
	const clean = String(str).toLowerCase().replace(/[^a-z0-9_-]/g, "_").replace(/^_+|_+$/g, "")
	return clean || "user"
}

export function deriveUniqueUsername (db, base) {
	const sanitized = sanitizeUsername(base)
	let candidate = sanitized
	let counter = 1
	while (true) {
		const row = db.prepare("SELECT id FROM users WHERE username = ?").get(candidate)
		if (!row) return candidate
		counter++
		candidate = `${sanitized}_${counter}`
	}
}

export function createUsers (db) {
	init(db)
	return {
		create: function(opts) { return create(db, opts) },
		get: function(id) { return get(db, id) },
		getByEmail: function(email) { return getByEmail(db, email) },
		getByUsername: function(username) { return getByUsername(db, username) },
		findOrCreateByEmail: function(email, opts) { return findOrCreateByEmail(db, email, opts) },
		updateUsername: function(userId, newUsername) { return updateUsername(db, userId, newUsername) },
		list: function() { return list(db) },
		setCapabilities: function(idOrEmail, capabilities) { return setCapabilities(db, idOrEmail, capabilities) },
		grantCapability: function(idOrEmail, capability) { return grantCapability(db, idOrEmail, capability) },
		revokeCapability: function(idOrEmail, capability) { return revokeCapability(db, idOrEmail, capability) }
	}
}

export function create (db, { id = randomUUID(), username, email, capabilities = [] } = {}) {
	const created = new Date().toISOString()
	const capsJson = JSON.stringify(parseCapabilities(capabilities))
	const finalUsername = username ? sanitizeUsername(username) : deriveUniqueUsername(db, email ? email.split("@")[0] : "user")
	db.prepare(`
		INSERT INTO users (id, username, email, capabilities, created)
		VALUES (?, ?, ?, ?, ?)
	`).run(id, finalUsername, email, capsJson, created)
	return get(db, id)
}

export function get (db, id) {
	const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id)
	return normalizeUser(row)
}

export function getByEmail (db, email) {
	const row = db.prepare("SELECT * FROM users WHERE email = ?").get(email)
	return normalizeUser(row)
}

export function getByUsername (db, username) {
	if (!username) return null
	const row = db.prepare("SELECT * FROM users WHERE username = ?").get(String(username).toLowerCase().trim())
	return normalizeUser(row)
}

export function findOrCreateByEmail (db, email, { username, capabilities = [] } = {}) {
	const existing = getByEmail(db, email)
	if (existing) return existing
	const created = new Date().toISOString()
	const capsJson = JSON.stringify(parseCapabilities(capabilities))
	const finalUsername = username ? sanitizeUsername(username) : deriveUniqueUsername(db, email.split("@")[0])
	db.prepare(`
		INSERT INTO users (id, username, email, capabilities, created)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(email) DO NOTHING
	`).run(randomUUID(), finalUsername, email, capsJson, created)
	return getByEmail(db, email)
}

export function updateUsername (db, userId, newUsername) {
	if (!newUsername) throw new Error("Username is required")
	const clean = sanitizeUsername(newUsername)
	if (!/^[a-z0-9_-]+$/.test(clean)) {
		throw new Error("Invalid username format")
	}
	const existing = db.prepare("SELECT id FROM users WHERE username = ? AND id != ?").get(clean, userId)
	if (existing) {
		throw new Error(`Username "${clean}" is already taken`)
	}
	db.prepare("UPDATE users SET username = ? WHERE id = ?").run(clean, userId)
	return get(db, userId)
}

export function list (db) {
	const rows = db.prepare("SELECT * FROM users ORDER BY created DESC").all()
	return rows.map(normalizeUser)
}

export function setCapabilities (db, idOrEmail, capabilities) {
	const user = get(db, idOrEmail) || getByEmail(db, idOrEmail)
	if (!user) return null
	const capsJson = JSON.stringify(parseCapabilities(capabilities))
	db.prepare("UPDATE users SET capabilities = ? WHERE id = ?").run(capsJson, user.id)
	return get(db, user.id)
}

export function grantCapability (db, idOrEmail, capability) {
	const user = get(db, idOrEmail) || getByEmail(db, idOrEmail)
	if (!user) return null
	const currentCaps = new Set(user.capabilities || [])
	currentCaps.add(capability)
	return setCapabilities(db, user.id, Array.from(currentCaps))
}

export function revokeCapability (db, idOrEmail, capability) {
	const user = get(db, idOrEmail) || getByEmail(db, idOrEmail)
	if (!user) return null
	const currentCaps = (user.capabilities || []).filter(function(c) { return c !== capability })
	return setCapabilities(db, user.id, currentCaps)
}
