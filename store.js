import { createDb, runMigrations } from "./db/index.js"
import { DEFAULT_OWNER } from "./topic.js"

export class Store {
	constructor(dbPath = process.env.DB_PATH || "var/data.db") {
		this.dbPath = dbPath
		this.bundle = createDb(dbPath)
		this.db = this.bundle.sqlite
		this.topics = this.bundle.topics
		this.topicState = this.bundle.topicState
		this.articles = this.bundle.articles
		this.logs = this.bundle.logs
		this.sources = this.bundle.sources
		this.cache = this.bundle.cache
		this.kv = this.bundle.kv
		this.users = this.bundle.users
		this.sessions = this.bundle.sessions
		this.watchlists = this.bundle.watchlists
		this.sourceHealth = this.bundle.sourceHealth
		this.feeds = this.bundle.feeds
		this.prepareStatements()
	}

	async runMigrations() {
		return runMigrations({ sqlite: this.db, db: this.bundle })
	}

	prepareStatements() {
		this.stmts = {
			findArticleById: this.db.prepare("SELECT id FROM articles WHERE id = ?"),
			findArticleByUrlHash: this.db.prepare("SELECT id FROM articles WHERE url_hash = ?"),
			findArticleByFingerprint: this.db.prepare("SELECT id FROM articles WHERE fingerprint = ?")
		}
	}

	computeUrlHash(url) {
		return this.articles.computeUrlHash(url)
	}

	computeFingerprint(title, content) {
		return this.articles.computeFingerprint(title, content)
	}
	// Article methods
	insertArticle(article) {
		return this.articles.insert(article)
	}

	getArticle(id) {
		return this.articles.get(id)
	}

	getLatestPublishedAt(source = null) {
		return this.articles.getLatestPublishedAt(source)
	}

	updateArticleSources(id, sources) {
		return this.articles.updateSources(id, sources)
	}

	getArticlesForTopic(topicId, ownerId = DEFAULT_OWNER, limit = 50, since = null, offset = 0) {
		return this.articles.getArticlesForTopic(topicId, ownerId, limit, since, offset)
	}

	getArticles(limitOrOptions = 50, options = {}) {
		return this.articles.getArticles(limitOrOptions, options)
	}

	getRecentArticles(limit = 50, options = {}) {
		return this.articles.getArticles(limit, options)
	}
	// Topic methods
	upsertTopic(topic) {
		return this.topics.upsert(topic)
	}

	getTopic(id, ownerId = DEFAULT_OWNER) {
		return this.topics.get(id, ownerId)
	}

	listTopics(filter = {}) {
		return this.topics.list(filter)
	}

	deleteTopic(id, ownerId = DEFAULT_OWNER, options = {}) {
		return this.topics.deleteTopic(id, ownerId, options)
	}

	seedStandardTopics(topicsDir = undefined) {
		return this.topics.seedStandardTopics(topicsDir)
	}
	// Topic State methods
	upsertTopicState(state) {
		return this.topicState.upsert(state)
	}

	updateScoreAtLastSynthesis(topicId, ownerId = DEFAULT_OWNER, score) {
		return this.topicState.updateScoreAtLastSynthesis(topicId, ownerId, score)
	}

	updateScoreAtLastShift(topicId, ownerId = DEFAULT_OWNER, score) {
		return this.topicState.updateScoreAtLastShift(topicId, ownerId, score)
	}

	updateLastRoutedSeq(topicId, ownerId = DEFAULT_OWNER, seq = 0) {
		return this.topicState.updateLastRoutedSeq(topicId, ownerId, seq)
	}

	setLastRoutedSeq(topicId, ownerId = DEFAULT_OWNER, seq = 0) {
		return this.topicState.setLastRoutedSeq(topicId, ownerId, seq)
	}

	getTopicState(topicId, ownerId = DEFAULT_OWNER, options = {}) {
		return this.topicState.get(topicId, ownerId, options)
	}

	listTopicStates(options = {}) {
		return this.topicState.list(options)
	}

	resolveTopicHalfLifeMs(topic, refTime = Date.now()) {
		return this.topicState.resolveTopicHalfLifeMs(topic, refTime)
	}

	countMatchedArticlesInWindow(topicId, ownerId = DEFAULT_OWNER, sinceMs = 0, untilMs = Date.now()) {
		return this.logs.countMatchedArticlesInWindow(topicId, ownerId, sinceMs, untilMs)
	}

	deleteTopicState(topicId, ownerId = DEFAULT_OWNER) {
		return this.topicState.deleteState(topicId, ownerId)
	}
	// Logs methods
	insertLog(log) {
		return this.logs.insert(log)
	}

	insertLogsBatch(logs) {
		return this.logs.insertBatch(logs)
	}

	getLogs(options = {}) {
		return this.logs.getLogs(options)
	}

	getIncompleteArticlesForTopic(topic, stage = "routing", options = {}) {
		return this.logs.getIncompleteArticlesForTopic(topic, stage, options)
	}

	getMatchedArticlesForTopic(topic, options = {}) {
		return this.logs.getMatchedArticlesForTopic(topic, options)
	}

	getRecentLogsForTopic(topicId, ownerId = DEFAULT_OWNER, limit = 5) {
		return this.logs.getRecentForTopic(topicId, ownerId, limit)
	}

