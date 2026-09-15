import { Store } from "./store.js"
import { Router } from "./router.js"
import { Scorer } from "./scorer.js"
import { Synthesizer, createDefaultSynthesizer } from "./synthesizer.js"
import { DAGResolver } from "./dag.js"
import { FinnhubSource } from "./sources/finnhub.js"
import { StockTwitsSource } from "./sources/stocktwits.js"
import { RssSource } from "./sources/rss.js"
import { resolveTopic, resolveEffectiveTopic, isArticleSourceAllowedForTopic } from "./resolver.js"
import { parseTopicId, toQualifiedTopicId, DEFAULT_OWNER } from "./topic.js"
import { calculateTier1Rollup, applyArticleToHierarchy } from "./composite.js"
import { Significance } from "./types.js"
import { parseDurationMs, backfillHistoricalArticles } from "./backfill.js"
import { loadEngineConfig } from "./config.js"
import Queue from "queue"

const engineConfig = loadEngineConfig()

function isCompositeTopic(topic) {
	return Boolean(topic && topic.dependencies && typeof topic.dependencies === "object" && Object.keys(topic.dependencies).length > 0)
}

function normalizeArticle(raw) {
	if (!raw || typeof raw !== "object") return null
	if (raw.specversion || (raw.type && raw.data && typeof raw.data === "object")) {
		const data = raw.data || {}
		const publishedTime = raw.time ? (typeof raw.time === "number" ? raw.time : Date.parse(raw.time)) : (data.published_at ? (typeof data.published_at === "number" ? data.published_at : Date.parse(data.published_at)) : Date.now())
		return {
			id: raw.id || data.id,
			url: data.url || data.link || null,
			title: data.title || raw.subject || data.headline || "",
			content: data.content || data.content_text || data.content_html || data.summary || data.text || data.body || "",
			source: raw.source || data.source || "cloudevent",
			sources: raw.sources || data.sources,
			published_at: isNaN(publishedTime) ? Date.now() : publishedTime,
			author: data.author || (Array.isArray(data.authors) ? data.authors.map(function(a) { return a.name || a }).join(", ") : null),
			metadata: data.metadata || null
		}
	}
	if (raw.content_text || raw.content_html || raw.date_published) {
		const publishedTime = raw.date_published ? Date.parse(raw.date_published) : (typeof raw.published_at === "number" ? raw.published_at : Date.now())
		return {
			id: raw.id ? String(raw.id) : undefined,
			url: raw.url || raw.external_url || null,
			title: raw.title || "",
			content: raw.content_text || raw.content_html || raw.summary || "",
			source: raw.source || "json_feed",
			sources: raw.sources,
			published_at: isNaN(publishedTime) ? Date.now() : publishedTime,
			author: raw.authors ? (Array.isArray(raw.authors) ? raw.authors.map(function(a) { return a.name || a }).join(", ") : String(raw.authors)) : (raw.author || null),
			metadata: raw.metadata || null
		}
	}
	const pub = typeof raw.published_at === "number" ? raw.published_at : (raw.published_at ? Date.parse(raw.published_at) : (raw.datetime ? raw.datetime * 1000 : Date.now()))
	return {
		id: raw.id,
		url: raw.url || raw.link || null,
		title: raw.title || raw.headline || "",
		content: raw.content || raw.summary || raw.body || raw.text || "",
		source: raw.source || "unknown",
		sources: raw.sources,
		published_at: isNaN(pub) ? Date.now() : pub,
		author: raw.author || null,
		metadata: raw.metadata || null,
		raw: raw.raw
	}
}

export class Engine extends EventTarget {
	constructor(options = {}) {
		super()
		this.dbPath = options.dbPath || process.env.DB_PATH || "var/data.db"
		this.engineConfig = options.engineConfig || engineConfig
		this.pollIntervalMs = options.pollIntervalMs || this.engineConfig.poll_interval_ms || 60000

		this.store = new Store(this.dbPath)
		this.router = options.router || new Router()
		this.scorer = options.scorer || new Scorer()
		this.synthesizer = options.synthesizer || createDefaultSynthesizer(options.engineConfig)
		this.dagResolver = new DAGResolver()

		const envConcurrency = process.env.SCORER_CONCURRENCY
		this.scoringConcurrency = Math.max(1, parseInt(options.scoringConcurrency || options.scorerConcurrency || envConcurrency || this.engineConfig.scorer?.concurrency || this.scorer?.provider?.concurrency || 1, 10))
		this.scoringQueue = new Queue({
			concurrency: this.scoringConcurrency,
			autostart: true
		})
		this.pendingScoringCount = 0

		this.appName = options.appName || process.env.APP_NAME || ""
		this.explicitTopics = new Set()
		this.watchedTopics = new Set()
		const initialTopics = options.topics || []
		for (const t of initialTopics) {
			try {
				this.explicitTopics.add(toQualifiedTopicId(t))
			} catch (e) {}
		}
		this.loadActiveWatchlistTopics()

		this.sources = [
			new FinnhubSource(),
			new StockTwitsSource(),
			new RssSource()
		]

		this.timer = null
		this.debounceTimer = null
		this.isPolling = false
		this.running = false
		this.cycleCounter = 0
		this.failedEvaluations = new Map()
		this.maxEvaluationRetries = options.maxEvaluationRetries || 3
		this.backfillRetryCooldownMs = options.backfillRetryCooldownMs !== undefined ? options.backfillRetryCooldownMs : 30000
	}

	loadActiveWatchlistTopics() {
		const next = new Set(this.explicitTopics)
		try {
			if (this.store && this.store.watchlists && typeof this.store.watchlists.listActive === "function") {
				const activeLists = this.store.watchlists.listActive()
				for (const list of activeLists) {
					if (Array.isArray(list.topics)) {
						for (const item of list.topics) {
							try {
								const ref = (typeof item === "object" && item !== null && item.topic) ? item.topic : item
								if (ref) next.add(toQualifiedTopicId(ref))
							} catch (e) {}
						}
					}
				}
			}
		} catch (e) {}
		this.watchedTopics = next
		return this.watchedTopics
	}

	on(type, listener) {
		const wrapper = function(e) {
			listener(e.detail !== undefined ? e.detail : e, e)
		}
		this.addEventListener(type, wrapper)
		return wrapper
	}

	off(type, wrapper) {
		this.removeEventListener(type, wrapper)
	}

	emit(type, detail) {
		this.dispatchEvent(new CustomEvent(type, { detail: detail }))
	}

	broadcastEvent(type, payload, mode = "live") {
		const envelope = {
			type: type,
			mode: mode,
			timestamp: Date.now(),
			payload: payload
		}
		this.dispatchEvent(new CustomEvent(type, { detail: payload }))
		this.dispatchEvent(new CustomEvent("event", { detail: envelope }))
	}

	async resolveTopicDefinition(topicRef) {
		const parsed = parseTopicId(topicRef)
		return this.dagResolver.resolveTopic(topicRef, function(id, owner) {
			return this.store.getTopic(id, owner)
		}.bind(this))
	}

	async registerTopic(topicData) {
		await this.dagResolver.validateRegistration(topicData, function(id, owner) {
			return this.store.getTopic(id, owner)
		}.bind(this), topicData.owner_id !== undefined && topicData.owner_id !== null ? topicData.owner_id : DEFAULT_OWNER)

		const stored = this.store.upsertTopic(topicData)
		const qualified = toQualifiedTopicId(stored)

		if (isCompositeTopic(stored)) {
			await this.hydrateCompositeMath(stored)
		}

		return { topic: stored, qualified: qualified }
	}

