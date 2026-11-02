import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

import * as usersModule from "./users.js"
import * as sessionsModule from "./sessions.js"
import * as topicsModule from "./topics.js"
import * as topicStateModule from "./topic_state.js"
import * as articlesModule from "./articles.js"
import * as logsModule from "./logs.js"
import * as sourcesModule from "./sources.js"
import * as cacheModule from "./cache.js"
import * as kvModule from "./kv.js"
import * as watchlistsModule from "./watchlists.js"
import * as sourceHealthModule from "./source_health.js"
import * as feedsModule from "./feeds.js"
import { runMigrations } from "./migrate.js"

export function createDb (dbPath = process.env.DB_PATH || "var/data.db") {
	if (dbPath !== ":memory:") {
		mkdirSync(dirname(dbPath), { recursive: true })
	}
	const sqlite = new DatabaseSync(dbPath)
	sqlite.exec("PRAGMA busy_timeout = 5000;")
	sqlite.exec("PRAGMA journal_mode = WAL;")
	sqlite.exec("PRAGMA synchronous = NORMAL;")
	sqlite.exec("PRAGMA cache_size = -64000;")
	sqlite.exec("PRAGMA temp_store = MEMORY;")
	sqlite.exec("PRAGMA foreign_keys = ON;")
	const users = usersModule.createUsers(sqlite)
	const sessions = sessionsModule.createSessions(sqlite)
	const topics = topicsModule.createTopics(sqlite)
	const topicState = topicStateModule.createTopicState(sqlite)
	const articles = articlesModule.createArticles(sqlite)
	const logs = logsModule.createLogs(sqlite)
	const sources = sourcesModule.createSources(sqlite)
	const cache = cacheModule.createCache(sqlite)
	const kv = kvModule.createKV(sqlite)
	const watchlists = watchlistsModule.createWatchlists(sqlite)
	const sourceHealth = sourceHealthModule.createSourceHealth(sqlite)
	const feeds = feedsModule.createFeeds(sqlite)
	topics.seedStandardTopics()
	function close () {
		sqlite.close()
	}
	function resetTopic (topicId, ownerId = "") {
		const parsed = topics.normalizeKey(topicId, ownerId)
		const logsRes = logs.deleteForTopic(parsed.id, parsed.owner_id)
		const stateRes = topicState.delete(parsed.id, parsed.owner_id)
		return {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			logs_deleted: logsRes.changes,
			state_deleted: stateRes.changes
		}
	}
	function resetCompositeRollup (topicId, ownerId = "") {
		return resetTopic(topicId, ownerId)
	}
	const bundle = {
		sqlite,
		users,
		sessions,
		topics,
		topicState,
		articles,
		logs,
		sources,
		cache,
		kv,
		watchlists,
		sourceHealth,
		feeds,
		resetTopic,
		resetCompositeRollup,
		runMigrations: async function () {
			await runMigrations({ sqlite, db: bundle })
			topics.seedStandardTopics()
		},
		close
	}
	logs.setDb(bundle)
	topicState.setDb(bundle)
	return bundle
}

const defaultBundle = createDb()
await runMigrations({ sqlite: defaultBundle.sqlite, db: defaultBundle })
defaultBundle.topics.seedStandardTopics()

export const sqlite = defaultBundle.sqlite
export const users = defaultBundle.users
export const sessions = defaultBundle.sessions
export const topics = defaultBundle.topics
export const topicState = defaultBundle.topicState
export const articles = defaultBundle.articles
export const logs = defaultBundle.logs
export const sources = defaultBundle.sources
export const cache = defaultBundle.cache
export const kv = defaultBundle.kv
export const watchlists = defaultBundle.watchlists
export const sourceHealth = defaultBundle.sourceHealth
export const feeds = defaultBundle.feeds
export const resetTopic = defaultBundle.resetTopic
export const resetCompositeRollup = defaultBundle.resetCompositeRollup
export const close = defaultBundle.close
export const openDb = createDb
export { runMigrations }