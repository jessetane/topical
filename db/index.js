import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

import * as usersModule from "./users.js"
import * as sessionsModule from "./sessions.js"
import * as topicsModule from "./topics.js"
import * as thesesModule from "./theses.js"
import * as articlesModule from "./articles.js"
import * as evaluationsModule from "./evaluations.js"
import * as sourcesModule from "./sources.js"
import * as routingModule from "./routing.js"
import * as cacheModule from "./cache.js"
import * as kvModule from "./kv.js"
import * as watchlistsModule from "./watchlists.js"
import * as sourceHealthModule from "./source_health.js"
import { runMigrations } from "./migrate.js"

export function createDb (dbPath = process.env.DB_PATH || "var/data.db") {
	if (dbPath !== ":memory:") {
		mkdirSync(dirname(dbPath), { recursive: true })
	}
	const sqlite = new DatabaseSync(dbPath)
	sqlite.exec("PRAGMA busy_timeout = 5000;")
	sqlite.exec("PRAGMA journal_mode = WAL;")
	sqlite.exec("PRAGMA foreign_keys = ON;")

	const users = usersModule.createUsers(sqlite)
	const sessions = sessionsModule.createSessions(sqlite)
	const topics = topicsModule.createTopics(sqlite)
	const theses = thesesModule.createTheses(sqlite)
	const articles = articlesModule.createArticles(sqlite)
	const evaluations = evaluationsModule.createEvaluations(sqlite)
	const sources = sourcesModule.createSources(sqlite)
	const routing = routingModule.createRouting(sqlite)
	const cache = cacheModule.createCache(sqlite)
	const kv = kvModule.createKV(sqlite)
	const watchlists = watchlistsModule.createWatchlists(sqlite)
	const sourceHealth = sourceHealthModule.createSourceHealth(sqlite)

	topics.seedStandardTopics()

	function close () {
		sqlite.close()
	}

	return {
		sqlite,
		users,
		sessions,
		topics,
		theses,
		articles,
		evaluations,
		sources,
		routing,
		cache,
		kv,
		watchlists,
		sourceHealth,
		close
	}
}

const defaultBundle = createDb()
await runMigrations({ sqlite: defaultBundle.sqlite, db: defaultBundle })
defaultBundle.topics.seedStandardTopics()

export const sqlite = defaultBundle.sqlite
export const users = defaultBundle.users
export const sessions = defaultBundle.sessions
export const topics = defaultBundle.topics
export const theses = defaultBundle.theses
export const articles = defaultBundle.articles
export const evaluations = defaultBundle.evaluations
export const sources = defaultBundle.sources
export const routing = defaultBundle.routing
export const cache = defaultBundle.cache
export const kv = defaultBundle.kv
export const watchlists = defaultBundle.watchlists
export const sourceHealth = defaultBundle.sourceHealth
export const close = defaultBundle.close
export const openDb = createDb
export { runMigrations }
