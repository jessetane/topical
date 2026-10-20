import { Store } from "./store.js"
import { Router } from "./router.js"
import { Scorer } from "./scorer.js"
import { Synthesizer, createDefaultSynthesizer } from "./synthesizer.js"
import { DAGResolver } from "./dag.js"
import { FinnhubSource } from "./sources/finnhub.js"
import { StockTwitsSource } from "./sources/stocktwits.js"
import { RssSource } from "./sources/rss.js"
import { resolveTopic, resolveTopicRef, resolveEffectiveTopic, isArticleSourceAllowedForTopic, SubscriptionIndex } from "./resolver.js"
import { parseTopicId, toQualifiedTopicId, DEFAULT_OWNER } from "./topic.js"
import { calculateTier1Rollup, applyArticleToHierarchy } from "./composite.js"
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
			sources: raw.sources || data.sources || (raw.source ? [raw.source] : (data.source ? [data.source] : [])),
			source_instance: raw.source_instance || data.source_instance || null,
			source_template: raw.source_template || data.source_template || null,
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
			sources: raw.sources || (raw.source ? [raw.source] : []),
			source_instance: raw.source_instance || null,
			source_template: raw.source_template || null,
			published_at: isNaN(publishedTime) ? Date.now() : publishedTime,
			author: raw.authors ? (Array.isArray(raw.authors) ? raw.authors.map(function(a) { return a.name || a }).join(", ") : String(raw.authors)) : (raw.author || null),
			metadata: raw.metadata || null
		}
	}
	const publishedTime = raw.published_at ? (typeof raw.published_at === "number" ? raw.published_at : Date.parse(raw.published_at)) : Date.now()
	return {
		id: raw.id ? String(raw.id) : undefined,
		url: raw.url || null,
		title: raw.title || "",
		content: raw.content || raw.summary || raw.text || raw.body || "",
		source: raw.source || "unknown",
		sources: raw.sources || (raw.source ? [raw.source] : []),
		source_instance: raw.source_instance || null,
		source_template: raw.source_template || null,
		published_at: isNaN(publishedTime) ? Date.now() : publishedTime,
		author: raw.author || null,
		metadata: raw.metadata || null,
		target_topic_ids: Array.isArray(raw.target_topic_ids) ? raw.target_topic_ids : (raw.target_symbols || raw.symbols || null)
	}
}

export class Engine extends EventTarget {
	constructor(options = {}) {
		super()
		this.store = options.store || new Store(options.dbPath || process.env.DB_PATH)
		this.engineConfig = options.engineConfig || engineConfig
		this.router = options.router || new Router(undefined, { engineConfig: this.engineConfig })
		this.scorer = options.scorer || new Scorer(undefined, undefined)
		this.synthesizer = options.synthesizer || createDefaultSynthesizer(this.engineConfig)
		this.dagResolver = options.dagResolver || new DAGResolver()
		this.subscriptionIndex = new SubscriptionIndex()
		this.sources = options.sources || [
			new FinnhubSource(undefined, { engineConfig: this.engineConfig }),
			new StockTwitsSource(undefined, { engineConfig: this.engineConfig }),
			new RssSource(undefined, { engineConfig: this.engineConfig })
		]
		this.pollIntervalMs = options.pollIntervalMs || this.engineConfig.poll_interval_ms || 10000
		this.pollConcurrency = options.pollConcurrency || this.engineConfig.poll_concurrency || 2
		this.scoringConcurrency = (this.scorer && this.scorer.provider && typeof this.scorer.provider.concurrency === "number")
			? this.scorer.provider.concurrency
			: (this.engineConfig.scorer?.concurrency || 3)
		this.staticTopics = new Set((options.topics || []).map(toQualifiedTopicId))
		this.watchedTopics = new Set(this.staticTopics)
		this.running = false
		this.timer = null
		this.debounceTimer = null
		this.debounceDelayMs = 2000
		this.pendingDebouncedArticles = []
		this.scoringQueue = new Queue({ concurrency: this.scoringConcurrency, autostart: true })
		this.pendingScoringCount = 0
		this.failedEvaluations = new Map()
		this.maxEvaluationRetries = options.maxEvaluationRetries !== undefined ? options.maxEvaluationRetries : 2
		this.backfillRetryCooldownMs = options.backfillRetryCooldownMs !== undefined ? options.backfillRetryCooldownMs : 300000
		this.loadActiveWatchlistTopics()
	}

	loadActiveWatchlistTopics() {
		try {
			if (!this.store || !this.store.watchlists || typeof this.store.watchlists.listActive !== "function") {
				this.watchedTopics = new Set(this.staticTopics || [])
				return
			}
			const activeLists = this.store.watchlists.listActive()
			const topics = new Set(this.staticTopics || [])
			for (const list of activeLists) {
				if (!Array.isArray(list.topics)) continue
				for (const item of list.topics) {
					const tRef = typeof item === "object" && item !== null ? item.topic : item
					if (tRef && typeof tRef === "string") {
						topics.add(toQualifiedTopicId(tRef))
					}
				}
			}
			this.watchedTopics = topics
		} catch (err) {
			console.error("[Engine] Error loading active watchlist topics:", err.message)
		}
	}

