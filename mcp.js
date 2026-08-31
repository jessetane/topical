import { parseTopicId, formatTopicDisplay } from "./topic.js"
import { calculateNetImpact } from "./composite.js"
import { TopicType } from "./types.js"
import { Store } from "./store.js"
import { SentinelBridge } from "./bridge.js"

function parseWindowMs(windowStr = "24h") {
	if (!windowStr) return 86400000
	const str = String(windowStr).trim().toLowerCase()
	if (str.endsWith("h")) {
		const hours = parseFloat(str.slice(0, -1)) || 24
		return hours * 3600000
	}
	if (str.endsWith("d")) {
		const days = parseFloat(str.slice(0, -1)) || 1
		return days * 86400000
	}
	if (str.endsWith("m")) {
		const mins = parseFloat(str.slice(0, -1)) || 60
		return mins * 60000
	}
	const num = parseFloat(str)
	return !isNaN(num) ? num : 86400000
}

export const namespace = "sentinel"
export const description = "Sentinel Autonomous Topic & Composite Financial Intelligence Engine"

export const tools = [
	{
		name: "sentinel_list_topics",
		description: "List all tracked topics, their current thesis score (-1.0 to +1.0), confidence level, and summary.",
		parameters: {
			type: "object",
			properties: {
				owner_id: {
					type: "string",
					description: "Filter by topic owner ID (e.g. 'global')"
				}
			}
		},
		handler: async function({ owner_id }, context) {
			const store = new Store(context.dbPath || "var/sentinel/sentinel.db")
			const bridge = new SentinelBridge({ dbPath: context.dbPath || "var/sentinel/sentinel.db" })
			try {
				const filter = owner_id ? { owner_id } : {}
				const topics = store.listTopics(filter)
				const theses = bridge.getAllTheses()
				const thesisMap = new Map()
				for (const t of theses) {
					thesisMap.set(`${t.owner_id}/${t.topic_id}`, t)
				}
				const payload = topics.map(function(topic) {
					const thesis = thesisMap.get(`${topic.owner_id}/${topic.id}`)
					return {
						id: topic.id,
						owner_id: topic.owner_id,
						qualified_id: `${topic.owner_id}/${topic.id}`,
						name: topic.name || topic.id,
						type: topic.type,
						is_public: topic.is_public === 1,
						score: thesis ? thesis.score : 0.0,
						confidence: thesis ? thesis.confidence : 0.0,
						thesis_summary: thesis ? thesis.thesis_summary : null,
						updated_at: thesis ? thesis.updated_at : topic.updated_at
					}
				})
				return { count: payload.length, topics: payload }
			} finally {
				store.close()
				bridge.close()
			}
		}
	},
	{
		name: "sentinel_get_topic",
		description: "Retrieve narrative thesis, catalysts, and overview for a topic. Set detail=true for exhaustive constituent factor attribution table.",
		parameters: {
			type: "object",
			properties: {
				id: {
					type: "string",
					description: "Topic identifier or symbol (e.g. 'SPX', 'NVDA', 'FED_RATES')"
				},
				window: {
					type: "string",
					description: "Lookback window for mover attribution (e.g. '24h', '12h', '48h', default: '24h')"
				},
				detail: {
					type: "boolean",
					description: "If true, returns full exhaustive constituent factor attribution table and raw topic definitions. Default false gives a concise overview with top movers."
				}
			},
			required: ["id"]
		},
		handler: async function({ id, window = "24h", detail = false }, context) {
			const store = new Store(context.dbPath || "var/sentinel/sentinel.db")
			const bridge = new SentinelBridge({ dbPath: context.dbPath || "var/sentinel/sentinel.db" })
			try {
				const parsed = parseTopicId(id)
				const qualified = `${parsed.owner_id}/${parsed.id}`
				const topic = store.getTopic(parsed.id, parsed.owner_id)
				const thesis = bridge.getLatestThesis(qualified)
				if (!topic && !thesis) {
					return { error: `Topic "${id}" not found` }
				}
				let factorAttribution = null
				let movers = null
				if (thesis && thesis.factor_attribution) {
					factorAttribution = thesis.factor_attribution
					if (topic && topic.type === TopicType.COMPOSITE) {
						const windowMs = parseWindowMs(window)
						const baselineCutoff = Date.now() - windowMs
						const baselineScoresMap = new Map()
						const rawDeps = topic.dependencies_json || {}
						for (const depRef of Object.keys(rawDeps)) {
							const depParsed = parseTopicId(depRef)
							const base = store.getBaselineScore(depParsed.id, depParsed.owner_id, baselineCutoff)
							if (base !== null) {
								baselineScoresMap.set(`${depParsed.owner_id}/${depParsed.id}`, base)
							}
						}
						movers = calculateNetImpact(thesis.factor_attribution, baselineScoresMap)
					}
				}
				const isDetailed = detail === true || detail === "true" || detail === 1
				if (!isDetailed) {
					return {
						id: topic ? topic.id : parsed.id,
						owner_id: topic ? topic.owner_id : parsed.owner_id,
						qualified_id: qualified,
						name: topic ? (topic.name || topic.id) : parsed.id,
						type: topic ? topic.type : "UNKNOWN",
						score: thesis ? thesis.score : 0.0,
						confidence: thesis ? thesis.confidence : 0.0,
						thesis_summary: thesis ? thesis.thesis_summary : null,
						top_drivers: thesis ? (thesis.top_drivers || []) : [],
						updated_at: thesis ? thesis.updated_at : (topic ? topic.updated_at : null),
						window: window,
						constituents: movers ? movers.map(function(m) {
							return {
								id: formatTopicDisplay(m.constituent),
								score: m.current_score,
								weight: m.norm_weight,
								delta: m.delta_score,
								impact: m.net_impact,
								tag: m.tag
							}
						}) : undefined
					}
				}
				return {
					topic: topic,
					thesis: thesis ? {
						score: thesis.score,
						confidence: thesis.confidence,
						thesis_summary: thesis.thesis_summary,
						top_drivers: thesis.top_drivers || [],
						last_article_id: thesis.last_article_id,
						last_article_title: thesis.last_article_title,
						last_article_url: thesis.last_article_url,
						updated_at: thesis.updated_at
					} : null,
					factor_attribution: factorAttribution,
					window: window,
					movers: movers
				}
			} finally {
				store.close()
				bridge.close()
			}
		}
	},
	{
		name: "sentinel_get_shifts",
		description: "Retrieve chronological record of significant score and narrative shifts.",
		parameters: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Filter shifts by topic ID or symbol (e.g. 'SPX')"
				},
				limit: {
					type: "integer",
					description: "Maximum number of shift events to return (default: 20, max: 100)"
				}
			}
		},
		handler: async function({ topic, limit = 20 }, context) {
			const bridge = new SentinelBridge({ dbPath: context.dbPath || "var/sentinel/sentinel.db" })
			try {
				const shifts = bridge.getShiftHistory(topic || null, Math.min(limit, 100))
				return { count: shifts.length, shifts: shifts }
			} finally {
				bridge.close()
			}
		}
	},
	{
		name: "sentinel_get_articles",
		description: "List ingested news, SEC filings, and social items with evaluated impact on topics.",
		parameters: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Filter articles evaluated against a specific topic"
				},
				limit: {
					type: "integer",
					description: "Maximum number of articles to return (default: 20, max: 100)"
				}
			}
		},
		handler: async function({ topic, limit = 20 }, context) {
			const bridge = new SentinelBridge({ dbPath: context.dbPath || "var/sentinel/sentinel.db" })
			try {
				const articles = bridge.getArticles(topic || null, Math.min(limit, 100))
				return { count: articles.length, articles: articles }
			} finally {
				bridge.close()
			}
		}
	},
	{
		name: "sentinel_reset_topic",
		description: "Reset evaluations, score shifts, narrative thesis, and routing logs for a topic while retaining raw ingested articles so the topic can be rebuilt on next backfill or harvest.",
		parameters: {
			type: "object",
			properties: {
				topic: {
					type: "string",
					description: "Topic identifier or symbol (e.g. 'HTGC', 'NVDA', 'global/HTGC')"
				}
			},
			required: ["topic"]
		},
		handler: async function({ topic }, context) {
			const store = new Store(context.dbPath || "var/sentinel/sentinel.db")
			const bridge = new SentinelBridge({ dbPath: context.dbPath || "var/sentinel/sentinel.db", socketPath: context.socketPath || "var/sentinel/sentinel.sock" })
			try {
				const parsed = parseTopicId(topic)
				let result
				try {
					result = await bridge.resetTopic(`${parsed.owner_id}/${parsed.id}`)
				} catch (rpcErr) {
					const resetData = store.resetTopicEvaluations(parsed.id, parsed.owner_id)
					result = { success: true, topic: `${parsed.owner_id}/${parsed.id}`, direct_db: true, ...resetData }
				}
				return result
			} finally {
				store.close()
				bridge.close()
			}
		}
	}
]