	async deleteTopic(topicRef, options = {}) {
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		this.store.deleteTopic(parsed.id, parsed.owner_id, options)
		this.explicitTopics.delete(qualified)
		this.watchedTopics.delete(qualified)
		this.dagResolver.clearCache()
		this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
		return { success: true, deleted: qualified }
	}

	async resetTopic(topicRef) {
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		const result = this.store.resetTopicEvaluations(parsed.id, parsed.owner_id)
		if (this.watchedTopics.has(qualified)) {
			this.scheduleDebouncedHarvest(100)
		}
		return { success: true, topic: qualified, ...result }
	}

	async watchTopics(topics = []) {
		for (const ref of topics) {
			const qualified = toQualifiedTopicId(ref)
			this.explicitTopics.add(qualified)
			if (!this.watchedTopics.has(qualified)) {
				this.watchedTopics.add(qualified)
				const topic = await resolveTopic(qualified, this.store)
				if (topic && isCompositeTopic(topic)) {
					await this.hydrateCompositeMath(topic)
				}
			}
		}
		const current = Array.from(this.watchedTopics)
		this.broadcastEvent("watched_topics_updated", { watched: current })
		return { watched: current }
	}

	async unwatchTopics(topics = []) {
		for (const ref of topics) {
			const qualified = toQualifiedTopicId(ref)
			this.explicitTopics.delete(qualified)
		}
		this.loadActiveWatchlistTopics()
		const current = Array.from(this.watchedTopics)
		this.broadcastEvent("watched_topics_updated", { watched: current })
		return { watched: current }
	}

	clearExecutionErrors(topicQualified, articleId = null) {
		if (topicQualified && articleId) {
			this.failedEvaluations.delete(`${toQualifiedTopicId(topicQualified)}:${articleId}`)
		} else if (topicQualified) {
			const prefix = `${toQualifiedTopicId(topicQualified)}:`
			for (const key of this.failedEvaluations.keys()) {
				if (key.startsWith(prefix)) this.failedEvaluations.delete(key)
			}
		} else {
			this.failedEvaluations.clear()
		}
	}

	async reloadWatchlists() {
		const prev = new Set(this.watchedTopics)
		this.loadActiveWatchlistTopics()
		for (const topicId of this.watchedTopics) {
			if (!prev.has(topicId)) {
				const topic = await resolveTopic(topicId, this.store)
				if (topic && isCompositeTopic(topic)) {
					await this.hydrateCompositeMath(topic)
				}
			}
		}
		const current = Array.from(this.watchedTopics)
		this.broadcastEvent("watched_topics_updated", { watched: current })
		return { watched: current }
	}

	scheduleDebouncedHarvest(delayMs = 500) {
		if (this.debounceTimer) clearTimeout(this.debounceTimer)
		this.debounceTimer = setTimeout(function() {
			this.runPollCycle().catch(function(err) {
				console.error(`[Engine] Debounced harvest error:`, err.message)
			})
		}.bind(this), delayMs)
	}

	scheduleNextPoll() {
		if (this.timer) clearTimeout(this.timer)
		if (!this.running) return
		this.timer = setTimeout(function() {
			this.runPollCycle().catch(function(err) {
				console.error("[Engine] Poll cycle error:", err.message)
			})
		}.bind(this), this.pollIntervalMs)
	}

	async hydrateCompositeMath(compositeTopic) {
		const parsed = parseTopicId(compositeTopic)
		const rawDeps = typeof compositeTopic.dependencies === "string" ? JSON.parse(compositeTopic.dependencies || "{}") : (compositeTopic.dependencies || {})
		const constituentThesesMap = new Map()

		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = parseTopicId(depRef)
			const depThesis = this.store.getThesis(depParsed.id, depParsed.owner_id)
			constituentThesesMap.set(toQualifiedTopicId(depParsed), depThesis)
		}

		const rollup = calculateTier1Rollup(compositeTopic, constituentThesesMap)
		const existingThesis = this.store.getThesis(parsed.id, parsed.owner_id)

		const updatedThesis = {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: rollup.score,
			confidence: rollup.confidence,
			score_at_last_synthesis: existingThesis ? existingThesis.score_at_last_synthesis : null,
			score_at_last_shift: existingThesis ? existingThesis.score_at_last_shift : null,
			thesis_summary: existingThesis ? existingThesis.thesis_summary : `Composite rolled up score: ${rollup.score}`,
			top_drivers: existingThesis ? existingThesis.top_drivers : [],
			factor_attribution: rollup.factor_attribution,
			last_article_id: null,
			updated_at: Date.now()
		}

