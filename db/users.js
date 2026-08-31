import { randomUUID } from "node:crypto"

export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			email TEXT UNIQUE NOT NULL,
			created TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
	`)
}

export function createUsers (db) {
	init(db)
	return {
		create: function(opts) { return create(db, opts) },
		get: function(id) { return get(db, id) },
		getByEmail: function(email) { return getByEmail(db, email) },
		findOrCreateByEmail: function(email) { return findOrCreateByEmail(db, email) },
		list: function() { return list(db) }
	}
}

export function create (db, { id = randomUUID(), email } = {}) {
	const created = new Date().toISOString()
	db.prepare(`
		INSERT INTO users (id, email, created)
		VALUES (?, ?, ?)
	`).run(id, email, created)
	return { id, email, created }
}

export function get (db, id) {
	return db.prepare("SELECT * FROM users WHERE id = ?").get(id)
}

export function getByEmail (db, email) {
	return db.prepare("SELECT * FROM users WHERE email = ?").get(email)
}

export function findOrCreateByEmail (db, email) {
	const created = new Date().toISOString()
	db.prepare(`
		INSERT INTO users (id, email, created)
		VALUES (?, ?, ?)
		ON CONFLICT(email) DO NOTHING
	`).run(randomUUID(), email, created)
	return getByEmail(db, email)
}

export function list (db) {
	return db.prepare("SELECT * FROM users ORDER BY created DESC").all()
}
