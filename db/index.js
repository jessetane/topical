import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { parseTopicRef } from "../topic.js"

import * as usersModule from "./users.js"
import * as sessionsModule from "./sessions.js"
import * as topicsModule from "./topics.js"
import * as topicStateModule from "./topic_state.js"
import * as articlesModule from "./articles.js"
import * as logsModule from "./logs.js"
import * as sourcesModule from "./sources.js"
import * as kvModule from "./kv.js"
import * as watchlistsModule from "./watchlists.js"
import * as feedsModule from "./feeds.js"
import { runMigrations } from "./migrate.js"

export { runMigrations }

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
	const kv = kvModule.createKV(sqlite)
	const watchlists = watchlistsModule.createWatchlists(sqlite)
	const feeds = feedsModule.createFeeds(sqlite)
	topics.seedStandardTopics()
	let closed = false
	function close () {
		if (closed) return
		closed = true
		sqlite.close()
	}
	function resetTopic (topicId, ownerId = "") {
		const parsed = parseTopicRef(topicId, ownerId)
		const logsRes = logs.deleteForTopic(parsed.id, parsed.owner_id)
		const stateRes = topicState.delete(parsed.id, parsed.owner_id)
		return {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			logs_deleted: logsRes.changes,
			state_deleted: stateRes.changes
		}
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
		kv,
		watchlists,
		feeds,
		resetTopic,
		runMigrations: function () {
			runMigrations({ sqlite, db: bundle })
			topics.seedStandardTopics()
		},
		close
	}
	logs.setDb(bundle)
	topicState.setDb(bundle)
	watchlists.setDb(bundle)
	if (dbPath !== ":memory:") {
		bundle.runMigrations()
	}
	return bundle
}