export const routes = [
	{
		method: "GET",
		path: "/topics",
		summary: "List all tracked topics",
		handler: async function(req, res, { searchParams, context }) {
			const tool = tools.find(function(t) { return t.name === "sentinel_list_topics" })
			const result = await tool.handler({ owner_id: searchParams.get("owner_id") }, context)
			return { status: 200, data: result }
		}
	},
	{
		method: "GET",
		path: "/topic/:id",
		summary: "Get topic thesis, catalysts, and factor attribution",
		handler: async function(req, res, { params, searchParams, context }) {
			const tool = tools.find(function(t) { return t.name === "sentinel_get_topic" })
			const detail = searchParams.get("detail") === "true" || searchParams.get("verbose") === "true"
			const result = await tool.handler({ id: params.id, window: searchParams.get("window") || "24h", detail }, context)
			if (result.error) return { status: 404, data: result }
			return { status: 200, data: result }
		}
	},
	{
		method: "GET",
		path: "/shifts",
		summary: "List recent score shift events",
		handler: async function(req, res, { searchParams, context }) {
			const tool = tools.find(function(t) { return t.name === "sentinel_get_shifts" })
			const limit = parseInt(searchParams.get("limit") || "20", 10)
			const result = await tool.handler({ topic: searchParams.get("topic"), limit }, context)
			return { status: 200, data: result }
		}
	},
	{
		method: "GET",
		path: "/articles",
		summary: "List ingested articles and evaluations",
		handler: async function(req, res, { searchParams, context }) {
			const tool = tools.find(function(t) { return t.name === "sentinel_get_articles" })
			const limit = parseInt(searchParams.get("limit") || "20", 10)
			const result = await tool.handler({ topic: searchParams.get("topic"), limit }, context)
			return { status: 200, data: result }
		}
	}
]
