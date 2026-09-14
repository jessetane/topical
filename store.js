import { createDb, runMigrations } from "./db/index.js"
import { DEFAULT_OWNER } from "./topic.js"

export class Store {
	constructor(dbPath = process.env.DB_PATH || "var/data.db") {
		this.dbPath = dbPath
		this.bundle = createDb(dbPath)
		this.db = this.bundle.sqlite
		this.topics = this.bundle.topics
		this.theses = this.bundle.theses
		this.articles = this.bundle.articles
		this.evaluations = this.bundle.evaluations
		this.sources = this.bundle.sources
		this.routing = this.bundle.routing
		this.cache = this.bundle.cache
		this.kv = this.bundle.kv
		this.users = this.bundle.users
		this.sessions = this.bundle.sessions
		this.watchlists = this.bundle.watchlists
		this.sourceHealth = this.bundle.sourceHealth

		this.prepareStatements()
	}

	async runMigrations() {
		return runMigrations({ sqlite: this.db, db: this.bundle })
	}

	prepareStatements() {
		this.stmts = {
			findArticleById: this.db.prepare("SELECT id FROM articles WHERE id = ?"),
			findArticleByUrlHash: this.db.prepare("SELECT id FROM articles WHERE url_hash = ?"),
			findArticleByFingerprint: this.db.prepare("SELECT id FROM articles WHERE fingerprint = ?"),
			getRoutingLog: this.db.prepare("SELECT * FROM routing_logs WHERE owner_id = ? AND topic_id = ? AND article_id = ?"),
			insertRoutingLog: this.db.prepare(`
				INSERT INTO routing_logs (article_id, topic_id, owner_id, matched, meta_json, created_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(owner_id, topic_id, article_id) DO UPDATE SET
					matched = excluded.matched,
					meta_json = excluded.meta_json,
					created_at = excluded.created_at
			`)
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

	// Thesis methods
	upsertThesis(thesis) {
		return this.theses.upsert(thesis)
	}

	updateScoreAtLastSynthesis(topicId, ownerId = DEFAULT_OWNER, score) {
		return this.theses.updateScoreAtLastSynthesis(topicId, ownerId, score)
	}

	updateScoreAtLastShift(topicId, ownerId = DEFAULT_OWNER, score) {
		return this.theses.updateScoreAtLastShift(topicId, ownerId, score)
	}

	getThesis(topicId, ownerId = DEFAULT_OWNER) {
		return this.theses.get(topicId, ownerId)
	}

	listTheses() {
		return this.theses.list()
	}

	deleteThesis(topicId, ownerId = DEFAULT_OWNER) {
		return this.theses.deleteThesis(topicId, ownerId)
	}

	// Shift methods (unified in evaluation_logs)
	getShifts(topicId = null, ownerId = null, limit = 20, options = {}) {
		return this.evaluations.getShifts(topicId, ownerId, limit, options)
	}

	getBaselineScore(topicId, ownerId = DEFAULT_OWNER, cutoffMs = 0) {
		return this.evaluations.getBaselineScore(topicId, ownerId, cutoffMs)
	}

	getLogs(options = {}) {
		const stage = options.stage || "all"
		if (stage === "routing") {
			return this.routing.getLogs(options)
		}
		if (stage === "processing" || stage === "analysis" || stage === "synthesis") {
			return this.evaluations.getLogs(options)
		}
		const routingLogs = this.routing.getLogs({ ...options, limit: (options.limit || 50) + (options.offset || 0), offset: 0 })
		const evalLogs = this.evaluations.getLogs({ ...options, limit: (options.limit || 50) + (options.offset || 0), offset: 0 })
		const merged = [...routingLogs, ...evalLogs].sort(function (a, b) {
			return (b.created_at || 0) - (a.created_at || 0)
		})
		const offset = Math.max(0, parseInt(options.offset || 0, 10))
		const limit = Math.min(200, Math.max(1, parseInt(options.limit || 50, 10)))
		return merged.slice(offset, offset + limit)
	}

	// Evaluation methods
	insertEvaluationLog(log) {
		return this.evaluations.insert(log)
	}

	getEvaluationLogsForArticle(articleId) {
		return this.evaluations.getForArticle(articleId)
	}

	getRecentEvaluationLogsForTopic(topicId, ownerId = DEFAULT_OWNER, limit = 3) {
		return this.evaluations.getRecentForTopic(topicId, ownerId, limit)
	}

	getMaterialEvaluationLogsForTopic(topicId, ownerId = DEFAULT_OWNER, lookbackMs = 1209600000, limit = 20) {
		return this.evaluations.getMaterialForTopic(topicId, ownerId, lookbackMs, limit)
	}

	hasEvaluationLog(articleId, topicId, ownerId = DEFAULT_OWNER) {
		return this.evaluations.hasLog(articleId, topicId, ownerId)
	}

	getEntitiesForTopic(topicId, ownerId = DEFAULT_OWNER, options = {}) {
		return this.evaluations.getEntitiesForTopic(topicId, ownerId, options)
	}

	getScoreHistory(topicId, ownerId = DEFAULT_OWNER, sinceTimestamp = 0, limit = 500) {
		return this.evaluations.getScoreHistory(topicId, ownerId, sinceTimestamp, limit)
	}

	resetTopicEvaluations(topicId, ownerId = DEFAULT_OWNER) {
		const parsed = this.topics.normalizeKey(topicId, ownerId)
		const evalsRes = this.evaluations.deleteForTopic(parsed.id, parsed.owner_id)
		const thesisRes = this.db.prepare("DELETE FROM theses WHERE owner_id = ? AND topic_id = ?").run(parsed.owner_id, parsed.id)
		const routingRes = this.routing.deleteForTopic(parsed.id, parsed.owner_id)
		return {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			evaluations_deleted: evalsRes.changes,
			theses_deleted: thesisRes.changes,
			routing_logs_deleted: routingRes.changes
		}
	}

	resetCompositeRollup(topicId, ownerId = DEFAULT_OWNER) {
		const parsed = this.topics.normalizeKey(topicId, ownerId)
		const evalsRes = this.evaluations.deleteForTopic(parsed.id, parsed.owner_id)
		const thesisRes = this.theses.deleteThesis(parsed.id, parsed.owner_id)
		return {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			evaluations_deleted: evalsRes.changes,
			theses_deleted: thesisRes.changes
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

	// Routing methods
	insertRoutingLog(log) {
		return this.routing.insert(log)
	}

	insertRoutingLogsBatch(logs) {
		return this.routing.insertBatch(logs)
	}

	getRoutingLog(articleId, topicId, ownerId = DEFAULT_OWNER) {
		return this.routing.get(articleId, topicId, ownerId)
	}

	getIncompleteArticlesForTopic(topic, stage = "routing", options = {}) {
		return this.routing.getIncompleteArticlesForTopic(topic, stage, options)
	}

	getUnroutedArticlesForTopic(topic, maxArticles = 15, lookbackCutoff = Date.now() - 7 * 24 * 3600000) {
		return this.routing.getUnroutedArticlesForTopic(topic, maxArticles, lookbackCutoff)
	}

	getMatchedUnscoredArticlesForTopic(topic, maxArticles = 15, lookbackCutoff = Date.now() - 7 * 24 * 3600000) {
		return this.routing.getMatchedUnscoredArticlesForTopic(topic, maxArticles, lookbackCutoff)
	}

	getCandidateBackfillArticles(topic, maxArticles = 15, lookbackCutoff = Date.now() - 7 * 24 * 3600000) {
		return this.getMatchedUnscoredArticlesForTopic(topic, maxArticles, lookbackCutoff)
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

	// Legacy aliases
	getSymbolMetadata(symbol) {
		const topic = this.getTopic(symbol, DEFAULT_OWNER)
		if (!topic) return null
		return {
			symbol: topic.id,
			company_name: topic.name,
			keywords: topic.keywords || []
		}
	}

	upsertSymbolMetadata(meta) {
		this.upsertTopic({
			id: meta.symbol,
			owner_id: DEFAULT_OWNER,
			name: meta.company_name || meta.symbol,
			extends: "EQUITY",
			is_public: 1,
			tickers: [meta.symbol],
			keywords: meta.keywords || [meta.company_name || meta.symbol]
		})
	}

	getSymbolThesis(symbol) {
		const thesis = this.getThesis(symbol, DEFAULT_OWNER)
		if (!thesis) return null
		return {
			...thesis,
			symbol: thesis.topic_id
		}
	}

	upsertSymbolThesis(thesis) {
		this.upsertThesis({
			...thesis,
			topic_id: thesis.symbol || thesis.topic_id,
			owner_id: thesis.owner_id || DEFAULT_OWNER
		})
	}

	getRecentEvaluationLogsForSymbol(symbol, limit = 3) {
		return this.getRecentEvaluationLogsForTopic(symbol, DEFAULT_OWNER, limit)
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

	close() {
		this.bundle.close()
	}
}
