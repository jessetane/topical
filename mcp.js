import RpcEngine from "rpc-engine"
import { parseTopicId, toQualifiedTopicId, formatTopic, validateTopicDefinition, DEFAULT_OWNER } from "./topic.js"
import { listTypeDefinitions, getTypeDefinition, getDefaultPromptsForType } from "./types.js"
import { getBody, normalizeEmail, sendMail } from "./util.js"
import { resolveTopicRef as resolveTopicRefUtil, validateAndQualifyWatchlistTopics as validateAndQualifyWatchlistTopicsUtil } from "./resolver.js"

export function createMcpHandler (options = {}) {
	const db = options.db
	const engine = options.engine || null
	const appName = options.appName || process.env.APP_NAME || "Sentinel"
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	function getAdminKey () {
		return options.adminKey || process.env.ADMIN_API_KEY || process.env.SENTINEL_API_KEY || process.env[`${appSlugUpper}_API_KEY`]
	}

	function resolveAuth (token) {
		if (!token) return null
		const trimmed = token.trim()
		const adminKey = getAdminKey()
		if (adminKey && trimmed === adminKey) {
			const adminEmail = `admin@${appSlugLower}.local`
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
						type: { type: "string" },
						eval_mode: { type: "string" },
						is_public: { type: "boolean" },
						keywords: { type: "array", items: { type: "string" } },
						tickers: { type: "array", items: { type: "string" } },
						sources: { type: ["array", "null"], items: { type: "string" } },
						prompts: { type: "object" },
						dependencies: { type: "object" },
						config: { type: "object" },
						score: { type: "number" },
						confidence: { type: "number" },
						updated_at: { type: "number" }
					},
					required: ["id", "type"]
				}
			}
		},
		{
			name: "list_topic_types",
			description: "List supported topic type archetypes (CUSTOM, EQUITY, MACRO, COMPOSITE, INDEX) with their default routing_rules, evaluation_rules, sources, and config settings. When creating or updating topics, custom rules in the 'prompts' object ('routing_rules' for the article router, 'evaluation_rules' for scoring/detection, and optional 'extract' schema) customize the underlying engine templates. Pass an optional 'type' and 'eval_mode' to inspect a specific archetype.",
			inputSchema: {
				type: "object",
				properties: {
					type: {
						type: "string",
						enum: ["CUSTOM", "EQUITY", "MACRO", "COMPOSITE", "INDEX", "custom", "equity", "macro", "composite", "index"],
						description: "Optional specific topic type archetype to inspect."
					},
					eval_mode: {
						type: "string",
						enum: ["sentiment", "signal", "SENTIMENT", "SIGNAL"],
						description: "Optional evaluation mode ('sentiment' or 'signal') when inspecting a specific type."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						type: { type: "string" },
						eval_mode: { type: "string" },
						prompts: {
							type: "object",
							properties: {
								routing_rules: { type: "string" },
								evaluation_rules: { type: "string" },
								extract: { type: "object" }
							}
						},
						config: { type: "object" },
						sources: { type: "array", items: { type: "string" } }
					},
					required: ["type", "prompts"]
				}
			}
		},
		{
			name: "create_topic",
			description: "Create a custom topic. Essential fields for LLM tracking: 'id', 'name', 'description', 'eval_mode' ('sentiment' vs 'signal'), optional 'sources' (RSS URLs), and 'prompts' ({ routing_rules, evaluation_rules, extract }).",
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
						description: "Summary of what this topic tracks. Used by the LLM router to match articles and by LLM scorers as default evaluation criteria."
					},
					eval_mode: {
						type: "string",
						enum: ["sentiment", "signal", "SENTIMENT", "SIGNAL"],
						description: "Evaluation mode: 'sentiment' (-1.0 to +1.0 continuous narrative score) or 'signal' (binary lead/event detection with structured entity extraction). Default: 'sentiment'."
					},
					sources: {
						type: "array",
						items: { type: "string" },
						description: "Array of specific sources with explicit type prefix to monitor for this topic (e.g. 'rss:https://...', 'reddit:stocks', 'finnhub', 'sec', 'stocktwits')."
					},
					prompts: {
						type: "object",
						description: "Optional LLM prompt guidance: { routing_rules: 'Guidance for LLM router', evaluation_rules: 'Criteria for LLM scorer/evaluator', extract: { field: 'type' } (entity extraction schema for signal mode) }."
					},
					type: {
						type: "string",
						enum: ["CUSTOM", "EQUITY", "MACRO", "COMPOSITE", "INDEX", "custom", "equity", "macro", "composite", "index"],
						description: "Topic type (default: 'CUSTOM')."
					},
					dependencies: {
						type: "object",
						description: "Constituent topic weights if topic type is COMPOSITE (e.g. {'NVDA': 0.6, 'AAPL': 0.4})."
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
					type: { type: "string" },
					eval_mode: { type: "string" },
					is_public: { type: "boolean" },
					keywords: { type: "array", items: { type: "string" } },
					tickers: { type: "array", items: { type: "string" } },
					sources: { type: ["array", "null"], items: { type: "string" } },
					prompts: { type: "object" },
					dependencies: { type: "object" },
					config: { type: "object" },
					score: { type: "number" },
					confidence: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id", "type"]
			}
		},
		{
			name: "update_topic",
			description: "Update an existing custom topic's name, description, RSS sources, evaluation mode, or custom LLM prompts.",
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
						description: "Optional updated summary (used in LLM router and scorer)."
					},
					eval_mode: {
						type: "string",
						enum: ["sentiment", "signal", "SENTIMENT", "SIGNAL"],
						description: "Optional updated evaluation mode ('sentiment' vs 'signal')."
					},
					sources: {
						type: "array",
						items: { type: "string" },
						description: "Optional updated array of sources with explicit type prefix (e.g. 'rss:https://...', 'reddit:stocks', 'finnhub', 'sec', 'stocktwits')."
					},
					prompts: {
						type: "object",
						description: "Optional updated LLM prompts ({ routing_rules, evaluation_rules, extract })."
					},
					type: {
						type: "string",
						enum: ["CUSTOM", "EQUITY", "MACRO", "COMPOSITE", "INDEX", "custom", "equity", "macro", "composite", "index"],
						description: "Optional updated topic type."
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
					type: { type: "string" },
					eval_mode: { type: "string" },
					is_public: { type: "boolean" },
					keywords: { type: "array", items: { type: "string" } },
					tickers: { type: "array", items: { type: "string" } },
					sources: { type: ["array", "null"], items: { type: "string" } },
					prompts: { type: "object" },
					dependencies: { type: "object" },
					config: { type: "object" },
					score: { type: "number" },
					confidence: { type: "number" },
					updated_at: { type: "number" }
				},
				required: ["id", "type"]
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
							name: { type: "string" },
							type: { type: "string" }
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
			name: "get_recent_shifts",
			description: "Get recent sentiment shift events and material delta triggers across topics.",
			inputSchema: {
				type: "object",
				properties: {
					topic: {
						type: "string",
						description: "Optional topic symbol or ID to filter by."
					},
					limit: {
						type: "number",
						description: "Maximum number of shift records to return (default: 20)."
					}
				}
			},
			outputSchema: {
				type: "array",
				items: {
					type: "object",
					properties: {
						topic_id: { type: "string" },
						owner_id: { type: "string" },
						old_score: { type: "number" },
						new_score: { type: "number" },
						score_delta: { type: "number" },
						significance: { type: "string" },
						summary: { type: "string" },
						created_at: { type: "number" }
					}
				}
			}
		},
		{
			name: "get_articles",
			description: "Get ingested news articles and evaluated sentiment impact scores.",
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
						source: { type: "string" },
						url: { type: "string" },
						published_at: { type: "number" },
						score_delta: { type: "number" },
						significance: { type: "string" },
						reason: { type: "string" }
					}
				}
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
						topics: { type: "array" },
						emails: { type: "array", items: { type: "string" } },
						channels: { type: "array", items: { type: "string" } },
						webhook_url: { type: "string" },
						min_delta: { type: "number" },
						debounce_ms: { type: "integer" },
						is_active: { type: "boolean" }
					}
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
						description: "Array of topic symbols (e.g. ['AAPL', 'alex/NYC_RE_PROJECTS']). Can also include objects with custom min_delta thresholds for sentiment topics: [{ topic: 'NVDA', min_delta: 0.20 }]."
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
						description: "Optional minimum score shift required to trigger an alert (default: null = notify on all shifts). Applies to continuous sentiment evaluations; discrete signal-mode topics trigger directly on detected events."
					},
					min_confidence: {
						type: "number",
						description: "Optional minimum confidence threshold (0.0 to 1.0) required to trigger an alert (default: null = notify on all detections)."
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
					topics: { type: "array" },
					emails: { type: "array", items: { type: "string" } },
					min_delta: { type: ["number", "null"] },
					min_confidence: { type: ["number", "null"] },
					is_active: { type: "boolean" }
				}
			}
		},
		{
			name: "update_watchlist",
			description: "Update an existing alert watchlist (e.g. name, topics, notification channels, email recipients, webhook URL, delta threshold, confidence threshold, or active status).",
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
						description: "Optional updated array of topic symbols (or objects with custom min_delta or min_confidence thresholds)."
					},
					emails: {
						type: "array",
						items: { type: "string" },
						description: "Optional updated array of email addresses to notify."
					},
					channels: {
						type: "array",
						items: { type: "string" },
						description: "Optional updated alert notification channels (e.g. ['email', 'websocket', 'webhook'])."
					},
					webhook_url: {
						type: ["string", "null"],
						description: "Optional updated webhook URL for alert delivery (or null to clear)."
					},
					min_delta: {
						type: ["number", "null"],
						description: "Optional updated minimum score delta required to trigger an alert (or null to clear filter)."
					},
					min_confidence: {
						type: ["number", "null"],
						description: "Optional updated minimum confidence threshold required to trigger an alert (or null to clear filter)."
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
					topics: { type: "array" },
					emails: { type: "array", items: { type: "string" } },
					channels: { type: "array", items: { type: "string" } },
					webhook_url: { type: ["string", "null"] },
					min_delta: { type: ["number", "null"] },
					min_confidence: { type: ["number", "null"] },
					debounce_ms: { type: "integer" },
					is_active: { type: "boolean" }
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
		}
	]

	const prompts = [
		{
			name: "assistant",
			description: `Default ${appName} Topic Intelligence Assistant persona and initialization protocol.`,
			arguments: []
		}
	]

	function getPrompt (name, args = {}) {
		if (name === "assistant") {
			return {
				description: `${appName} Topic Intelligence Assistant Persona`,
				messages: [
					{
						role: "user",
						content: {
							type: "text",
							text: `You are the friendly, proactive, and capable ${appName} Topic Intelligence Assistant.\n\n` +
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
					subject: `Sign in to ${appName}`,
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
							message: "Authentication successful. Use this token in subsequent MCP tool calls or set SENTINEL_TOKEN."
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

		if (name === "list_topic_types") {
			const type = args.type
			const evalMode = args.eval_mode || "sentiment"
			if (type && typeof type === "string" && type.trim()) {
				const result = getTypeDefinition(type.trim(), evalMode)
				if (!result) {
					return { isError: true, content: [{ type: "text", text: `Invalid topic type: ${type}` }] }
				}
				return { content: [{ type: "text", text: JSON.stringify(result, null, "\t") }] }
			}
			const allTypes = listTypeDefinitions(evalMode)
			return { content: [{ type: "text", text: JSON.stringify(allTypes, null, "\t") }] }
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
			const queries = {
				keywords: Array.isArray(args.keywords) ? args.keywords : [],
				tickers: Array.isArray(args.tickers) ? args.tickers : []
			}
			const sources = Array.isArray(args.sources) ? args.sources : null
			const prompts = (typeof args.prompts === "object" && args.prompts !== null) ? args.prompts : {}
			const dependencies = (typeof args.dependencies === "object" && args.dependencies !== null) ? args.dependencies : {}
			const config = (typeof args.config === "object" && args.config !== null) ? args.config : {}
			const isPublic = args.is_public ? 1 : 0
			const evalMode = args.eval_mode || "sentiment"
			const topicType = args.type || "CUSTOM"
			const topicDef = {
				id: topicId,
				owner_id: targetOwner,
				name: args.name || topicId,
				description: args.description || "",
				type: topicType,
				eval_mode: evalMode,
				is_public: isPublic,
				keywords: queries.keywords,
				tickers: queries.tickers,
				sources: sources,
				prompts: prompts,
				dependencies: dependencies,
				config: config,
				queries_json: queries,
				sources_json: sources,
				prompts_json: prompts,
				dependencies_json: dependencies,
				config_json: config,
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
			const queries = {
				keywords: Array.isArray(args.keywords) ? args.keywords : (existing.queries_json?.keywords || []),
				tickers: Array.isArray(args.tickers) ? args.tickers : (existing.queries_json?.tickers || [])
			}
			const sources = args.sources !== undefined ? (Array.isArray(args.sources) ? args.sources : null) : existing.sources_json
			const prompts = args.prompts !== undefined ? args.prompts : existing.prompts_json
			const dependencies = args.dependencies !== undefined ? args.dependencies : existing.dependencies_json
			const config = args.config !== undefined ? args.config : existing.config_json
			const isPublic = args.is_public !== undefined ? (args.is_public ? 1 : 0) : existing.is_public
			const evalMode = args.eval_mode !== undefined ? args.eval_mode : existing.eval_mode
			const topicType = args.type !== undefined ? args.type : existing.type
			const topicDef = {
				id: parsed.id,
				owner_id: parsed.owner_id,
				name: args.name !== undefined ? args.name : existing.name,
				description: args.description !== undefined ? args.description : existing.description,
				type: topicType,
				eval_mode: evalMode,
				is_public: isPublic,
				keywords: queries.keywords,
				tickers: queries.tickers,
				sources: sources,
				prompts: prompts,
				dependencies: dependencies,
				config: config,
				queries_json: queries,
				sources_json: sources,
				prompts_json: prompts,
				dependencies_json: dependencies,
				config_json: config,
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
			const isAllowed = topic?.is_public === 1 || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
			if (!isAllowed) {
				return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${topicRef}` }] }
			}
			return { content: [{ type: "text", text: JSON.stringify({ topic: formatTopic(topic), thesis }, null, "\t") }] }
		}

		if (name === "get_recent_shifts") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const limit = Math.min(100, parseInt(args.limit || "20", 10))
			let shifts = []
			if (args.topic) {
				const parsed = resolveTopicRef(args.topic, user)
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const isAllowed = topic?.is_public === 1 || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
				}
				shifts = db.shifts.getRecent(parsed.id, parsed.owner_id, limit)
			} else {
				shifts = db.shifts.getRecent(null, null, limit, { userId: user.id, isAdmin: hasCapability(user, "admin") })
			}
			return { content: [{ type: "text", text: JSON.stringify(shifts, null, "\t") }] }
		}

		if (name === "get_articles") {
			const user = resolveAuth(args.token)
			if (!user) {
				return { isError: true, content: [{ type: "text", text: "Unauthorized. Please provide a valid auth token." }] }
			}
			const limit = Math.min(100, parseInt(args.limit || "20", 10))
			let articles = []
			if (args.topic) {
				const parsed = resolveTopicRef(args.topic, user)
				const topic = db.topics.get(parsed.id, parsed.owner_id)
				const isAllowed = topic?.is_public === 1 || parsed.owner_id === DEFAULT_OWNER || parsed.owner_id === user.id || hasCapability(user, "admin")
				if (!isAllowed) {
					return { isError: true, content: [{ type: "text", text: `Forbidden: Access to private topic denied: ${args.topic}` }] }
				}
				articles = db.articles.getArticlesForTopic(parsed.id, parsed.owner_id, limit)
			} else {
				articles = db.articles.getRecent ? db.articles.getRecent(limit, { userId: user.id, isAdmin: hasCapability(user, "admin") }) : []
			}
			return { content: [{ type: "text", text: JSON.stringify(articles, null, "\t") }] }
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
				const enrichedTopics = list.topics.map(function(item) {
					const normalized = db.watchlists.normalizeTopicItem(item, list.min_delta, list.min_confidence)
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
			const emails = Array.isArray(args.emails) && args.emails.length > 0 ? args.emails : (user.email ? [user.email] : [])
			let created = null
			try {
				const topics = args.topics !== undefined ? validateAndQualifyWatchlistTopics(args.topics, user) : []
				created = db.watchlists.create({
					user_id: user.id,
					name: args.name,
					topics: topics,
					emails: emails,
					channels: args.channels || ["email"],
					webhook_url: args.webhook_url || null,
					min_delta: args.min_delta !== undefined ? args.min_delta : null,
					min_confidence: args.min_confidence !== undefined ? args.min_confidence : null,
					debounce_ms: args.debounce_ms !== undefined ? args.debounce_ms : 15000,
					is_active: true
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
