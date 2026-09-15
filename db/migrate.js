import fs from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_MIGRATIONS_DIR = join(__dirname, "migrations")

export async function runMigrations (options = {}) {
	const sqlite = options.sqlite
	const db = options.db
	const migrationsDir = options.migrationsDir || DEFAULT_MIGRATIONS_DIR

	if (!sqlite) {
		throw new Error("sqlite instance is required for migrations")
	}

	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS migrations (
			id TEXT PRIMARY KEY,
			applied_at TEXT NOT NULL
		);
	`)

	const appliedRows = sqlite.prepare("SELECT id FROM migrations").all()
	const appliedSet = new Set(appliedRows.map(function(r) { return r.id }))

	let entries = []
	try {
		entries = await fs.readdir(migrationsDir)
	} catch (err) {
		if (err.code === "ENOENT") return
		throw err
	}

	const migrationFiles = entries.filter(function(f) { return f.endsWith(".js") }).sort()
	for (const file of migrationFiles) {
		if (appliedSet.has(file)) continue
		console.log(`[db:migrate] applying migration: ${file}`)
		const migrationPath = join(migrationsDir, file)
		const migrationUrl = pathToFileURL(migrationPath).href
		const migration = await import(migrationUrl)
		if (typeof migration.up === "function") {
			await migration.up({ sqlite, db })
		}
		const appliedAt = new Date().toISOString()
		sqlite.prepare("INSERT OR IGNORE INTO migrations (id, applied_at) VALUES (?, ?)").run(file, appliedAt)
		console.log(`[db:migrate] completed migration: ${file}`)
	}
}
