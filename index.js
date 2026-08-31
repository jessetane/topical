import { Store } from "./store.js"
import { Router } from "./router.js"
import { Scorer } from "./scorer.js"
import { Synthesizer, createDefaultSynthesizer } from "./synthesizer.js"
import { DAGResolver } from "./dag.js"
import { FinnhubSource } from "./sources/finnhub.js"
import { SecSource } from "./sources/sec.js"
import { StockTwitsSource } from "./sources/stocktwits.js"
import { RedditSource } from "./sources/reddit.js"
import { RssSource } from "./sources/rss.js"
import { resolveTopic } from "./resolver.js"
import { parseTopicId, toQualifiedTopicId } from "./topic.js"
import { calculateTier1Rollup } from "./composite.js"
import { TopicType, Significance } from "./types.js"
import { loadEngineConfig } from "./config.js"
import Queue from "queue"

const engineConfig = loadEngineConfig()

export class SentinelEngine extends EventTarget {
	constructor(options = {}) {
		super()
		this.dbPath = options.dbPath || process.env.DB_PATH || "var/data.db"
		this.pollIntervalMs = options.pollIntervalMs || engineConfig.poll_interval_ms || 60000

		this.store = new Store(this.dbPath)
		this.router = new Router()
		this.scorer = options.scorer || new Scorer()
		this.synthesizer = options.synthesizer || createDefaultSynthesizer(this.engineConfig || engineConfig)
		this.dagResolver = new DAGResolver()

		const envConcurrency = process.env.SENTINEL_SCORER_CONCURRENCY || process.env.SCORER_CONCURRENCY
		this.scoringConcurrency = Math.max(1, parseInt(options.scoringConcurrency || options.scorerConcurrency || envConcurrency || engineConfig.scorer?.concurrency || this.scorer?.provider?.concurrency || 1, 10))
		this.scoringQueue = new Queue({
			concurrency: this.scoringConcurrency,
			autostart: true
		})

		this.appName = options.appName || process.env.APP_NAME || "Sentinel"
		this.explicitTopics = new Set()
		this.watchedTopics = new Set()
		const initialTopics = options.topics || options.symbols || []
		for (const t of initialTopics) {
			try {
				this.explicitTopics.add(toQualifiedTopicId(t))
			} catch (e) {}
		}
		this.loadActiveWatchlistTopics()

		this.sources = [
			new FinnhubSource(),
			new SecSource(),
			new StockTwitsSource(),
			new RedditSource(),
			new RssSource()
		]

		this.timer = null
		this.debounceTimer = null
		this.isPolling = false
		this.running = false
		this.cycleCounter = 0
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
								next.add(toQualifiedTopicId(item))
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
		if (type === "shift_event") {
			this.dispatchEvent(new CustomEvent("shift", { detail: payload }))
		} else if (type === "thesis_updated") {
			this.dispatchEvent(new CustomEvent("thesis_update", { detail: payload }))
		}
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
		}.bind(this), topicData.owner_id || "global")

		const stored = this.store.upsertTopic(topicData)
		const qualified = `${stored.owner_id}/${stored.id}`

		if (stored.type === TopicType.COMPOSITE) {
			await this.hydrateCompositeMath(stored)
		}

		return { topic: stored, qualified: qualified }
	}

	async deleteTopic(topicRef) {
		const parsed = parseTopicId(topicRef)
		const qualified = `${parsed.owner_id}/${parsed.id}`
		this.store.deleteTopic(parsed.id, parsed.owner_id)
		this.explicitTopics.delete(qualified)
		this.watchedTopics.delete(qualified)
		this.dagResolver.clearCache()
		this.broadcastEvent("watched_topics_updated", { watched: Array.from(this.watchedTopics) })
		return { success: true }
	}

	async resetTopic(topicRef) {
		const parsed = parseTopicId(topicRef)
		const qualified = `${parsed.owner_id}/${parsed.id}`
		const result = this.store.resetTopicEvaluations(parsed.id, parsed.owner_id)
		if (this.watchedTopics.has(qualified)) {
			this.scheduleDebouncedHarvest(100)
		}
		return { success: true, topic: qualified, ...result }
	}

	async watchTopics(topics = []) {
		const newLeavesToBackfill = []
		for (const ref of topics) {
			const qualified = toQualifiedTopicId(ref)
			this.explicitTopics.add(qualified)
			if (!this.watchedTopics.has(qualified)) {
				this.watchedTopics.add(qualified)
				const topic = await resolveTopic(qualified, this.store)
				if (topic && topic.type === TopicType.COMPOSITE) {
					await this.hydrateCompositeMath(topic)
				} else if (topic) {
					newLeavesToBackfill.push(topic)
				}
			}
		}

		const current = Array.from(this.watchedTopics)
		this.broadcastEvent("watched_topics_updated", { watched: current })

		if (newLeavesToBackfill.length > 0) {
			try {
				await this.backfillNetworkArticles(newLeavesToBackfill, { lookbackMs: 7 * 24 * 3600000, maxArticles: 10 })
			} catch (err) {
				console.error("[Engine] Network backfill error:", err.message)
			}
		}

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

	async reloadWatchlists() {
		const prev = new Set(this.watchedTopics)
		this.loadActiveWatchlistTopics()
		const newlyAdded = []
		for (const topicId of this.watchedTopics) {
			if (!prev.has(topicId)) {
				newlyAdded.push(topicId)
			}
		}
		if (newlyAdded.length > 0) {
			const newLeavesToBackfill = []
			for (const qualified of newlyAdded) {
				const topic = await resolveTopic(qualified, this.store)
				if (topic && topic.type === TopicType.COMPOSITE) {
					await this.hydrateCompositeMath(topic)
				} else if (topic) {
					newLeavesToBackfill.push(topic)
				}
			}
			if (newLeavesToBackfill.length > 0) {
				try {
					await this.backfillNetworkArticles(newLeavesToBackfill, { lookbackMs: 7 * 24 * 3600000, maxArticles: 10 })
				} catch (err) {
					console.error("[Engine] Network backfill error:", err.message)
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
		const parsed = parseTopicId(`${compositeTopic.owner_id || "global"}/${compositeTopic.id}`)
		const rawDeps = typeof compositeTopic.dependencies_json === "string" ? JSON.parse(compositeTopic.dependencies_json || "{}") : (compositeTopic.dependencies_json || {})
		const constituentThesesMap = new Map()

		for (const depRef of Object.keys(rawDeps)) {
			const depParsed = parseTopicId(depRef)
			const depThesis = this.store.getThesis(depParsed.id, depParsed.owner_id)
			constituentThesesMap.set(`${depParsed.owner_id}/${depParsed.id}`, depThesis)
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
			if (!topic && parsed.owner_id === "global") {
				topic = await resolveTopic(parsed.id, this.store)
			}
			if (topic) leafObjects.push(topic)
		}
		return leafObjects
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

			const newlyIngested = []
			for (const source of this.sources) {
				try {
					const articles = await source.fetchArticles({
						store: this.store,
						leafTopics: activeLeafTopics,
						symbols: activeLeafTopics.map(function(t) { return t.id })
					})
					for (const art of articles) {
						if (!art || (!art.title && !art.url && !art.id)) continue
						const res = this.store.insertArticle(art)
						if (res.inserted) {
							art.id = res.id
							newlyIngested.push(art)
							this.broadcastEvent("article_ingested", { article_id: res.id, title: art.title, source: art.source })
						}
					}
				} catch (err) {
					console.error(`[Engine] Error running feed ${source.name}:`, err.message)
				}
			}

			if (newlyIngested.length > 0) {
				await this.processIngestedArticles(newlyIngested, activeLeafTopics)
			}

			this.cycleCounter++
			const elapsedMs = Date.now() - startMs
			console.log(`[Engine] Poll cycle ${this.cycleCounter} completed in ${elapsedMs}ms (${newlyIngested.length} new article(s) ingested).`)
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
		if (this.scorer && this.scorer.deduplicator && typeof this.scorer.deduplicator.deduplicateArticleBatch === "function") {
			const batchDedup = await this.scorer.deduplicator.deduplicateArticleBatch(articles)
			articlesToRoute = batchDedup.uniqueArticles
			if (batchDedup.duplicates && batchDedup.duplicates.length > 0) {
				console.log(`[Engine] Suppressed ${batchDedup.duplicates.length} raw ingest near-duplicates [0 LLM tokens]`)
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
			for (const topic of activeLeafTopics) {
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

		const topicToArticles = new Map()
		for (const art of articlesToRoute) {
			const artId = art.id
			const matchedTopics = routingResults.get(artId) || []
			for (const tRef of matchedTopics) {
				const qualified = toQualifiedTopicId(tRef)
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
			await this.executeCascadeRollupAndSynthesis(Array.from(modifiedLeaves))
		}
	}

	enqueueTopicScoring(topicQualified, articles, modifiedLeavesSet = null, logPrefix = "Scoring article") {
		const sortedArticles = [...articles].sort(function(a, b) { return (a.published_at || 0) - (b.published_at || 0) })
		if (this.scorer?.deduplicator?.trackInFlightArticle) {
			for (const art of sortedArticles) {
				this.scorer.deduplicator.trackInFlightArticle(topicQualified, art)
			}
		}

		return new Promise(function(resolveTopic) {
			this.scoringQueue.push(async function() {
				const pendingCount = this.scoringQueue.length
				const inMemoryProcessed = []
				for (const article of sortedArticles) {
					console.log(`[Engine] ${logPrefix} "${article.title || article.id}" for topic ${topicQualified}... [Queue: ${pendingCount} pending | Concurrency: ${this.scoringConcurrency}]`)
					try {
						const res = await this.scorer.processArticle(this.store, topicQualified, article, inMemoryProcessed)
						inMemoryProcessed.push(article)
						if (res) {
							if (modifiedLeavesSet) modifiedLeavesSet.add(topicQualified)
							if (res.thesis) {
								console.log(`[Engine] Updated score for ${topicQualified}: Score ${res.thesis.score} (Conf: ${res.thesis.confidence})`)
							}
							if (res.shiftEvent) {
								console.log(`[Engine] SHIFT DETECTED for ${topicQualified}: ${res.shiftEvent.old_score} -> ${res.shiftEvent.new_score} (${res.shiftEvent.significance})`)
								this.broadcastEvent("shift_event", res.shiftEvent)
							}
						}
					} catch (err) {
						const causeMsg = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : ""
						console.error(`[Engine] Error scoring article "${article.title || article.id}" for ${topicQualified}:`, `${err.message}${causeMsg}`)
					} finally {
						if (this.scorer?.deduplicator?.untrackInFlightArticle) {
							this.scorer.deduplicator.untrackInFlightArticle(topicQualified, article)
						}
					}
				}
				const remaining = Math.max(0, this.scoringQueue.length - 1)
				console.log(`[Engine] Finished scoring for topic ${topicQualified}. [Queue: ${remaining} remaining]`)
				resolveTopic()
			}.bind(this))
		}.bind(this))
	}

	async executeCascadeRollupAndSynthesis(modifiedLeafRefs) {
		const self = this
		// Stage 1b: Grounded Leaf Narrative Synthesis for dirty leaves
		for (const leafRef of (modifiedLeafRefs || [])) {
			const leafParsed = parseTopicId(leafRef)
			const leafTopic = this.store.getTopic(leafParsed.id, leafParsed.owner_id)
			const leafThesis = this.store.getThesis(leafParsed.id, leafParsed.owner_id)
			if (leafTopic && leafThesis) {
				const isFirst = leafThesis.score_at_last_synthesis === null || leafThesis.score_at_last_synthesis === undefined
				const drift = Math.abs(leafThesis.score - (leafThesis.score_at_last_synthesis !== null ? leafThesis.score_at_last_synthesis : leafThesis.score))
				const ttlMs = engineConfig.synthesizer?.ttl_ms || engineConfig.synthesis_ttl_ms || 86400000
				const driftThresh = engineConfig.synthesizer?.drift_threshold ?? engineConfig.llm_drift_threshold ?? 0.10
				const isStale = (Date.now() - (leafThesis.updated_at || 0)) > ttlMs
				const needsSynth = isFirst || drift >= driftThresh || isStale
				if (needsSynth && typeof this.synthesizer?.synthesizeLeafTopic === "function") {
					const materialLogs = this.store.getMaterialEvaluationLogsForTopic(leafParsed.id, leafParsed.owner_id, 14 * 86400000, 15)
					const synthRes = await this.synthesizer.synthesizeLeafTopic(leafTopic, leafThesis, materialLogs)
					if (synthRes && !synthRes.failed) {
						leafThesis.thesis_summary = synthRes.thesis_summary
						leafThesis.top_drivers = synthRes.top_drivers
						leafThesis.score_at_last_synthesis = leafThesis.score
						this.store.upsertThesis(leafThesis)
						console.log(`[Engine] Updated thesis narrative for ${leafRef}`)
						this.broadcastEvent("thesis_updated", { topic_id: leafParsed.id, owner_id: leafParsed.owner_id, thesis: leafThesis })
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

		// Stage 2: Bottom-up deterministic math rollup across ranks
		for (const compInfo of ancestorComposites) {
			const parsed = parseTopicId(compInfo.id)
			const compTopic = this.store.getTopic(parsed.id, parsed.owner_id)
			if (!compTopic) continue

			const rawDeps = compTopic.dependencies_json || {}
			const constituentThesesMap = new Map()
			for (const depRef of Object.keys(rawDeps)) {
				const depParsed = parseTopicId(depRef)
				const depThesis = this.store.getThesis(depParsed.id, depParsed.owner_id)
				constituentThesesMap.set(`${depParsed.owner_id}/${depParsed.id}`, depThesis)
			}

			const previousThesis = this.store.getThesis(parsed.id, parsed.owner_id)
			const rollup = calculateTier1Rollup(compTopic, constituentThesesMap)
			const lastShiftScore = (previousThesis && previousThesis.score_at_last_shift !== null && previousThesis.score_at_last_shift !== undefined)
				? previousThesis.score_at_last_shift
				: (previousThesis ? previousThesis.score : 0.0)
			const cumulativeDelta = Math.round((rollup.score - lastShiftScore) * 10000) / 10000

			// Check trigger conditions for Tier 2 wave synthesis
			const isFirstSynthesis = previousThesis === null || previousThesis.score_at_last_synthesis === null || previousThesis.score_at_last_synthesis === undefined
			const drift = Math.abs(rollup.score - ((previousThesis && previousThesis.score_at_last_synthesis !== null) ? previousThesis.score_at_last_synthesis : rollup.score))
			const compTtlMs = engineConfig.synthesizer?.ttl_ms || engineConfig.synthesis_ttl_ms || 86400000
			const compDriftThresh = engineConfig.synthesizer?.drift_threshold ?? engineConfig.llm_drift_threshold ?? 0.10
			const isStale = previousThesis && (Date.now() - (previousThesis.updated_at || 0)) > compTtlMs

			let needsSynthesis = isFirstSynthesis || drift >= compDriftThresh || isStale
			const shouldEmitShift = Math.abs(cumulativeDelta) >= 0.02

			const updatedThesis = {
				topic_id: parsed.id,
				owner_id: parsed.owner_id,
				score: rollup.score,
				confidence: rollup.confidence,
				score_at_last_synthesis: previousThesis ? previousThesis.score_at_last_synthesis : null,
				score_at_last_shift: shouldEmitShift ? rollup.score : lastShiftScore,
				thesis_summary: previousThesis ? previousThesis.thesis_summary : `Composite score: ${rollup.score}`,
				top_drivers: previousThesis ? previousThesis.top_drivers : [],
				factor_attribution: rollup.factor_attribution,
				last_article_id: null,
				updated_at: Date.now()
			}

			this.store.upsertThesis(updatedThesis)

			if (needsSynthesis) {
				dirtyComposites.push({ topic: compTopic, thesis: updatedThesis, rank: compInfo.rank })
			}

			if (shouldEmitShift) {
				const shiftEvent = {
					topic_id: parsed.id,
					owner_id: parsed.owner_id,
					symbol: parsed.id,
					old_score: lastShiftScore,
					new_score: rollup.score,
					score_delta: cumulativeDelta,
					significance: Math.abs(cumulativeDelta) >= 0.3 ? Significance.MAJOR : Significance.ROLLUP,
					summary: updatedThesis.thesis_summary,
					trigger_article_ids: null,
					created_at: Date.now()
				}
				shiftEvent.id = this.store.insertShiftEvent(shiftEvent)
				this.broadcastEvent("shift_event", shiftEvent)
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
						const compQualified = `${compTopic.owner_id || "global"}/${compTopic.id}`
						const pendingCount = waveQueue.length
						console.log(`[Engine] Synthesizing composite ${compQualified} (Rank ${rank})... [Queue: ${pendingCount} pending | Concurrency: ${synthConcurrency}]`)
						const baselineCutoff = Date.now() - 86400000
						const baselineScoresMap = new Map()
						const rawDeps = compTopic.dependencies_json || {}
						for (const depRef of Object.keys(rawDeps)) {
							const depParsed = parseTopicId(depRef)
							const baseScore = this.store.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
							if (baseScore !== null) {
								baselineScoresMap.set(`${depParsed.owner_id}/${depParsed.id}`, baseScore)
							}
						}
						const synthResult = await this.synthesizer.synthesizeComposite(compTopic, compThesis, baselineScoresMap)
						if (synthResult && !synthResult.failed) {
							compThesis.thesis_summary = synthResult.thesis_summary
							compThesis.top_drivers = synthResult.top_drivers
							compThesis.score_at_last_synthesis = compThesis.score
							compThesis.updated_at = Date.now()
							this.store.upsertThesis(compThesis)
						}
						const remaining = Math.max(0, waveQueue.length - 1)
						console.log(`[Engine] Finished synthesis for composite ${compQualified} (Rank ${rank}). [Queue: ${remaining} remaining]`)
					}.bind(this))
				}
				await waveQueue.start()
			}
		}
	}

	async backfillNetworkArticles(newLeaves, options = {}) {
		if (!newLeaves || newLeaves.length === 0) return
		const startMs = Date.now()
		const lookbackMs = options.lookbackMs || (7 * 24 * 3600000)
		const maxArticles = options.maxArticles || 10
		const topicRefs = newLeaves.map(function(t) { return `${t.owner_id || "global"}/${t.id}` }).join(", ")
		console.log(`[Engine] Starting 7-day historical backfill from feeds for [${topicRefs}] (max ${maxArticles} articles)...`)

		const newlyIngested = []
		for (const source of this.sources) {
			try {
				const articles = await source.fetchArticles({
					store: this.store,
					leafTopics: newLeaves,
					symbols: newLeaves.map(function(t) { return t.id }),
					lookbackMs: lookbackMs,
					maxTickers: newLeaves.length
				})
				let srcCount = 0
				for (const art of articles) {
					if (!art || (!art.title && !art.url && !art.id)) continue
					const res = this.store.insertArticle(art)
					if (res.inserted) {
						art.id = res.id
						newlyIngested.push(art)
						srcCount++
						this.broadcastEvent("article_ingested", { article_id: res.id, title: art.title, source: art.source })
					}
				}
				if (srcCount > 0) {
					console.log(`[Engine] [${source.name}] Ingested ${srcCount} historical article(s) for [${topicRefs}]`)
				}
			} catch (err) {
				console.error(`[Engine] Error running network backfill for ${source.name}:`, err.message)
			}
		}

		if (newlyIngested.length > 0) {
			newlyIngested.sort(function(a, b) {
				return ((b && b.published_at) || 0) - ((a && a.published_at) || 0)
			})
			const articlesToProcess = newlyIngested.slice(0, maxArticles)
			console.log(`[Engine] Scoring latest ${articlesToProcess.length} historical article(s) for [${topicRefs}]...`)
			await this.processIngestedArticles(articlesToProcess, newLeaves)
			const elapsedMs = Date.now() - startMs
			console.log(`[Engine] 7-day historical backfill completed for [${topicRefs}] in ${elapsedMs}ms (${newlyIngested.length} fetched, ${articlesToProcess.length} scored).`)
		} else {
			const elapsedMs = Date.now() - startMs
			console.log(`[Engine] 7-day historical backfill completed for [${topicRefs}] in ${elapsedMs}ms: 0 new articles found in past 7 days.`)
		}
	}

	async backfillUnevaluatedArticles(targetTopics = [], options = {}) {
		const rawTopics = targetTopics.length > 0 ? targetTopics : await this.getActiveLeafTopics()
		if (rawTopics.length === 0) return
		const maxArticles = options.maxArticles || 10
		const lookbackCutoff = Date.now() - (options.lookbackMs || (7 * 24 * 3600000))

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

		const leafTopics = topicsToCheck.filter(function(t) { return t.type !== TopicType.COMPOSITE })
		if (leafTopics.length === 0) return

		const providerName = this.router?.provider?.name || "Router"

		// 1. Collect all unique unrouted candidate articles across leaf topics and route them in batch
		if (this.router && typeof this.router.routeArticles === "function") {
			const topicUnroutedMap = new Map()
			const allUnroutedArticlesMap = new Map()

			for (const topic of leafTopics) {
				const unroutedArticles = this.store.getUnroutedArticlesForTopic(topic, maxArticles, lookbackCutoff)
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

		for (const topic of leafTopics) {
			const qualified = `${topic.owner_id || "global"}/${topic.id}`
			const verifiedArticles = this.store.getMatchedUnscoredArticlesForTopic(topic, maxArticles, lookbackCutoff)
			if (verifiedArticles.length === 0) continue

			console.log(`[Engine] Backfilling ${verifiedArticles.length} candidate article(s) for topic ${qualified}...`)
			await this.enqueueTopicScoring(qualified, verifiedArticles, modifiedLeaves, "Scoring backfill article")
		}

		if (modifiedLeaves.size > 0) {
			await this.executeCascadeRollupAndSynthesis(Array.from(modifiedLeaves))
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

export { SentinelEngine as Engine }