	async reloadWatchlists() {
		const prev = Array.from(this.watchedTopics).sort().join(",")
		this.loadActiveWatchlistTopics()
		const curr = Array.from(this.watchedTopics).sort().join(",")
		if (prev !== curr) {
			console.log(`[Engine] Watched topics updated from active watchlists: ${Array.from(this.watchedTopics).join(", ") || "(none)"}`)
			this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
		}
	}

	clearExecutionErrors(topicRef, articleId = null) {
		const qualified = toQualifiedTopicId(topicRef)
		if (articleId) {
			const key = `${qualified}:${articleId}`
			this.failedEvaluations.delete(key)
		} else {
			for (const key of Array.from(this.failedEvaluations.keys())) {
				if (key.startsWith(`${qualified}:`)) {
					this.failedEvaluations.delete(key)
				}
			}
		}
	}

	broadcastEvent(type, payload, mode = "live") {
		this.dispatchEvent(new CustomEvent(type, { detail: { ...payload, mode } }))
	}

	addWatchedTopic(topicRef) {
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		this.staticTopics.add(qualified)
		this.watchedTopics.add(qualified)
		this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
	}

	removeWatchedTopic(topicRef) {
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		this.staticTopics.delete(qualified)
		this.watchedTopics.delete(qualified)
		this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
	}

	setWatchedTopics(topics) {
		this.staticTopics = new Set((topics || []).map(toQualifiedTopicId))
		this.watchedTopics = new Set(this.staticTopics)
		this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
	}

