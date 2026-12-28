import { createDb } from "./db/index.js"
import { Scorer } from "./scorer.js"
import { Synthesizer, createDefaultSynthesizer } from "./synthesizer.js"
import { DAGResolver, resolveActiveWatchlistTopicRefs } from "./dag.js"
import { createDefaultSources, partitionTopicSources, syncFeedSchedules } from "./sources/index.js"
import { resolveTopicRef, isArticleSourceAllowedForTopic, SubscriptionIndex } from "./resolver.js"
import { parseTopicId, toQualifiedTopicId, parseDependencies, isScoredTopic, isCompositeTopic, resolveEffectiveTopic, computeDynamicHalfLifeMs, decayScore, scoreToLatent, applyLeafShift, evaluateFormula, DECAY_LOOKBACK_WINDOW_MS, DEFAULT_OWNER } from "./topic.js"
import { mapJevScoreToDelta, deriveJevConfidence } from "./scorers/jev.js"
import { LEAF_MATERIAL_SHIFT_MIN, needsSynthesis, resolveLeafSynthesisOptions, resolveCompositeSynthesisOptions, synthesizeAndPersistLeaf, synthesizeAndPersistComposite, hydrateCompositeMath, rollupAndSynthesizeComposites, runCompositeSynthesisWaves } from "./composite.js"
import { normalizeArticle, fetchAndIngestFromSources } from "./backfill.js"
import { parseDurationMs } from "./util.js"
import { loadEngineConfig } from "./config.js"
import { monitorEventLoopDelay } from "node:perf_hooks"
import Queue from "queue"

const engineConfig = loadEngineConfig()

export class Engine extends EventTarget {
	constructor(options = {}) {
		super()
		this.db = options.db || createDb(options.dbPath || process.env.DB_PATH)
		this.engineConfig = options.engineConfig || engineConfig
		this.scorer = options.scorer || new Scorer(undefined, { engineConfig: this.engineConfig })
		this.synthesizer = options.synthesizer || createDefaultSynthesizer(this.engineConfig)
		this.dagResolver = options.dagResolver || new DAGResolver()
		this.subscriptionIndex = new SubscriptionIndex()
		this.sources = options.sources || createDefaultSources()
		this.pollIntervalMs = options.pollIntervalMs || this.engineConfig.poll_interval_ms || 10000
		this.pollConcurrency = options.pollConcurrency || this.engineConfig.poll_concurrency || 2
		this.scoringConcurrency = (this.scorer && this.scorer.provider && typeof this.scorer.provider.concurrency === "number")
			? this.scorer.provider.concurrency
			: (this.engineConfig.scorer?.concurrency || 3)
		this.staticTopics = new Set((options.topics || []).map(toQualifiedTopicId))
		this.watchedTopics = new Set(this.staticTopics)
		this.running = false
		this.timer = null
		this.warmingTopics = new Set()
		this.failedEvaluations = new Map()
		this.maxEvaluationRetries = options.maxEvaluationRetries !== undefined ? options.maxEvaluationRetries : 2
		this.backfillRetryCooldownMs = options.backfillRetryCooldownMs !== undefined ? options.backfillRetryCooldownMs : 300000
		this.slowPollMs = options.slowPollMs !== undefined ? options.slowPollMs : (this.engineConfig?.slow_poll_ms || 3000)
		this._loopDelay = monitorEventLoopDelay({ resolution: 20 })
		this.lastSlowPoll = null
		this._pipelineLock = Promise.resolve()
		this._synthesisLock = Promise.resolve()
		this._streamLock = Promise.resolve()
		this._activeWarmups = new Set()
		this._polling = false
		this._closed = false
		this._pendingIngest = []
		this._ingestDrainPromise = null
		this._streamSyncScheduled = false
		this._subscriptionsDirty = true
		this._cachedLeafTopics = null
		this.loadActiveWatchlistTopics()
	}

	_hasStreamingSources() {
		return this.sources.some(function(source) {
			return Boolean(source && (typeof source.start === "function" || typeof source.updateSpecs === "function"))
		})
	}

	_scheduleStreamSync() {
		if (!this.running || this._closed || this._streamSyncScheduled || !this._hasStreamingSources()) return
		this._streamSyncScheduled = true
		queueMicrotask(async function() {
			this._streamSyncScheduled = false
			if (!this.running || this._closed) return
			try {
				await this._syncStreamSources()
			} catch (err) {
				console.error("[Engine] Stream subscription sync error:", err.message)
			}
		}.bind(this))
	}

	async _syncStreamSources(leafTopics = null, prePartitioned = null) {
		if (!this.running || this._closed || !this._hasStreamingSources()) return
		return this._enqueueStream(async function() {
			if (!this.running || this._closed) return
			const usePrecomputed = Boolean(leafTopics && !this._subscriptionsDirty)
			const activeLeaves = usePrecomputed ? leafTopics : await this.getActiveLeafTopics()
			if (!this.running || this._closed) return
			const partitioned = (usePrecomputed && prePartitioned) ? prePartitioned : partitionTopicSources(activeLeaves, this.sources, this.db)
			for (const source of this.sources) {
				if (!this.running || this._closed) return
				if (!source || typeof source.updateSpecs !== "function") continue
				try {
					await source.updateSpecs(partitioned.get(source) || [])
				} catch (err) {
					console.error(`[Engine] Error updating stream subscriptions for ${source.name}:`, err.message)
				}
			}
		}.bind(this))
	}

	invalidateSubscriptions() {
		if (this.dagResolver?.clearCache) {
			this.dagResolver.clearCache()
		}
		this._subscriptionsDirty = true
		this._cachedLeafTopics = null
		this._scheduleStreamSync()
	}

	_enqueueLock(key, fn) {
		const prev = this[key]
		const next = (async function() {
			await prev
			return await fn()
		})()
		this[key] = next.catch(function() {})
		return next
	}

	_enqueuePipeline(fn) {
		return this._enqueueLock("_pipelineLock", fn)
	}

	_enqueueSynthesis(fn) {
		return this._enqueueLock("_synthesisLock", fn)
	}

	_enqueueStream(fn) {
		return this._enqueueLock("_streamLock", fn)
	}

	async flush() {
		while (this._activeWarmups.size > 0 || this._ingestDrainPromise) {
			if (this._activeWarmups.size > 0) {
				await Promise.allSettled(Array.from(this._activeWarmups))
			}
			if (this._ingestDrainPromise) {
				await this._ingestDrainPromise
			}
		}
		await this._pipelineLock
		await this._synthesisLock
	}

	loadActiveWatchlistTopics() {
		try {
			this.watchedTopics = resolveActiveWatchlistTopicRefs(this.db, this.staticTopics || [])
		} catch (err) {
			console.error("[Engine] Error loading active watchlist topics:", err.message)
		}
	}

	_isColdTopic(topicRef) {
		const parsed = parseTopicId(topicRef)
		const topic = this.db.topics.get(parsed.id, parsed.owner_id)
		if (!topic || topic.is_template) return false
		const rawState = this.db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
		return !rawState || (!rawState.last_routed_seq && !rawState.updated_at)
	}