	getMaterialLogsForTopic(topicId, ownerId = DEFAULT_OWNER, lookbackMs = 1209600000, limit = 20) {
		return this.logs.getMaterialForTopic(topicId, ownerId, lookbackMs, limit)
	}

	hasLog(articleId, topicId, ownerId = DEFAULT_OWNER, event = "analysis") {
		return this.logs.hasLog(articleId, topicId, ownerId, event)
	}

	getEntitiesForTopic(topicId, ownerId = DEFAULT_OWNER, options = {}) {
		return this.logs.getEntitiesForTopic(topicId, ownerId, options)
	}

	getShifts(topicId = null, ownerId = null, limit = 20, options = {}) {
		return this.logs.getShifts(topicId, ownerId, limit, options)
	}

	getBaselineScore(topicId, ownerId = DEFAULT_OWNER, cutoffMs = 0) {
		return this.logs.getBaselineScore(topicId, ownerId, cutoffMs)
	}

	getScoreHistory(topicId, ownerId = DEFAULT_OWNER, sinceTimestamp = 0, limit = 500) {
		return this.logs.getScoreHistory(topicId, ownerId, sinceTimestamp, limit)
	}

	getScoreAt(topicId, ownerId = DEFAULT_OWNER, cutoffMs = Date.now()) {
		return this.logs.getScoreAt(topicId, ownerId, cutoffMs)
	}

	getStateAt(topicId, ownerId = DEFAULT_OWNER, cutoffMs = Date.now()) {
		return this.logs.getStateAt(topicId, ownerId, cutoffMs)
	}

	deleteLogsForTopic(topicId, ownerId = DEFAULT_OWNER) {
		return this.logs.deleteForTopic(topicId, ownerId)
	}

	deleteLogsForArticle(articleId, topicId, ownerId = DEFAULT_OWNER, event = null) {
		return this.logs.deleteForArticleTopic(articleId, topicId, ownerId, event)
	}

	deleteFailedLogsForTopic(topicId, ownerId = DEFAULT_OWNER) {
		return this.logs.deleteFailedForTopic(topicId, ownerId)
	}

	resetTopic(topicId, ownerId = DEFAULT_OWNER) {
		const parsed = this.topics.normalizeKey(topicId, ownerId)
		const logsRes = this.logs.deleteForTopic(parsed.id, parsed.owner_id)
		const stateRes = this.topicState.deleteState(parsed.id, parsed.owner_id)
		return {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			logs_deleted: logsRes.changes,
			state_deleted: stateRes.changes
		}
	}

	resetCompositeRollup(topicId, ownerId = DEFAULT_OWNER) {
		const parsed = this.topics.normalizeKey(topicId, ownerId)
		const logsRes = this.logs.deleteForTopic(parsed.id, parsed.owner_id)
		const stateRes = this.topicState.deleteState(parsed.id, parsed.owner_id)
		return {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			logs_deleted: logsRes.changes,
			state_deleted: stateRes.changes
		}
	}
	// Sources methods
	getSource(id, ownerId = "") {
		return this.sources.get(id, ownerId)
	}

	listSources(filter = {}) {
		return this.sources.list(filter)
	}

	createSource(data) {
		return this.sources.create(data)
	}

	updateSource(id, ownerId = "", data = {}) {
		return this.sources.update(id, ownerId, data)
	}

	deleteSource(id, ownerId = "") {
		return this.sources.delete(id, ownerId)
	}
	// Cache / CIK methods
	getCikForTicker(ticker) {
		return this.cache.getCikForTicker(ticker)
	}

	getCikRowByTicker(ticker) {
		return this.cache.getCikRowByTicker(ticker)
	}

	getTickerForCik(cik) {
		return this.cache.getTickerForCik(cik)
	}

	upsertCikMapping(cik, ticker, title = "") {
		return this.cache.upsertCikMapping(cik, ticker, title)
	}

	upsertCikMappingsBatch(mappings) {
		return this.cache.upsertCikMappingsBatch(mappings)
	}
	// KV methods
	getKV(key, defaultValue = null) {
		return this.kv.get(key, defaultValue)
	}

	setKV(key, value) {
		return this.kv.set(key, value)
	}
	// Source health methods
	recordSourceSuccess(url, source = "RSS") {
		if (this.sourceHealth) return this.sourceHealth.recordSuccess(url, source)
	}

	recordSourceError(url, source = "RSS", status = 0, error = null) {
		if (this.sourceHealth) return this.sourceHealth.recordError(url, source, status, error)
	}

	getSourceHealth(url) {
		if (this.sourceHealth) return this.sourceHealth.get(url)
		return null
	}

	listSourceHealth(filter = {}) {
		if (this.sourceHealth) return this.sourceHealth.list(filter)
		return []
	}
	// Feeds methods
	upsertFeed(feed) {
		return this.feeds.upsert(feed)
	}

	syncFeedUrls(urls, sourceId = "RSS") {
		return this.feeds.syncUrls(urls, sourceId)
	}

	getDueFeeds(now = Date.now(), limit = 200) {
		return this.feeds.getDue(now, limit)
	}

	recordFeedFetchResult(url, result) {
		return this.feeds.recordFetchResult(url, result)
	}

	getFeed(url) {
		return this.feeds.get(url)
	}

	listFeeds(filter = {}) {
		return this.feeds.list(filter)
	}

	close() {
		this.bundle.close()
	}
}