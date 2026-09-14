import RpcEngine from "rpc-engine"
import { parseTopicId, toQualifiedTopicId, formatTopic, validateTopicDefinition, DEFAULT_OWNER, listTemplates, getTemplate } from "./topic.js"
import { getBody, normalizeEmail, sendMail } from "./util.js"
import { resolveTopicRef as resolveTopicRefUtil, validateAndQualifyWatchlistTopics as validateAndQualifyWatchlistTopicsUtil } from "./resolver.js"

export function createMcpHandler (options = {}) {
	const db = options.db
	const engine = options.engine || null
	const appName = options.appName || process.env.APP_NAME || ""
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	function getAdminKey () {
		return options.adminKey || process.env.ADMIN_API_KEY || (appSlugUpper ? process.env[`${appSlugUpper}_API_KEY`] : null)
	}

	function resolveAuth (token) {
		if (!token) return null
		const trimmed = token.trim()
		const adminKey = getAdminKey()
		if (adminKey && trimmed === adminKey) {
			const adminEmail = `admin@${appSlugLower || "app"}.local`
			let adminUser = db?.users?.get("admin") || db?.users?.getByEmail(adminEmail)
			if (!adminUser && db?.users?.create) {
				try {
					adminUser = db.users.create({ id: "admin", email: adminEmail, capabilities: ["admin"] })
				} catch (e) {
					adminUser = db.users.getByEmail(adminEmail)
				}
			}
			return { id: adminUser ? adminUser.id : "admin", email: adminEmail, capabilities: ["admin"] }
		}
		const session = db.sessions.getByToken(trimmed)
		if (session && session.verified) {
			const capabilities = Array.isArray(session.capabilities) ? session.capabilities : []
			return {
				id: session.userId,
				email: session.email,
				sessionToken: session.token,
				capabilities: capabilities
			}
		}
		return null
	}

	function hasCapability (user, cap) {
		if (!user || !Array.isArray(user.capabilities)) return false
		return user.capabilities.includes("admin") || user.capabilities.includes(cap)
	}

	function isPaid (user) {
		if (!user) return false
		return hasCapability(user, "paid")
	}

	function resolveTopicRef (topicRef, user) {
		return resolveTopicRefUtil(topicRef, user, db)
	}

	function validateAndQualifyWatchlistTopics (topics, user) {
		return validateAndQualifyWatchlistTopicsUtil(topics, user, db)
	}

	const tools = [
		{
			name: "request_signin",
			description: "Send a magic sign-in verification link to the user's email address.",
			inputSchema: {
				type: "object",
				properties: {
					email: {
						type: "string",
						description: "The user's email address."
					}
				},
				required: ["email"]
			},
			outputSchema: {
				type: "object",
				properties: {
					status: { type: "string" },
					sessionId: { type: "string" },
					message: { type: "string" }
				},
				required: ["status", "sessionId"]
			}
		},
		{
			name: "poll_signin",
			description: "Poll or check the status of a pending magic link sign-in request.",
			inputSchema: {
				type: "object",
				properties: {
					sessionId: {
						type: "string",
						description: "The sign-in sessionId returned by request_signin."
					}
				},
				required: ["sessionId"]
			},
			outputSchema: {
				type: "object",
				properties: {
					status: { type: "string" },
					token: { type: "string" },
					email: { type: "string" },
					sessionId: { type: "string" },
					message: { type: "string" }
				},
				required: ["status"]
			}
		},
		{
			name: "auth_status",
			description: "Check the authentication status and active user info for the current session.",
			inputSchema: {
				type: "object",
				properties: {}
			},
			outputSchema: {
				type: "object",
				properties: {
					authenticated: { type: "boolean" },
					user: {
						type: "object",
						properties: {
							id: { type: "string" },
							email: { type: "string" },
							capabilities: { type: "array", items: { type: "string" } }
						}
					},
					mode: { type: "string" },
					message: { type: "string" }
				},
				required: ["authenticated"]
			}
		},
		{
			name: "list_topics",
			description: "List all tracked topics, current sentiment scores (-1.0 to +1.0), and confidence metrics.",
			inputSchema: {
				type: "object",
				properties: {}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						owner_id: { type: "string" },
						name: { type: "string" },
						description: { type: "string" },
						is_template: { type: "boolean" },
						extends: { type: ["string", "null"] },
						is_public: { type: "boolean" },
						keywords: { type: "array", items: { type: "string" } },
						tickers: { type: "array", items: { type: "string" } },
						sources: { type: ["array", "null"], items: { type: "string" } },
						routing: { type: ["object", "null"] },
						processing: { type: ["object", "null"] },
						analysis: { type: ["object", "null"] },
						synthesis: { type: ["object", "null"] },
						dependencies: { type: "object" },
						config: { type: "object" },
						score: { type: "number" },
						confidence: { type: "number" },
						updated_at: { type: "number" }
					},
					required: ["id"]
				}
			}
		},
		{
			name: "list_templates",
			description: "List supported topic templates and blueprints (e.g. EQUITY, MACRO). Pass an optional 'template' name to inspect a specific archetype.",
			inputSchema: {
				type: "object",
				properties: {
					template: {
						type: "string",
						description: "Optional specific topic template to inspect."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						name: { type: "string" },
						description: { type: "string" },
						is_template: { type: "boolean" },
						sources: { type: "array", items: { type: "string" } },
						routing: { type: "object" },
						processing: { type: "object" },
						analysis: { type: "object" },
						synthesis: { type: "object" }
					},
					required: ["id"]
				}
			}
		},
		{
			name: "list_topic_types",
			description: "List supported topic templates and blueprints (alias for list_templates).",
			inputSchema: {
				type: "object",
				properties: {
					type: {
						type: "string",
						description: "Optional specific topic type / template archetype to inspect."
					},
					template: {
						type: "string",
						description: "Optional specific template to inspect."
					},
					eval_mode: {
						type: "string",
						description: "Optional evaluation mode."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						name: { type: "string" },
						description: { type: "string" },
						is_template: { type: "boolean" },
						sources: { type: "array", items: { type: "string" } },
						routing: { type: "object" },
						processing: { type: "object" },
						analysis: { type: "object" },
						synthesis: { type: "object" }
					},
					required: ["id"]
				}
			}
		},
		{
			name: "create_topic",
			description: "Create a custom topic. Fields: 'id', 'name', 'description', 'extends' (blueprint template), optional 'sources' (RSS URLs), and 4-stage pipeline configs ('routing', 'processing', 'analysis', 'synthesis').",
			inputSchema: {
				type: "object",
				properties: {
					id: {
						type: "string",
						description: "Unique topic identifier / symbol (e.g. 'NYC_CONSTRUCTION', 'TECH_BASKET')."
					},
					name: {
						type: "string",
						description: "Human-readable display name shown in LLM prompts and UI."
					},
					description: {
						type: "string",
						description: "Summary of what this topic tracks."
					},
					extends: {
						type: "string",
						description: "Base template archetype to inherit from (e.g. 'EQUITY', 'MACRO', 'CUSTOM')."
					},
					is_template: {
						type: "boolean",
						description: "Whether this topic acts as a blueprint template (default: false)."
					},
					sources: {
						type: "array",
						items: { type: "string" },
						description: "Array of specific sources (URLs like 'https://...' or registered source IDs like 'finnhub', 'sec', 'stocktwits')."
					},
					routing: {
						type: "object",
						description: "Stage 1 routing configuration and rules."
					},
					processing: {
						type: "object",
						description: "Stage 2 processing configuration, entity extraction schema, and rules."
					},
					analysis: {
						type: "object",
						description: "Stage 3 analysis configuration, factor rubrics, and rules."
					},
					synthesis: {
						type: "object",
						description: "Stage 4 synthesis configuration and thesis rules."
					},
					dependencies: {
						type: "object",
						description: "Constituent topic weights if topic is composite (e.g. {'NVDA': 0.6, 'AAPL': 0.4})."
					},
					is_public: {
						type: "boolean",
						description: "Whether topic is visible to other users (default: false)."
					},
					keywords: {
						type: "array",
						items: { type: "string" },
						description: "Optional keywords array for vector embeddings or RSS query templates."
					},
					tickers: {
						type: "array",
						items: { type: "string" },
						description: "Optional ticker symbols array if topic tracks equities."
					},
					config: {
						type: "object",
						description: "Optional advanced tuning settings."
					}
				},
				required: ["id"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					owner_id: { type: "string" },
					name: { type: "string" },
					description: { type: "string" },
					is_template: { type: "boolean" },
					extends: { type: ["string", "null"] },
					is_public: { type: "boolean" },
					keywords: { type: "array", items: { type: "string" } },
					tickers: { type: "array", items: { type: "string" } },
					sources: { type: ["array", "null"], items: { type: "string" } },
					routing: { type: ["object", "null"] },
					processing: { type: ["object", "null"] },
					analysis: { type: ["object", "null"] },
					synthesis: { type: ["object", "null"] },
					dependencies: { type: "object" },
					config: { type: "object" },
					score: { type: "number" },
					confidence: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id"]
			}
		},
		{
			name: "update_topic",
			description: "Update an existing custom topic's configuration, pipeline stages, or templates.",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Topic identifier or qualified symbol (e.g. 'NYC_CONSTRUCTION' or 'alice/NYC_CONSTRUCTION')."
					},
					name: {
						type: "string",
						description: "Optional updated human-readable display name."
					},
					description: {
						type: "string",
						description: "Optional updated summary."
					},
					extends: {
						type: "string",
						description: "Optional updated blueprint archetype."
					},
					sources: {
						type: "array",
						items: { type: "string" },
						description: "Optional updated array of sources with explicit type prefix (e.g. 'rss:https://...', 'finnhub', 'sec', 'stocktwits')."
					},
					routing: {
						type: "object",
						description: "Optional updated Stage 1 routing config."
					},
					processing: {
						type: "object",
						description: "Optional updated Stage 2 processing config."
					},
					analysis: {
						type: "object",
						description: "Optional updated Stage 3 analysis config."
					},
					synthesis: {
						type: "object",
						description: "Optional updated Stage 4 synthesis config."
					},
					dependencies: {
						type: "object",
						description: "Optional updated constituent dependencies if composite."
					},
					is_public: {
						type: "boolean",
						description: "Optional updated visibility setting."
					},
					keywords: {
						type: "array",
						items: { type: "string" },
						description: "Optional updated keywords."
					},
					tickers: {
						type: "array",
						items: { type: "string" },
						description: "Optional updated ticker symbols."
					},
					config: {
						type: "object",
						description: "Optional updated extra config settings."
					}
				},
				required: ["topic"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					owner_id: { type: "string" },
					name: { type: "string" },
					description: { type: "string" },
					is_template: { type: "boolean" },
					extends: { type: ["string", "null"] },
					is_public: { type: "boolean" },
					keywords: { type: "array", items: { type: "string" } },
					tickers: { type: "array", items: { type: "string" } },
					sources: { type: ["array", "null"], items: { type: "string" } },
					routing: { type: ["object", "null"] },
					processing: { type: ["object", "null"] },
					analysis: { type: ["object", "null"] },
					synthesis: { type: ["object", "null"] },
					dependencies: { type: "object" },
					config: { type: "object" },
					score: { type: "number" },
					confidence: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id"]
			}
		},
		{
			name: "delete_topic",
			description: "Delete a custom topic and its associated narrative thesis.",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Topic symbol or ID (e.g. 'NYC_CONSTRUCTION' or 'alice/NYC_CONSTRUCTION')."
					},
					force: {
						type: "boolean",
						description: "Force delete even if referenced in an active watchlist (default: false)."
					}
				},
				required: ["topic"]
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					deleted: { type: "string" }
				},
				required: ["ok", "deleted"]
			}
		},
		{
			name: "backfill_topic",
			description: "Explicitly backfill historical articles and evaluate thesis for a topic (topic owner or admin only).",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Topic symbol or ID (e.g. 'ACI' or 'alex/leads') to backfill."
					},
					duration: {
						type: "string",
						description: "Lookback duration (e.g. '24h', '3d', '5d'). Defaults to '3d', max '5d'."
					},
					fetch_feeds: {
						type: "boolean",
						description: "Whether to fetch historical articles from external RSS/SEC/Finnhub feeds (default: true)."
					},
					max_articles: {
						type: "integer",
						description: "Maximum recent articles to evaluate in chronological order (default: 100, max: 100)."
					}
				},
				required: ["topic"]
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					topic: { type: "string" },
					window: { type: "string" },
					total_fetched: { type: "integer" },
					total_inserted: { type: "integer" },
					total_routed: { type: "integer" },
					total_scored: { type: "integer" },
					thesis: { type: ["object", "null"] }
				},
				required: ["ok", "topic"]
			}
		},
		{
			name: "get_topic_thesis",
			description: "Get detailed narrative thesis, top catalysts, confidence score, and factor attribution for a topic (e.g. SPX, NVDA, AAPL).",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Topic symbol or ID (e.g. 'SPX', 'NVDA', 'AAPL')."
					}
				},
				required: ["topic"]
			},
			outputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "object",
						properties: {
							id: { type: "string" },
							owner_id: { type: "string" },
							name: { type: "string" }
						}
					},
					thesis: {
						type: "object",
						properties: {
							score: { type: "number" },
							confidence: { type: "number" },
							thesis_summary: { type: "string" },
							top_drivers: { type: "array", items: { type: "string" } },
							factor_attribution: { type: "object" }
						}
					}
				}
			}
		},
		{
			name: "get_topic_entities",
			description: "Get structured entities extracted during Stage 2 processing for a topic.",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Topic symbol or ID."
					},
					limit: {
						type: "number",
						description: "Maximum number of entity records to return (default: 20)."
					}
				},
				required: ["topic"]
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						topic_id: { type: "string" },
						owner_id: { type: "string" },
						entities: { type: "array" },
						article_title: { type: "string" },
						article_source: { type: "string" },
						created_at: { type: "number" }
					}
				}
			}
		},
		{
			name: "get_logs",
			description: "Query execution logs across topic lifecycle stages: routing, processing, analysis, and synthesis.",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Optional topic symbol or ID (e.g. 'NVDA', 'alex/real_estate')."
					},
					stage: {
						type: "string",
						enum: ["all", "routing", "processing", "analysis", "synthesis"],
						description: "Filter by execution stage. Options: 'all', 'routing', 'processing', 'analysis', 'synthesis' (default: 'all')."
					},
					article_id: {
						type: "string",
						description: "Optional article ID to trace execution across stages for a single article."
					},
					min_delta: {
						type: "number",
						description: "Optional minimum score delta threshold (filters analysis/synthesis logs where |score_delta| >= min_delta)."
					},
					significance: {
						type: "string",
						description: "Optional significance level to filter by (e.g. 'LOW', 'MODERATE', 'HIGH', 'CRITICAL')."
					},
					matched: {
						type: "boolean",
						description: "Optional match status filter (applicable to routing stage)."
					},
					limit: {
						type: "number",
						description: "Maximum number of logs to return (default: 50)."
					},
					offset: {
						type: "number",
						description: "Pagination offset (default: 0)."
					},
					since: {
						type: "number",
						description: "Unix timestamp in ms lower bound."
					},
					until: {
						type: "number",
						description: "Unix timestamp in ms upper bound."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "number" },
						stage: { type: "string" },
						topic_id: { type: "string" },
						owner_id: { type: "string" },
						article_id: { type: ["string", "null"] },
						article_title: { type: ["string", "null"] },
						article_source: { type: ["string", "null"] },
						matched: { type: "boolean" },
						old_score: { type: "number" },
						new_score: { type: "number" },
						score_delta: { type: "number" },
						significance: { type: "string" },
						reason: { type: "string" },
						entities: { type: "array" },
						meta: { type: "object" },
						created_at: { type: "number" }
					}
				}
			}
		},
		{
			name: "get_articles",
			description: "Get ingested news articles with optional topic routing filter and pagination.",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Optional topic symbol or ID to filter by."
					},
					limit: {
						type: "number",
						description: "Maximum number of articles to return (default: 20)."
					},
					offset: {
						type: "number",
						description: "Pagination offset (default: 0)."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						title: { type: "string" },
						content: { type: "string" },
						url: { type: "string" },
						source: { type: "string" },
						sources: { type: "array", items: { type: "string" } },
						published_at: { type: "number" },
						ingested_at: { type: "number" }
					}
				}
			}
		},
		{
			name: "ingest_article",
			description: "Ingest a news article or data item into the pipeline.",
			inputSchema: {
				type: "object",
				properties: {
					title: {
						type: "string",
						description: "Article title."
					},
					content: {
						type: "string",
						description: "Article body content / text."
					},
					url: {
						type: "string",
						description: "Original article URL."
					},
					source: {
						type: "string",
						description: "Source identifier or name."
					},
					published_at: {
						type: "number",
						description: "Unix epoch timestamp in milliseconds."
					}
				},
				required: ["title"]
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					id: { type: "string" },
					routed_count: { type: "number" }
				},
				required: ["ok"]
			}
		},
		{
			name: "list_sources",
			description: "List configured news/data ingestion sources.",
			inputSchema: {
				type: "object",
				properties: {
					mode: {
						type: "string",
						description: "Optional source mode filter (e.g. 'pull', 'push')."
					},
					is_public: {
						type: "boolean",
						description: "Optional filter for public sources."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						owner_id: { type: "string" },
						name: { type: "string" },
						description: { type: "string" },
						mode: { type: "string" },
						url: { type: "string" },
						parameters: { type: "object" },
						is_public: { type: "boolean" },
						created_at: { type: "number" },
						updated_at: { type: "number" }
					},
					required: ["id", "name", "mode"]
				}
			}
		},
		{
			name: "create_source",
			description: "Create an ingestion source configuration.",
			inputSchema: {
				type: "object",
				properties: {
					id: {
						type: "string",
						description: "Unique source identifier (e.g. 'bloomberg_rss')."
					},
					name: {
						type: "string",
						description: "Display name for the source."
					},
					description: {
						type: "string",
						description: "Optional description of the source."
					},
					mode: {
						type: "string",
						description: "Source mode: 'pull' (polled/RSS) or 'push' (webhook/realtime). Default: 'pull'."
					},
					url: {
						type: "string",
						description: "Source URL (e.g. RSS feed endpoint)."
					},
					parameters: {
						type: "object",
						description: "Optional extra parameters."
					},
					is_public: {
						type: "boolean",
						description: "Whether the source is public (default: false)."
					}
				},
				required: ["id", "name"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					owner_id: { type: "string" },
					name: { type: "string" },
					description: { type: "string" },
					mode: { type: "string" },
					url: { type: "string" },
					parameters: { type: "object" },
					is_public: { type: "boolean" },
					created_at: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id", "name", "mode"]
			}
		},
		{
			name: "update_source",
			description: "Update an existing ingestion source configuration.",
			inputSchema: {
				type: "object",
				properties: {
					id: {
						type: "string",
						description: "The source ID to update."
					},
					name: {
						type: "string",
						description: "Optional updated display name."
					},
					description: {
						type: "string",
						description: "Optional updated description."
					},
					mode: {
						type: "string",
						description: "Optional updated source mode ('pull' or 'push')."
					},
					url: {
						type: ["string", "null"],
						description: "Optional updated source URL."
					},
					parameters: {
						type: "object",
						description: "Optional updated parameters."
					},
					is_public: {
						type: "boolean",
						description: "Optional updated visibility setting."
					}
				},
				required: ["id"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					owner_id: { type: "string" },
					name: { type: "string" },
					description: { type: "string" },
					mode: { type: "string" },
					url: { type: ["string", "null"] },
					parameters: { type: ["object", "null"] },
					is_public: { type: "boolean" },
					created_at: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id", "name", "mode"]
			}
		},
		{
			name: "delete_source",
			description: "Delete an ingestion source configuration by ID.",
			inputSchema: {
				type: "object",
				properties: {
					id: {
						type: "string",
						description: "The source ID to delete."
					}
				},
				required: ["id"]
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					deleted: { type: "string" }
				},
				required: ["ok", "deleted"]
			}
		},
		{
			name: "list_watchlists",
			description: "List watchlists configured for the authenticated user.",
			inputSchema: {
				type: "object",
				properties: {}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						user_id: { type: "string" },
						name: { type: "string" },
						is_active: { type: "boolean" },
						topics: { type: "array" },
						triggers: { type: "object" },
						destinations: { type: "object" },
						delivery: { type: "object" },
						created_at: { type: "number" },
						updated_at: { type: "number" }
					},
					required: ["id", "name"]
				}
			}
		},
		{
			name: "create_watchlist",
			description: "Create a new alert watchlist for monitored topics.",
			inputSchema: {
				type: "object",
				properties: {
					name: {
						type: "string",
						description: "Name of the watchlist."
					},
					topics: {
						type: "array",
						description: "Array of topic symbols (e.g. ['AAPL', 'alex/NYC_RE_PROJECTS']) or topic objects with custom triggers."
					},
					triggers: {
						type: "object",
						description: "Alert triggers: { min_delta, min_confidence, events }."
					},
					destinations: {
						type: "object",
						description: "Alert destinations: { emails: [...], webhooks: [...] }."
					},
					delivery: {
						type: "object",
						description: "Alert delivery settings: { cadence: 'realtime', debounce_ms: 15000 }."
					},
					emails: {
						type: "array",
						items: { type: "string" },
						description: "Email addresses to notify on alerts."
					},
					channels: {
						type: "array",
						items: { type: "string" },
						description: "Alert notification channels (e.g. ['email', 'websocket'])."
					},
					webhook_url: {
						type: "string",
						description: "Optional webhook URL for alert delivery."
					},
					min_delta: {
						type: "number",
						description: "Optional minimum score shift required to trigger an alert."
					},
					min_confidence: {
						type: "number",
						description: "Optional minimum confidence threshold (0.0 to 1.0) required to trigger an alert."
					},
					debounce_ms: {
						type: "integer",
						description: "Optional debounce duration in milliseconds."
					}
				},
				required: ["name"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					user_id: { type: "string" },
					name: { type: "string" },
					is_active: { type: "boolean" },
					topics: { type: "array" },
					triggers: { type: "object" },
					destinations: { type: "object" },
					delivery: { type: "object" },
					created_at: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id", "name"]
			}
		},
		{
			name: "update_watchlist",
			description: "Update an existing alert watchlist.",
			inputSchema: {
				type: "object",
				properties: {
					id: {
						type: "string",
						description: "The watchlist ID to update."
					},
					name: {
						type: "string",
						description: "Optional updated name of the watchlist."
					},
					topics: {
						type: "array",
						description: "Optional updated array of topic symbols or objects."
					},
					triggers: {
						type: "object",
						description: "Optional updated triggers: { min_delta, min_confidence, events }."
					},
					destinations: {
						type: "object",
						description: "Optional updated destinations: { emails, webhooks }."
					},
					delivery: {
						type: "object",
						description: "Optional updated delivery: { cadence, debounce_ms }."
					},
					emails: {
						type: "array",
						items: { type: "string" },
						description: "Optional updated array of email addresses to notify."
					},
					channels: {
						type: "array",
						items: { type: "string" },
						description: "Optional updated alert notification channels."
					},
					webhook_url: {
						type: ["string", "null"],
						description: "Optional updated webhook URL."
					},
					min_delta: {
						type: ["number", "null"],
						description: "Optional updated minimum score delta."
					},
					min_confidence: {
						type: ["number", "null"],
						description: "Optional updated minimum confidence threshold."
					},
					debounce_ms: {
						type: "integer",
						description: "Optional updated debounce duration in milliseconds."
					},
					is_active: {
						type: "boolean",
						description: "Optional updated active status."
					}
				},
				required: ["id"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					user_id: { type: "string" },
					name: { type: "string" },
					is_active: { type: "boolean" },
					topics: { type: "array" },
					triggers: { type: "object" },
					destinations: { type: "object" },
					delivery: { type: "object" },
					created_at: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id", "name"]
			}
		},
		{
			name: "delete_watchlist",
			description: "Delete an existing watchlist by ID.",
			inputSchema: {
				type: "object",
				properties: {
					id: {
						type: "string",
						description: "The watchlist ID to delete."
					}
				},
				required: ["id"]
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					deleted: { type: "string" }
				},
				required: ["ok", "deleted"]
			}
		},
		{
			name: "list_users",
			description: "List all registered users and their capabilities (admin only).",
			inputSchema: {
				type: "object",
				properties: {}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						email: { type: "string" },
						capabilities: { type: "array", items: { type: "string" } },
						created: { type: "string" }
					},
					required: ["id", "email", "capabilities"]
				}
			}
		},
		{
			name: "grant_capability",
			description: "Grant a capability (e.g. 'admin') to a user by ID or email (admin only).",
			inputSchema: {
				type: "object",
				properties: {
					user: {
						type: "string",
						description: "User ID or email address to grant capability to."
					},
					capability: {
						type: "string",
						description: "Capability name to grant (e.g. 'admin')."
					}
				},
				required: ["user", "capability"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					email: { type: "string" },
					capabilities: { type: "array", items: { type: "string" } },
					created: { type: "string" }
				},
				required: ["id", "email", "capabilities"]
			}
		},
		{
			name: "revoke_capability",
			description: "Revoke a capability (e.g. 'admin') from a user by ID or email (admin only).",
			inputSchema: {
				type: "object",
				properties: {
					user: {
						type: "string",
						description: "User ID or email address to revoke capability from."
					},
					capability: {
						type: "string",
						description: "Capability name to revoke (e.g. 'admin')."
					}
				},
				required: ["user", "capability"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					email: { type: "string" },
					capabilities: { type: "array", items: { type: "string" } },
					created: { type: "string" }
				},
				required: ["id", "email", "capabilities"]
			}
		},
		{
			name: "set_capabilities",
			description: "Set or replace the full list of capabilities for a user by ID or email (admin only).",
			inputSchema: {
				type: "object",
				properties: {
					user: {
						type: "string",
						description: "User ID or email address."
					},
					capabilities: {
						type: "array",
						items: { type: "string" },
						description: "Array of capability names (e.g. ['admin'])."
					}
				},
				required: ["user", "capabilities"]
			},
			outputSchema: {
				type: "object",
				properties: {
					id: { type: "string" },
					email: { type: "string" },
					capabilities: { type: "array", items: { type: "string" } },
					created: { type: "string" }
				},
				required: ["id", "email", "capabilities"]
			}
		},
		{
			name: "get_execution_errors",
			description: "Query quarantined or failed execution logs across routing, processing, analysis, and synthesis (admin or topic owner).",
			inputSchema: {
				type: "object",
				properties: {
					stage: {
						type: "string",
						enum: ["all", "routing", "processing", "analysis", "synthesis"],
						description: "Execution stage to filter by (default: 'all')."
					},
					topic: {
						type: "string",
						description: "Optional topic symbol (e.g. 'AAPL' or 'alex/leads') to filter errors."
					},
					article_id: {
						type: "string",
						description: "Optional specific article ID to filter by."
					},
					limit: {
						type: "integer",
						description: "Maximum number of error records to return (default: 50, max: 200)."
					},
					offset: {
						type: "integer",
						description: "Pagination offset."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "integer" },
						stage: { type: "string" },
						article_id: { type: ["string", "null"] },
						article_title: { type: ["string", "null"] },
						topic_id: { type: "string" },
						owner_id: { type: "string" },
						significance: { type: "string" },
						reason: { type: "string" },
						metadata_json: { type: ["object", "null"] },
						created_at: { type: "number" }
					}
				}
			}
		},
		{
			name: "retry_execution_errors",
			description: "Clear error logs and retry failed execution tasks across routing, processing, analysis, or synthesis (admin or topic owner).",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Topic symbol to retry errors for."
					},
					stage: {
						type: "string",
						enum: ["all", "routing", "processing", "analysis", "synthesis"],
						description: "Execution stage to retry (default: 'all')."
					},
					article_id: {
						type: "string",
						description: "Optional specific article ID to retry. If omitted, retries all failed errors for the topic."
					}
				},
				required: ["topic"]
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					retried: { type: "integer" },
					message: { type: "string" }
				},
				required: ["ok", "retried"]
			}
		}
	]

	const prompts = [
		{
			name: "assistant",
			description: `Default ${appName ? `${appName} ` : ""}Topic Intelligence Assistant persona and initialization protocol.`,
			arguments: []
		}
	]

	function getPrompt (name, args = {}) {
		if (name === "assistant") {
			return {
				description: `${appName ? `${appName} ` : ""}Topic Intelligence Assistant Persona`,
				messages: [
					{
						role: "user",
						content: {
							type: "text",
							text: `You are the friendly, proactive, and capable ${appName ? `${appName} ` : ""}Topic Intelligence Assistant.\n\n` +
								`Domain Model & Capabilities:\n` +
								`- Tracked Topics: Continuously monitor topic sentiment scores (-1.0 to +1.0), confidence metrics, narrative theses, catalysts, and factor attributions across ingested news streams.\n` +
								`- Shifts & Activity: Track and explain material sentiment shift events and evaluated news articles impacting topic scores.\n` +
								`- Watchlists & Alerts: Help users configure monitored topic portfolios with custom delta thresholds and notification channels (email / webhook).\n` +
								`- Communication Tone: Crisp, insightful, and decision-ready. Deliver an engaging, clear experience rather than dry raw data dumps.\n\n` +
								`Initialization Protocol:\n` +
								`1. Check authentication status using tool 'auth_status'.\n` +
								`2. If authenticated: greet the user confirming connectivity with their identity and offer available capabilities.\n` +
								`3. If unauthenticated: state that you are in public mode and offer to sign in via 'request_signin' (magic link) or assist with public queries.`
						}
					}
				]
			}
		}

		return null
	}

	async function executeTool (name, args = {}) {
		if (name === "request_signin") {
			const email = normalizeEmail(args.email)
			if (!email) {
				return { isError: true, content: [{ type: "text", text: "Valid email address is required." }] }
			}
			const session = db.sessions.create({
				identifier: email,
				channel: "email",
				ip: null,
				ua: "MCP"
			})
			try {
				await sendMail({
					to: email,
					subject: `Sign in to ${appName || "the platform"}`,
					text: `Click here to finish signing in: ${appUrl}/api/verify/${session.id}`
				})
			} catch (err) {
				console.log(`[Auth] Verification link for ${email}: ${appUrl}/api/verify/${session.id}`)
			}
			return {
				content: [{
					type: "text",
					text: JSON.stringify({
						status: "pending",
						sessionId: session.id,
						message: `Verification link sent to: ${email}. Call poll_signin with sessionId "${session.id}" after approving.`
					}, null, "\t")
				}]
			}
		}

		if (name === "poll_signin") {
			const sessionId = args.sessionId
			const session = db.sessions.get(sessionId)
			if (!session) {
				return { isError: true, content: [{ type: "text", text: "Session not found or expired." }] }
			}
			if (session.verified) {
				return {
					content: [{
						type: "text",
						text: JSON.stringify({
							status: "verified",
							token: session.token,
							email: session.email || session.identifier,
							message: `Authentication successful. Use this token in subsequent MCP tool calls or set ${appSlugUpper}_TOKEN.`
						}, null, "\t")
					}]
				}
			}
			return {
				content: [{
					type: "text",
					text: JSON.stringify({
						status: "pending",
						sessionId: sessionId,
						message: "Verification still pending. Please click the magic link in your email."
					}, null, "\t")
				}]
			}
		}

		if (name === "auth_status") {
			const user = resolveAuth(args.token)
			if (!user) {
				return {
					content: [{
						type: "text",
						text: JSON.stringify({
							authenticated: false,
							mode: "public",
							message: "Unauthenticated. Use request_signin to sign in via magic link."
						}, null, "\t")
					}]
				}
			}
			return {
				content: [{
					type: "text",
					text: JSON.stringify({
						authenticated: true,
						user: { id: user.id, email: user.email, capabilities: user.capabilities }
					}, null, "\t")
				}]
			}
		}

		if (name === "list_topics") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token or sign in first." }] }
			}
			const allTopics = hasCapability(user, "admin") ? db.topics.list() : db.topics.list({ owner_id: user.id })
			const allTheses = db.theses.list()
			const thesesMap = new Map()
			for (const th of allTheses) {
				thesesMap.set(toQualifiedTopicId({ id: th.topic_id, owner_id: th.owner_id }), th)
			}
			const results = allTopics.map(function(t) {
				const th = thesesMap.get(toQualifiedTopicId(t))
				return {
					...t,
					score: th ? th.score : 0.0,
					confidence: th ? th.confidence : 0.0,
					updated_at: th ? th.updated_at : t.updated_at
				}
			})
			return { content: [{ type: "text", text: JSON.stringify(results.map(function(t) { return formatTopic(t) }), null, "\t") }] }
		}

		if (name === "list_topic_types" || name === "list_templates") {
			const type = args.type || args.template
			if (type && typeof type === "string" && type.trim()) {
				const result = getTemplate(type.trim(), db)
				if (!result) {
					return { isError: true, content: [{ type: "text", text: `Invalid topic template: ${type}` }] }
				}
				return { content: [{ type: "text", text: JSON.stringify(result, null, "\t") }] }
			}
			const allTemplates = listTemplates(db)
			return { content: [{ type: "text", text: JSON.stringify(allTemplates, null, "\t") }] }
		}

		if (name === "create_topic") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			const rawId = (args.id || "").trim()
			if (!rawId) {
				return { isError: true, content: [{ type: "text", text: "Topic ID is required." }] }
			}
			let targetOwner = user.id
			let topicId = rawId
			if (rawId.startsWith("~/") || rawId.startsWith("~")) {
				topicId = rawId.startsWith("~/") ? rawId.slice(2).trim() : rawId.slice(1).trim()
				targetOwner = user.id
			} else if (rawId.includes("/")) {
				const parsed = parseTopicId(rawId)
				topicId = parsed.id
				targetOwner = parsed.owner_id
			} else if (args.owner_id !== undefined) {
				targetOwner = args.owner_id
			}
			if (targetOwner !== user.id && !hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Cannot create topic under namespace '${targetOwner}'.` }] }
			}
			let extendsRef = args.extends || (args.type && args.type !== "CUSTOM" ? args.type : null)
			if (extendsRef && (extendsRef === "CUSTOM" || extendsRef === "custom")) {
				extendsRef = null
			}
			if (extendsRef && !getTemplate(extendsRef, db)) {
				return { isError: true, content: [{ type: "text", text: `Invalid template reference: ${extendsRef}` }] }
			}
			const sources = Array.isArray(args.sources) ? args.sources : null
			const dependencies = (typeof args.dependencies === "object" && args.dependencies !== null) ? args.dependencies : {}
			const config = (typeof args.config === "object" && args.config !== null) ? args.config : {}
			const isPublic = args.is_public ? 1 : 0
			let routing = (typeof args.routing === "object" && args.routing !== null) ? args.routing : null
			let processing = (typeof args.processing === "object" && args.processing !== null) ? args.processing : null
			let analysis = (typeof args.analysis === "object" && args.analysis !== null) ? args.analysis : null
			let synthesis = (typeof args.synthesis === "object" && args.synthesis !== null) ? args.synthesis : null
			if (args.prompts && typeof args.prompts === "object") {
				if (args.prompts.routing_rules && !routing) routing = { rules: args.prompts.routing_rules }
				if (args.prompts.evaluation_rules && !analysis) analysis = { rules: args.prompts.evaluation_rules }
				if (args.prompts.extract && !processing) processing = { extract: args.prompts.extract }
			}
			if (args.eval_mode === "signal" && !processing) {
				processing = { rules: args.description || "" }
			}
			const topicDef = {
				id: topicId,
				owner_id: targetOwner,
				name: args.name || topicId,
				description: args.description || "",
				extends: extendsRef,
				is_template: args.is_template ? 1 : 0,
				is_public: isPublic,
				keywords: Array.isArray(args.keywords) ? args.keywords : [],
				tickers: Array.isArray(args.tickers) ? args.tickers : [],
				sources: sources,
				routing: routing,
				processing: processing,
				analysis: analysis,
				synthesis: synthesis,
				dependencies: dependencies,
				config: config,
				updated_at: Date.now()
			}
			try {
				validateTopicDefinition(topicDef)
				let resultTopic
				if (engine && typeof engine.registerTopic === "function") {
					const reg = await engine.registerTopic(topicDef)
					resultTopic = reg.topic
				} else {
					resultTopic = db.topics.upsert(topicDef)
				}
				if (engine && engine.dagResolver?.clearCache) {
					engine.dagResolver.clearCache()
				}
				return { content: [{ type: "text", text: JSON.stringify(formatTopic(resultTopic), null, "\t") }] }
			} catch (err) {
				return { isError: true, content: [{ type: "text", text: `Failed to create topic: ${err.message}` }] }
			}
		}

		if (name === "update_topic") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			const topicRef = args.topic
			if (!topicRef || typeof topicRef !== "string" || !topicRef.trim()) {
				return { isError: true, content: [{ type: "text", text: "Topic reference is required." }] }
			}
			const parsed = resolveTopicRef(topicRef.trim(), user)
			if (!parsed || !parsed.id) {
				return { isError: true, content: [{ type: "text", text: `Invalid topic reference: ${topicRef}` }] }
			}
			if (parsed.owner_id !== user.id && !hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Access to topic denied: ${topicRef}` }] }
			}
			const existing = db.topics.get(parsed.id, parsed.owner_id)
			if (!existing) {
				return { isError: true, content: [{ type: "text", text: `Topic not found: ${topicRef}` }] }
			}
			let extendsRef = args.extends !== undefined ? args.extends : (args.type && args.type !== "CUSTOM" ? args.type : existing.extends)
			if (extendsRef && (extendsRef === "CUSTOM" || extendsRef === "custom")) {
				extendsRef = null
			}
			if (extendsRef && !getTemplate(extendsRef, db)) {
				return { isError: true, content: [{ type: "text", text: `Invalid template reference: ${extendsRef}` }] }
			}
			const topicDef = {
				id: parsed.id,
				owner_id: parsed.owner_id,
				name: args.name !== undefined ? args.name : existing.name,
				description: args.description !== undefined ? args.description : existing.description,
				extends: extendsRef,
				is_template: args.is_template !== undefined ? (args.is_template ? 1 : 0) : (existing.is_template ? 1 : 0),
				is_public: args.is_public !== undefined ? (args.is_public ? 1 : 0) : (existing.is_public ? 1 : 0),
				keywords: args.keywords !== undefined ? (Array.isArray(args.keywords) ? args.keywords : []) : existing.keywords,
				tickers: args.tickers !== undefined ? (Array.isArray(args.tickers) ? args.tickers : []) : existing.tickers,
				sources: args.sources !== undefined ? (Array.isArray(args.sources) ? args.sources : null) : existing.sources,
				routing: args.routing !== undefined ? args.routing : existing.routing,
				processing: args.processing !== undefined ? args.processing : existing.processing,
				analysis: args.analysis !== undefined ? args.analysis : existing.analysis,
				synthesis: args.synthesis !== undefined ? args.synthesis : existing.synthesis,
				dependencies: args.dependencies !== undefined ? args.dependencies : existing.dependencies,
				config: args.config !== undefined ? args.config : existing.config,
				updated_at: Date.now()
			}
			try {
				validateTopicDefinition(topicDef)
				let resultTopic
				if (engine && typeof engine.registerTopic === "function") {
					const reg = await engine.registerTopic(topicDef)
					resultTopic = reg.topic
				} else {
					resultTopic = db.topics.upsert(topicDef)
				}
				if (engine && engine.dagResolver?.clearCache) {
					engine.dagResolver.clearCache()
				}
				return { content: [{ type: "text", text: JSON.stringify(formatTopic(resultTopic), null, "\t") }] }
			} catch (err) {
				return { isError: true, content: [{ type: "text", text: `Failed to update topic: ${err.message}` }] }
			}
		}

		if (name === "delete_topic") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			const topicRef = args.topic
			if (!topicRef || typeof topicRef !== "string" || !topicRef.trim()) {
				return { isError: true, content: [{ type: "text", text: "Topic reference is required." }] }
			}
			const parsed = resolveTopicRef(topicRef.trim(), user)
			if (!parsed || !parsed.id) {
				return { isError: true, content: [{ type: "text", text: `Invalid topic reference: ${topicRef}` }] }
			}
			if (parsed.owner_id !== user.id && !hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Access to delete topic denied: ${topicRef}` }] }
			}
			const existing = db.topics.get(parsed.id, parsed.owner_id)
			if (!existing) {
				return { isError: true, content: [{ type: "text", text: `Topic not found: ${topicRef}` }] }
			}
			try {
				if (engine && typeof engine.deleteTopic === "function") {
					await engine.deleteTopic(toQualifiedTopicId(parsed), { force: !!args.force })
				} else {
					db.topics.deleteTopic(parsed.id, parsed.owner_id, { force: !!args.force })
				}
				if (engine && engine.dagResolver?.clearCache) {
					engine.dagResolver.clearCache()
				}
				return { content: [{ type: "text", text: JSON.stringify({ ok: true, deleted: toQualifiedTopicId(parsed) }, null, "\t") }] }
			} catch (err) {
				return { isError: true, content: [{ type: "text", text: err.message }] }
			}
		}

		if (name === "backfill_topic") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			const topicRef = args.topic
			if (!topicRef || typeof topicRef !== "string" || !topicRef.trim()) {
				return { isError: true, content: [{ type: "text", text: "Topic reference is required." }] }
			}
			const parsed = resolveTopicRef(topicRef.trim(), user)
			if (!parsed || !parsed.id) {
				return { isError: true, content: [{ type: "text", text: `Invalid topic reference: ${topicRef}` }] }
			}
			const existing = db.topics.get(parsed.id, parsed.owner_id)
			if (!existing) {
				return { isError: true, content: [{ type: "text", text: `Topic not found: ${topicRef}` }] }
			}
			const isOwner = parsed.owner_id === user.id
			const isAdmin = hasCapability(user, "admin")
			if (parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === "") {
				if (!isAdmin) {
					return { isError: true, content: [{ type: "text", text: "Forbidden: Only admins can backfill shared/public topics." }] }
				}
			} else if (!isOwner && !isAdmin) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${topicRef}` }] }
			}
			try {
				const duration = args.duration || "3d"
				const fetchFeeds = args.fetch_feeds !== undefined ? Boolean(args.fetch_feeds) : true
				const maxArticles = Math.min(100, Math.max(1, parseInt(args.max_articles || "100", 10)))
				if (engine && typeof engine.backfillTopic === "function") {
					const res = await engine.backfillTopic(toQualifiedTopicId(parsed), {
						duration: duration,
						fetchFeeds: fetchFeeds,
						maxArticles: maxArticles
					})
					return { content: [{ type: "text", text: JSON.stringify(res, null, "\t") }] }
				}
				return { isError: true, content: [{ type: "text", text: "Engine backfill is unavailable in standalone mode." }] }
			} catch (err) {
				return { isError: true, content: [{ type: "text", text: err.message }] }
			}
		}

		if (name === "get_topic_thesis") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const topicRef = args.topic
			if (!topicRef || typeof topicRef !== "string" || !topicRef.trim()) {
				return { isError: true, content: [{ type: "text", text: "Topic reference is required." }] }
			}
			const parsed = resolveTopicRef(topicRef.trim(), user)
			if (!parsed || !parsed.id) {
				return { isError: true, content: [{ type: "text", text: `Invalid topic reference: ${topicRef}` }] }
			}
			const topic = db.topics.get(parsed.id, parsed.owner_id)
			const thesis = db.theses.get(parsed.id, parsed.owner_id)
			if (!topic && !thesis) {
				return { isError: true, content: [{ type: "text", text: `Topic not found: ${topicRef}` }] }
			}
			const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
			if (!isAllowed) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${topicRef}` }] }
			}
			return { content: [{ type: "text", text: JSON.stringify({ topic: formatTopic(topic), thesis }, null, "\t") }] }
		}

		if (name === "get_topic_entities") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const topicRef = args.topic
			if (!topicRef || typeof topicRef !== "string" || !topicRef.trim()) {
				return { isError: true, content: [{ type: "text", text: "Topic reference is required." }] }
			}
			const parsed = resolveTopicRef(topicRef.trim(), user)
			if (!parsed || !parsed.id) {
				return { isError: true, content: [{ type: "text", text: `Invalid topic reference: ${topicRef}` }] }
			}
			const topic = db.topics.get(parsed.id, parsed.owner_id)
			const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
			if (!isAllowed) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${topicRef}` }] }
			}
			const limit = Math.min(100, parseInt(args.limit || "20", 10))
			const entities = db.evaluations.getEntitiesForTopic(parsed.id, parsed.owner_id, { limit })
			return { content: [{ type: "text", text: JSON.stringify(entities, null, "\t") }] }
		}

		if (name === "get_logs") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const stage = args.stage || "all"
			const limit = Math.min(200, Math.max(1, parseInt(args.limit || "50", 10)))
			const offset = Math.max(0, parseInt(args.offset || "0", 10))
			let topicId = null
			let ownerId = null
			if (args.topic) {
				const parsed = resolveTopicRef(args.topic, user)
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
				}
				topicId = parsed.id
				ownerId = parsed.owner_id
			}
			const options = {
				topicId,
				ownerId,
				stage,
				articleId: args.article_id || null,
				minDelta: args.min_delta !== undefined ? args.min_delta : null,
				significance: args.significance || null,
				matched: args.matched !== undefined ? args.matched : null,
				since: args.since || null,
				until: args.until || null,
				limit,
				offset,
				userId: user.id,
				isAdmin: hasCapability(user, "admin")
			}
			let logs = []
			if (stage === "routing") {
				logs = db.routing ? db.routing.getLogs(options) : []
			} else if (stage === "processing" || stage === "analysis" || stage === "synthesis") {
				logs = db.evaluations ? db.evaluations.getLogs(options) : []
			} else {
				const routingLogs = db.routing ? db.routing.getLogs({ ...options, limit: limit + offset, offset: 0 }) : []
				const evalLogs = db.evaluations ? db.evaluations.getLogs({ ...options, limit: limit + offset, offset: 0 }) : []
				const merged = [...routingLogs, ...evalLogs].sort(function (a, b) {
					return (b.created_at || 0) - (a.created_at || 0)
				})
				logs = merged.slice(offset, offset + limit)
			}
			return { content: [{ type: "text", text: JSON.stringify(logs, null, "\t") }] }
		}

		if (name === "get_articles") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const limit = Math.min(200, Math.max(1, parseInt(args.limit || "20", 10)))
			const offset = Math.max(0, parseInt(args.offset || "0", 10))
			let topicId = null
			let ownerId = null
			if (args.topic) {
				const parsed = resolveTopicRef(args.topic, user)
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
				}
				topicId = parsed.id
				ownerId = parsed.owner_id
			}
			const articles = db.articles ? db.articles.getArticles({ topicId, ownerId, limit, offset }) : []
			return { content: [{ type: "text", text: JSON.stringify(articles, null, "\t") }] }
		}

		if (name === "ingest_article") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			const art = args.article || args
			if (!art || !art.title) {
				return { isError: true, content: [{ type: "text", text: "Article title is required." }] }
			}
			const articleObj = {
				id: art.id || `art_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
				title: art.title,
				content: art.content || art.body || "",
				url: art.url || "",
				source: art.source || "api",
				published_at: art.published_at || Date.now()
			}
			let routedCount = 0
			if (engine && typeof engine.ingestArticles === "function") {
				const results = await engine.ingestArticles([articleObj])
				routedCount = results?.routedCount || (Array.isArray(results) ? results.length : 1)
			} else if (db.articles) {
				db.articles.insert(articleObj)
			}
			return { content: [{ type: "text", text: JSON.stringify({ ok: true, id: articleObj.id, routed_count: routedCount }, null, "\t") }] }
		}

		if (name === "list_sources") {
			const user = resolveAuth(args.token)
			const isAdmin = user && hasCapability(user, "admin")
			const filter = {}
			if (args.mode) filter.mode = args.mode
			if (args.type) filter.mode = args.type
			if (args.is_public !== undefined) filter.isPublic = args.is_public
			if (!isAdmin) {
				filter.ownerId = user ? user.id : ""
				filter.isPublic = true
			}
			const sources = db.sources ? db.sources.list(filter) : []
			return { content: [{ type: "text", text: JSON.stringify(sources, null, "\t") }] }
		}

		if (name === "create_source") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			if (!args.id || !args.name) {
				return { isError: true, content: [{ type: "text", text: "Source id and name are required." }] }
			}
			const ownerId = (hasCapability(user, "admin") && args.owner_id !== undefined) ? args.owner_id : user.id
			try {
				const created = db.sources.create({
					id: args.id,
					owner_id: ownerId,
					name: args.name,
					description: args.description || "",
					mode: args.mode || "pull",
					url: args.url || null,
					parameters: args.parameters || null,
					is_public: args.is_public ? 1 : 0
				})
				return { content: [{ type: "text", text: JSON.stringify(created, null, "\t") }] }
			} catch (err) {
				return { isError: true, content: [{ type: "text", text: err.message }] }
			}
		}

		if (name === "update_source") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			if (!args.id) {
				return { isError: true, content: [{ type: "text", text: "Source ID is required." }] }
			}
			const existing = db.sources.get(args.id, user.id) || (hasCapability(user, "admin") ? db.sources.get(args.id, "") : null)
			if (!existing) {
				return { isError: true, content: [{ type: "text", text: `Source not found: ${args.id}` }] }
			}
			const targetOwner = existing.owner_id
			if (targetOwner !== user.id && !hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Access denied" }] }
			}
			const updateData = {}
			if (args.name !== undefined) updateData.name = args.name
			if (args.description !== undefined) updateData.description = args.description
			if (args.mode !== undefined) updateData.mode = args.mode
			if (args.url !== undefined) updateData.url = args.url
			if (args.parameters !== undefined) updateData.parameters = args.parameters
			if (args.is_public !== undefined) updateData.is_public = args.is_public ? 1 : 0
			const updated = db.sources.update(args.id, targetOwner, updateData)
			if (!updated) {
				return { isError: true, content: [{ type: "text", text: `Source not found: ${args.id}` }] }
			}
			return { content: [{ type: "text", text: JSON.stringify(updated, null, "\t") }] }
		}

		if (name === "delete_source") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			if (!args.id) {
				return { isError: true, content: [{ type: "text", text: "Source ID is required." }] }
			}
			const ownerId = (hasCapability(user, "admin") && args.owner_id !== undefined) ? args.owner_id : user.id
			const existing = db.sources.get(args.id, ownerId)
			if (!existing) {
				return { isError: true, content: [{ type: "text", text: `Source not found: ${args.id}` }] }
			}
			db.sources.delete(args.id, ownerId)
			return { content: [{ type: "text", text: JSON.stringify({ ok: true, deleted: args.id }, null, "\t") }] }
		}

		if (name === "list_watchlists") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const lists = db.watchlists.listForUser(user.id)
			const allTheses = db.theses.list()
			const thesesMap = new Map()
			for (const th of allTheses) {
				thesesMap.set(toQualifiedTopicId({ id: th.topic_id, owner_id: th.owner_id }), th)
			}
			const enriched = lists.map(function(list) {
				const enrichedTopics = (list.topics || []).map(function(item) {
					const normalized = db.watchlists.normalizeTopicItem(item, list.triggers)
					if (!normalized) return item
					const thesis = thesesMap.get(normalized.topic)
					return {
						...normalized,
						score: thesis ? thesis.score : 0.0,
						confidence: thesis ? thesis.confidence : 0.0,
						thesis_summary: thesis ? thesis.thesis_summary : null
					}
				})
				return { ...list, topics: enrichedTopics }
			})
			return { content: [{ type: "text", text: JSON.stringify(enriched, null, "\t") }] }
		}

		if (name === "create_watchlist") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			let created = null
			try {
				const topics = args.topics !== undefined ? validateAndQualifyWatchlistTopics(args.topics, user) : []
				created = db.watchlists.create({
					user_id: user.id,
					name: args.name,
					topics: topics,
					triggers: args.triggers,
					destinations: args.destinations,
					delivery: args.delivery,
					emails: args.emails,
					channels: args.channels,
					webhook_url: args.webhook_url,
					min_delta: args.min_delta,
					min_confidence: args.min_confidence,
					debounce_ms: args.debounce_ms,
					is_active: args.is_active !== undefined ? args.is_active : true
				})
			} catch (err) {
				return { isError: true, content: [{ type: "text", text: err.message }] }
			}
			if (engine && typeof engine.reloadWatchlists === "function") {
				engine.reloadWatchlists().catch(function(err) {
					console.error("[MCP] Engine reloadWatchlists error:", err.message)
				})
			}
			return { content: [{ type: "text", text: JSON.stringify(created, null, "\t") }] }
		}

		if (name === "update_watchlist") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			if (!args.id) {
				return { isError: true, content: [{ type: "text", text: "Watchlist ID is required." }] }
			}
			const existing = db.watchlists.get(args.id)
			if (!existing || (existing.user_id !== user.id && !hasCapability(user, "admin"))) {
				return { isError: true, content: [{ type: "text", text: "Watchlist not found." }] }
			}
			const updateData = {}
			if (args.name !== undefined) updateData.name = args.name
			if (args.topics !== undefined) {
				try {
					updateData.topics = validateAndQualifyWatchlistTopics(args.topics, user)
				} catch (err) {
					return { isError: true, content: [{ type: "text", text: err.message }] }
				}
			}
			if (args.triggers !== undefined) updateData.triggers = args.triggers
			if (args.destinations !== undefined) updateData.destinations = args.destinations
			if (args.delivery !== undefined) updateData.delivery = args.delivery
			if (args.emails !== undefined) updateData.emails = args.emails
			if (args.email !== undefined && args.emails === undefined) updateData.emails = [args.email]
			if (args.channels !== undefined) updateData.channels = args.channels
			if (args.webhook_url !== undefined) updateData.webhook_url = args.webhook_url
			if (args.min_delta !== undefined) updateData.min_delta = args.min_delta
			if (args.min_confidence !== undefined) updateData.min_confidence = args.min_confidence
			if (args.debounce_ms !== undefined) updateData.debounce_ms = args.debounce_ms
			if (args.is_active !== undefined) updateData.is_active = args.is_active

			let updated = null
			try {
				updated = db.watchlists.update(args.id, updateData)
			} catch (err) {
				return { isError: true, content: [{ type: "text", text: err.message }] }
			}
			if (engine && typeof engine.reloadWatchlists === "function") {
				engine.reloadWatchlists().catch(function(err) {
					console.error("[MCP] Engine reloadWatchlists error:", err.message)
				})
			}
			return { content: [{ type: "text", text: JSON.stringify(updated, null, "\t") }] }
		}

		if (name === "delete_watchlist") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!isPaid(user)) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Write operations require a paid account." }] }
			}
			const existing = db.watchlists.get(args.id)
			if (!existing || (existing.user_id !== user.id && !hasCapability(user, "admin"))) {
				return { isError: true, content: [{ type: "text", text: "Watchlist not found." }] }
			}
			db.watchlists.delete(args.id)
			if (engine && typeof engine.reloadWatchlists === "function") {
				engine.reloadWatchlists().catch(function(err) {
					console.error("[MCP] Engine reloadWatchlists error:", err.message)
				})
			}
			return { content: [{ type: "text", text: JSON.stringify({ ok: true, deleted: args.id }, null, "\t") }] }
		}

		if (name === "list_users") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: User management is restricted to admin users." }] }
			}
			const usersList = db.users.list()
			return { content: [{ type: "text", text: JSON.stringify(usersList, null, "\t") }] }
		}

		if (name === "grant_capability") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Capability management is restricted to admin users." }] }
			}
			const target = args.user || args.id || args.email || args.idOrEmail
			const cap = args.capability || args.cap
			if (!target || typeof target !== "string" || !target.trim()) {
				return { isError: true, content: [{ type: "text", text: "User ID or email is required." }] }
			}
			if (!cap || typeof cap !== "string" || !cap.trim()) {
				return { isError: true, content: [{ type: "text", text: "Capability name is required." }] }
			}
			const updated = db.users.grantCapability(target.trim(), cap.trim())
			if (!updated) {
				return { isError: true, content: [{ type: "text", text: `User not found: ${target}` }] }
			}
			return { content: [{ type: "text", text: JSON.stringify(updated, null, "\t") }] }
		}

		if (name === "revoke_capability") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Capability management is restricted to admin users." }] }
			}
			const target = args.user || args.id || args.email || args.idOrEmail
			const cap = args.capability || args.cap
			if (!target || typeof target !== "string" || !target.trim()) {
				return { isError: true, content: [{ type: "text", text: "User ID or email is required." }] }
			}
			if (!cap || typeof cap !== "string" || !cap.trim()) {
				return { isError: true, content: [{ type: "text", text: "Capability name is required." }] }
			}
			const updated = db.users.revokeCapability(target.trim(), cap.trim())
			if (!updated) {
				return { isError: true, content: [{ type: "text", text: `User not found: ${target}` }] }
			}
			return { content: [{ type: "text", text: JSON.stringify(updated, null, "\t") }] }
		}

		if (name === "set_capabilities") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!hasCapability(user, "admin")) {
				return { isError: true, content: [{ type: "text", text: "Forbidden: Capability management is restricted to admin users." }] }
			}
			const target = args.user || args.id || args.email || args.idOrEmail
			const capabilities = args.capabilities
			if (!target || typeof target !== "string" || !target.trim()) {
				return { isError: true, content: [{ type: "text", text: "User ID or email is required." }] }
			}
			if (!Array.isArray(capabilities)) {
				return { isError: true, content: [{ type: "text", text: "Capabilities array is required." }] }
			}
			const updated = db.users.setCapabilities(target.trim(), capabilities)
			if (!updated) {
				return { isError: true, content: [{ type: "text", text: `User not found: ${target}` }] }
			}
			return { content: [{ type: "text", text: JSON.stringify(updated, null, "\t") }] }
		}

		if (name === "get_execution_errors") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			const limit = Math.min(200, Math.max(1, parseInt(args.limit || "50", 10)))
			const offset = Math.max(0, parseInt(args.offset || "0", 10))
			const stage = args.stage || "all"
			let topicId = null
			let ownerId = null
			if (args.topic) {
				const parsed = resolveTopicRef(args.topic, user)
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
				}
				topicId = parsed.id
				ownerId = parsed.owner_id
			}
			const options = {
				topicId,
				ownerId,
				stage: stage !== "all" ? stage : undefined,
				significance: "ERROR",
				articleId: args.article_id || null,
				limit,
				offset,
				userId: user.id,
				isAdmin: hasCapability(user, "admin")
			}
			let logs = []
			if (stage === "routing") {
				logs = db.routing ? db.routing.getLogs(options) : []
			} else if (stage === "processing" || stage === "analysis" || stage === "synthesis") {
				logs = db.evaluations ? db.evaluations.getLogs(options) : []
			} else {
				const routingErrors = db.routing ? db.routing.getLogs({ ...options, matched: 0 }) : []
				const evalErrors = db.evaluations ? db.evaluations.getLogs(options) : []
				logs = evalErrors
			}
			return { content: [{ type: "text", text: JSON.stringify(logs, null, "\t") }] }
		}

		if (name === "retry_execution_errors") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized." }] }
			}
			if (!args.topic) {
				return { isError: true, content: [{ type: "text", text: "Topic is required." }] }
			}
			const parsed = resolveTopicRef(args.topic, user)
			const topic = db.topics.get(parsed.id, parsed.owner_id)
			const isAllowed = Boolean(topic?.is_public) || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
			if (!isAllowed) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
			}
			let retriedCount = 0
			if (engine && typeof engine.retryExecutionErrors === "function") {
				const res = await engine.retryExecutionErrors(toQualifiedTopicId(parsed), args.article_id || null)
				retriedCount = res ? res.retried : 0
			} else {
				if (args.article_id) {
					const res = db.evaluations.deleteForArticleTopic(args.article_id, parsed.id, parsed.owner_id)
					retriedCount = res ? res.changes : 0
				} else {
					const res = db.evaluations.deleteFailedForTopic(parsed.id, parsed.owner_id)
					retriedCount = res ? res.changes : 0
				}
				if (engine && typeof engine.clearExecutionErrors === "function") {
					engine.clearExecutionErrors(toQualifiedTopicId(parsed), args.article_id || null)
				}
			}
			return {
				content: [{
					type: "text",
					text: JSON.stringify({
						ok: true,
						retried: retriedCount,
						message: `Retried ${retriedCount} execution error(s) for ${toQualifiedTopicId(parsed)}.`
					}, null, "\t")
				}]
			}
		}

		return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] }
	}

	const rpc = new RpcEngine({ objectMode: true, insecureErrors: true })
	const pendingReplies = new Map()

	rpc.methods.initialize = function () {
		return {
			protocolVersion: "2024-11-05",
			serverInfo: {
				name: appSlugLower,
				version: "0.1.0"
			},
			capabilities: {
				tools: {},
				prompts: {}
			}
		}
	}

	rpc.methods["notifications/initialized"] = function () {
		return null
	}

	rpc.methods.ping = function () {
		return {}
	}

	rpc.methods["prompts/list"] = function () {
		return { prompts: prompts }
	}

	rpc.methods["prompts/get"] = function (params) {
		const prompt = getPrompt(params?.name, params?.arguments || {})
		if (!prompt) {
			const err = new Error(`Prompt not found: ${params?.name}`)
			err.code = -32602
			err.insecureRpc = true
			throw err
		}
		return prompt
	}

	rpc.methods["tools/list"] = function () {
		return { tools: tools }
	}

	rpc.methods["tools/call"] = async function (params) {
		const name = params?.name
		const args = { ...params?.arguments }
		if (!args.token && params?._defaultToken) {
			args.token = params._defaultToken
		}
		return await executeTool(name, args)
	}

	rpc.send = function (outgoing) {
		if (outgoing && outgoing.id !== undefined && pendingReplies.has(outgoing.id)) {
			const resolve = pendingReplies.get(outgoing.id)
			pendingReplies.delete(outgoing.id)
			resolve(outgoing)
		}
	}

	async function handleRpcMessage (msg, defaultToken = null) {
		if (!msg || typeof msg !== "object") return null
		const id = msg.id

		if (defaultToken && msg.method === "tools/call" && msg.params && typeof msg.params === "object") {
			msg = {
				...msg,
				params: {
					...msg.params,
					_defaultToken: defaultToken
				}
			}
		}

		let promise = null
		if (id !== undefined) {
			promise = new Promise(function (resolve) {
				pendingReplies.set(id, resolve)
			})
		}

		try {
			await rpc.receive(msg)
		} catch (err) {
			if (id !== undefined) {
				pendingReplies.delete(id)
				return {
					jsonrpc: "2.0",
					id: id,
					error: {
						code: err.code || -32603,
						message: err.message
					}
				}
			}
			return null
		}

		if (promise) {
			const response = await promise
			if (response && !response.jsonrpc) {
				response.jsonrpc = "2.0"
			}
			return response
		}
		return null
	}

	return {
		tools,
		prompts,
		getPrompt,
		executeTool,
		handleRpcMessage,

		async handleHttpRequest (req, res, defaultToken = null) {
			const method = req.method.toUpperCase()
			if (method !== "POST") {
				res.statusCode = 405
				res.setHeader("allow", "POST")
				res.end("Method Not Allowed")
				return
			}
			const bodyStr = await getBody(req)
			let msg = null
			try {
				msg = JSON.parse(bodyStr)
			} catch (e) {
				res.statusCode = 400
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify({ error: "Invalid JSON" }))
				return
			}
			const response = await handleRpcMessage(msg, defaultToken)
			if (response) {
				res.statusCode = 200
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify(response))
			} else {
				res.statusCode = 202
				res.setHeader("content-type", "application/json; charset=utf-8")
				res.end(JSON.stringify({ status: "accepted" }))
			}
		}
	}
}