	debounceArticleIngest(rawArticle, delayMs = 1500) {
		this.pendingDebouncedArticles.push(rawArticle)
		if (this.debounceTimer) clearTimeout(this.debounceTimer)
		this.debounceTimer = setTimeout(function() {
			const batch = this.pendingDebouncedArticles.splice(0)
			this.ingestArticles(batch).catch(function(err) {
				console.error("[Engine] Debounced ingest error:", err.message)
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
		const constituentStateMap = new Map()
		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = resolveTopicRef(depRef, { id: parsed.owner_id }, this.store.db) || parseTopicId(depRef)
			const depState = this.store.getTopicState(depParsed.id, depParsed.owner_id)
			constituentStateMap.set(toQualifiedTopicId(depParsed), depState)
			constituentStateMap.set(depRef, depState)
		}
		const rollup = calculateTier1Rollup(compositeTopic, constituentStateMap)
		const existingState = this.store.getTopicState(parsed.id, parsed.owner_id)
		const updatedState = {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			score: rollup.score,
			confidence: rollup.confidence,
			score_at_last_synthesis: existingState ? existingState.score_at_last_synthesis : null,
			score_at_last_shift: existingState ? existingState.score_at_last_shift : null,
			thesis: existingState ? existingState.thesis : `Composite rolled up score: ${rollup.score}`,
			top_drivers: existingState ? existingState.top_drivers : [],
			factor_attribution: rollup.factor_attribution,
			last_article_id: null,
			updated_at: Date.now()
		}
		this.store.upsertTopicState(updatedState)
		return updatedState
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
		if (this.subscriptionIndex) {
			this.subscriptionIndex.rebuild(leafObjects, this.store)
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
				const insertedArticle = this.store.getArticle(insertedRes.id) || { ...art, id: insertedRes.id }
				newlyIngested.push(insertedArticle)
				ingestedById.set(insertedRes.id, insertedArticle)
				this.broadcastEvent("article_ingested", { article_id: insertedRes.id, title: art.title, source: art.source })
			} else if (insertedRes.id) {
				if (Array.isArray(art.sources) && art.sources.length > 0 && typeof this.store.updateArticleSources === "function") {
					const existingDb = this.store.getArticle(insertedRes.id)
					if (existingDb) {
						const combined = Array.from(new Set([...(existingDb.sources || []), ...art.sources]))
						this.store.updateArticleSources(insertedRes.id, combined)
					}
				}
				const existing = this.store.getArticle(insertedRes.id)
				if (existing && !ingestedById.has(insertedRes.id)) {
					ingestedById.set(insertedRes.id, existing)
				}
			}
		}
		if (newlyIngested.length > 0) {
			await this.routeArticles(newlyIngested)
		}
		return { ingested: newlyIngested.length, articles: newlyIngested }
	}

	async runPollCycle() {
		if (!this.running) return
		const startTime = Date.now()
		const activeLeafTopics = await this.getActiveLeafTopics()
		if (activeLeafTopics.length === 0) {
			this.scheduleNextPoll()
			return
		}
		console.log(`[Engine] Running scheduled poll cycle against ${activeLeafTopics.length} active leaf topic(s)...`)
		const pollQueue = new Queue({ concurrency: this.pollConcurrency, autostart: false })
		for (const source of this.sources) {
			pollQueue.push(async function() {
				try {
					const articles = await source.fetchArticles({
						store: this.store,
						leafTopics: activeLeafTopics,
						lookbackMs: this.pollIntervalMs * 2,
						respectSchedule: true
					})
					if (articles && articles.length > 0) {
						await this.ingestArticles(articles)
					}
				} catch (err) {
					console.error(`[Engine] Error polling source ${source.name}:`, err.message)
				}
			}.bind(this))
		}
		if (pollQueue.length > 0) {
			await pollQueue.start()
		}
		const elapsed = Date.now() - startTime
		console.log(`[Engine] Poll cycle completed in ${elapsed}ms`)
		this.scheduleNextPoll()
	}

	async routeArticles(articles) {
		if (!articles || articles.length === 0) return
		const activeLeafTopics = await this.getActiveLeafTopics()
		if (activeLeafTopics.length === 0) return
		const articlesToRoute = articles.filter(function(a) { return a && a.id })
		if (articlesToRoute.length === 0) return
		const providerName = this.router?.provider?.name || "Router"
		if (providerName === "JevRouter" && typeof this.scorer?.provider?.evaluateArticleMultiTopic === "function" && typeof this.scorer?.evaluateArticleAcrossTopics === "function") {
			const sortedArticles = [...articlesToRoute].sort(function(a, b) {
				const timeA = (a.published_at || a.ingested_at || a.created_at || 0)
				const timeB = (b.published_at || b.ingested_at || b.created_at || 0)
				if (timeA !== timeB) return timeA - timeB
				const idA = String(a.id || "")
				const idB = String(b.id || "")
				return idA < idB ? -1 : (idA > idB ? 1 : 0)
			})
			const maxSeqByTopic = new Map()
			const modifiedLeaves = new Set()
			const inMemoryByTopic = new Map()
			for (const art of sortedArticles) {
				const artSeq = Number(art.seq || 0)
				let candidateTopics = activeLeafTopics
				if (Array.isArray(art.target_topic_ids) && art.target_topic_ids.length > 0) {
					const targetSet = new Set(art.target_topic_ids.map(toQualifiedTopicId))
					candidateTopics = activeLeafTopics.filter(function(t) { return targetSet.has(toQualifiedTopicId(t)) })
				} else if (this.subscriptionIndex && this.subscriptionIndex.topicsById.size > 0) {
					candidateTopics = this.subscriptionIndex.matchArticle(art)
				} else {
					candidateTopics = activeLeafTopics.filter(function(t) {
						return isArticleSourceAllowedForTopic(t, art, this.store)
					}.bind(this))
				}
				for (const topic of candidateTopics) {
					const qTopic = toQualifiedTopicId(topic)
					if (artSeq > 0) {
						const prevMax = maxSeqByTopic.get(qTopic) || 0
						if (artSeq > prevMax) maxSeqByTopic.set(qTopic, artSeq)
					}
				}
				if (candidateTopics.length === 0) continue
				const evalResults = await this.scorer.evaluateArticleAcrossTopics(this.store, art, candidateTopics, inMemoryByTopic)
				const matchedRoutingOnly = evalResults.filter(function(r) { return r && r.match && r.routingOnly }).map(function(r) { return r.qualifiedId })
				for (const res of evalResults) {
					if (!res || res.alreadyEvaluated || res.duplicate || res.match === false) continue
					if (res.routingOnly) {
						this.broadcastEvent("routed", {
							topic: res.qualifiedId,
							topics: matchedRoutingOnly,
							article: art
						})
						continue
					}
					if (res.analyzed) {
						const oldScoreVal = res.analyzed.old_score !== undefined ? res.analyzed.old_score : (res.state ? res.state.score - (res.score_delta || 0) : undefined)
						const newScoreVal = res.analyzed.new_score !== undefined ? res.analyzed.new_score : (res.state ? res.state.score : undefined)
						this.broadcastEvent("analyzed", {
							topic: res.qualifiedId,
							result: res.analyzed,
							state: res.state,
							thesis: res.state,
							score_delta: res.score_delta,
							old_score: oldScoreVal,
							new_score: newScoreVal,
							reason: res.analyzed.reason,
							entities: res.analyzed.entities,
							confidence: res.analyzed.confidence,
							article: art
						})
					}
					const isShift = res.isShift !== undefined ? res.isShift : (res.score_delta !== undefined ? res.score_delta !== 0 : true)
					if (isShift && (res.state || res.thesis)) {
						modifiedLeaves.add(res.qualifiedId)
					}
				}
			}
			for (const [qTopic, maxSeq] of maxSeqByTopic.entries()) {
				const parsed = parseTopicId(qTopic)
				if (typeof this.store.updateLastRoutedSeq === "function") {
					this.store.updateLastRoutedSeq(parsed.id, parsed.owner_id, maxSeq)
				}
			}
			if (modifiedLeaves.size > 0) {
				await this.executeCascadeRollupAndSynthesis(Array.from(modifiedLeaves), sortedArticles)
			}
			return
		}
		const routingResults = await this.router.routeArticles(articlesToRoute, activeLeafTopics, this.store)
		const routingLogsToInsert = []
		const maxSeqByTopic = new Map()
		for (const art of articlesToRoute) {
			const artId = art.id
			const artSeq = Number(art.seq || 0)
			const matchedTopics = new Set((routingResults.get(artId) || []).map(toQualifiedTopicId))
			let candidateTopics = activeLeafTopics
			if (Array.isArray(art.target_topic_ids) && art.target_topic_ids.length > 0) {
				const targetSet = new Set(art.target_topic_ids.map(toQualifiedTopicId))
				candidateTopics = activeLeafTopics.filter(function(t) { return targetSet.has(toQualifiedTopicId(t)) })
			} else if (this.subscriptionIndex && this.subscriptionIndex.topicsById.size > 0) {
				candidateTopics = this.subscriptionIndex.matchArticle(art)
			} else {
				candidateTopics = activeLeafTopics.filter(function(t) {
					return isArticleSourceAllowedForTopic(t, art, this.store)
				}.bind(this))
			}
			for (const topic of candidateTopics) {
				const qTopic = toQualifiedTopicId(topic)
				const isMatch = matchedTopics.has(qTopic)
				const parsed = parseTopicId(qTopic)
				if (artSeq > 0) {
					const prevMax = maxSeqByTopic.get(qTopic) || 0
					if (artSeq > prevMax) maxSeqByTopic.set(qTopic, artSeq)
				}
				if (isMatch) {
					routingLogsToInsert.push({
						event: "routing",
						article_id: artId,
						topic_id: parsed.id,
						owner_id: parsed.owner_id,
						matched: 1,
						metadata_json: { provider: providerName }
					})
				}
			}
		}
		if (routingLogsToInsert.length > 0) {
			this.store.insertLogsBatch(routingLogsToInsert)
		}
		for (const [qTopic, maxSeq] of maxSeqByTopic.entries()) {
			const parsed = parseTopicId(qTopic)
			if (typeof this.store.updateLastRoutedSeq === "function") {
				this.store.updateLastRoutedSeq(parsed.id, parsed.owner_id, maxSeq)
			}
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
				const hasAnalysis = Boolean(effective.analysis || effective.processing)
				if (!hasAnalysis) {
					this.broadcastEvent("routed", {
						topic: qualified,
						topics: matchedTopics,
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
			console.warn(`[Engine] Poison pill quarantined for ${topicQualified}: article "${article?.title || article?.id}" failed ${currentAttempts} times. Recording ERROR log.`)
			const parsed = parseTopicId(topicQualified)
			const currentState = this.store.getTopicState(parsed.id, parsed.owner_id)
			const oldScore = currentState ? currentState.score : 0.0
			if (article?.id) {
				this.store.insertLog({
					event: "error",
					article_id: article.id,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					old_score: oldScore,
					new_score: oldScore,
					score_delta: 0,
					reason: `Analysis failed after ${currentAttempts} attempts: ${err.message}`,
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
						if (res && !res.alreadyEvaluated && !res.duplicate && res.match !== false) {
							if (res.analyzed && article) {
								const oldScoreVal = res.analyzed.old_score !== undefined ? res.analyzed.old_score : (res.state ? res.state.score - (res.score_delta || 0) : undefined)
								const newScoreVal = res.analyzed.new_score !== undefined ? res.analyzed.new_score : (res.state ? res.state.score : undefined)
								self.broadcastEvent("analyzed", {
									topic: topicQualified,
									result: res.analyzed,
									state: res.state,
									thesis: res.state,
									score_delta: res.score_delta,
									old_score: oldScoreVal,
									new_score: newScoreVal,
									reason: res.analyzed.reason,
									entities: res.analyzed.entities,
									confidence: res.analyzed.confidence,
									article: article
								})
							}
							const isShift = res.isShift !== undefined ? res.isShift : (res.score_delta !== undefined ? res.score_delta !== 0 : true)
							if (res.state || res.thesis) {
								const st = res.state || res.thesis
								if (isShift && modifiedLeavesSet) modifiedLeavesSet.add(topicQualified)
								console.log(`[Engine] Updated score for ${topicQualified}: Score ${st.score} (Conf: ${st.confidence})`)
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
		const lazySynthesis = Boolean(effectiveConfig.lazy_synthesis)
		// Stage 1b: Grounded Leaf Narrative Synthesis for dirty leaves
		if (!lazySynthesis) {
			for (const leafRef of (modifiedLeafRefs || [])) {
				const leafParsed = parseTopicId(leafRef)
				const leafTopic = this.store.getTopic(leafParsed.id, leafParsed.owner_id)
				const leafState = this.store.getTopicState(leafParsed.id, leafParsed.owner_id)
				const effectiveLeaf = leafTopic ? await resolveEffectiveTopic(leafTopic, this.store) : null
				if (effectiveLeaf && leafState && effectiveLeaf.synthesis) {
					const isFirst = leafState.score_at_last_synthesis === null || leafState.score_at_last_synthesis === undefined
					const drift = Math.abs(leafState.score - (leafState.score_at_last_synthesis !== null ? leafState.score_at_last_synthesis : leafState.score))
					const ttlMs = effectiveLeaf.synthesis?.ttl_ms || effectiveConfig.synthesizer?.ttl_ms || effectiveConfig.synthesis_ttl_ms || 86400000
					const driftThresh = effectiveLeaf.synthesis?.drift_threshold ?? effectiveConfig.synthesizer?.drift_threshold ?? effectiveConfig.llm_drift_threshold ?? 0.10
					const isStale = (Date.now() - (leafState.updated_at || 0)) > ttlMs
					const needsSynth = isFirst || drift >= driftThresh || isStale
					if (needsSynth && typeof this.synthesizer?.synthesizeLeafTopic === "function") {
						const materialLogs = this.store.getMaterialLogsForTopic(leafParsed.id, leafParsed.owner_id, 14 * 86400000, 15)
						const synthRes = await this.synthesizer.synthesizeLeafTopic(effectiveLeaf, leafState, materialLogs)
						if (synthRes && !synthRes.failed) {
							leafState.thesis = synthRes.thesis
							leafState.top_drivers = synthRes.top_drivers
							leafState.score_at_last_synthesis = leafState.score
							leafState.updated_at = Date.now()
							this.store.upsertTopicState(leafState)
							this.store.insertLog({
								event: "synthesis",
								topic_id: leafParsed.id,
								owner_id: leafParsed.owner_id,
								old_score: leafState.score,
								new_score: leafState.score,
								score_delta: 0,
								confidence: leafState.confidence,
								reason: "Leaf narrative synthesis",
								metadata_json: {
									thesis: synthRes.thesis,
									top_drivers: synthRes.top_drivers,
									factor_attribution: leafState.factor_attribution
								},
								created_at: leafState.updated_at
							})
							console.log(`[Engine] Updated thesis narrative for ${leafRef}`)
							this.broadcastEvent("synthesized", { topic_id: leafParsed.id, owner_id: leafParsed.owner_id, state: leafState, thesis: leafState })
						}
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
			const compState = this.store.getTopicState(parsed.id, parsed.owner_id)
			stateMap.set(compInfo.id, {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: compState ? compState.score : 0.0,
				confidence: compState ? compState.confidence : 0.0,
				last_article_id: compState ? compState.last_article_id : null,
				last_shift_score: (compState && compState.score_at_last_shift !== null && compState.score_at_last_shift !== undefined)
					? compState.score_at_last_shift
					: (compState ? compState.score : 0.0),
				score_at_last_synthesis: compState ? compState.score_at_last_synthesis : null,
				thesis: compState ? compState.thesis : null,
				factor_attribution: compState ? compState.factor_attribution : null,
				top_drivers: compState ? compState.top_drivers : [],
				evaluated: compState !== null && compState !== undefined,
				updated_at: compState ? compState.updated_at : 0
			})
			let rawDeps = compInfo.topic.dependencies || {}
			if (typeof rawDeps === "string") {
				try { rawDeps = JSON.parse(rawDeps) } catch (e) { rawDeps = {} }
			}
			for (const depRef of Object.keys(rawDeps)) {
				const depParsed = resolveTopicRef(depRef, { id: compInfo.topic.owner_id }, this.store.db) || parseTopicId(depRef)
				const depQualified = toQualifiedTopicId(depParsed)
				if (!stateMap.has(depQualified)) {
					const depState = this.store.getTopicState(depParsed.id, depParsed.owner_id)
					const stateObj = {
						topic_id: depParsed.id,
						owner_id: depParsed.owner_id,
						score: depState ? depState.score : 0.0,
						confidence: depState ? depState.confidence : 0.8,
						last_article_id: depState ? depState.last_article_id : null,
						thesis: depState ? depState.thesis : null,
						evaluated: depState !== null && depState !== undefined
					}
					stateMap.set(depQualified, stateObj)
					if (depRef !== depQualified) {
						stateMap.set(depRef, stateObj)
					}
				}
			}
		}
		if (sortedArticles.length > 0) {
			for (const article of sortedArticles) {
				const evals = this.store.logs ? this.store.logs.getLogs({ articleId: article.id, event: "analysis" }) : []
				for (const ev of evals) {
					const qk = toQualifiedTopicId({ id: ev.topic_id, owner_id: ev.owner_id })
					if (!modifiedSet.has(qk)) continue
					const curr = stateMap.get(qk)
					if (!curr || !curr._preBatchInitialized) {
						const depState = this.store.getTopicState(ev.topic_id, ev.owner_id)
						const hasBatchArt = depState && depState.last_article_id && batchArticleIds.has(depState.last_article_id)
						stateMap.set(qk, {
							...(curr || {}),
							topic_id: ev.topic_id,
							owner_id: ev.owner_id,
							score: ev.old_score !== undefined && ev.old_score !== null ? ev.old_score : (depState ? depState.score : 0.0),
							confidence: depState ? depState.confidence : 0.8,
							last_article_id: hasBatchArt ? null : (depState ? depState.last_article_id : null),
							thesis: depState ? depState.thesis : null,
							evaluated: true,
							_preBatchInitialized: true
						})
					}
				}
			}
		}
		const emittedShiftsCompSet = new Set()
		for (const article of sortedArticles) {
			const evals = this.store.logs ? this.store.logs.getLogs({ articleId: article.id, event: "analysis" }) : []
			const shifts = applyArticleToHierarchy(stateMap, article, evals, rankedComposites, {
				shiftThreshold: compShiftThreshold,
				modifiedSet: modifiedSet,
				damping: effectiveConfig.damping,
				damping_enabled: effectiveConfig.damping_enabled
			})
			for (const shift of shifts) {
				this.store.insertLog({
					event: "analysis",
					article_id: null,
					topic_id: shift.topic_id,
					owner_id: shift.owner_id,
					old_score: shift.old_score,
					new_score: shift.new_score,
					score_delta: shift.score_delta,
					reason: "Rollup",
					created_at: shift.created_at || Date.now()
				})
				const shiftQk = toQualifiedTopicId({ id: shift.topic_id, owner_id: shift.owner_id })
				emittedShiftsCompSet.add(shiftQk)
				this.broadcastEvent("analyzed", {
					topic: shiftQk,
					topic_id: shift.topic_id,
					owner_id: shift.owner_id,
					score_delta: shift.score_delta,
					old_score: shift.old_score,
					new_score: shift.new_score,
					score: shift.new_score,
					reason: "Rollup",
					article: article,
					trigger_article_ids: shift.trigger_article_ids || (article?.id ? [article.id] : [])
				})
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
			const constituentStateMap = new Map()
			for (const depRef of Object.keys(rawDeps)) {
				const depParsed = resolveTopicRef(depRef, { id: compTopic.owner_id }, this.store.db) || parseTopicId(depRef)
				const depQualified = toQualifiedTopicId(depParsed)
				const depState = stateMap.get(depQualified) || stateMap.get(depRef)
				if (depState && depState.evaluated !== false) {
					const mappedState = {
						score: depState.score,
						base_score: depState.base_score !== undefined ? depState.base_score : 0.0,
						confidence: depState.confidence,
						last_article_id: depState.last_article_id,
						thesis: depState.thesis
					}
					constituentStateMap.set(depQualified, mappedState)
					constituentStateMap.set(depRef, mappedState)
				}
			}
			const finalRollup = calculateTier1Rollup(compTopic, constituentStateMap, effectiveConfig)
			const lastShiftScore = compState.last_shift_score !== undefined ? compState.last_shift_score : 0.0
			const cumulativeDelta = Math.round((finalRollup.score - lastShiftScore) * 10000) / 10000
			if (!emittedShiftsCompSet.has(compQualified) && Math.abs(cumulativeDelta) >= compShiftThreshold) {
				const summary = `Composite score moved to ${finalRollup.score > 0 ? "+" : ""}${finalRollup.score.toFixed(2)}`
				this.store.insertLog({
					event: "analysis",
					article_id: null,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					old_score: lastShiftScore,
					new_score: finalRollup.score,
					score_delta: cumulativeDelta,
					reason: "Rollup",
					created_at: Date.now()
				})
				compState.last_shift_score = finalRollup.score
				this.broadcastEvent("analyzed", {
					topic: compQualified,
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					score_delta: cumulativeDelta,
					old_score: lastShiftScore,
					new_score: finalRollup.score,
					score: finalRollup.score,
					confidence: finalRollup.confidence,
					reason: "Rollup"
				})
			}
			const previousState = this.store.getTopicState(parsed.id, parsed.owner_id)
			const isFirstSynthesis = previousState === null || previousState.score_at_last_synthesis === null || previousState.score_at_last_synthesis === undefined
			const drift = Math.abs(finalRollup.score - ((previousState && previousState.score_at_last_synthesis !== null && previousState.score_at_last_synthesis !== undefined) ? previousState.score_at_last_synthesis : finalRollup.score))
			const compTtlMs = effectiveConfig.synthesizer?.ttl_ms || effectiveConfig.synthesis_ttl_ms || 86400000
			const compDriftThresh = effectiveConfig.synthesizer?.drift_threshold ?? effectiveConfig.llm_drift_threshold ?? 0.10
			const isStale = previousState && (Date.now() - (previousState.updated_at || 0)) > compTtlMs
			let needsSynthesis = isFirstSynthesis || drift >= compDriftThresh || isStale
			const updatedState = {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: finalRollup.score,
				confidence: finalRollup.confidence,
				score_at_last_synthesis: previousState ? previousState.score_at_last_synthesis : null,
				score_at_last_shift: compState.last_shift_score,
				thesis: previousState ? previousState.thesis : `Composite score: ${finalRollup.score}`,
				top_drivers: previousState ? previousState.top_drivers : [],
				factor_attribution: finalRollup.factor_attribution,
				last_article_id: null,
				updated_at: Date.now()
			}
			this.store.upsertTopicState(updatedState)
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
			if (needsSynthesis && !lazySynthesis) {
				dirtyComposites.push({ topic: compTopic, state: updatedState, thesis: updatedState, rank: compInfo.rank })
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
						const compState = item.state || item.thesis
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
							const depParsed = resolveTopicRef(depRef, { id: compTopic.owner_id }, this.store.db) || parseTopicId(depRef)
							const baseScore = this.store.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
							if (baseScore !== null) {
								baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
								baselineScoresMap.set(depRef, baseScore)
							}
						}
						const synthResult = await this.synthesizer.synthesizeComposite(compTopic, compState, baselineScoresMap)
						if (synthResult && !synthResult.failed) {
							compState.thesis = synthResult.thesis
							compState.top_drivers = synthResult.top_drivers
							compState.score_at_last_synthesis = compState.score
							compState.updated_at = Date.now()
							this.store.upsertTopicState(compState)
							this.store.insertLog({
								event: "synthesis",
								topic_id: compTopic.id,
								owner_id: compTopic.owner_id,
								old_score: compState.score,
								new_score: compState.score,
								score_delta: 0,
								confidence: compState.confidence,
								reason: "Composite wave narrative synthesis",
								metadata_json: {
									thesis: synthResult.thesis,
									top_drivers: synthResult.top_drivers,
									factor_attribution: compState.factor_attribution
								},
								created_at: compState.updated_at
							})
							this.broadcastEvent("synthesized", { topic_id: compTopic.id, owner_id: compTopic.owner_id, state: compState, thesis: compState })
						}
						const remaining = Math.max(0, waveQueue.length - 1)
						console.log(`[Engine] Finished synthesis for composite ${compQualified} (Rank ${rank}). [Queue: ${remaining} remaining]`)
					}.bind(this))
				}
				await waveQueue.start()
			}
		}
	}

	async ensureTopicSynthesized(topicRef) {
		if (!topicRef) return null
		const parsed = parseTopicId(topicRef)
		const rawTopic = this.store.getTopic(parsed.id, parsed.owner_id)
		if (!rawTopic) return this.store.getTopicState(parsed.id, parsed.owner_id)
		const effective = resolveEffectiveTopic(rawTopic, this.store)
		let state = this.store.getTopicState(parsed.id, parsed.owner_id)
		if (!state && isCompositeTopic(effective)) {
			state = await this.hydrateCompositeMath(effective)
		}
		if (!state) return null
		const effectiveConfig = this.engineConfig || engineConfig
		const isFirst = state.score_at_last_synthesis === null || state.score_at_last_synthesis === undefined || !state.thesis
		const drift = Math.abs(state.score - (state.score_at_last_synthesis !== null && state.score_at_last_synthesis !== undefined ? state.score_at_last_synthesis : state.score))
		const ttlMs = effective.synthesis?.ttl_ms || effectiveConfig.synthesizer?.ttl_ms || effectiveConfig.synthesis_ttl_ms || 86400000
		const driftThresh = effective.synthesis?.drift_threshold ?? effectiveConfig.synthesizer?.drift_threshold ?? effectiveConfig.llm_drift_threshold ?? 0.10
		const isStale = (Date.now() - (state.updated_at || 0)) > ttlMs
		const needsSynth = isFirst || drift >= driftThresh || isStale
		if (!needsSynth) return state
		if (isCompositeTopic(effective) && typeof this.synthesizer?.synthesizeComposite === "function") {
			const baselineCutoff = Date.now() - 86400000
			const baselineScoresMap = new Map()
			let rawDeps = effective.dependencies || {}
			if (typeof rawDeps === "string") {
				try { rawDeps = JSON.parse(rawDeps) } catch (e) { rawDeps = {} }
			}
			for (const depRef of Object.keys(rawDeps)) {
				const depParsed = resolveTopicRef(depRef, { id: effective.owner_id }, this.store.db) || parseTopicId(depRef)
				const baseScore = this.store.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
				if (baseScore !== null) {
					baselineScoresMap.set(toQualifiedTopicId(depParsed), baseScore)
					baselineScoresMap.set(depRef, baseScore)
				}
			}
			const synthRes = await this.synthesizer.synthesizeComposite(effective, state, baselineScoresMap)
			if (synthRes && !synthRes.failed) {
				state.thesis = synthRes.thesis
				state.top_drivers = synthRes.top_drivers
				state.score_at_last_synthesis = state.score
				state.updated_at = Date.now()
				this.store.upsertTopicState(state)
				this.store.insertLog({
					event: "synthesis",
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					old_score: state.score,
					new_score: state.score,
					score_delta: 0,
					confidence: state.confidence,
					reason: "Lazy on-read composite synthesis",
					metadata_json: {
						thesis: synthRes.thesis,
						top_drivers: synthRes.top_drivers,
						factor_attribution: state.factor_attribution
					},
					created_at: state.updated_at
				})
				this.broadcastEvent("synthesized", { topic_id: parsed.id, owner_id: parsed.owner_id, state: state, thesis: state })
			}
		} else if (effective.synthesis && typeof this.synthesizer?.synthesizeLeafTopic === "function") {
			const materialLogs = this.store.getMaterialLogsForTopic(parsed.id, parsed.owner_id, 14 * 86400000, 15)
			const synthRes = await this.synthesizer.synthesizeLeafTopic(effective, state, materialLogs)
			if (synthRes && !synthRes.failed) {
				state.thesis = synthRes.thesis
				state.top_drivers = synthRes.top_drivers
				state.score_at_last_synthesis = state.score
				state.updated_at = Date.now()
				this.store.upsertTopicState(state)
				this.store.insertLog({
					event: "synthesis",
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					old_score: state.score,
					new_score: state.score,
					score_delta: 0,
					confidence: state.confidence,
					reason: "Lazy on-read leaf synthesis",
					metadata_json: {
						thesis: synthRes.thesis,
						top_drivers: synthRes.top_drivers,
						factor_attribution: state.factor_attribution
					},
					created_at: state.updated_at
				})
				this.broadcastEvent("synthesized", { topic_id: parsed.id, owner_id: parsed.owner_id, state: state, thesis: state })
			}
		}
		return state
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
						lookbackMs: lookbackMs,
						forceFetch: true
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
				const maxSeqByTopic = new Map()
				for (const [qTopic, entry] of topicUnroutedMap.entries()) {
					const lParsed = parseTopicId(qTopic)
					for (const art of entry.articles) {
						if (!art.id) continue
						if (!isArticleSourceAllowedForTopic(entry.topic, art, this.store)) continue
						const artSeq = Number(art.seq || 0)
						if (artSeq > 0) {
							const prev = maxSeqByTopic.get(qTopic) || 0
							if (artSeq > prev) maxSeqByTopic.set(qTopic, artSeq)
						}
						const matched = new Set((routingResults.get(art.id) || []).map(toQualifiedTopicId))
						const isMatch = matched.has(qTopic)
						if (isMatch) {
							routingLogsToInsert.push({
								event: "routing",
								article_id: art.id,
								topic_id: lParsed.id,
								owner_id: lParsed.owner_id,
								matched: 1,
								metadata_json: { provider: this.router?.provider?.name || "Router" }
							})
						}
						totalRouted++
					}
				}
				if (routingLogsToInsert.length > 0) {
					this.store.insertLogsBatch(routingLogsToInsert)
				}
				for (const [qTopic, maxSeq] of maxSeqByTopic.entries()) {
					const entry = topicUnroutedMap.get(qTopic)
					if (entry && entry.articles.length >= maxArticles) continue
					const lParsed = parseTopicId(qTopic)
					if (typeof this.store.updateLastRoutedSeq === "function") {
						this.store.updateLastRoutedSeq(lParsed.id, lParsed.owner_id, maxSeq)
					}
				}
			}
		}
		const modifiedLeaves = new Set()
		const allBackfillArticles = []
		let totalScored = 0
		for (const topic of leafTopics) {
			const qTopic = toQualifiedTopicId(topic)
			const lParsed = parseTopicId(qTopic)
			let candidateArticles = this.store.getMatchedArticlesForTopic(topic, { maxArticles, lookbackCutoff })
			if (!candidateArticles || candidateArticles.length === 0) continue
			const oldestPublishedAt = candidateArticles[0].published_at || lookbackCutoff
			const baselineState = this.store.getStateAt(lParsed.id, lParsed.owner_id, oldestPublishedAt)
			this.store.logs.deleteSince(lParsed.id, lParsed.owner_id, oldestPublishedAt)
			this.store.upsertTopicState(baselineState)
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
			modifiedLeaves.add(qTopic)
			await this.enqueueTopicScoring(qTopic, candidateArticles, modifiedLeaves, "Scoring backfill article")
		}
		if (modifiedLeaves.size > 0) {
			await this.executeCascadeRollupAndSynthesis(Array.from(modifiedLeaves), allBackfillArticles)
		}
		const targetTopic = this.store.getTopic(parsed.id, parsed.owner_id) || await resolveTopic(qualified, this.store)
		if (targetTopic && isCompositeTopic(targetTopic)) {
			await this.hydrateCompositeMath(targetTopic)
		}
		const state = this.store.getTopicState(parsed.id, parsed.owner_id)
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
			state: state,
			thesis: state
		}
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
					maxTickers: newLeaves.length,
					forceFetch: true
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
		if (rawTopics.length === 0) return { evaluated: 0 }
		const maxArticles = options.maxArticles || 100
		const lookbackCutoff = (options.lookbackMs !== undefined && options.lookbackMs !== null && options.lookbackMs > 0) ? (Date.now() - options.lookbackMs) : (Date.now() - (7 * 24 * 3600000))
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
		if (leafTopics.length === 0) return { evaluated: 0 }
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
				const maxSeqByTopic = new Map()
				for (const [qTopic, entry] of topicUnroutedMap.entries()) {
					const parsed = parseTopicId(qTopic)
					for (const art of entry.articles) {
						if (!art.id) continue
						if (!isArticleSourceAllowedForTopic(entry.topic, art, this.store)) continue
						const artSeq = Number(art.seq || 0)
						if (artSeq > 0) {
							const prev = maxSeqByTopic.get(qTopic) || 0
							if (artSeq > prev) maxSeqByTopic.set(qTopic, artSeq)
						}
						const matched = new Set((routingResults.get(art.id) || []).map(toQualifiedTopicId))
						const isMatch = matched.has(qTopic)
						if (isMatch) {
							routingLogsToInsert.push({
								event: "routing",
								article_id: art.id,
								topic_id: parsed.id,
								owner_id: parsed.owner_id,
								matched: 1,
								metadata_json: { provider: providerName }
							})
						}
					}
				}
				if (routingLogsToInsert.length > 0) {
					this.store.insertLogsBatch(routingLogsToInsert)
				}
				for (const [qTopic, maxSeq] of maxSeqByTopic.entries()) {
					const entry = topicUnroutedMap.get(qTopic)
					if (entry && entry.articles.length >= maxArticles) continue
					const parsed = parseTopicId(qTopic)
					if (typeof this.store.updateLastRoutedSeq === "function") {
						this.store.updateLastRoutedSeq(parsed.id, parsed.owner_id, maxSeq)
					}
				}
			}
		}
		// 2. Query any matched articles that haven't been scored yet (including retries from failed evaluations)
		const modifiedLeaves = new Set()
		const allBackfillArticles = []
		for (const topic of leafTopics) {
			const qualified = toQualifiedTopicId(topic)
			let verifiedArticles = this.store.getIncompleteArticlesForTopic(topic, "analysis", { maxArticles, lookbackCutoff })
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
		return { evaluated: allBackfillArticles.length }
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