	async reloadWatchlists() {
		const prev = Array.from(this.watchedTopics).sort().join(",")
		const prevLeaves = this.running ? new Set(this.dagResolver.getActiveLeaves(Array.from(this.watchedTopics), this.db)) : null
		this.invalidateSubscriptions()
		this.loadActiveWatchlistTopics()
		const curr = Array.from(this.watchedTopics).sort().join(",")
		if (prev !== curr) {
			console.log(`[Engine] Watched topics updated from active watchlists: ${Array.from(this.watchedTopics).join(", ") || "(none)"}`)
			this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
		}
		if (!this.running || !prevLeaves) return
		const nextLeaves = this.dagResolver.getActiveLeaves(Array.from(this.watchedTopics), this.db)
		const coldLeaves = []
		for (const ref of nextLeaves) {
			if (!ref || prevLeaves.has(ref) || this.warmingTopics.has(ref) || !this._isColdTopic(ref)) continue
			const parsed = parseTopicId(ref)
			const resolved = this.db.topics.get(parsed.id, parsed.owner_id)
			if (resolved && !isCompositeTopic(resolved) && !resolved.is_template) {
				this.warmingTopics.add(ref)
				coldLeaves.push({ ref, topic: resolved })
			}
		}
		if (coldLeaves.length === 0) return
		const warmup = (async function() {
			try {
				if (!this.running || this._closed) return null
				const stillCold = coldLeaves.filter(function(item) { return this._isColdTopic(item.ref) }.bind(this)).map(function(item) { return item.topic })
				if (stillCold.length === 0) return null
				return await this._backfillLeafTopics(stillCold, { lookbackMs: 24 * 3600000, maxArticles: 100, fetchFeeds: true, notify: false })
			} catch (err) {
				console.error("[Engine] Cold-start warm-up error:", err.message)
				return null
			} finally {
				for (const item of coldLeaves) this.warmingTopics.delete(item.ref)
			}
		}.bind(this))()
		this._activeWarmups.add(warmup)
		warmup.finally(function() {
			this._activeWarmups.delete(warmup)
		}.bind(this))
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

	broadcastEvent(type, payload) {
		this.dispatchEvent(new CustomEvent(type, { detail: { ...payload } }))
	}

	addWatchedTopic(topicRef) {
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		this.staticTopics.add(qualified)
		this.watchedTopics.add(qualified)
		this.invalidateSubscriptions()
		this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
	}

	removeWatchedTopic(topicRef) {
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		this.staticTopics.delete(qualified)
		this.watchedTopics.delete(qualified)
		this.invalidateSubscriptions()
		this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
	}

	setWatchedTopics(topics) {
		this.staticTopics = new Set((topics || []).map(toQualifiedTopicId))
		this.watchedTopics = new Set(this.staticTopics)
		this.invalidateSubscriptions()
		this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
	}

	scheduleNextPoll() {
		if (this.timer) clearTimeout(this.timer)
		if (!this.running) return
		this.timer = setTimeout(function() {
			this.runPollCycle().catch(function(err) {
				console.error("[Engine] Poll cycle error:", err.message)
			})
		}.bind(this), this.pollIntervalMs)
		if (this.timer && typeof this.timer.unref === "function") {
			this.timer.unref()
		}
	}

	async hydrateCompositeMath(compositeTopic) {
		return hydrateCompositeMath(this.db, compositeTopic)
	}

	async getActiveLeafTopics({ force = false } = {}) {
		if (!force && !this._subscriptionsDirty && this._cachedLeafTopics) {
			return this._cachedLeafTopics
		}
		this.loadActiveWatchlistTopics()
		const leafRefs = this.dagResolver.getActiveLeaves(Array.from(this.watchedTopics), this.db)
		const leafObjects = []
		for (const ref of leafRefs) {
			const parsed = parseTopicId(ref)
			const topic = this.db.topics.get(parsed.id, parsed.owner_id)
			if (topic) leafObjects.push(topic)
		}
		if (this.subscriptionIndex) {
			this.subscriptionIndex.rebuild(leafObjects, this.db, this.sources)
		}
		this._cachedLeafTopics = leafObjects
		this._subscriptionsDirty = false
		return leafObjects
	}

	async _getLiveLeafTopics({ force = false } = {}) {
		const allLeaves = await this.getActiveLeafTopics({ force })
		if (this.warmingTopics.size === 0) {
			return { leafTopics: allLeaves, subscriptionIndex: this.subscriptionIndex }
		}
		const liveLeaves = allLeaves.filter(function(t) { return !this.warmingTopics.has(toQualifiedTopicId(t)) }.bind(this))
		const liveIndex = new SubscriptionIndex()
		liveIndex.rebuild(liveLeaves, this.db, this.sources)
		return { leafTopics: liveLeaves, subscriptionIndex: liveIndex }
	}

	ingestArticles(rawArticles) {
		if (!rawArticles || this._closed) return Promise.resolve({ ingested: 0, articles: [] })
		const items = Array.isArray(rawArticles) ? rawArticles : (rawArticles?.items && Array.isArray(rawArticles.items) ? rawArticles.items : [rawArticles])
		if (items.length === 0) return Promise.resolve({ ingested: 0, articles: [] })
		let resolveWaiter
		let rejectWaiter
		const promise = new Promise(function(resolve, reject) {
			resolveWaiter = resolve
			rejectWaiter = reject
		})
		this._pendingIngest.push({ items, resolve: resolveWaiter, reject: rejectWaiter })
		if (!this._ingestDrainPromise) {
			this._ingestDrainPromise = this._drainIngestQueue()
		}
		return promise
	}

	async _drainIngestQueue() {
		try {
			while (this._pendingIngest.length > 0) {
				let batchEntries = []
				try {
					const outcome = await this._enqueuePipeline(async function() {
						batchEntries = this._pendingIngest.splice(0)
						if (batchEntries.length === 0) return null
						if (this._closed) return { closed: true }
						return await this._ingestBatch(batchEntries)
					}.bind(this))
					if (!outcome) continue
					if (outcome.closed) {
						for (const entry of batchEntries) {
							entry.resolve({ ingested: 0, articles: [] })
						}
						continue
					}
					if (!this._closed && outcome.pendingSynthesis) {
						this._runPendingSynthesis(outcome.pendingSynthesis).catch(function(err) {
							console.error("[Engine] Synthesis error:", err.message)
						})
					}
					for (let i = 0; i < batchEntries.length; i++) {
						batchEntries[i].resolve(outcome.results[i])
					}
				} catch (err) {
					for (const entry of batchEntries) {
						entry.reject(err)
					}
				}
			}
		} finally {
			this._ingestDrainPromise = null
		}
	}

	async _ingestBatch(entries) {
		const results = entries.map(function() { return { ingested: 0, articles: [] } })
		const newlyIngested = []
		const ingestedById = new Map()
		for (let i = 0; i < entries.length; i++) {
			for (const raw of entries[i].items) {
				if (!raw) continue
				const art = normalizeArticle(raw)
				if (!art || (!art.title && !art.url && !art.id)) continue
				const insertedRes = this.db.articles.insert(art)
				if (insertedRes.inserted) {
					const insertedArticle = this.db.articles.get(insertedRes.id) || { ...art, id: insertedRes.id }
					newlyIngested.push(insertedArticle)
					ingestedById.set(insertedRes.id, insertedArticle)
					results[i].ingested++
					results[i].articles.push(insertedArticle)
					this.broadcastEvent("article_ingested", { article_id: insertedRes.id, title: art.title, source: art.source })
				} else if (insertedRes.id) {
					if (Array.isArray(art.sources) && art.sources.length > 0 && typeof this.db.articles.updateSources === "function") {
						const existingDb = this.db.articles.get(insertedRes.id)
						if (existingDb) {
							const combined = Array.from(new Set([...(existingDb.sources || []), ...art.sources]))
							this.db.articles.updateSources(insertedRes.id, combined)
						}
					}
					const existing = this.db.articles.get(insertedRes.id)
					if (existing && !ingestedById.has(insertedRes.id)) {
						ingestedById.set(insertedRes.id, existing)
					}
				}
			}
		}
		let pendingSynthesis = null
		if (newlyIngested.length > 0) {
			pendingSynthesis = await this._routeArticlesTier1(newlyIngested)
		}
		return { results, pendingSynthesis }
	}

	async runPollCycle() {
		if (!this.running || this._polling) return
		this._polling = true
		try {
			this._loopDelay.reset()
			const startTime = Date.now()
			const startCpu = process.cpuUsage()
			const { leafTopics: activeLeafTopics } = await this._getLiveLeafTopics({ force: true })
			if (!this.running || activeLeafTopics.length === 0) return
			console.log(`[Engine] Running scheduled poll cycle against ${activeLeafTopics.length} active leaf topic(s)...`)
			const fetchedArticles = []
			const sourceDurations = []
			const pollNow = Date.now()
			const partitioned = partitionTopicSources(activeLeafTopics, this.sources, this.db)
			syncFeedSchedules(this.db, partitioned, { prune: true })
			this._syncStreamSources(activeLeafTopics, partitioned).catch(function(err) {
				console.error("[Engine] Stream subscription sync error:", err.message)
			})
			const pollQueue = new Queue({ concurrency: this.pollConcurrency, autostart: false })
			for (const source of this.sources) {
				if (!source || source.scheduled === false) continue
				pollQueue.push(async function() {
					if (!this.running) return
					const srcStart = Date.now()
					try {
						const articles = await source.fetchArticles({
							db: this.db,
							specs: partitioned.get(source) || [],
							respectSchedule: true,
							now: pollNow
						})
						if (this.running && articles && articles.length > 0) {
							fetchedArticles.push(...articles)
						}
					} catch (err) {
						console.error(`[Engine] Error polling source ${source.name}:`, err.message)
					} finally {
						sourceDurations.push({ name: source.name, ms: Date.now() - srcStart })
					}
				}.bind(this))
			}
			const fetchStart = Date.now()
			if (pollQueue.length > 0) {
				await pollQueue.start()
			}
			const fetchMs = Date.now() - fetchStart
			if (!this.running) return
			let ingestMs = 0
			if (fetchedArticles.length > 0) {
				const ingestStart = Date.now()
				await this.ingestArticles(fetchedArticles)
				ingestMs = Date.now() - ingestStart
			}
			let backfillMs = 0
			if (this.running) {
				const backfillStart = Date.now()
				const maxBackfill = Number(this.engineConfig?.max_backfill_articles) || 15
				await this.backfillUnevaluatedArticles(activeLeafTopics, { notify: true, maxArticles: maxBackfill })
				backfillMs = Date.now() - backfillStart
			}
			const elapsed = Date.now() - startTime
			console.log(`[Engine] Poll cycle completed in ${elapsed}ms`)
			if (this.slowPollMs > 0 && elapsed >= this.slowPollMs) {
				const cpu = process.cpuUsage(startCpu)
				const cpuMs = Math.round((cpu.user + cpu.system) / 1000)
				await new Promise(function(r) { setTimeout(r, 0) })
				const loopLagMaxMs = Math.round(this._loopDelay.max / 1e6)
				const sourcesSummary = sourceDurations.map(function(s) { return `${s.name}:${s.ms}ms` }).join(", ")
				this.lastSlowPoll = {
					timestamp: Date.now(),
					elapsed_ms: elapsed,
					fetch_ms: fetchMs,
					ingest_ms: ingestMs,
					backfill_ms: backfillMs,
					cpu_ms: cpuMs,
					loop_lag_max_ms: loopLagMaxMs,
					fetched: fetchedArticles.length,
					sources: sourceDurations
				}
				console.warn(`[Engine] Slow poll (${elapsed}ms): fetch=${fetchMs}ms ingest=${ingestMs}ms backfill=${backfillMs}ms | cpu=${cpuMs}ms loopLagMax=${loopLagMaxMs}ms | fetched=${fetchedArticles.length} sources=[${sourcesSummary}]`)
			}
			this.broadcastEvent("poll_cycle_completed", { timestamp: Date.now() })
		} finally {
			this._polling = false
			if (this.running) this.scheduleNextPoll()
		}
	}

	async _evaluateArticleCandidates(art, candidates, maxSeqByTopic, minFailedSeqByTopic, evalOptions = {}) {
		if (!candidates || candidates.length === 0) return []
		let results = []
		try {
			results = await this.scorer.evaluateArticleAcrossTopics(this.db, art, candidates, evalOptions)
		} catch (err) {
			if (candidates.length === 1) {
				const qTopic = toQualifiedTopicId(candidates[0])
				this._handleEvaluationError(qTopic, art, err)
			} else {
				for (const topic of candidates) {
					const qTopic = toQualifiedTopicId(topic)
					try {
						const singleRes = await this.scorer.evaluateArticleAcrossTopics(this.db, art, [topic], evalOptions)
						if (Array.isArray(singleRes)) results.push(...singleRes)
					} catch (topicErr) {
						this._handleEvaluationError(qTopic, art, topicErr)
					}
				}
			}
		}
		const artSeq = Number(art.seq || 0)
		if (artSeq > 0) {
			const succeededIds = new Set()
			for (const res of results) {
				if (!res || !res.qualifiedId) continue
				succeededIds.add(res.qualifiedId)
				const prevMax = maxSeqByTopic.get(res.qualifiedId) || 0
				if (artSeq > prevMax) maxSeqByTopic.set(res.qualifiedId, artSeq)
			}
			if (minFailedSeqByTopic) {
				for (const topic of candidates) {
					const qTopic = toQualifiedTopicId(topic)
					if (!succeededIds.has(qTopic)) {
						const prevFail = minFailedSeqByTopic.get(qTopic)
						if (prevFail === undefined || artSeq < prevFail) {
							minFailedSeqByTopic.set(qTopic, artSeq)
						}
					}
				}
			}
		}
		return results
	}

	async _evaluateArticlesAgainstSubscriptionIndex(articles, leafTopics, subIndex, options = {}) {
		if (!articles || articles.length === 0 || !leafTopics || leafTopics.length === 0) {
			return { modifiedLeaves: new Set(), shiftArticlesByLeaf: new Map(), totalEvaluated: 0, sortedArticles: [], minFailedSeqByTopic: new Map() }
		}
		const shouldNotify = options.notify !== undefined ? Boolean(options.notify) : true
		const effectiveConfig = this.engineConfig || engineConfig
		const stage2FanoutThreshold = Number(effectiveConfig.scorer?.stage2_fanout_threshold ?? 0.65)
		const stage2MatchThreshold = Number(effectiveConfig.scorer?.stage2_threshold ?? 0.60)
		const sortedArticles = [...articles].sort(function(a, b) {
			const timeA = (a.published_at || a.ingested_at || a.created_at || 0)
			const timeB = (b.published_at || b.ingested_at || b.created_at || 0)
			if (timeA !== timeB) return timeA - timeB
			const idA = String(a.id || "")
			const idB = String(b.id || "")
			return idA < idB ? -1 : (idA > idB ? 1 : 0)
		})
		const maxSeqByTopic = new Map()
		const minFailedSeqByTopic = options.minCooldownSeqByTopic ? new Map(options.minCooldownSeqByTopic) : new Map()
		const maxSeqBeforeFailureByTopic = new Map()
		const modifiedLeaves = new Set()
		const shiftArticlesByLeaf = new Map()
		let totalEvaluated = 0
		for (const art of sortedArticles) {
			const baseEvalOptions = {
				liveScoring: !options.isBackfill
			}
			let stage1Candidates = []
			const hasTargetIds = Array.isArray(art.target_topic_ids) && art.target_topic_ids.length > 0
			const targetSet = hasTargetIds ? new Set(art.target_topic_ids.map(toQualifiedTopicId)) : null
			if (hasTargetIds) {
				stage1Candidates = leafTopics.filter(function(t) { return targetSet.has(toQualifiedTopicId(t)) })
			} else if (subIndex && subIndex.topicsById.size > 0) {
				stage1Candidates = subIndex.matchStage1(art)
			} else {
				stage1Candidates = leafTopics.filter(function(t) {
					return isArticleSourceAllowedForTopic(t, art, this.db, this.sources)
				}.bind(this))
			}
			const stage1Results = await this._evaluateArticleCandidates(art, stage1Candidates, maxSeqByTopic, minFailedSeqByTopic, baseEvalOptions)
			let stage2Candidates = []
			let stage2Results = []
			if (!hasTargetIds && subIndex && typeof subIndex.matchStage2 === "function") {
				const matchedStage1Ids = stage1Results.filter(function(r) {
					if (!r || !r.match) return false
					if (typeof r.score_delta === "number" && Math.abs(r.score_delta) > 0) return true
					const jevNoul = r.analyzed?.metadata_json?.jev?.noul
					if (typeof jevNoul === "number") return jevNoul >= stage2FanoutThreshold
					if (typeof r.analyzed?.confidence === "number") return r.analyzed.confidence >= stage2FanoutThreshold
					return true
				}).map(function(r) { return r.qualifiedId })
				if (options.isBackfill && art.id && subIndex.subscribersByTheme && subIndex.subscribersByTheme.size > 0) {
					for (const themeId of subIndex.subscribersByTheme.keys()) {
						if (!matchedStage1Ids.includes(themeId)) {
							const tParsed = parseTopicId(themeId)
							if (this.db.logs.has(art.id, tParsed.id, tParsed.owner_id, "analyzed")) {
								matchedStage1Ids.push(themeId)
							}
						}
					}
				}
				if (matchedStage1Ids.length > 0) {
					const stage1EvaluatedIds = new Set(stage1Candidates.map(toQualifiedTopicId))
					stage2Candidates = subIndex.matchStage2(matchedStage1Ids, stage1EvaluatedIds)
					if (stage2Candidates.length > 0) {
						stage2Results = await this._evaluateArticleCandidates(art, stage2Candidates, maxSeqByTopic, minFailedSeqByTopic, {
							...baseEvalOptions,
							threshold: stage2MatchThreshold
						})
					}
				}
			}
			const evalResults = stage2Results.length > 0 ? [...stage1Results, ...stage2Results] : stage1Results
			const succeededIds = new Set()
			for (const res of evalResults) {
				if (res && res.qualifiedId) succeededIds.add(res.qualifiedId)
			}
			const artSeq = Number(art.seq || 0)
			if (artSeq > 0) {
				const attemptedIds = new Set([
					...stage1Candidates.map(toQualifiedTopicId),
					...stage2Candidates.map(toQualifiedTopicId)
				])
				const failedThemeSubscribers = new Set()
				if (subIndex && subIndex.activeThemes && subIndex.subscribersByTheme) {
					for (const t of stage1Candidates) {
						const qId = toQualifiedTopicId(t)
						if (subIndex.activeThemes.has(qId) && !succeededIds.has(qId)) {
							const subs = subIndex.subscribersByTheme.get(qId)
							if (subs) {
								for (const subId of subs) failedThemeSubscribers.add(subId)
							}
						}
					}
				}
				for (const topic of leafTopics) {
					const qTopic = toQualifiedTopicId(topic)
					if (targetSet && !targetSet.has(qTopic)) continue
					if (options.maxCandidateSeqByTopic) {
						const topicMaxSeq = options.maxCandidateSeqByTopic.get(qTopic)
						if (topicMaxSeq !== undefined && artSeq > topicMaxSeq) continue
					}
					if (attemptedIds.has(qTopic)) {
						if (succeededIds.has(qTopic)) {
							const prevMax = maxSeqByTopic.get(qTopic) || 0
							if (artSeq > prevMax) maxSeqByTopic.set(qTopic, artSeq)
							const prevFailSeq = minFailedSeqByTopic.get(qTopic)
							if (prevFailSeq === undefined || artSeq < prevFailSeq) {
								const prevSafe = maxSeqBeforeFailureByTopic.get(qTopic) || 0
								if (artSeq > prevSafe) maxSeqBeforeFailureByTopic.set(qTopic, artSeq)
							}
						} else if (!minFailedSeqByTopic.has(qTopic) || artSeq < minFailedSeqByTopic.get(qTopic)) {
							minFailedSeqByTopic.set(qTopic, artSeq)
						}
					} else if (!failedThemeSubscribers.has(qTopic)) {
						const prevMax = maxSeqByTopic.get(qTopic) || 0
						if (artSeq > prevMax) maxSeqByTopic.set(qTopic, artSeq)
						const prevFailSeq = minFailedSeqByTopic.get(qTopic)
						if (prevFailSeq === undefined || artSeq < prevFailSeq) {
							const prevSafe = maxSeqBeforeFailureByTopic.get(qTopic) || 0
							if (artSeq > prevSafe) maxSeqBeforeFailureByTopic.set(qTopic, artSeq)
						}
					} else if (!minFailedSeqByTopic.has(qTopic) || artSeq < minFailedSeqByTopic.get(qTopic)) {
						minFailedSeqByTopic.set(qTopic, artSeq)
					}
				}
			}
			totalEvaluated += evalResults.length
			for (const res of evalResults) {
				if (!res) continue
				const failKey = `${res.qualifiedId}:${art.id || ""}`
				if (this.failedEvaluations.has(failKey)) {
					this.failedEvaluations.delete(failKey)
				}
				if (res.alreadyEvaluated || res.duplicate || res.match === false) continue
				const suppressNotify = Boolean(options.suppressNotifyPairs && options.suppressNotifyPairs.has(failKey))
				if (res.analyzed && shouldNotify && !suppressNotify) {
					const oldScoreVal = res.analyzed.old_score !== undefined ? res.analyzed.old_score : (res.state ? res.state.score - (res.score_delta || 0) : null)
					const newScoreVal = res.analyzed.new_score !== undefined ? res.analyzed.new_score : (res.state ? res.state.score : null)
					this.broadcastEvent("analyzed", {
						id: res.id || null,
						topic: res.qualifiedId,
						topic_id: res.topicId,
						owner_id: res.ownerId,
						state: res.state,
						score_delta: res.score_delta,
						old_score: oldScoreVal,
						new_score: newScoreVal,
						burst_factor: res.burst_factor,
						age_factor: res.age_factor,
						reason: res.analyzed.reason,
						entities: res.analyzed.entities,
						confidence: res.analyzed.confidence,
						article: art,
						created_at: res.created_at || Date.now()
					})
				}
				const isShift = res.isShift !== undefined ? res.isShift : (res.score_delta !== undefined && res.score_delta !== null ? res.score_delta !== 0 : Boolean(res.state))
				if (isShift && res.state) {
					modifiedLeaves.add(res.qualifiedId)
					let leafArts = shiftArticlesByLeaf.get(res.qualifiedId)
					if (!leafArts) {
						leafArts = []
						shiftArticlesByLeaf.set(res.qualifiedId, leafArts)
					}
					leafArts.push(art)
				}
			}
		}
		for (const [qTopic, minFailedSeq] of minFailedSeqByTopic.entries()) {
			const parsed = parseTopicId(qTopic)
			const safeBeforeFailure = maxSeqBeforeFailureByTopic.get(qTopic) || 0
			const clampedSeq = Math.max(0, minFailedSeq - 1)
			const currentState = this.db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
			const currentWatermark = Number(currentState ? currentState.last_routed_seq : 0)
			if (currentWatermark > clampedSeq) {
				this.db.topicState.setLastRoutedSeq(parsed.id, parsed.owner_id, clampedSeq)
			} else if (safeBeforeFailure > 0) {
				this.db.topicState.updateLastRoutedSeq(parsed.id, parsed.owner_id, Math.min(safeBeforeFailure, clampedSeq))
			}
		}
		for (const [qTopic, maxSeq] of maxSeqByTopic.entries()) {
			if (minFailedSeqByTopic.has(qTopic) || maxSeq <= 0) continue
			const parsed = parseTopicId(qTopic)
			this.db.topicState.updateLastRoutedSeq(parsed.id, parsed.owner_id, maxSeq)
		}
		return { modifiedLeaves, shiftArticlesByLeaf, totalEvaluated, sortedArticles, minFailedSeqByTopic }
	}

	async _routeArticlesTier1(articles) {
		if (!articles || articles.length === 0) return null
		const { leafTopics: activeLeafTopics, subscriptionIndex } = await this._getLiveLeafTopics()
		if (activeLeafTopics.length === 0) return null
		const articlesToRoute = articles.filter(function(a) { return a && a.id })
		if (articlesToRoute.length === 0) return null
		const { modifiedLeaves, shiftArticlesByLeaf, sortedArticles } = await this._evaluateArticlesAgainstSubscriptionIndex(articlesToRoute, activeLeafTopics, subscriptionIndex)
		if (modifiedLeaves.size > 0) {
			return await this._rollupAndCollectSynthesis(Array.from(modifiedLeaves), sortedArticles, { shiftArticlesByLeaf })
		}
		return null
	}

	async routeArticles(articles) {
		const pending = await this._routeArticlesTier1(articles)
		if (pending) {
			await this._runPendingSynthesis(pending)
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
			const currentState = this.db.topicState.get(parsed.id, parsed.owner_id)
			const oldScore = currentState ? currentState.score : 0.0
			if (article?.id) {
				this.db.logs.insert({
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

	async _rollupAndCollectSynthesis(modifiedLeafRefs, scoredArticles = [], options = {}) {
		const shouldNotify = options.notify !== undefined ? Boolean(options.notify) : true
		const effectiveConfig = this.engineConfig || engineConfig
		const lazySynthesis = Boolean(effectiveConfig.lazy_synthesis)
		const dirtyLeaves = []
		if (!lazySynthesis) {
			for (const leafRef of (modifiedLeafRefs || [])) {
				const leafParsed = parseTopicId(leafRef)
				const leafTopic = this.db.topics.get(leafParsed.id, leafParsed.owner_id)
				const leafState = this.db.topicState.get(leafParsed.id, leafParsed.owner_id)
				const effectiveLeaf = leafTopic ? resolveEffectiveTopic(leafTopic, this.db) : null
				if (effectiveLeaf && leafState && effectiveLeaf.synthesize && needsSynthesis(leafState, effectiveConfig, resolveLeafSynthesisOptions(this.db, leafParsed, leafState))) {
					dirtyLeaves.push({ ref: leafRef, parsed: leafParsed, topic: effectiveLeaf, state: leafState })
				}
			}
		}
		const scopeTopics = this.watchedTopics && this.watchedTopics.size > 0 ? Array.from(this.watchedTopics) : this.db.topics.list()
		const ancestorComposites = this.dagResolver.getAncestorComposites(modifiedLeafRefs, scopeTopics, this.db)
		if (ancestorComposites.length === 0) {
			return { shouldNotify, effectiveConfig, dirtyLeaves, dirtyComposites: [] }
		}
		const compShiftThreshold = effectiveConfig.composite_shift_threshold ?? effectiveConfig.shift_threshold
		const uniqueArticlesMap = new Map()
		if (Array.isArray(scoredArticles)) {
			for (const art of scoredArticles) {
				if (art && art.id && !uniqueArticlesMap.has(art.id)) {
					uniqueArticlesMap.set(art.id, art)
				}
			}
		}
		const rankedComposites = []
		const articlesByComposite = options.shiftArticlesByLeaf instanceof Map ? new Map() : null
		for (const compInfo of ancestorComposites) {
			const parsed = parseTopicId(compInfo.id)
			const compTopic = this.db.topics.get(parsed.id, parsed.owner_id)
			if (compTopic) {
				const compQualified = toQualifiedTopicId(parsed)
				rankedComposites.push({ topic: compTopic, rank: compInfo.rank, id: compInfo.id })
				if (articlesByComposite) {
					const depLeaves = this.dagResolver.getFlatLeafDependencies(compQualified, this.db)
					const compArtsMap = new Map()
					for (const leafQk of depLeaves) {
						const leafArts = options.shiftArticlesByLeaf.get(leafQk) || []
						for (const art of leafArts) {
							if (art && art.id && !compArtsMap.has(art.id)) {
								compArtsMap.set(art.id, art)
							}
						}
					}
					const compArts = Array.from(compArtsMap.values()).sort(function(a, b) {
						const timeA = (a.published_at || a.ingested_at || a.created_at || 0)
						const timeB = (b.published_at || b.ingested_at || b.created_at || 0)
						if (timeA !== timeB) return timeA - timeB
						const idA = String(a.id || "")
						const idB = String(b.id || "")
						return idA < idB ? -1 : (idA > idB ? 1 : 0)
					})
					articlesByComposite.set(compQualified, compArts)
				}
			}
		}
		const rollupRes = await rollupAndSynthesizeComposites({
			db: this.db,
			rankedComposites: rankedComposites,
			articles: Array.from(uniqueArticlesMap.values()),
			articlesByComposite: articlesByComposite,
			shiftThreshold: compShiftThreshold,
			synthesizer: this.synthesizer,
			lazySynthesis: lazySynthesis,
			deferSynthesis: true,
			engineConfig: effectiveConfig,
			onShift: function(shift, article) {
				if (!shouldNotify) return
				const shiftQk = toQualifiedTopicId({ id: shift.topic_id, owner_id: shift.owner_id })
				this.broadcastEvent("analyzed", {
					id: shift.id || null,
					type: "rollup",
					topic: shiftQk,
					topic_id: shift.topic_id,
					owner_id: shift.owner_id,
					score_delta: shift.score_delta,
					old_score: shift.old_score,
					new_score: shift.new_score,
					score: shift.new_score,
					confidence: shift.confidence,
					gross_score: shift.gross_score,
					conflict: shift.conflict,
					dispersion: shift.dispersion,
					attribution_shift: shift.attribution_shift,
					reason: null,
					article: article || undefined,
					trigger_article_ids: shift.trigger_article_ids || (article?.id ? [article.id] : undefined),
					factor_attribution: shift.factor_attribution,
					previous_factor_attribution: shift.previous_factor_attribution,
					created_at: shift.created_at || Date.now()
				})
			}.bind(this)
		})
		return {
			shouldNotify,
			effectiveConfig,
			dirtyLeaves,
			dirtyComposites: rollupRes?.dirtyComposites || []
		}
	}

	async _runPendingSynthesis(pending) {
		if (!pending || this._closed) return
		if (pending.dirtyLeaves.length === 0 && pending.dirtyComposites.length === 0) return
		return this._enqueueSynthesis(async function() {
			if (this._closed) return
			const isClosed = function() { return this._closed }.bind(this)
			for (const item of pending.dirtyLeaves) {
				if (this._closed) return
				const freshState = this.db.topicState.get(item.parsed.id, item.parsed.owner_id) || item.state
				if (!needsSynthesis(freshState, pending.effectiveConfig, resolveLeafSynthesisOptions(this.db, item.parsed, freshState))) continue
				const synthRes = await synthesizeAndPersistLeaf(this.db, this.synthesizer, item.topic, freshState, "Leaf narrative synthesis", { isClosed })
				if (synthRes && !synthRes.failed && !this._closed) {
					console.log(`[Engine] Updated thesis narrative for ${item.ref}`)
					if (pending.shouldNotify) {
						const liveState = this.db.topicState.get(item.parsed.id, item.parsed.owner_id)
						if (liveState) {
							this.broadcastEvent("synthesized", { topic_id: item.parsed.id, owner_id: item.parsed.owner_id, state: liveState })
						}
					}
				}
			}
			if (pending.dirtyComposites.length > 0 && !this._closed) {
				await runCompositeSynthesisWaves({
					db: this.db,
					synthesizer: this.synthesizer,
					dirtyComposites: pending.dirtyComposites,
					engineConfig: pending.effectiveConfig,
					isClosed,
					onSynthesized: function(compTopic, compState) {
						if (!pending.shouldNotify || this._closed) return
						this.broadcastEvent("synthesized", { topic_id: compTopic.id, owner_id: compTopic.owner_id, state: compState })
					}.bind(this)
				})
			}
		}.bind(this))
	}

	async executeCascadeRollupAndSynthesis(modifiedLeafRefs, scoredArticles = [], options = {}) {
		const pending = await this._rollupAndCollectSynthesis(modifiedLeafRefs, scoredArticles, options)
		await this._runPendingSynthesis(pending)
	}

	async ensureTopicSynthesized(topicRef) {
		if (!topicRef || this._closed) return null
		const parsed = parseTopicId(topicRef)
		const rawTopic = this.db.topics.get(parsed.id, parsed.owner_id)
		if (!rawTopic) return this.db.topicState.get(parsed.id, parsed.owner_id)
		const effective = resolveEffectiveTopic(rawTopic, this.db)
		const isComp = isCompositeTopic(effective)
		const state = isComp ? await this.hydrateCompositeMath(effective) : this.db.topicState.get(parsed.id, parsed.owner_id)
		if (!state) return null
		const effectiveConfig = this.engineConfig || engineConfig
		const synthOpts = isComp
			? resolveCompositeSynthesisOptions(this.db, parsed, state, { requireThesis: true })
			: { requireThesis: true, ...resolveLeafSynthesisOptions(this.db, parsed, state) }
		if (!needsSynthesis(state, effectiveConfig, synthOpts)) return state
		if (!isComp && !effective.synthesize) return state
		return this._enqueueSynthesis(async function() {
			if (this._closed) return null
			const freshState = isComp ? await this.hydrateCompositeMath(effective) : this.db.topicState.get(parsed.id, parsed.owner_id)
			if (!freshState) return null
			const freshOpts = isComp
				? resolveCompositeSynthesisOptions(this.db, parsed, freshState, { requireThesis: true })
				: { requireThesis: true, ...resolveLeafSynthesisOptions(this.db, parsed, freshState) }
			if (!needsSynthesis(freshState, effectiveConfig, freshOpts)) return freshState
			const isClosed = function() { return this._closed }.bind(this)
			const synthRes = isComp
				? await synthesizeAndPersistComposite(this.db, this.synthesizer, effective, freshState, Date.now() - 86400000, "Lazy on-read composite synthesis", { isClosed })
				: await synthesizeAndPersistLeaf(this.db, this.synthesizer, effective, freshState, "Lazy on-read leaf synthesis", { isClosed })
			if (this._closed) return null
			const liveState = this.db.topicState.get(parsed.id, parsed.owner_id)
			if (synthRes && !synthRes.failed && liveState) {
				this.broadcastEvent("synthesized", { topic_id: parsed.id, owner_id: parsed.owner_id, state: liveState })
			}
			return liveState
		}.bind(this))
	}

	async backfillTopic(topicRef, options = {}) {
		return this._backfillTopic(topicRef, options)
	}

	async _backfillLeafTopics(leafTopics, { lookbackMs, maxArticles = 100, fetchFeeds = true, notify = false } = {}) {
		const lookbackCutoff = Date.now() - lookbackMs
		let totalFetched = 0
		let totalInserted = 0
		if (fetchFeeds && leafTopics.length > 0) {
			const fetchRes = await fetchAndIngestFromSources({
				db: this.db,
				sources: this.sources,
				leafTopics: leafTopics,
				lookbackMs: lookbackMs,
				forceFetch: true,
				onArticleIngested: function(id, art) {
					this.broadcastEvent("article_ingested", { article_id: id, title: art.title, source: art.source })
				}.bind(this),
				onSourceError: function(source, err) {
					console.error(`[Engine] Error running backfill network fetch for ${source.name}:`, err.message)
				}
			})
			totalFetched = fetchRes.totalFetched
			totalInserted = fetchRes.totalInserted
		}
		if (this._closed) return { totalFetched, totalInserted, totalRouted: 0, totalScored: 0 }
		const { totalRouted, totalScored, pendingSynthesis } = await this._enqueuePipeline(async function() {
			if (this._closed) return { totalRouted: 0, totalScored: 0, pendingSynthesis: null }
			const scopedIndex = new SubscriptionIndex()
			scopedIndex.rebuild(leafTopics, this.db, this.sources)
			const maxSeqAtBackfill = this.db.articles.getMaxSeq()
			const candidateById = new Map()
			const suppressNotifyPairs = new Set()
			for (const topic of leafTopics) {
				const qTopic = toQualifiedTopicId(topic)
				const lParsed = parseTopicId(qTopic)
				const unanalyzed = this.db.logs.getIncompleteArticlesForTopic(topic, { maxArticles, lookbackCutoff, ignoreWatermark: true, subscriptionIndex: scopedIndex })
				if (unanalyzed.length === 0) continue
				const hasScoring = isScoredTopic(topic, this.db)
				const oldestUnanalyzedAt = unanalyzed[0].published_at || lookbackCutoff
				const matchedSinceOldest = hasScoring ? this.db.logs.getMatchedArticlesForTopic(topic, { maxArticles: 10000, lookbackCutoff: oldestUnanalyzedAt }) : []
				for (const prevArt of matchedSinceOldest) {
					if (prevArt && prevArt.id) suppressNotifyPairs.add(`${qTopic}:${prevArt.id}`)
				}
				const combinedById = new Map()
				for (const art of [...unanalyzed, ...matchedSinceOldest]) {
					if (art && art.id && !combinedById.has(art.id)) {
						combinedById.set(art.id, art)
					}
				}
				const topicArticles = Array.from(combinedById.values()).sort(function(a, b) {
					const timeA = (a.published_at || a.ingested_at || a.created_at || 0)
					const timeB = (b.published_at || b.ingested_at || b.created_at || 0)
					if (timeA !== timeB) return timeA - timeB
					const idA = String(a.id || "")
					const idB = String(b.id || "")
					return idA < idB ? -1 : (idA > idB ? 1 : 0)
				})
				if (topicArticles.length === 0) continue
				if (hasScoring) {
					const oldestPublishedAt = topicArticles[0].published_at || lookbackCutoff
					const baselineState = this.db.logs.reconstructStateBefore(lParsed.id, lParsed.owner_id, oldestPublishedAt)
					this.db.logs.deleteSince(lParsed.id, lParsed.owner_id, oldestPublishedAt)
					this.db.topicState.upsert(baselineState)
				}
				this.clearExecutionErrors(qTopic)
				for (const art of topicArticles) {
					if (art && art.id && !candidateById.has(art.id)) {
						candidateById.set(art.id, art)
					}
				}
			}
			const allBackfillArticles = Array.from(candidateById.values())
			const { modifiedLeaves, shiftArticlesByLeaf, sortedArticles, minFailedSeqByTopic } = await this._evaluateArticlesAgainstSubscriptionIndex(allBackfillArticles, leafTopics, scopedIndex, { isBackfill: true, notify, suppressNotifyPairs })
			for (const topic of leafTopics) {
				const qTopic = toQualifiedTopicId(topic)
				const lParsed = parseTopicId(qTopic)
				if (maxSeqAtBackfill > 0 && !minFailedSeqByTopic.has(qTopic)) {
					this.db.topicState.updateLastRoutedSeq(lParsed.id, lParsed.owner_id, maxSeqAtBackfill)
				}
				if (isScoredTopic(topic, this.db) && this.db.topicState.get(lParsed.id, lParsed.owner_id)) {
					modifiedLeaves.add(qTopic)
				}
			}
			let pending = null
			if (modifiedLeaves.size > 0) {
				pending = await this._rollupAndCollectSynthesis(Array.from(modifiedLeaves), sortedArticles || allBackfillArticles, { notify, shiftArticlesByLeaf })
			}
			return { totalRouted: allBackfillArticles.length, totalScored: allBackfillArticles.length, pendingSynthesis: pending }
		}.bind(this))
		if (pendingSynthesis) {
			await this._runPendingSynthesis(pendingSynthesis)
		}
		return { totalFetched, totalInserted, totalRouted, totalScored }
	}

	async _backfillTopic(topicRef, options = {}) {
		const notify = Boolean(options.notify)
		const parsed = parseTopicId(topicRef)
		const qualified = toQualifiedTopicId(parsed)
		const windowStr = options.duration || "3d"
		let lookbackMs = options.lookbackMs || parseDurationMs(windowStr)
		const maxAllowedLookbackMs = 5 * 24 * 3600000
		if (lookbackMs > maxAllowedLookbackMs) lookbackMs = maxAllowedLookbackMs
		const maxArticles = Number.isInteger(options.maxArticles) && options.maxArticles > 0 ? Math.min(options.maxArticles, 100) : 100
		const fetchFeeds = options.fetchFeeds !== undefined ? Boolean(options.fetchFeeds) : true
		this.loadActiveWatchlistTopics()
		const activeTopicSet = this.dagResolver.getActiveTopicSet(this.watchedTopics, this.db)
		const directLeafSet = new Set(this.dagResolver.getFlatLeafDependencies(qualified, this.db))
		const leafRefs = this.dagResolver.getActiveLeaves([qualified], this.db)
		const leafTopics = []
		for (const ref of leafRefs) {
			const lParsed = parseTopicId(ref)
			const resolved = this.db.topics.get(lParsed.id, lParsed.owner_id)
			if (!resolved || isCompositeTopic(resolved) || resolved.is_template) continue
			if (!directLeafSet.has(ref) && activeTopicSet.has(ref) && !this._isColdTopic(ref)) continue
			leafTopics.push(resolved)
		}
		if (leafTopics.length === 0) {
			const topTopic = this.db.topics.get(parsed.id, parsed.owner_id)
			if (topTopic && !isCompositeTopic(topTopic) && !topTopic.is_template) {
				leafTopics.push(topTopic)
			}
		}
		const { totalFetched, totalInserted, totalRouted, totalScored } = await this._backfillLeafTopics(leafTopics, { lookbackMs, maxArticles, fetchFeeds, notify })
		const targetTopic = this._closed ? null : this.db.topics.get(parsed.id, parsed.owner_id)
		if (targetTopic && isCompositeTopic(targetTopic)) {
			await this._enqueuePipeline(function() {
				if (this._closed) return null
				return this.hydrateCompositeMath(targetTopic)
			}.bind(this))
		}
		const effectiveTarget = (!this._closed && targetTopic) ? resolveEffectiveTopic(targetTopic, this.db) : null
		const state = (!this._closed && effectiveTarget && isScoredTopic(effectiveTarget, this.db)) ? this.db.topicState.get(parsed.id, parsed.owner_id) : null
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
			state: state
		}
	}

	async backfillUnevaluatedArticles(targetTopics = [], options = {}) {
		const res = await this._enqueuePipeline(function() {
			if (this._closed) return { evaluated: 0, pendingSynthesis: null }
			return this._backfillUnevaluatedArticles(targetTopics, options)
		}.bind(this))
		if (res.pendingSynthesis) {
			await this._runPendingSynthesis(res.pendingSynthesis)
		}
		return { evaluated: res.evaluated }
	}

	async _backfillUnevaluatedArticles(targetTopics = [], options = {}) {
		const notify = Boolean(options.notify)
		const rawTopics = targetTopics.length > 0 ? targetTopics : await this.getActiveLeafTopics()
		if (rawTopics.length === 0) return { evaluated: 0, pendingSynthesis: null }
		const maxArticles = options.maxArticles || 100
		const lookbackCutoff = (options.lookbackMs !== undefined && options.lookbackMs !== null && options.lookbackMs > 0) ? (Date.now() - options.lookbackMs) : (Date.now() - (7 * 24 * 3600000))
		const topicsToCheck = []
		if (targetTopics.length > 0) {
			const expandedRefs = this.dagResolver.getActiveLeaves(targetTopics.map(toQualifiedTopicId), this.db)
			for (const ref of expandedRefs) {
				const parsed = parseTopicId(ref)
				const resolved = this.db.topics.get(parsed.id, parsed.owner_id)
				if (resolved) topicsToCheck.push(resolved)
			}
			for (const t of rawTopics) {
				if (t && typeof t === "object" && t.id) {
					const q = toQualifiedTopicId(t)
					if (!topicsToCheck.some(function(existing) { return toQualifiedTopicId(existing) === q })) {
						topicsToCheck.push(t)
					}
				}
			}
		} else {
			for (const t of rawTopics) {
				if (typeof t === "string") {
					const parsed = parseTopicId(t)
					const resolved = this.db.topics.get(parsed.id, parsed.owner_id)
					if (resolved) topicsToCheck.push(resolved)
				} else if (t && t.id) {
					const parsed = parseTopicId(t)
					const stored = this.db.topics.get(parsed.id, parsed.owner_id)
					topicsToCheck.push(stored || t)
				}
			}
		}
		const leafTopics = topicsToCheck.filter(function(t) { return !isCompositeTopic(t) && !t.is_template })
		if (leafTopics.length === 0) return { evaluated: 0, pendingSynthesis: null }
		const maxArticleSeq = this.db.articles.getMaxSeq()
		if (maxArticleSeq <= 0) return { evaluated: 0, pendingSynthesis: null }
		const scopedIndex = new SubscriptionIndex()
		scopedIndex.rebuild(leafTopics, this.db, this.sources)
		const candidateById = new Map()
		const maxCandidateSeqByTopic = new Map()
		const minCooldownSeqByTopic = new Map()
		const now = Date.now()
		for (const topic of leafTopics) {
			const qualified = toQualifiedTopicId(topic)
			const parsedTopic = parseTopicId(qualified)
			const topicState = this.db.topicState.get(parsedTopic.id, parsedTopic.owner_id, { raw: true })
			const lastRoutedSeq = topicState ? Number(topicState.last_routed_seq || 0) : 0
			if (lastRoutedSeq >= maxArticleSeq) {
				maxCandidateSeqByTopic.set(qualified, 0)
				continue
			}
			const unanalyzed = this.db.logs.getIncompleteArticlesForTopic(topic, { maxArticles, lookbackCutoff, subscriptionIndex: scopedIndex })
			let maxTopicSeq = 0
			for (const art of unanalyzed) {
				const artSeq = Number(art.seq || 0)
				const failKey = `${qualified}:${art.id || ""}`
				const failEntry = this.failedEvaluations.get(failKey)
				if (failEntry && (now - failEntry.lastAttemptAt) < this.backfillRetryCooldownMs) {
					if (artSeq > 0 && (!minCooldownSeqByTopic.has(qualified) || artSeq < minCooldownSeqByTopic.get(qualified))) {
						minCooldownSeqByTopic.set(qualified, artSeq)
					}
					continue
				}
				if (artSeq > maxTopicSeq) maxTopicSeq = artSeq
				if (art && art.id && !candidateById.has(art.id)) {
					candidateById.set(art.id, art)
				}
			}
			maxCandidateSeqByTopic.set(qualified, maxTopicSeq)
		}
		const verifiedArticles = Array.from(candidateById.values())
		if (verifiedArticles.length === 0) return { evaluated: 0, pendingSynthesis: null }
		const { modifiedLeaves, shiftArticlesByLeaf, sortedArticles } = await this._evaluateArticlesAgainstSubscriptionIndex(verifiedArticles, leafTopics, scopedIndex, { maxCandidateSeqByTopic, minCooldownSeqByTopic, isBackfill: true, notify })
		let pendingSynthesis = null
		if (modifiedLeaves.size > 0) {
			pendingSynthesis = await this._rollupAndCollectSynthesis(Array.from(modifiedLeaves), sortedArticles || verifiedArticles, { notify, shiftArticlesByLeaf })
		}
		return { evaluated: verifiedArticles.length, pendingSynthesis }
	}

	async recompute(options = {}) {
		const { result, pendingSynthesis } = await this._enqueuePipeline(function() {
			if (this._closed) return { result: null, pendingSynthesis: null }
			return this._recompute(options)
		}.bind(this))
		if (pendingSynthesis) {
			await this._runPendingSynthesis(pendingSynthesis)
		}
		return result
	}

	async _recompute(options = {}) {
		const dryRun = Boolean(options.dryRun)
		const notify = Boolean(options.notify)
		const targetRefs = Array.isArray(options.topics) ? options.topics.filter(Boolean).map(toQualifiedTopicId) : []
		const synthesize = options.synthesize !== undefined ? Boolean(options.synthesize) : (targetRefs.length > 0)
		const leafTopicsByQk = new Map()
		if (targetRefs.length > 0) {
			const expandedRefs = this.dagResolver.getActiveLeaves(targetRefs, this.db)
			for (const ref of [...expandedRefs, ...targetRefs]) {
				const parsed = parseTopicId(ref)
				const stored = this.db.topics.get(parsed.id, parsed.owner_id)
				if (stored && !isCompositeTopic(stored) && !stored.is_template) {
					leafTopicsByQk.set(toQualifiedTopicId(stored), stored)
				}
			}
		} else {
			for (const t of this.db.topics.list()) {
				if (!isCompositeTopic(t) && !t.is_template) {
					leafTopicsByQk.set(toQualifiedTopicId(t), t)
				}
			}
			const loggedTopics = this.db.sqlite.prepare("SELECT DISTINCT owner_id, topic_id FROM logs WHERE event = 'analyzed' AND article_id IS NOT NULL").all()
			for (const row of loggedTopics) {
				const qk = toQualifiedTopicId({ id: row.topic_id, owner_id: row.owner_id })
				if (!leafTopicsByQk.has(qk)) {
					const stored = this.db.topics.get(row.topic_id, row.owner_id)
					if (stored && !isCompositeTopic(stored) && !stored.is_template) {
						leafTopicsByQk.set(qk, stored)
					}
				}
			}
		}
		const now = Date.now()
		const materialCutoff = now - 14 * 86400000
		const driftThresh = this.engineConfig?.synthesizer?.drift_threshold ?? this.engineConfig?.llm_drift_threshold ?? 0.10
		const selectLogsStmt = this.db.sqlite.prepare(`
			SELECT l.*, a.title AS article_title, a.published_at AS article_published_at
			FROM logs l
			LEFT JOIN articles a ON a.id = l.article_id
			WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed' AND l.article_id IS NOT NULL
			ORDER BY l.created_at ASC, l.id ASC
		`)
		const updateLogStmt = this.db.sqlite.prepare("UPDATE logs SET old_score = ?, new_score = ?, score_delta = ?, confidence = ?, reason = ?, metadata_json = ? WHERE id = ?")
		const modifiedLeaves = new Set()
		const changedTopics = []
		let logsReplayed = 0
		let logsUpdated = 0
		const pendingDbWrites = []
		for (const [qk, rawTopic] of leafTopicsByQk.entries()) {
			const parsed = parseTopicId(rawTopic)
			const effective = resolveEffectiveTopic(rawTopic, this.db)
			if (!effective || !isScoredTopic(effective, this.db)) continue
			const topicLabel = effective.name ? `${qk} (${effective.name})` : qk
			const currentState = this.db.topicState.get(parsed.id, parsed.owner_id, { raw: true })
			const prevLiveState = this.db.topicState.get(parsed.id, parsed.owner_id, { now })
			const prevLiveScore = prevLiveState ? Number(prevLiveState.score || 0) : 0.0
			const rows = selectLogsStmt.all(parsed.owner_id, parsed.id)
			if (rows.length === 0) {
				if (currentState && (Number(currentState.score || 0) !== 0 || Number(currentState.confidence || 0) !== 0)) {
					modifiedLeaves.add(qk)
					changedTopics.push({ topic: qk, old_score: prevLiveScore, new_score: 0.0, logs_updated: 0 })
					pendingDbWrites.push({
						logUpdates: [],
						state: {
							topic_id: parsed.id,
							owner_id: parsed.owner_id,
							score: 0.0,
							confidence: 0.0,
							score_at_last_synthesis: null,
							synthesized_at: null,
							score_at_last_shift: null,
							thesis: "",
							top_drivers: [],
							factor_attribution: null,
							last_article_id: null,
							last_routed_seq: currentState.last_routed_seq,
							updated_at: currentState.updated_at || now
						}
					})
				}
				continue
			}
			let score = 0.0
			let confidence = 0.0
			let scoreAtLastShift = null
			let lastArticleId = null
			let updatedAt = null
			let materialChanged = false
			const replayedShifts = []
			const burstShifts = []
			const logUpdates = []
			for (const rawRow of rows) {
				logsReplayed++
				const row = this.db.logs.hydrate(rawRow)
				const rawCommitAt = (typeof row.created_at === "number" && !isNaN(row.created_at) && row.created_at > 0) ? row.created_at : now
				const rawPubAt = (typeof rawRow.article_published_at === "number" && !isNaN(rawRow.article_published_at) && rawRow.article_published_at > 0) ? rawRow.article_published_at : rawCommitAt
				const t = Math.min(rawPubAt, rawCommitAt)
				let rawDelta = typeof row.score_delta === "number" ? row.score_delta : 0.0
				let nextConfidence = typeof row.confidence === "number" ? row.confidence : 0.8
				let nextReason = row.reason || null
				const jev = row.metadata_json?.jev
				if (effective.score_formula) {
					rawDelta = evaluateFormula(effective.score_formula, row.entities || {})
					if (rawDelta === null) continue
				} else if (jev && (typeof jev.raw_score === "number" || typeof jev.score?.score === "number" || typeof jev.score === "number")) {
					const scoreAns = jev.score
					const rawScore = typeof jev.raw_score === "number" ? jev.raw_score : (typeof scoreAns?.score === "number" ? scoreAns.score : scoreAns)
					rawDelta = mapJevScoreToDelta(rawScore)
					nextConfidence = deriveJevConfidence(scoreAns, jev.noul, rawDelta)
					if (!row.entities) {
						nextReason = null
					}
				}
				const rawAnchorAt = typeof row.metadata_json?.anchor_at === "number" && !isNaN(row.metadata_json.anchor_at) && row.metadata_json.anchor_at > t
					? row.metadata_json.anchor_at
					: null
				const step = applyLeafShift({
					oldScore: score,
					oldConfidence: confidence,
					lastUpdatedMs: updatedAt,
					hasPriorState: updatedAt !== null,
					rawDelta,
					articleConfidence: nextConfidence,
					eventTimeMs: t,
					commitTimeMs: rawAnchorAt,
					resolveHalfLifeMs: function(refTime) {
						const winStart = refTime - DECAY_LOOKBACK_WINDOW_MS
						const shiftKeys = new Set()
						let lastShiftAt = null
						for (let i = replayedShifts.length - 1; i >= 0; i--) {
							const s = replayedShifts[i]
							if (s.commitAt < winStart) break
							if (s.time >= winStart && s.time <= refTime) {
								shiftKeys.add(s.key)
								if (lastShiftAt === null || s.time > lastShiftAt) lastShiftAt = s.time
							}
						}
						const silenceMs = lastShiftAt ? Math.max(0, refTime - lastShiftAt) : 0
						return computeDynamicHalfLifeMs(shiftKeys.size, silenceMs)
					},
					recentBurstShifts: burstShifts
				})
				const baseScore = step.baseScore
				const newScore = step.newScore
				const effectiveDelta = step.effectiveDelta
				const burstFactor = step.burstFactor
				const ageFactor = step.ageFactor
				const appliedDelta = step.appliedDelta
				if (step.isShift) {
					score = newScore
					confidence = step.newConfidence
					scoreAtLastShift = newScore
					lastArticleId = row.article_id || lastArticleId
					updatedAt = step.anchorMs
					replayedShifts.push({ key: row.article_id || `log_${row.id}`, time: t, commitAt: rawCommitAt })
					burstShifts.push({ article_id: row.article_id || null, time: t, created_at: rawCommitAt, score_delta: appliedDelta })
				}
				const hasBurstMeta = effectiveDelta !== 0 && burstFactor < 1.0
				const hasAgeMeta = rawDelta !== 0 && ageFactor < 1.0
				let nextMetaObj = row.metadata_json ? { ...row.metadata_json } : null
				if (hasBurstMeta || hasAgeMeta) {
					nextMetaObj = { ...(nextMetaObj || {}), effective_delta: effectiveDelta }
					if (hasBurstMeta) nextMetaObj.burst_factor = burstFactor
					else delete nextMetaObj.burst_factor
					if (hasAgeMeta) nextMetaObj.age_factor = ageFactor
					else delete nextMetaObj.age_factor
				} else if (nextMetaObj && (nextMetaObj.burst_factor !== undefined || nextMetaObj.age_factor !== undefined || nextMetaObj.effective_delta !== undefined)) {
					delete nextMetaObj.burst_factor
					delete nextMetaObj.age_factor
					delete nextMetaObj.effective_delta
					if (Object.keys(nextMetaObj).length === 0) nextMetaObj = null
				}
				const nextMetaStr = nextMetaObj ? JSON.stringify(nextMetaObj) : null
				const prevMetaStr = rawRow.metadata_json !== undefined ? rawRow.metadata_json : null
				const prevOld = row.old_score !== null && row.old_score !== undefined ? Number(row.old_score) : null
				const prevNew = row.new_score !== null && row.new_score !== undefined ? Number(row.new_score) : null
				const prevDelta = row.score_delta !== null && row.score_delta !== undefined ? Number(row.score_delta) : null
				const prevConf = row.confidence !== null && row.confidence !== undefined ? Number(row.confidence) : null
				if (prevOld !== baseScore || prevNew !== newScore || prevDelta !== appliedDelta || prevConf !== nextConfidence || (row.reason || null) !== nextReason || prevMetaStr !== nextMetaStr) {
					logUpdates.push({
						id: row.id,
						old_score: baseScore,
						new_score: newScore,
						score_delta: appliedDelta,
						confidence: nextConfidence,
						reason: nextReason,
						metadata_json: nextMetaStr
					})
					if (t >= materialCutoff) {
						const prevLatent = (prevOld !== null && prevNew !== null && prevDelta !== null && prevDelta !== 0) ? (scoreToLatent(prevNew) - scoreToLatent(prevOld)) : 0
						const nextLatent = appliedDelta !== 0 ? (scoreToLatent(newScore) - scoreToLatent(baseScore)) : 0
						const wasMaterial = Math.abs(prevLatent) >= LEAF_MATERIAL_SHIFT_MIN
						const isMaterial = Math.abs(nextLatent) >= LEAF_MATERIAL_SHIFT_MIN
						if (wasMaterial !== isMaterial || (isMaterial && Math.abs(nextLatent - prevLatent) >= LEAF_MATERIAL_SHIFT_MIN)) {
							materialChanged = true
						}
					}
				}
			}
			let nextLiveScore = score
			if (score !== 0 && updatedAt !== null && now > updatedAt) {
				const winStart = now - DECAY_LOOKBACK_WINDOW_MS
				const shiftKeys = new Set()
				let lastShiftAt = null
				for (let i = replayedShifts.length - 1; i >= 0; i--) {
					const s = replayedShifts[i]
					if (s.commitAt < winStart) break
					if (s.time >= winStart) {
						shiftKeys.add(s.key)
						if (lastShiftAt === null || s.time > lastShiftAt) lastShiftAt = s.time
					}
				}
				const silenceMs = lastShiftAt ? Math.max(0, now - lastShiftAt) : 0
				const halfLifeMs = computeDynamicHalfLifeMs(shiftKeys.size, silenceMs)
				nextLiveScore = decayScore(score, now - updatedAt, halfLifeMs)
			}
			const prevRawScore = currentState ? Number(currentState.score || 0) : 0.0
			const prevStateConf = currentState ? Number(currentState.confidence || 0) : 0.0
			const stateChanged = Math.abs(prevRawScore - score) >= 0.0001 || Math.abs(prevStateConf - confidence) >= 0.0001 || logUpdates.length > 0
			if (!stateChanged) continue
			logsUpdated += logUpdates.length
			modifiedLeaves.add(qk)
			changedTopics.push({
				topic: qk,
				old_score: prevLiveScore,
				new_score: nextLiveScore,
				logs_updated: logUpdates.length
			})
			const lastSynthScore = currentState?.score_at_last_synthesis
			const invalidateSynth = materialChanged || (lastSynthScore !== null && lastSynthScore !== undefined && Math.abs(nextLiveScore - lastSynthScore) >= driftThresh)
			pendingDbWrites.push({
				logUpdates,
				state: {
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					score: score,
					confidence: confidence,
					score_at_last_synthesis: invalidateSynth ? null : (lastSynthScore !== undefined ? lastSynthScore : null),
					synthesized_at: invalidateSynth ? null : (currentState?.synthesized_at !== undefined ? currentState.synthesized_at : null),
					score_at_last_shift: scoreAtLastShift,
					thesis: currentState?.thesis || "",
					top_drivers: Array.isArray(currentState?.top_drivers) ? currentState.top_drivers : [],
					factor_attribution: currentState?.factor_attribution || null,
					last_article_id: lastArticleId || currentState?.last_article_id || null,
					last_routed_seq: currentState?.last_routed_seq || 0,
					updated_at: updatedAt || currentState?.updated_at || rows[rows.length - 1].created_at || now
				}
			})
		}
		if (!dryRun && pendingDbWrites.length > 0) {
			this.db.sqlite.exec("BEGIN")
			try {
				for (const item of pendingDbWrites) {
					for (const upd of item.logUpdates) {
						updateLogStmt.run(upd.old_score, upd.new_score, upd.score_delta, upd.confidence, upd.reason, upd.metadata_json, upd.id)
					}
					this.db.topicState.upsert(item.state)
				}
				this.db.sqlite.exec("COMMIT")
			} catch (err) {
				this.db.sqlite.exec("ROLLBACK")
				throw err
			}
		}
		let pendingSynthesis = null
		if (!dryRun && modifiedLeaves.size > 0) {
			if (synthesize) {
				const synthScope = targetRefs.length > 0
					? Array.from(modifiedLeaves)
					: Array.from(modifiedLeaves).filter(function(qk) {
						if (this.watchedTopics.has(qk)) return true
						const ancestors = this.dagResolver.getAncestorComposites([qk], Array.from(this.watchedTopics), this.db)
						return ancestors.length > 0
					}.bind(this))
				if (synthScope.length > 0) {
					pendingSynthesis = await this._rollupAndCollectSynthesis(synthScope, [], { notify })
				}
			}
			const allTopics = this.db.topics.list()
			const ancestors = this.dagResolver.getAncestorComposites(Array.from(modifiedLeaves), allTopics, this.db)
			for (const compInfo of ancestors) {
				const cParsed = parseTopicId(compInfo.id)
				const compTopic = this.db.topics.get(cParsed.id, cParsed.owner_id)
				if (compTopic) {
					hydrateCompositeMath(this.db, compTopic, { now })
				}
			}
		}
		return {
			result: {
				ok: true,
				dry_run: dryRun,
				topics_checked: leafTopicsByQk.size,
				topics_changed: changedTopics.length,
				logs_replayed: logsReplayed,
				logs_updated: logsUpdated,
				synthesized: !dryRun && synthesize,
				changes: changedTopics
			},
			pendingSynthesis
		}
	}

	async start() {
		this._closed = false
		this.running = true
		this._loopDelay.enable()
		try {
			if (this.scorer && typeof this.scorer.init === "function") {
				await this.scorer.init()
			}
		} catch (err) {
			console.error("[Engine] Scorer initialization error:", err.message)
		}
		if (!this.running || this._closed) return
		let streamStartPromise = null
		if (this._hasStreamingSources()) {
			streamStartPromise = this._enqueueStream(async function() {
				if (!this.running || this._closed) return
				const activeLeaves = await this.getActiveLeafTopics({ force: true })
				if (!this.running || this._closed) return
				const partitioned = partitionTopicSources(activeLeaves, this.sources, this.db)
				for (const source of this.sources) {
					if (!this.running || this._closed) break
					if (!source || typeof source.start !== "function") continue
					const srcName = source.name
					try {
						await source.start({
							db: this.db,
							specs: partitioned.get(source) || [],
							emit: function(articles) {
								return this.ingestArticles(articles)
							}.bind(this)
						})
						if (!this.running || this._closed) {
							this._stopSource(source)
							break
						}
					} catch (err) {
						console.error(`[Engine] Error starting streaming source ${srcName}:`, err.message)
					}
				}
			}.bind(this))
		}
		this.runPollCycle().catch(function(err) {
			console.error("[Engine] Initial poll error:", err.message)
		})
		if (streamStartPromise) await streamStartPromise
	}

	_stopSource(source) {
		if (!source || typeof source.stop !== "function") return
		try {
			const res = source.stop()
			if (res && typeof res.catch === "function") {
				res.catch(function(err) {
					console.error(`[Engine] Error stopping source ${source.name}:`, err.message)
				})
			}
		} catch (err) {
			console.error(`[Engine] Error stopping source ${source.name}:`, err.message)
		}
	}

	stop() {
		this.running = false
		this._closed = true
		this._loopDelay.disable()
		if (this.timer) clearTimeout(this.timer)
		for (const source of this.sources) {
			this._stopSource(source)
		}
		if (this.scorer && typeof this.scorer.shutdown === "function") {
			this.scorer.shutdown()
		}
		this.db.close()
	}
}

export default Engine
