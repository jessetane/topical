import { randomUUID } from "node:crypto"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			email TEXT UNIQUE NOT NULL,
			capabilities TEXT NOT NULL DEFAULT '[]',
			created TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
	`)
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

export function createUsers (db) {
	init(db)
	return {
		create: function(opts) { return create(db, opts) },
		get: function(id) { return get(db, id) },
		getByEmail: function(email) { return getByEmail(db, email) },
		findOrCreateByEmail: function(email, opts) { return findOrCreateByEmail(db, email, opts) },
		list: function() { return list(db) },
		setCapabilities: function(idOrEmail, capabilities) { return setCapabilities(db, idOrEmail, capabilities) },
		grantCapability: function(idOrEmail, capability) { return grantCapability(db, idOrEmail, capability) },
		revokeCapability: function(idOrEmail, capability) { return revokeCapability(db, idOrEmail, capability) }
	}
}

export function create (db, { id = randomUUID(), email, capabilities = [] } = {}) {
	const created = new Date().toISOString()
	const capsJson = JSON.stringify(parseCapabilities(capabilities))
	db.prepare(`
		INSERT INTO users (id, email, capabilities, created)
		VALUES (?, ?, ?, ?)
	`).run(id, email, capsJson, created)
	return { id, email, capabilities: parseCapabilities(capabilities), created }
}

export function get (db, id) {
	const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id)
	return normalizeUser(row)
}

export function getByEmail (db, email) {
	const row = db.prepare("SELECT * FROM users WHERE email = ?").get(email)
	return normalizeUser(row)
}

export function findOrCreateByEmail (db, email, { capabilities = [] } = {}) {
	const created = new Date().toISOString()
	const capsJson = JSON.stringify(parseCapabilities(capabilities))
	db.prepare(`
		INSERT INTO users (id, email, capabilities, created)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(email) DO NOTHING
	`).run(randomUUID(), email, capsJson, created)
	return getByEmail(db, email)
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
