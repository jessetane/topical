import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

import * as usersModule from "./users.js"
import * as sessionsModule from "./sessions.js"
import * as topicsModule from "./topics.js"
import * as thesesModule from "./theses.js"
import * as articlesModule from "./articles.js"
import * as evaluationsModule from "./evaluations.js"
import * as shiftsModule from "./shifts.js"
import * as routingModule from "./routing.js"
import * as cacheModule from "./cache.js"
import * as kvModule from "./kv.js"
import * as watchlistsModule from "./watchlists.js"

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
	const shifts = shiftsModule.createShifts(sqlite)
	const routing = routingModule.createRouting(sqlite)
	const cache = cacheModule.createCache(sqlite)
	const kv = kvModule.createKV(sqlite)
	const watchlists = watchlistsModule.createWatchlists(sqlite)

	runMigrations(sqlite)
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
		shifts,
		routing,
		cache,
		kv,
		watchlists,
		close
	}
}

function runMigrations (sqlite) {
	try {
		const userCols = sqlite.prepare("PRAGMA table_info(users)").all().map(function(c) { return c.name })
		if (!userCols.includes("capabilities")) {
			sqlite.exec("ALTER TABLE users ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]';")
		}
	} catch (err) {}

	try {
		const cikCols = sqlite.prepare("PRAGMA table_info(sec_cik_map)").all().map(function(c) { return c.name })
		if (!cikCols.includes("title")) {
			sqlite.exec("ALTER TABLE sec_cik_map ADD COLUMN title TEXT;")
		}
	} catch (err) {}

	try {
		const topicCols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
		if (!topicCols.includes("description")) {
			sqlite.exec("ALTER TABLE topics ADD COLUMN description TEXT;")
		}
	} catch (err) {}

	try {
		const thesisCols = sqlite.prepare("PRAGMA table_info(theses)").all().map(function(c) { return c.name })
		if (!thesisCols.includes("score_at_last_shift")) {
			sqlite.exec("ALTER TABLE theses ADD COLUMN score_at_last_shift REAL;")
			sqlite.exec(`
				UPDATE theses
				SET score_at_last_shift = coalesce(
					(SELECT new_score FROM shift_events WHERE shift_events.owner_id = theses.owner_id AND shift_events.topic_id = theses.topic_id ORDER BY created_at DESC LIMIT 1),
					theses.score
				)
				WHERE score_at_last_shift IS NULL;
			`)
		}
	} catch (err) {}

	try {
		const articleCols = sqlite.prepare("PRAGMA table_info(articles)").all().map(function(c) { return c.name })
		if (!articleCols.includes("url")) {
			sqlite.exec("ALTER TABLE articles ADD COLUMN url TEXT;")
		}
	} catch (err) {}

	try {
		const hasLegacyGlobal = sqlite.prepare("SELECT 1 FROM topics WHERE owner_id = 'global' LIMIT 1").get()
		if (hasLegacyGlobal) {
			sqlite.exec(`
				UPDATE topics SET owner_id = '' WHERE owner_id = 'global';
				UPDATE theses SET owner_id = '' WHERE owner_id = 'global';
				UPDATE shift_events SET owner_id = '' WHERE owner_id = 'global';
				UPDATE evaluation_logs SET owner_id = '' WHERE owner_id = 'global';
				UPDATE routing_logs SET owner_id = '' WHERE owner_id = 'global';
			`)
		}
	} catch (err) {}
}

const defaultBundle = createDb()

export const sqlite = defaultBundle.sqlite
export const users = defaultBundle.users
export const sessions = defaultBundle.sessions
export const topics = defaultBundle.topics
export const theses = defaultBundle.theses
export const articles = defaultBundle.articles
export const evaluations = defaultBundle.evaluations
export const shifts = defaultBundle.shifts
export const routing = defaultBundle.routing
export const cache = defaultBundle.cache
export const kv = defaultBundle.kv
export const watchlists = defaultBundle.watchlists
export const close = defaultBundle.close
export const openDb = createDb
