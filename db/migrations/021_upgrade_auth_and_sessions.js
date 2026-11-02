import crypto from "node:crypto"
import { generateDefaultUsername } from "../users.js"

export async function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function (t) { return t.name })
	if (tables.includes("users")) {
		const userCols = sqlite.prepare("PRAGMA table_info(users)").all().map(function (c) { return c.name })
		if (!userCols.includes("username")) {
			sqlite.exec("ALTER TABLE users ADD COLUMN username TEXT NOT NULL DEFAULT ''")
			const existingUsers = sqlite.prepare("SELECT id, email FROM users WHERE username = ''").all()
			const seenUsernames = new Set()
			const updateUsernameStmt = sqlite.prepare("UPDATE users SET username = ? WHERE id = ?")
			for (const u of existingUsers) {
				const base = generateDefaultUsername(u.id, u.email)
				let candidate = base
				let counter = 1
				while (seenUsernames.has(candidate)) {
					counter++
					candidate = `${base}_${counter}`
				}
				seenUsernames.add(candidate)
				updateUsernameStmt.run(candidate, u.id)
			}
		}
		if (!userCols.includes("required_factors")) {
			sqlite.exec("ALTER TABLE users ADD COLUMN required_factors INTEGER NOT NULL DEFAULT 1")
		}
		if (!userCols.includes("created_at")) {
			sqlite.exec("ALTER TABLE users ADD COLUMN created_at TEXT NOT NULL DEFAULT ''")
			sqlite.exec("UPDATE users SET created_at = COALESCE(created, datetime('now')) WHERE created_at = ''")
		}
		const emailCol = sqlite.prepare("PRAGMA table_info(users)").all().find(function (c) { return c.name === "email" })
		if (emailCol && emailCol.notnull === 1) {
			sqlite.exec("PRAGMA foreign_keys = OFF;")
			sqlite.exec("BEGIN;")
			try {
				sqlite.exec(`
					CREATE TABLE users_new (
						id TEXT PRIMARY KEY,
						username TEXT UNIQUE NOT NULL,
						email TEXT,
						required_factors INTEGER NOT NULL DEFAULT 1,
						capabilities TEXT NOT NULL DEFAULT '[]',
						created TEXT NOT NULL,
						created_at TEXT NOT NULL DEFAULT (datetime('now'))
					);
					INSERT INTO users_new (id, username, email, required_factors, capabilities, created, created_at)
					SELECT id, username, email, COALESCE(required_factors, 1), COALESCE(capabilities, '[]'), COALESCE(created, datetime('now')), COALESCE(NULLIF(created_at, ''), created, datetime('now'))
					FROM users;
					DROP TABLE users;
					ALTER TABLE users_new RENAME TO users;
					CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
					CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
				`)
				sqlite.exec("COMMIT;")
			} catch (err) {
				sqlite.exec("ROLLBACK;")
				throw err
			} finally {
				sqlite.exec("PRAGMA foreign_keys = ON;")
			}
		}
	}
	sqlite.exec(`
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
	`)
	if (tables.includes("users")) {
		const userRows = sqlite.prepare("SELECT id, email, created, created_at FROM users WHERE email IS NOT NULL AND trim(email) != ''").all()
		const insertIdent = sqlite.prepare(`
			INSERT OR IGNORE INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile, verified_at, created_at)
			VALUES (?, ?, 'email', ?, 1, 1, ?, ?)
		`)
		for (const u of userRows) {
			const email = String(u.email).trim().toLowerCase()
			const ts = u.created_at || u.created || new Date().toISOString()
			insertIdent.run(crypto.randomUUID(), u.id, email, ts, ts)
		}
	}
	if (tables.includes("sessions")) {
		const sessionCols = sqlite.prepare("PRAGMA table_info(sessions)").all().map(function (c) { return c.name })
		const missingCols = [
			["type", "TEXT NOT NULL DEFAULT 'cookie'"],
			["name", "TEXT"],
			["client_id", "TEXT"],
			["verified_identities", "TEXT DEFAULT '[]'"],
			["meta", "TEXT DEFAULT '{}'"],
			["user_agent", "TEXT"],
			["ua", "TEXT"],
			["created", "TEXT"],
			["verified", "TEXT"],
			["last_active_at", "DATETIME"],
			["expires_at", "TEXT"],
			["created_at", "TEXT NOT NULL DEFAULT ''"]
		]
		for (const [colName, colDef] of missingCols) {
			if (!sessionCols.includes(colName)) {
				sqlite.exec(`ALTER TABLE sessions ADD COLUMN ${colName} ${colDef}`)
			}
		}
		sqlite.exec(`
			DELETE FROM sessions
			WHERE verified IS NULL AND (type IS NULL OR type = 'cookie');
		`)
		sqlite.exec(`
			UPDATE sessions
			SET type = 'bearer',
				created_at = COALESCE(NULLIF(created_at, ''), created, datetime('now')),
				user_agent = COALESCE(user_agent, ua),
				last_active_at = COALESCE(last_active_at, verified, created, datetime('now'))
			WHERE verified IS NOT NULL AND (type IS NULL OR type = 'cookie');
		`)
		sqlite.exec(`
			UPDATE sessions
			SET created_at = COALESCE(NULLIF(created_at, ''), created, datetime('now')),
				user_agent = COALESCE(user_agent, ua)
			WHERE created_at = '' OR created_at IS NULL;
		`)
		sqlite.exec("CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);")
		sqlite.exec("CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);")
		sqlite.exec("CREATE INDEX IF NOT EXISTS idx_sessions_type ON sessions(type);")
	}
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS oauth_clients (
			client_id TEXT PRIMARY KEY,
			client_secret TEXT,
			client_name TEXT NOT NULL,
			redirect_uris TEXT NOT NULL,
			grant_types TEXT DEFAULT '["authorization_code"]',
			response_types TEXT DEFAULT '["code"]',
			token_endpoint_auth_method TEXT DEFAULT 'none',
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
		DROP TABLE IF EXISTS auth_codes;
	`)
}