		this.store.upsertThesis(updatedThesis)
		return updatedThesis
	}

	async getActiveLeafTopics() {
		this.loadActiveWatchlistTopics()
		const self = this
		const leafRefs = await this.dagResolver.getActiveLeaves(Array.from(this.watchedTopics), function(id, owner) {
			return self.store.getTopic(id, owner)
		})
		const leafObjects = []
		for (const ref of leafRefs) {
			const parsed = parseTopicId(ref)
			let topic = this.store.getTopic(parsed.id, parsed.owner_id)
			if (topic) leafObjects.push(topic)
		}
		return leafObjects
	}

	async ingestArticles(rawArticles) {
		if (!rawArticles) return { ingested: 0, articles: [] }
		const rawList = Array.isArray(rawArticles) ? rawArticles : (rawArticles?.items && Array.isArray(rawArticles.items) ? rawArticles.items : [rawArticles])
		if (rawList.length === 0) return { ingested: 0, articles: [] }
		const newlyIngested = []
		const ingestedById = new Map()
		for (const raw of rawList) {
			if (!raw) continue
			const art = normalizeArticle(raw)
			if (!art || (!art.title && !art.url && !art.id)) continue
			const insertedRes = this.store.insertArticle(art)
			if (insertedRes.inserted) {
				art.id = insertedRes.id
				if (!ingestedById.has(art.id)) {
					ingestedById.set(art.id, art)
					newlyIngested.push(art)
				}
				this.broadcastEvent("article_ingested", { article_id: insertedRes.id, title: art.title, source: art.source })
			} else if (insertedRes.id && Array.isArray(art.sources) && art.sources.length > 0) {
				let existingSources = []
				if (ingestedById.has(insertedRes.id)) {
					const existing = ingestedById.get(insertedRes.id)
					existing.sources = Array.from(new Set([...(existing.sources || []), ...art.sources]))
					existingSources = existing.sources
				} else if (this.store && typeof this.store.getArticle === "function") {
					const existingDb = this.store.getArticle(insertedRes.id)
					if (existingDb) {
						existingSources = Array.from(new Set([...(existingDb.sources || []), ...art.sources]))
					}
				}
				if (existingSources.length > 0 && this.store && typeof this.store.updateArticleSources === "function") {
					this.store.updateArticleSources(insertedRes.id, existingSources)
				}
			}
		}
		if (newlyIngested.length > 0) {
			const activeLeafTopics = await this.getActiveLeafTopics()
			if (activeLeafTopics.length > 0) {
				await this.processIngestedArticles(newlyIngested, activeLeafTopics)
			}
		}
		return { ingested: newlyIngested.length, articles: newlyIngested }
	}

	async runPollCycle() {
		if (this.isPolling) {
			console.log("[Engine] Previous poll cycle still running. Skipping concurrent run.")
			return
		}
		this.isPolling = true
		const startMs = Date.now()
		try {
			const activeLeafTopics = await this.getActiveLeafTopics()
			console.log(`[Engine] Poll cycle ${this.cycleCounter + 1} started (${this.watchedTopics.size} watched topics, ${activeLeafTopics.length} active leaf topics)...`)
			if (activeLeafTopics.length === 0) {
				console.log("[Engine] No active leaf topics. Polling deferred.")
				return
			}
			const allArticles = []
			const results = await Promise.allSettled(this.sources.map(async function(source) {
				try {
					return await source.fetchArticles({
						store: this.store,
						leafTopics: activeLeafTopics
					})
				} catch (err) {
					console.error(`[Engine] Error running feed source "${source.name}":`, err.stack || err.message)
					return []
				}
			}.bind(this)))
			for (const res of results) {
				if (res.status === "fulfilled" && Array.isArray(res.value)) {
					for (const art of res.value) {
						allArticles.push(art)
					}
				}
			}
			const ingestResult = await this.ingestArticles(allArticles)
			this.cycleCounter++
			const elapsedMs = Date.now() - startMs
			console.log(`[Engine] Poll cycle ${this.cycleCounter} completed in ${elapsedMs}ms (${ingestResult.ingested} new article(s) ingested).`)
		} finally {
			this.isPolling = false
			if (this.running) {
				this.scheduleNextPoll()
			}
		}
	}

	async processIngestedArticles(articles, activeLeafTopics) {
		articles.sort(function(a, b) {
			return ((a && a.published_at) || 0) - ((b && b.published_at) || 0)
		})
		let articlesToRoute = articles
		if (this.scorer?.deduplicator?.deduplicateIngestedBatch) {
			const batchDedup = await this.scorer.deduplicator.deduplicateIngestedBatch(articles, this.store)
			articlesToRoute = batchDedup.uniqueArticles
			if (batchDedup.duplicates && batchDedup.duplicates.length > 0) {
				console.log(`[Engine] Suppressed ${batchDedup.duplicates.length} raw ingest near-duplicates [0 LLM tokens]`)
				if (this.store && typeof this.store.updateArticleSources === "function") {
					for (const d of batchDedup.duplicates) {
						if (d.matchedArticle && d.matchedArticle.id && Array.isArray(d.matchedArticle.sources)) {
							this.store.updateArticleSources(d.matchedArticle.id, d.matchedArticle.sources)
						}
					}
				}
			}
		}
		console.log(`[Engine] Ingested ${articles.length} new article(s) (${articlesToRoute.length} unique). Running Router...`)
		const routingResults = await this.router.routeArticles(articlesToRoute, activeLeafTopics, this.store)
		const providerName = this.router?.provider?.name || "Router"
		const routingLogsToInsert = []
		for (const art of articlesToRoute) {
			const artId = art.id
			if (!artId) continue
			const matchedTopics = new Set((routingResults.get(artId) || []).map(toQualifiedTopicId))
			let candidateTopics = activeLeafTopics
			if (Array.isArray(art.target_topic_ids) && art.target_topic_ids.length > 0) {
				const targetSet = new Set(art.target_topic_ids.map(toQualifiedTopicId))
				candidateTopics = activeLeafTopics.filter(function(t) { return targetSet.has(toQualifiedTopicId(t)) })
			} else {
				candidateTopics = activeLeafTopics.filter(function(t) {
					return isArticleSourceAllowedForTopic(t, art, this.store)
				}.bind(this))
			}
			for (const topic of candidateTopics) {
				const qTopic = toQualifiedTopicId(topic)
				const isMatch = matchedTopics.has(qTopic)
				const parsed = parseTopicId(qTopic)
				routingLogsToInsert.push({
					article_id: artId,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					matched: isMatch ? 1 : 0,
					meta_json: { provider: providerName }
				})
			}
		}
		if (routingLogsToInsert.length > 0) {
			this.store.insertRoutingLogsBatch(routingLogsToInsert)
		}
		const effectiveCache = new Map()
		const topicToArticles = new Map()
		for (const art of articlesToRoute) {
			const artId = art.id
			const matchedTopics = routingResults.get(artId) || []
			for (const tRef of matchedTopics) {
				const qualified = toQualifiedTopicId(tRef)
				let effective = effectiveCache.get(qualified)
				if (effective === undefined) {
					const parsed = parseTopicId(qualified)
					const stored = this.store.getTopic(parsed.id, parsed.owner_id)
					effective = stored ? await resolveEffectiveTopic(stored, this.store) : null
					effectiveCache.set(qualified, effective)
				}
				if (!effective || effective.is_template) continue
				const hasProcessing = Boolean(effective.processing)
				const hasAnalysis = Boolean(effective.analysis)
				if (!hasProcessing && !hasAnalysis) {
					const parsed = parseTopicId(qualified)
					this.store.insertEvaluationLog({
						article_id: artId,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						old_score: 0,
						new_score: 0,
						score_delta: 0,
						significance: "MODERATE",
						reason: "Routing match",
						created_at: Date.now()
					})
					this.broadcastEvent("routed", {
						topic: qualified,
						article: art
					})
					continue
				}
				if (!topicToArticles.has(qualified)) topicToArticles.set(qualified, [])
				topicToArticles.get(qualified).push(art)
			}
		}

		// Stage 1: Batch Leaf Scoring
		const modifiedLeaves = new Set()
		const topicEntries = Array.from(topicToArticles.entries())

		const scoringPromises = topicEntries.map(function([topicQualified, artList]) {
			return this.enqueueTopicScoring(topicQualified, artList, modifiedLeaves, "Scoring article")
		}.bind(this))

		await Promise.all(scoringPromises)

		// Stage 2: Bottom-Up Tier 1 Math Rollup & Tier 2 Wave Synthesis
		if (modifiedLeaves.size > 0) {
			await this.executeCascadeRollupAndSynthesis(Array.from(modifiedLeaves), articlesToRoute)
		}
	}

	_handleEvaluationError(topicQualified, article, err) {
		const failKey = `${topicQualified}:${article?.id || ""}`
		const causeMsg = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : ""
		console.error(`[Engine] Error scoring article "${article?.title || article?.id}" for ${topicQualified}:`, `${err.message}${causeMsg}`)
		const prevFail = this.failedEvaluations.get(failKey) || { attempts: 0, lastError: "", lastAttemptAt: 0 }
		const currentAttempts = prevFail.attempts + 1
		this.failedEvaluations.set(failKey, {
			attempts: currentAttempts,
			lastError: err.message || String(err),
			lastAttemptAt: Date.now()
		})
		if (currentAttempts >= this.maxEvaluationRetries) {
			console.warn(`[Engine] Poison pill quarantined for ${topicQualified}: article "${article?.title || article?.id}" failed ${currentAttempts} times. Recording ERROR evaluation log.`)
			const parsed = parseTopicId(topicQualified)
			const currentThesis = this.store.getThesis(parsed.id, parsed.owner_id)
			const oldScore = currentThesis ? currentThesis.score : 0.0
			if (article?.id) {
				this.store.insertEvaluationLog({
					article_id: article.id,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					old_score: oldScore,
					new_score: oldScore,
					score_delta: 0,
					significance: "ERROR",
					reason: `Evaluation failed after ${currentAttempts} attempts: ${err.message}`,
					metadata_json: {
						error: err.message,
						stack: err.stack,
						attempts: currentAttempts,
						quarantined_at: Date.now()
					},
					created_at: Date.now()
				})
			}
			this.failedEvaluations.delete(failKey)
			this.broadcastEvent("evaluation_error", {
				topic: topicQualified,
				article_id: article?.id,
				error: err.message,
				quarantined: true
			})
		}
	}

	enqueueTopicScoring(topicQualified, articles, modifiedLeavesSet = null, logPrefix = "Scoring article") {
		const sortedArticles = [...articles].sort(function(a, b) {
			const timeA = (a.published_at || a.ingested_at || a.created_at || 0)
			const timeB = (b.published_at || b.ingested_at || b.created_at || 0)
			if (timeA !== timeB) return timeA - timeB
			const idA = String(a.id || "")
			const idB = String(b.id || "")
			return idA < idB ? -1 : (idA > idB ? 1 : 0)
		})
		if (this.scorer?.deduplicator?.trackInFlightArticle) {
			for (const art of sortedArticles) {
				this.scorer.deduplicator.trackInFlightArticle(topicQualified, art)
			}
		}
		this.pendingScoringCount = (this.pendingScoringCount || 0) + sortedArticles.length
		const self = this
		const batchSize = (this.engineConfig.scorer && this.engineConfig.scorer.batch_size) || (this.engineConfig.batch_sizes && this.engineConfig.batch_sizes.scorer) || 10
		return new Promise(function(resolveTopic) {
			self.scoringQueue.push(async function() {
				const inMemoryProcessed = []
				for (let b = 0; b < sortedArticles.length; b += batchSize) {
					const articleChunk = sortedArticles.slice(b, b + batchSize)
					const pendingCount = self.pendingScoringCount
					if (articleChunk.length === 1) {
						console.log(`[Engine] ${logPrefix} "${articleChunk[0].title || articleChunk[0].id}" for topic ${topicQualified}... [Queue: ${pendingCount} pending | Concurrency: ${self.scoringConcurrency}]`)
					} else {
						console.log(`[Engine] ${logPrefix} (batch of ${articleChunk.length}) for topic ${topicQualified}... [Queue: ${pendingCount} pending | Concurrency: ${self.scoringConcurrency}]`)
					}
					let batchResults = []
					if (self.scorer && typeof self.scorer.processArticlesBatch === "function") {
						try {
							batchResults = await self.scorer.processArticlesBatch(self.store, topicQualified, articleChunk, inMemoryProcessed)
						} catch (batchErr) {
							for (const article of articleChunk) {
								try {
									const res = await self.scorer.processArticle(self.store, topicQualified, article, inMemoryProcessed)
									batchResults.push({ ...res, article: article })
								} catch (err) {
									self._handleEvaluationError(topicQualified, article, err)
								}
							}
						}
					} else {
						for (const article of articleChunk) {
							try {
								const res = await self.scorer.processArticle(self.store, topicQualified, article, inMemoryProcessed)
								batchResults.push({ ...res, article: article })
							} catch (err) {
								self._handleEvaluationError(topicQualified, article, err)
							}
						}
					}

					for (const res of batchResults) {
						const article = res.article || null
						const failKey = `${topicQualified}:${article?.id || ""}`
						if (self.failedEvaluations.has(failKey)) {
							self.failedEvaluations.delete(failKey)
						}
						if (res && !res.alreadyEvaluated && !res.duplicate) {
							if (res.processed && article) {
								self.broadcastEvent("processed", {
									topic: topicQualified,
									result: res.processed,
									article: article
								})
							}
							if (res.analyzed && article) {
								self.broadcastEvent("analyzed", {
									topic: topicQualified,
									result: res.analyzed,
									thesis: res.thesis,
									score_delta: res.score_delta,
									article: article
								})
							}
							const isShift = res.isShift !== undefined ? res.isShift : (res.score_delta !== undefined ? res.score_delta !== 0 : true)
							if (res.thesis) {
								if (isShift && modifiedLeavesSet) modifiedLeavesSet.add(topicQualified)
								console.log(`[Engine] Updated score for ${topicQualified}: Score ${res.thesis.score} (Conf: ${res.thesis.confidence})`)
							}
						}
					}
					for (const article of articleChunk) {
						self.pendingScoringCount = Math.max(0, (self.pendingScoringCount || 1) - 1)
						if (self.scorer?.deduplicator?.untrackInFlightArticle) {
							self.scorer.deduplicator.untrackInFlightArticle(topicQualified, article)
						}
					}
				}
				console.log(`[Engine] Finished scoring for topic ${topicQualified}. [Queue: ${self.pendingScoringCount} remaining]`)
				resolveTopic()
			})
		})
	}

	async executeCascadeRollupAndSynthesis(modifiedLeafRefs, scoredArticles = []) {
		const self = this
		const effectiveConfig = this.engineConfig || engineConfig
		// Stage 1b: Grounded Leaf Narrative Synthesis for dirty leaves
		for (const leafRef of (modifiedLeafRefs || [])) {
			const leafParsed = parseTopicId(leafRef)
			const leafTopic = this.store.getTopic(leafParsed.id, leafParsed.owner_id)
			const leafThesis = this.store.getThesis(leafParsed.id, leafParsed.owner_id)
			const effectiveLeaf = leafTopic ? await resolveEffectiveTopic(leafTopic, this.store) : null
			if (effectiveLeaf && leafThesis && effectiveLeaf.synthesis) {
				const isFirst = leafThesis.score_at_last_synthesis === null || leafThesis.score_at_last_synthesis === undefined
				const drift = Math.abs(leafThesis.score - (leafThesis.score_at_last_synthesis !== null ? leafThesis.score_at_last_synthesis : leafThesis.score))
				const ttlMs = effectiveLeaf.synthesis?.ttl_ms || effectiveConfig.synthesizer?.ttl_ms || effectiveConfig.synthesis_ttl_ms || 86400000
				const driftThresh = effectiveLeaf.synthesis?.drift_threshold ?? effectiveConfig.synthesizer?.drift_threshold ?? effectiveConfig.llm_drift_threshold ?? 0.10
				const isStale = (Date.now() - (leafThesis.updated_at || 0)) > ttlMs
				const needsSynth = isFirst || drift >= driftThresh || isStale
				if (needsSynth && typeof this.synthesizer?.synthesizeLeafTopic === "function") {
					const materialLogs = this.store.getMaterialEvaluationLogsForTopic(leafParsed.id, leafParsed.owner_id, 14 * 86400000, 15)
					const synthRes = await this.synthesizer.synthesizeLeafTopic(effectiveLeaf, leafThesis, materialLogs)
					if (synthRes && !synthRes.failed) {
						leafThesis.thesis_summary = synthRes.thesis_summary
						leafThesis.top_drivers = synthRes.top_drivers
						leafThesis.score_at_last_synthesis = leafThesis.score
						this.store.upsertThesis(leafThesis)
						console.log(`[Engine] Updated thesis narrative for ${leafRef}`)
						this.broadcastEvent("synthesized", { topic_id: leafParsed.id, owner_id: leafParsed.owner_id, thesis: leafThesis })
					}
				}
			}
		}

		const scopeTopics = this.watchedTopics && this.watchedTopics.size > 0 ? Array.from(this.watchedTopics) : this.store.listTopics()
		const ancestorComposites = await this.dagResolver.getAncestorComposites(modifiedLeafRefs, scopeTopics, function(id, owner) {
			return self.store.getTopic(id, owner)
		})
		if (ancestorComposites.length === 0) return

		const dirtyComposites = []
		const modifiedSet = new Set((modifiedLeafRefs || []).map(toQualifiedTopicId))
		const compShiftThreshold = effectiveConfig.composite_shift_threshold ?? effectiveConfig.shift_threshold ?? 0.02
		const uniqueArticlesMap = new Map()
		if (Array.isArray(scoredArticles)) {
			for (const art of scoredArticles) {
				if (art && art.id && !uniqueArticlesMap.has(art.id)) {
					uniqueArticlesMap.set(art.id, art)
				}
			}
		}
		const sortedArticles = Array.from(uniqueArticlesMap.values()).sort(function(a, b) {
			const timeA = (a.published_at || a.ingested_at || a.created_at || 0)
			const timeB = (b.published_at || b.ingested_at || b.created_at || 0)
			if (timeA !== timeB) return timeA - timeB
			const idA = String(a.id || "")
			const idB = String(b.id || "")
			return idA < idB ? -1 : (idA > idB ? 1 : 0)
		})
		const rankedComposites = []
		for (const compInfo of ancestorComposites) {
			const parsed = parseTopicId(compInfo.id)
			const compTopic = this.store.getTopic(parsed.id, parsed.owner_id)
			if (compTopic) {
				rankedComposites.push({ topic: compTopic, rank: compInfo.rank, id: compInfo.id })
			}
		}
		const stateMap = new Map()
		const batchArticleIds = new Set(sortedArticles.map(function(a) { return a.id }))
		for (const compInfo of rankedComposites) {
			const parsed = parseTopicId(compInfo.id)
			const compThesis = this.store.getThesis(parsed.id, parsed.owner_id)
			stateMap.set(compInfo.id, {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: compThesis ? compThesis.score : 0.0,
				confidence: compThesis ? compThesis.confidence : 0.0,
				last_article_id: compThesis ? compThesis.last_article_id : null,
				last_shift_score: (compThesis && compThesis.score_at_last_shift !== null && compThesis.score_at_last_shift !== undefined)
					? compThesis.score_at_last_shift
					: (compThesis ? compThesis.score : 0.0),
				score_at_last_synthesis: compThesis ? compThesis.score_at_last_synthesis : null,
				thesis_summary: compThesis ? compThesis.thesis_summary : null,
				factor_attribution: compThesis ? compThesis.factor_attribution : null,
				top_drivers: compThesis ? compThesis.top_drivers : [],
				evaluated: compThesis !== null && compThesis !== undefined,
				updated_at: compThesis ? compThesis.updated_at : 0
			})
			let rawDeps = compInfo.topic.dependencies || {}
			if (typeof rawDeps === "string") {
				try { rawDeps = JSON.parse(rawDeps) } catch (e) { rawDeps = {} }
			}
			for (const depRef of Object.keys(rawDeps)) {
				const depParsed = parseTopicId(depRef)
				const depQualified = toQualifiedTopicId(depParsed)
				if (!stateMap.has(depQualified)) {
					const depThesis = this.store.getThesis(depParsed.id, depParsed.owner_id)
					stateMap.set(depQualified, {
						topic_id: depParsed.id,
						owner_id: depParsed.owner_id,
						score: depThesis ? depThesis.score : 0.0,
						confidence: depThesis ? depThesis.confidence : 0.8,
						last_article_id: depThesis ? depThesis.last_article_id : null,
						thesis_summary: depThesis ? depThesis.thesis_summary : null,
						evaluated: depThesis !== null && depThesis !== undefined
					})
				}
			}
		}
		if (sortedArticles.length > 0) {
			for (const article of sortedArticles) {
				const evals = this.store.getEvaluationLogsForArticle(article.id)
				for (const ev of evals) {
					const qk = toQualifiedTopicId({ id: ev.topic_id, owner_id: ev.owner_id })
					if (!modifiedSet.has(qk)) continue
					const curr = stateMap.get(qk)
					if (!curr || !curr._preBatchInitialized) {
						const depThesis = this.store.getThesis(ev.topic_id, ev.owner_id)
						const hasBatchArt = depThesis && depThesis.last_article_id && batchArticleIds.has(depThesis.last_article_id)
						stateMap.set(qk, {
							...(curr || {}),
							topic_id: ev.topic_id,
							owner_id: ev.owner_id,
							score: ev.old_score !== undefined && ev.old_score !== null ? ev.old_score : (depThesis ? depThesis.score : 0.0),
							confidence: depThesis ? depThesis.confidence : 0.8,
							last_article_id: hasBatchArt ? null : (depThesis ? depThesis.last_article_id : null),
							thesis_summary: depThesis ? depThesis.thesis_summary : null,
							evaluated: true,
							_preBatchInitialized: true
						})
					}
				}
			}
		}
		const emittedShiftsCompSet = new Set()
		for (const article of sortedArticles) {
			const evals = this.store.getEvaluationLogsForArticle(article.id)
			const shifts = applyArticleToHierarchy(stateMap, article, evals, rankedComposites, {
				shiftThreshold: compShiftThreshold,
				modifiedSet: modifiedSet,
				damping: effectiveConfig.damping,
				damping_enabled: effectiveConfig.damping_enabled
			})
			for (const shift of shifts) {
				this.store.insertEvaluationLog({
					article_id: null,
					topic_id: shift.topic_id,
					owner_id: shift.owner_id,
					old_score: shift.old_score,
					new_score: shift.new_score,
					score_delta: shift.score_delta,
					significance: shift.significance,
					reason: shift.summary || "Composite score shift",
					created_at: shift.created_at || Date.now()
				})
				emittedShiftsCompSet.add(toQualifiedTopicId({ id: shift.topic_id, owner_id: shift.owner_id }))
			}
		}
		for (const compInfo of rankedComposites) {
			const compTopic = compInfo.topic
			const parsed = parseTopicId(compInfo.id)
			const compQualified = toQualifiedTopicId(parsed)
			const compState = stateMap.get(compInfo.id)
			let rawDeps = compTopic.dependencies || {}
			if (typeof rawDeps === "string") {
				try { rawDeps = JSON.parse(rawDeps) } catch (e) { rawDeps = {} }
			}
			const constituentThesesMap = new Map()
			for (const depRef of Object.keys(rawDeps)) {
				const depParsed = parseTopicId(depRef)
				const depQualified = toQualifiedTopicId(depParsed)
				const depState = stateMap.get(depQualified)
				if (depState && depState.evaluated !== false) {
					constituentThesesMap.set(depQualified, {
						score: depState.score,
						base_score: depState.base_score !== undefined ? depState.base_score : 0.0,
						confidence: depState.confidence,
						last_article_id: depState.last_article_id,
						thesis_summary: depState.thesis_summary
					})
				}
			}
			const finalRollup = calculateTier1Rollup(compTopic, constituentThesesMap, effectiveConfig)
			const lastShiftScore = compState.last_shift_score !== undefined ? compState.last_shift_score : 0.0
			const cumulativeDelta = Math.round((finalRollup.score - lastShiftScore) * 10000) / 10000
			if (!emittedShiftsCompSet.has(compQualified) && Math.abs(cumulativeDelta) >= compShiftThreshold) {
				const significance = Math.abs(cumulativeDelta) >= 0.3 ? Significance.MAJOR : Significance.ROLLUP
				const summary = `Composite score moved to ${finalRollup.score > 0 ? "+" : ""}${finalRollup.score.toFixed(2)}`
				this.store.insertEvaluationLog({
					article_id: null,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					old_score: lastShiftScore,
					new_score: finalRollup.score,
					score_delta: cumulativeDelta,
					significance: significance,
					reason: summary,
					created_at: Date.now()
				})
				compState.last_shift_score = finalRollup.score
			}
			const previousThesis = this.store.getThesis(parsed.id, parsed.owner_id)
			const isFirstSynthesis = previousThesis === null || previousThesis.score_at_last_synthesis === null || previousThesis.score_at_last_synthesis === undefined
			const drift = Math.abs(finalRollup.score - ((previousThesis && previousThesis.score_at_last_synthesis !== null && previousThesis.score_at_last_synthesis !== undefined) ? previousThesis.score_at_last_synthesis : finalRollup.score))
			const compTtlMs = effectiveConfig.synthesizer?.ttl_ms || effectiveConfig.synthesis_ttl_ms || 86400000
			const compDriftThresh = effectiveConfig.synthesizer?.drift_threshold ?? effectiveConfig.llm_drift_threshold ?? 0.10
			const isStale = previousThesis && (Date.now() - (previousThesis.updated_at || 0)) > compTtlMs
			let needsSynthesis = isFirstSynthesis || drift >= compDriftThresh || isStale
			const updatedThesis = {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: finalRollup.score,
				confidence: finalRollup.confidence,
				score_at_last_synthesis: previousThesis ? previousThesis.score_at_last_synthesis : null,
				score_at_last_shift: compState.last_shift_score,
				thesis_summary: previousThesis ? previousThesis.thesis_summary : `Composite score: ${finalRollup.score}`,
				top_drivers: previousThesis ? previousThesis.top_drivers : [],
				factor_attribution: finalRollup.factor_attribution,
				last_article_id: null,
				updated_at: Date.now()
			}
			this.store.upsertThesis(updatedThesis)
			this.broadcastEvent("synthesized", { topic_id: parsed.id, owner_id: parsed.owner_id, thesis: updatedThesis })
			if (compState) {
				compState.score = finalRollup.score
				compState.base_score = finalRollup.score
				compState.confidence = finalRollup.confidence
				compState.factor_attribution = finalRollup.factor_attribution
				compState.evaluated = true
			}
			stateMap.set(compQualified, {
				...(compState || {}),
				score: finalRollup.score,
				base_score: finalRollup.score,
				confidence: finalRollup.confidence,
				factor_attribution: finalRollup.factor_attribution,
				evaluated: true
			})
			if (needsSynthesis) {
				dirtyComposites.push({ topic: compTopic, thesis: updatedThesis, rank: compInfo.rank })
			}
		}

		// Stage 3: Level-by-Level Tier 2 Wave Synthesis
		if (dirtyComposites.length > 0) {
			const waves = new Map()
			for (const item of dirtyComposites) {
				const r = item.rank || 1
				if (!waves.has(r)) waves.set(r, [])
				waves.get(r).push(item)
			}

			const sortedRanks = Array.from(waves.keys()).sort(function(a, b) { return a - b })
			for (const rank of sortedRanks) {
				const waveItems = waves.get(rank)
				console.log(`[Engine] Executing Tier 2 Wave Synthesis for Rank ${rank} (${waveItems.length} composite(s))...`)

				const synthConcurrency = this.synthesizer?.concurrency || (this.synthesizer?.provider === "native" ? 1 : 3)
				const waveQueue = new Queue({
					concurrency: synthConcurrency,
					autostart: false
				})
				for (const item of waveItems) {
					waveQueue.push(async function() {
						const compTopic = item.topic
						const compThesis = item.thesis
						const compQualified = toQualifiedTopicId(compTopic)
						const pendingCount = waveQueue.length
						console.log(`[Engine] Synthesizing composite ${compQualified} (Rank ${rank})... [Queue: ${pendingCount} pending | Concurrency: ${synthConcurrency}]`)
						const baselineCutoff = Date.now() - 86400000
						const baselineScoresMap = new Map()
						let rawDeps = compTopic.dependencies || {}
						if (typeof rawDeps === "string") {
							try {
								rawDeps = JSON.parse(rawDeps)
							} catch (e) {
								rawDeps = {}
							}
						}
						for (const depRef of Object.keys(rawDeps)) {
							const depParsed = parseTopicId(depRef)
							const baseScore = this.store.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
							if (baseScore !== null) {
								baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
							}
						}
						const synthResult = await this.synthesizer.synthesizeComposite(compTopic, compThesis, baselineScoresMap)
						if (synthResult && !synthResult.failed) {
							compThesis.thesis_summary = synthResult.thesis_summary
							compThesis.top_drivers = synthResult.top_drivers
							compThesis.score_at_last_synthesis = compThesis.score
							compThesis.updated_at = Date.now()
							this.store.upsertThesis(compThesis)
							this.broadcastEvent("synthesized", { topic_id: compTopic.id, owner_id: compTopic.owner_id, thesis: compThesis })
						}
						const remaining = Math.max(0, waveQueue.length - 1)
						console.log(`[Engine] Finished synthesis for composite ${compQualified} (Rank ${rank}). [Queue: ${remaining} remaining]`)
					}.bind(this))
				}
				await waveQueue.start()
			}
		}
	}

	async backfillTopic(topicRef, options = {}) {
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		const windowStr = options.duration || options.windowStr || options.window || "3d"
		let lookbackMs = options.lookbackMs || parseDurationMs(windowStr)
		const maxAllowedLookbackMs = 5 * 24 * 3600000
		if (lookbackMs > maxAllowedLookbackMs) lookbackMs = maxAllowedLookbackMs
		const maxArticles = Number.isInteger(options.maxArticles) && options.maxArticles > 0 ? Math.min(options.maxArticles, 100) : 100
		const fetchFeeds = options.fetchFeeds !== undefined ? Boolean(options.fetchFeeds) : (options.networkFetch !== undefined ? Boolean(options.networkFetch) : true)
		const lookbackCutoff = Date.now() - lookbackMs
		const self = this

		const leafRefs = await this.dagResolver.getActiveLeaves([qualified], function(id, owner) {
			return self.store.getTopic(id, owner)
		})
		const leafTopics = []
		for (const ref of leafRefs) {
			const lParsed = parseTopicId(ref)
			const resolved = this.store.getTopic(lParsed.id, lParsed.owner_id) || await resolveTopic(ref, this.store)
			if (resolved && !isCompositeTopic(resolved) && !resolved.is_template) {
				leafTopics.push(resolved)
			}
		}
		if (leafTopics.length === 0) {
			const topTopic = this.store.getTopic(parsed.id, parsed.owner_id) || await resolveTopic(qualified, this.store)
			if (topTopic && !isCompositeTopic(topTopic) && !topTopic.is_template) {
				leafTopics.push(topTopic)
			}
		}

		let totalFetched = 0
		let totalInserted = 0
		if (fetchFeeds && leafTopics.length > 0) {
			for (const source of this.sources) {
				try {
					const articles = await source.fetchArticles({
						store: this.store,
						leafTopics: leafTopics,
						lookbackMs: lookbackMs
					})
					for (const art of articles) {
						if (!art || (!art.title && !art.url && !art.id)) continue
						totalFetched++
						const res = this.store.insertArticle(art)
						if (res.inserted) {
							totalInserted++
							this.broadcastEvent("article_ingested", { article_id: res.id, title: art.title, source: art.source })
						} else if (res.id && Array.isArray(art.sources) && art.sources.length > 0 && typeof this.store.updateArticleSources === "function") {
							const existingDb = this.store.getArticle(res.id)
							if (existingDb) {
								const combined = Array.from(new Set([...(existingDb.sources || []), ...art.sources]))
								this.store.updateArticleSources(res.id, combined)
							}
						}
					}
				} catch (err) {
					console.error(`[Engine] Error running backfill network fetch for ${source.name}:`, err.message)
				}
			}
		}

		let totalRouted = 0
		if (leafTopics.length > 0 && this.router && typeof this.router.routeArticles === "function") {
			const topicUnroutedMap = new Map()
			const allUnroutedArticlesMap = new Map()
			for (const topic of leafTopics) {
				const unroutedArticles = this.store.getIncompleteArticlesForTopic(topic, "routing", { maxArticles, lookbackCutoff })
				if (unroutedArticles.length > 0) {
					topicUnroutedMap.set(toQualifiedTopicId(topic), { topic: topic, articles: unroutedArticles })
					for (const art of unroutedArticles) {
						if (art.id && !allUnroutedArticlesMap.has(art.id)) {
							allUnroutedArticlesMap.set(art.id, art)
						}
					}
				}
			}
			if (allUnroutedArticlesMap.size > 0) {
				const uniqueArticles = Array.from(allUnroutedArticlesMap.values())
				const routingResults = await this.router.routeArticles(uniqueArticles, leafTopics, this.store)
				const routingLogsToInsert = []
				for (const [qTopic, entry] of topicUnroutedMap.entries()) {
					const lParsed = parseTopicId(qTopic)
					for (const art of entry.articles) {
						if (!art.id) continue
						if (!isArticleSourceAllowedForTopic(entry.topic, art, this.store)) continue
						const matched = new Set((routingResults.get(art.id) || []).map(toQualifiedTopicId))
						const isMatch = matched.has(qTopic)
						routingLogsToInsert.push({
							article_id: art.id,
							topic_id: lParsed.id,
							owner_id: lParsed.owner_id,
							matched: isMatch ? 1 : 0,
							meta_json: { provider: this.router?.provider?.name || "Router" }
						})
						totalRouted++
					}
				}
				if (routingLogsToInsert.length > 0) {
					this.store.insertRoutingLogsBatch(routingLogsToInsert)
				}
			}
		}

		const modifiedLeaves = new Set()
		const allBackfillArticles = []
		let totalScored = 0
		for (const topic of leafTopics) {
			const qTopic = toQualifiedTopicId(topic)
			const lParsed = parseTopicId(qTopic)
			let candidateArticles = this.store.routing && typeof this.store.routing.getMatchedArticlesForTopic === "function"
				? this.store.routing.getMatchedArticlesForTopic(topic, { maxArticles, lookbackCutoff })
				: this.store.getIncompleteArticlesForTopic(topic, "evaluation", { maxArticles, lookbackCutoff })
			if (!candidateArticles || candidateArticles.length === 0) continue
			const oldestPublishedAt = candidateArticles[0].published_at || lookbackCutoff
			const baselineScore = this.store.evaluations && typeof this.store.evaluations.getScoreAt === "function"
				? this.store.evaluations.getScoreAt(lParsed.id, lParsed.owner_id, oldestPublishedAt)
				: null
			if (this.store.evaluations && typeof this.store.evaluations.deleteSince === "function") {
				this.store.evaluations.deleteSince(lParsed.id, lParsed.owner_id, oldestPublishedAt)
			}
			const existingThesis = this.store.getThesis(lParsed.id, lParsed.owner_id)
			if (existingThesis) {
				existingThesis.score = baselineScore !== null ? baselineScore : 0
				existingThesis.score_at_last_shift = existingThesis.score
				this.store.upsertThesis(existingThesis)
			}
			this.clearExecutionErrors(qTopic)
			const now = Date.now()
			candidateArticles = candidateArticles.filter(function(art) {
				const failKey = `${qTopic}:${art.id || ""}`
				const failEntry = this.failedEvaluations.get(failKey)
				if (failEntry && (now - failEntry.lastAttemptAt) < this.backfillRetryCooldownMs) {
					return false
				}
				return true
			}.bind(this))
			if (candidateArticles.length === 0) continue
			totalScored += candidateArticles.length
			allBackfillArticles.push(...candidateArticles)
			await this.enqueueTopicScoring(qTopic, candidateArticles, modifiedLeaves, "Scoring backfill article")
		}

		if (modifiedLeaves.size > 0) {
			await this.executeCascadeRollupAndSynthesis(Array.from(modifiedLeaves), allBackfillArticles)
		}

		const targetTopic = this.store.getTopic(parsed.id, parsed.owner_id) || await resolveTopic(qualified, this.store)
		if (targetTopic && isCompositeTopic(targetTopic)) {
			await this.hydrateCompositeMath(targetTopic)
		}

		const thesis = this.store.getThesis(parsed.id, parsed.owner_id)
		return {
			ok: true,
			topic: qualified,
			leaves: leafTopics.map(toQualifiedTopicId),
			window: windowStr,
			lookback_ms: lookbackMs,
			max_articles: maxArticles,
			total_fetched: totalFetched,
			total_inserted: totalInserted,
			total_routed: totalRouted,
			total_scored: totalScored,
			thesis: thesis
		}
	}

	async retryExecutionErrors(topicRef, articleId = null) {
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		this.clearExecutionErrors(qualified, articleId)

		let retriedCount = 0
		if (articleId) {
			const res = this.store.evaluations.deleteForArticleTopic(articleId, parsed.id, parsed.owner_id)
			retriedCount = res ? res.changes : 0
		} else {
			const res = this.store.evaluations.deleteFailedForTopic(parsed.id, parsed.owner_id)
			retriedCount = res ? res.changes : 0
		}

		const self = this
		const leafRefs = await this.dagResolver.getActiveLeaves([qualified], function(id, owner) {
			return self.store.getTopic(id, owner)
		})
		const leafTopics = []
		for (const ref of leafRefs) {
			const lParsed = parseTopicId(ref)
			const resolved = this.store.getTopic(lParsed.id, lParsed.owner_id) || await resolveTopic(ref, this.store)
			if (resolved && !isCompositeTopic(resolved) && !resolved.is_template) {
				leafTopics.push(resolved)
			}
		}
		if (leafTopics.length === 0) {
			const topTopic = this.store.getTopic(parsed.id, parsed.owner_id) || await resolveTopic(qualified, this.store)
			if (topTopic && !isCompositeTopic(topTopic) && !topTopic.is_template) {
				leafTopics.push(topTopic)
			}
		}

		const modifiedLeaves = new Set()
		const scoredArticles = []
		for (const lTopic of leafTopics) {
			const qLeaf = toQualifiedTopicId(lTopic)
			let articlesToScore = []
			if (articleId) {
				const art = this.store.getArticle(articleId)
				if (art) articlesToScore.push(art)
			} else {
				articlesToScore = this.store.getIncompleteArticlesForTopic(lTopic, "evaluation", { maxArticles: 100, lookbackCutoff: 0 })
			}
			if (articlesToScore.length > 0) {
				scoredArticles.push(...articlesToScore)
				await this.enqueueTopicScoring(qLeaf, articlesToScore, modifiedLeaves, "Retrying failed article")
			}
		}
		if (modifiedLeaves.size > 0) {
			await this.executeCascadeRollupAndSynthesis(Array.from(modifiedLeaves), scoredArticles)
		}

		return { ok: true, retried: retriedCount }
	}

	async backfillNetworkArticles(newLeaves, options = {}) {
		if (!newLeaves || newLeaves.length === 0) return
		const startMs = Date.now()
		const lookbackMs = options.lookbackMs || (3 * 24 * 3600000)
		const topicRefs = newLeaves.map(toQualifiedTopicId).join(", ")
		console.log(`[Engine] Starting historical backfill from feeds for [${topicRefs}]...`)

		let totalIngested = 0
		for (const source of this.sources) {
			try {
				const articles = await source.fetchArticles({
					store: this.store,
					leafTopics: newLeaves,
					lookbackMs: lookbackMs,
					maxTickers: newLeaves.length
				})
				let srcCount = 0
				for (const art of articles) {
					if (!art || (!art.title && !art.url && !art.id)) continue
					const res = this.store.insertArticle(art)
					if (res.inserted) {
						srcCount++
						totalIngested++
						this.broadcastEvent("article_ingested", { article_id: res.id, title: art.title, source: art.source })
					} else if (res.id && Array.isArray(art.sources) && art.sources.length > 0) {
						if (this.store && typeof this.store.getArticle === "function" && typeof this.store.updateArticleSources === "function") {
							const existingDb = this.store.getArticle(res.id)
							if (existingDb) {
								const combined = Array.from(new Set([...(existingDb.sources || []), ...art.sources]))
								this.store.updateArticleSources(res.id, combined)
							}
						}
					}
				}
				if (srcCount > 0) {
					console.log(`[Engine] [${source.name}] Ingested ${srcCount} historical article(s) for [${topicRefs}]`)
				}
			} catch (err) {
				console.error(`[Engine] Error running network backfill for ${source.name}:`, err.message)
			}
		}

		const elapsedMs = Date.now() - startMs
		console.log(`[Engine] Historical backfill completed for [${topicRefs}] in ${elapsedMs}ms (${totalIngested} new article(s) ingested).`)
	}

	async backfillUnevaluatedArticles(targetTopics = [], options = {}) {
		const rawTopics = targetTopics.length > 0 ? targetTopics : await this.getActiveLeafTopics()
		if (rawTopics.length === 0) return
		const maxArticles = options.maxArticles || 100
		const lookbackCutoff = options.lookbackMs !== undefined && options.lookbackMs !== null ? (options.lookbackMs > 0 ? Date.now() - options.lookbackMs : 0) : Date.now() - (3 * 24 * 3600000)

		const topicsToCheck = []
		for (const t of rawTopics) {
			if (typeof t === "string") {
				const parsed = parseTopicId(t)
				const resolved = this.store.getTopic(parsed.id, parsed.owner_id) || await resolveTopic(t, this.store)
				if (resolved) topicsToCheck.push(resolved)
			} else if (t) {
				topicsToCheck.push(t)
			}
		}

		const leafTopics = topicsToCheck.filter(function(t) { return !isCompositeTopic(t) && !t.is_template })
		if (leafTopics.length === 0) return

		const providerName = this.router?.provider?.name || "Router"

		// 1. Collect all unique unrouted candidate articles across leaf topics and route them in batch
		if (this.router && typeof this.router.routeArticles === "function") {
			const topicUnroutedMap = new Map()
			const allUnroutedArticlesMap = new Map()

			for (const topic of leafTopics) {
				const unroutedArticles = this.store.getIncompleteArticlesForTopic(topic, "routing", { maxArticles, lookbackCutoff })
				if (unroutedArticles.length > 0) {
					topicUnroutedMap.set(toQualifiedTopicId(topic), { topic: topic, articles: unroutedArticles })
					for (const art of unroutedArticles) {
						if (art.id && !allUnroutedArticlesMap.has(art.id)) {
							allUnroutedArticlesMap.set(art.id, art)
						}
					}
				}
			}

			if (allUnroutedArticlesMap.size > 0) {
				const uniqueArticles = Array.from(allUnroutedArticlesMap.values())
				const routingResults = await this.router.routeArticles(uniqueArticles, leafTopics, this.store)
				const routingLogsToInsert = []

				for (const [qTopic, entry] of topicUnroutedMap.entries()) {
					const parsed = parseTopicId(qTopic)
					for (const art of entry.articles) {
						if (!art.id) continue
						if (!isArticleSourceAllowedForTopic(entry.topic, art, this.store)) continue
						const matched = new Set((routingResults.get(art.id) || []).map(toQualifiedTopicId))
						const isMatch = matched.has(qTopic)
						routingLogsToInsert.push({
							article_id: art.id,
							topic_id: parsed.id,
							owner_id: parsed.owner_id,
							matched: isMatch ? 1 : 0,
							meta_json: { provider: providerName }
						})
					}
				}

				if (routingLogsToInsert.length > 0) {
					this.store.insertRoutingLogsBatch(routingLogsToInsert)
				}
			}
		}

		// 2. Query any matched articles that haven't been scored yet (including retries from failed evaluations)
		const modifiedLeaves = new Set()
		const allBackfillArticles = []

		for (const topic of leafTopics) {
			const qualified = toQualifiedTopicId(topic)
			let verifiedArticles = this.store.getIncompleteArticlesForTopic(topic, "evaluation", { maxArticles, lookbackCutoff })
			if (verifiedArticles.length === 0) continue
			const now = Date.now()
			verifiedArticles = verifiedArticles.filter(function(art) {
				const failKey = `${qualified}:${art.id || ""}`
				const failEntry = this.failedEvaluations.get(failKey)
				if (failEntry && (now - failEntry.lastAttemptAt) < this.backfillRetryCooldownMs) {
					return false
				}
				return true
			}.bind(this))
			if (verifiedArticles.length === 0) continue

			console.log(`[Engine] Backfilling ${verifiedArticles.length} candidate article(s) for topic ${qualified}...`)
			allBackfillArticles.push(...verifiedArticles)
			await this.enqueueTopicScoring(qualified, verifiedArticles, modifiedLeaves, "Scoring backfill article")
		}

		if (modifiedLeaves.size > 0) {
			await this.executeCascadeRollupAndSynthesis(Array.from(modifiedLeaves), allBackfillArticles)
		}
	}

	async start() {
		this.running = true
		try {
			if (this.scorer && typeof this.scorer.init === "function") {
				await this.scorer.init()
			}
		} catch (err) {
			console.error("[Engine] Scorer initialization error:", err.message)
		}
		this.runPollCycle().catch(function(err) {
			console.error("[Engine] Initial poll error:", err.message)
		})
	}

	stop() {
		this.running = false
		if (this.timer) clearTimeout(this.timer)
		if (this.debounceTimer) clearTimeout(this.debounceTimer)
		if (this.scorer && typeof this.scorer.shutdown === "function") {
			this.scorer.shutdown()
		}
		this.store.close()
	}
}

export default Engine
