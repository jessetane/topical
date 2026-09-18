import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "../server.js"
import { createDb } from "../db/index.js"

test("MCP Server Suite (Streamable HTTP, JSON-RPC, Magic-Link Auth, Tools)", async function (t) {
	const testDb = createDb(":memory:")
	const server = createServer({
		db: testDb,
		appName: "Sentinel Test",
		appUrl: "http://127.0.0.1:9199",
		port: 9199,
		host: "127.0.0.1"
	})

	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`

	t.after(async function () {
		await server.close()
		testDb.close()
	})

	// Populate test topic & state
	testDb.topics.upsert({
		id: "NVDA",
		name: "NVIDIA Corporation",
		extends: "EQUITY",
		meta: { tickers: ["NVDA"] }
	})
	testDb.topicState.upsert({
		topic_id: "NVDA",
		score: 0.65,
		confidence: 0.92,
		thesis: "Strong enterprise datacenter AI demand.",
		top_drivers: ["Blackwell chip shipments", "Enterprise LLM adoption"]
	})

	// Streamable HTTP Transport (/mcp)
	await t.test("POST /mcp handles Streamable HTTP JSON-RPC directly and returns outputSchema for tools", async function () {
		const getRes = await fetch(`${baseUrl}/mcp`)
		assert.equal(getRes.status, 405)
		assert.equal(getRes.headers.get("allow"), "POST")

		const initRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 100,
				method: "initialize",
				params: {}
			})
		})
		assert.equal(initRes.status, 200)
		const initData = await initRes.json()
		assert.equal(initData.id, 100)
		assert.ok(initData.result.capabilities.tools)
		assert.equal(initData.result.capabilities.prompts, undefined)

		const toolsRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 101,
				method: "tools/list",
				params: {}
			})
		})
		assert.equal(toolsRes.status, 200)
		const toolsData = await toolsRes.json()
		assert.ok(toolsData.result.tools.length > 0)
		for (const tool of toolsData.result.tools) {
			assert.ok(tool.inputSchema, `Tool ${tool.name} must have inputSchema`)
			assert.ok(tool.outputSchema, `Tool ${tool.name} must have outputSchema`)
		}
	})

	await t.test("MCP tools/list returns list of registered tools", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		const res = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/list",
			params: {}
		})
		assert.equal(res.id, 5)
		assert.ok(Array.isArray(res.result.tools))
		const toolNames = res.result.tools.map(function (tool) { return tool.name })
		assert.ok(toolNames.includes("request_signin"))
		assert.ok(toolNames.includes("poll_signin"))
		assert.ok(toolNames.includes("auth_status"))
		assert.ok(toolNames.includes("list_sessions"))
		assert.ok(toolNames.includes("delete_session"))
		assert.ok(toolNames.includes("list_topics"))
		assert.ok(toolNames.includes("get_topic"))
		assert.ok(toolNames.includes("get_topic_state"))
		assert.ok(toolNames.includes("list_templates"))
		assert.ok(!toolNames.includes("list_topic_types"))
		assert.ok(toolNames.includes("list_watchlists"))
		assert.ok(toolNames.includes("get_watchlist"))
		assert.ok(toolNames.includes("create_watchlist"))
		assert.ok(toolNames.includes("update_watchlist"))
		assert.ok(toolNames.includes("delete_watchlist"))
		assert.ok(toolNames.includes("list_sources"))
		assert.ok(toolNames.includes("get_source"))
		assert.ok(toolNames.includes("create_source"))
		assert.ok(toolNames.includes("update_source"))
		assert.ok(toolNames.includes("delete_source"))
		assert.ok(toolNames.includes("get_shifts"))
		assert.ok(toolNames.includes("get_entities"))
		assert.ok(toolNames.includes("list_users"))
		assert.ok(toolNames.includes("get_user"))
		assert.ok(toolNames.includes("update_user"))
		assert.ok(toolNames.includes("grant_capability"))
		assert.ok(toolNames.includes("revoke_capability"))
		assert.ok(toolNames.includes("set_capabilities"))
	})

	let authToken = null
	let pollSessionId = null

	await t.test("MCP Magic Link Auth Flow via Tools", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		// Check auth status (unauthenticated)
		const unauth = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "auth_status", arguments: {} }
		})
		const unauthPayload = JSON.parse(unauth.result.content[0].text)
		assert.equal(unauthPayload.authenticated, false)
		assert.equal(unauthPayload.mode, "public")

		// 1. Request signin
		const signinCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "request_signin", arguments: { email: "trader@market.io" } }
		})
		const signinPayload = JSON.parse(signinCall.result.content[0].text)
		assert.equal(signinPayload.status, "pending")
		assert.ok(signinPayload.sessionId)
		pollSessionId = signinPayload.sessionId

		// 2. Poll before verification -> pending
		const pendingPoll = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "poll_signin", arguments: { sessionId: pollSessionId } }
		})
		const pendingPayload = JSON.parse(pendingPoll.result.content[0].text)
		assert.equal(pendingPayload.status, "pending")

		// 3. Simulate user clicking magic link via POST /api/verify/:id
		const verifyRes = await fetch(`${baseUrl}/api/verify/${pollSessionId}`, {
			method: "POST",
			headers: { "accept": "application/json" }
		})
		assert.equal(verifyRes.status, 200)

		// 4. Poll again -> verified with token!
		const verifiedPoll = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: "poll_signin", arguments: { sessionId: pollSessionId } }
		})
		const verifiedPayload = JSON.parse(verifiedPoll.result.content[0].text)
		assert.equal(verifiedPayload.status, "verified")
		assert.ok(verifiedPayload.token)
		assert.equal(verifiedPayload.email, "trader@market.io")
		authToken = verifiedPayload.token

		// 5. Auth status is now authenticated
		const authStatus = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: { name: "auth_status", arguments: {} }
		}, authToken)
		const authStatusPayload = JSON.parse(authStatus.result.content[0].text)
		assert.equal(authStatusPayload.authenticated, true)
		assert.equal(authStatusPayload.user.email, "trader@market.io")

		// 6. List sessions via MCP
		const listSessCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 61,
			method: "tools/call",
			params: { name: "list_sessions", arguments: {} }
		}, authToken)
		assert.equal(listSessCall.result.isError, undefined)
		const sessionsPayload = JSON.parse(listSessCall.result.content[0].text)
		assert.ok(Array.isArray(sessionsPayload))
		assert.equal(sessionsPayload.length, 1)

		// Create a second session for this user to test delete_session
		const traderUserObj = testDb.users.getByEmail("trader@market.io")
		const extraSession = testDb.sessions.create({ identifier: "trader@market.io" })
		testDb.sessions.verify({ id: extraSession.id, userId: traderUserObj.id })

		const listSessAfter = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 62,
			method: "tools/call",
			params: { name: "list_sessions", arguments: {} }
		}, authToken)
		const sessionsAfter = JSON.parse(listSessAfter.result.content[0].text)
		assert.equal(sessionsAfter.length, 2)

		// Delete second session via delete_session tool
		const delSessCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 63,
			method: "tools/call",
			params: { name: "delete_session", arguments: { sessionId: extraSession.id } }
		}, authToken)
		assert.equal(delSessCall.result.isError, undefined)
		const delSessPayload = JSON.parse(delSessCall.result.content[0].text)
		assert.equal(delSessPayload.ok, true)
		assert.equal(delSessPayload.deleted, extraSession.id)
	})

	await t.test("MCP Domain Tools (topics, topic_state, watchlists)", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		// List topics with defaultToken
		const topicsCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "list_topics", arguments: {} }
		}, authToken)
		const topics = JSON.parse(topicsCall.result.content[0].text)
		assert.ok(Array.isArray(topics))
		const nvda = topics.find(function (t) { return t.id === "NVDA" })
		assert.ok(nvda)
		assert.equal(nvda.score, 0.65)

		// Get topic definition with get_topic
		const topicCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 79,
			method: "tools/call",
			params: { name: "get_topic", arguments: { topic: "NVDA" } }
		}, authToken)
		const topicData = JSON.parse(topicCall.result.content[0].text)
		assert.equal(topicData.id, "NVDA")

		// Get topic state with get_topic_state
		const stateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "get_topic_state", arguments: { topic: "NVDA" } }
		}, authToken)
		const stateData = JSON.parse(stateCall.result.content[0].text)
		assert.equal(stateData.topic_id, "NVDA")
		assert.equal(stateData.score, 0.65)
		assert.equal(stateData.thesis, "Strong enterprise datacenter AI demand.")

		// Get topic with state included
		const topicWithStateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 80,
			method: "tools/call",
			params: { name: "get_topic", arguments: { topic: "NVDA", include: "state" } }
		}, authToken)
		const topicWithStateData = JSON.parse(topicWithStateCall.result.content[0].text)
		assert.equal(topicWithStateData.topic.id, "NVDA")
		assert.equal(topicWithStateData.state.score, 0.65)

		// Unentitled user attempts to create watchlist -> returns isError
		const unauthWl = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 85,
			method: "tools/call",
			params: {
				name: "create_watchlist",
				arguments: {
					name: "AI Equities",
					topics: ["NVDA"]
				}
			}
		}, authToken)
		assert.equal(unauthWl.result.isError, true)
		assert.match(unauthWl.result.content[0].text, /paid account/)

		// Grant 'paid' capability to user
		const traderUser = testDb.users.getByEmail("trader@market.io")
		testDb.users.grantCapability(traderUser.id, "paid")

		// Create watchlist via MCP using paid user authToken
		const createWl = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 9,
			method: "tools/call",
			params: {
				name: "create_watchlist",
				arguments: {
					name: "AI Equities",
					topics: ["NVDA"]
				}
			}
		}, authToken)
		const createdWl = JSON.parse(createWl.result.content[0].text)
		assert.equal(createdWl.name, "AI Equities")

		// Update watchlist (change name and notification destinations/triggers) via MCP
		const updateWl = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: {
				name: "update_watchlist",
				arguments: {
					id: createdWl.id,
					name: "AI & Semi Equities",
					destinations: { emails: ["trader@market.io"], webhooks: ["https://example.com/alerts"] },
					triggers: { min_delta: 0.12, min_confidence: 0.88 }
				}
			}
		}, authToken)
		const updatedWl = JSON.parse(updateWl.result.content[0].text)
		assert.equal(updatedWl.name, "AI & Semi Equities")
		assert.deepEqual(updatedWl.destinations.webhooks, ["https://example.com/alerts"])
		assert.equal(updatedWl.triggers.min_delta, 0.12)
		assert.equal(updatedWl.triggers.min_confidence, 0.88)

		// Get watchlist via get_watchlist tool
		const getWlCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 101,
			method: "tools/call",
			params: {
				name: "get_watchlist",
				arguments: { id: createdWl.id }
			}
		}, authToken)
		assert.equal(getWlCall.result.isError, undefined)
		const fetchedWl = JSON.parse(getWlCall.result.content[0].text)
		assert.equal(fetchedWl.id, createdWl.id)
		assert.equal(fetchedWl.name, "AI & Semi Equities")

		// Create custom topic via MCP
		const createTopicCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: {
				name: "create_topic",
				arguments: {
					id: "NYC_INTERIORS",
					name: "NYC Interior Design Leads",
					extends: "CUSTOM",
					is_public: false,
					sources: ["https://newyorkyimby.com/feed", "https://www.brownstoner.com/feed/"],
					keywords: ["Topping Out", "Interior Renderings", "Façade Installation"],
					analysis: { match: "Extract interior design leads" }
				}
			}
		}, authToken)
		assert.equal(createTopicCall.result.isError, undefined)
		const createdTopic = JSON.parse(createTopicCall.result.content[0].text)
		assert.equal(createdTopic.id, "NYC_INTERIORS")
		assert.equal(createdTopic.is_public, false)
		assert.ok(createdTopic.sources.includes("https://newyorkyimby.com/feed"))

		// Inspect topic templates via list_templates tool
		const listTemplatesCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 109,
			method: "tools/call",
			params: {
				name: "list_templates",
				arguments: {}
			}
		}, authToken)
		assert.equal(listTemplatesCall.result.isError, undefined)
		const allTemplatesList = JSON.parse(listTemplatesCall.result.content[0].text)
		assert.ok(Array.isArray(allTemplatesList))
		assert.ok(allTemplatesList.length >= 2)

		// Inspect single topic template via list_templates
		const macroTemplateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 110,
			method: "tools/call",
			params: {
				name: "list_templates",
				arguments: { template: "MACRO" }
			}
		}, authToken)
		assert.equal(macroTemplateCall.result.isError, undefined)
		const macroTemplate = JSON.parse(macroTemplateCall.result.content[0].text)
		assert.equal(macroTemplate.id, "MACRO")
		assert.ok(macroTemplate.analysis.score_delta.length > 0)

		const equityTemplateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 111,
			method: "tools/call",
			params: {
				name: "list_templates",
				arguments: { template: "EQUITY" }
			}
		}, authToken)
		const equityTemplate = JSON.parse(equityTemplateCall.result.content[0].text)
		assert.equal(equityTemplate.id, "EQUITY")
		assert.ok(equityTemplate.analysis.score_delta !== undefined)
		assert.deepEqual(equityTemplate.meta, { tickers: ["{ticker}"] })

		// Extending template without expected meta parameters returns error
		const missingMetaCreateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 1111,
			method: "tools/call",
			params: {
				name: "create_topic",
				arguments: {
					id: "INCOMPLETE_EQUITY_MCP",
					extends: "EQUITY"
				}
			}
		}, authToken)
		assert.equal(missingMetaCreateCall.result.isError, true)
		assert.ok(missingMetaCreateCall.result.content[0].text.includes("which expects meta parameters"))

		// Invalid topic template returns error
		const invalidCreateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 112,
			method: "tools/call",
			params: {
				name: "create_topic",
				arguments: {
					id: "INVALID_MCP_TOPIC",
					extends: "NON_EXISTENT_TEMPLATE"
				}
			}
		}, authToken)
		assert.equal(invalidCreateCall.result.isError, true)

		// Update custom topic via MCP (using unprefixed topic reference)
		const updateTopicCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 12,
			method: "tools/call",
			params: {
				name: "update_topic",
				arguments: {
					topic: "NYC_INTERIORS",
					name: "NYC Interior Design Leads (Updated)",
					keywords: ["Topping Out", "Interior Renderings", "Façade Installation", "Sales Gallery"]
				}
			}
		}, authToken)
		assert.equal(updateTopicCall.result.isError, undefined)
		const updatedTopic = JSON.parse(updateTopicCall.result.content[0].text)
		assert.equal(updatedTopic.name, "NYC Interior Design Leads (Updated)")
		assert.ok(updatedTopic.keywords.includes("Sales Gallery"))

		// List topics should now include NYC_INTERIORS for this user
		const listTopicsAfter = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 13,
			method: "tools/call",
			params: { name: "list_topics", arguments: {} }
		}, authToken)
		const topicsAfter = JSON.parse(listTopicsAfter.result.content[0].text)
		const found = topicsAfter.find(function(t) { return t.id === "NYC_INTERIORS" })
		assert.ok(found)
		assert.equal(found.name, "NYC Interior Design Leads (Updated)")

		// Non-admin cannot update or delete default topic
		const hackedUpdateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 14,
			method: "tools/call",
			params: {
				name: "update_topic",
				arguments: {
					topic: "SPY",
					name: "Hacked Default SPY"
				}
			}
		}, authToken)
		assert.equal(hackedUpdateCall.result.isError, true)

		const hackedDeleteCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 15,
			method: "tools/call",
			params: {
				name: "delete_topic",
				arguments: {
					topic: "SPY"
				}
			}
		}, authToken)
		assert.equal(hackedDeleteCall.result.isError, true)

		// Test updating via tilde prefix
		const tildeUpdateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 155,
			method: "tools/call",
			params: {
				name: "update_topic",
				arguments: {
					topic: "~/NYC_INTERIORS",
					name: "NYC Interior Design Leads (Tilde Updated)"
				}
			}
		}, authToken)
		assert.equal(tildeUpdateCall.result.isError, undefined)
		const tildeUpdated = JSON.parse(tildeUpdateCall.result.content[0].text)
		assert.equal(tildeUpdated.name, "NYC Interior Design Leads (Tilde Updated)")

		// Delete custom topic via MCP (using unprefixed topic reference)
		const deleteTopicCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 16,
			method: "tools/call",
			params: {
				name: "delete_topic",
				arguments: {
					topic: "NYC_INTERIORS"
				}
			}
		}, authToken)
		assert.equal(deleteTopicCall.result.isError, undefined)
		const deleteData = JSON.parse(deleteTopicCall.result.content[0].text)
		assert.equal(deleteData.ok, true)

		// Missing topic parameter handling
		const emptyDeleteCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 17,
			method: "tools/call",
			params: { name: "delete_topic", arguments: {} }
		}, authToken)
		assert.equal(emptyDeleteCall.result.isError, true)

		const emptyThesisCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 18,
			method: "tools/call",
			params: { name: "get_topic_state", arguments: { topic: "   " } }
		}, authToken)
		assert.equal(emptyThesisCall.result.isError, true)

		// User 1 creates a public custom topic and a private custom topic
		const createPublicTopicCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 19,
			method: "tools/call",
			params: {
				name: "create_topic",
				arguments: {
					id: "COMMUNITY_AI",
					name: "Community AI Alpha",
					type: "CUSTOM",
					is_public: true
				}
			}
		}, authToken)
		assert.equal(createPublicTopicCall.result.isError, undefined)

		const createPrivateTopicCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 20,
			method: "tools/call",
			params: {
				name: "create_topic",
				arguments: {
					id: "PRIVATE_VAULT",
					name: "Private Strategy",
					type: "CUSTOM",
					is_public: false
				}
			}
		}, authToken)
		assert.equal(createPrivateTopicCall.result.isError, undefined)
		const privateTopicData = JSON.parse(createPrivateTopicCall.result.content[0].text)

		// Insert shift for private topic
		testDb.logs.insert({
			event: "analysis",
			topic_id: "PRIVATE_VAULT",
			owner_id: privateTopicData.owner_id,
			old_score: 0.1,
			new_score: 0.6,
			score_delta: 0.5,
			reason: "Exclusive private vault shift"
		})

		// Create another user session for isolation testing
		const secondUser = testDb.users.findOrCreateByEmail("mcp_other@market.io")
		const secondSession = testDb.sessions.create({ identifier: secondUser.email, channel: "email" })
		testDb.sessions.verify({ id: secondSession.id, userId: secondUser.id })
		const otherToken = secondSession.token

		// Other user can get public topic definition and state for COMMUNITY_AI by simple id
		const publicTopicCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 209,
			method: "tools/call",
			params: { name: "get_topic", arguments: { topic: "COMMUNITY_AI" } }
		}, otherToken)
		assert.equal(publicTopicCall.result.isError, undefined)
		const publicTopicResult = JSON.parse(publicTopicCall.result.content[0].text)
		assert.equal(publicTopicResult.id, "COMMUNITY_AI")

		const publicThesisCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 21,
			method: "tools/call",
			params: { name: "get_topic_state", arguments: { topic: "COMMUNITY_AI" } }
		}, otherToken)
		assert.equal(publicThesisCall.result.isError, undefined)
		const publicData = JSON.parse(publicThesisCall.result.content[0].text)
		assert.equal(publicData.topic_id, "COMMUNITY_AI")

		// Other user cannot get state for private topic
		const privateThesisCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 22,
			method: "tools/call",
			params: { name: "get_topic_state", arguments: { topic: `${privateTopicData.owner_id}/PRIVATE_VAULT` } }
		}, otherToken)
		assert.equal(privateThesisCall.result.isError, true)

		// Other user does not see user 1's private log in get_logs
		const otherLogsCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 23,
			method: "tools/call",
			params: { name: "get_logs", arguments: {} }
		}, otherToken)
		assert.equal(otherLogsCall.result.isError, undefined)
		const otherLogs = JSON.parse(otherLogsCall.result.content[0].text)
		assert.ok(!otherLogs.some(function(s) { return s.topic_id === "PRIVATE_VAULT" }))

		// User 1 DOES see their own private log in get_logs
		const user1LogsCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 24,
			method: "tools/call",
			params: { name: "get_logs", arguments: {} }
		}, authToken)
		assert.equal(user1LogsCall.result.isError, undefined)
		const user1Logs = JSON.parse(user1LogsCall.result.content[0].text)
		assert.ok(user1Logs.some(function(s) { return s.topic_id === "PRIVATE_VAULT" }))
	})

	await t.test("MCP User Capability Management Suite (list_users, grant_capability, revoke_capability, set_capabilities)", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		process.env.ADMIN_API_KEY = "test-admin-secret"
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl, adminKey: "test-admin-secret" })

		// Create target user
		const targetUser = testDb.users.findOrCreateByEmail("mcp_target@market.io")

		// 1. Non-admin cannot list users
		const unauthList = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 30,
			method: "tools/call",
			params: { name: "list_users", arguments: {} }
		}, authToken)
		assert.equal(unauthList.result.isError, true)
		assert.ok(unauthList.result.content[0].text.includes("Forbidden"))

		// 2. Admin lists users
		const adminList = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 31,
			method: "tools/call",
			params: { name: "list_users", arguments: {} }
		}, "test-admin-secret")
		assert.equal(adminList.result.isError, undefined)
		const userList = JSON.parse(adminList.result.content[0].text)
		assert.ok(Array.isArray(userList))
		assert.ok(userList.some(function(u) { return u.email === "mcp_target@market.io" }))

		// 3. Non-admin cannot grant capability
		const nonAdminGrant = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 32,
			method: "tools/call",
			params: {
				name: "grant_capability",
				arguments: { user: "mcp_target@market.io", capability: "admin" }
			}
		}, authToken)
		assert.equal(nonAdminGrant.result.isError, true)

		// 4. Admin grants capability
		const adminGrant = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 33,
			method: "tools/call",
			params: {
				name: "grant_capability",
				arguments: { user: "mcp_target@market.io", capability: "admin" }
			}
		}, "test-admin-secret")
		assert.equal(adminGrant.result.isError, undefined)
		const grantedData = JSON.parse(adminGrant.result.content[0].text)
		assert.ok(grantedData.capabilities.includes("admin"))

		// 5. Admin sets capabilities
		const adminSet = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 34,
			method: "tools/call",
			params: {
				name: "set_capabilities",
				arguments: { user: targetUser.id, capabilities: ["admin", "analyst"] }
			}
		}, "test-admin-secret")
		assert.equal(adminSet.result.isError, undefined)
		const setData = JSON.parse(adminSet.result.content[0].text)
		assert.ok(setData.capabilities.includes("admin"))
		assert.ok(setData.capabilities.includes("analyst"))

		// 6. Admin revokes capability
		const adminRevoke = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 35,
			method: "tools/call",
			params: {
				name: "revoke_capability",
				arguments: { user: "mcp_target@market.io", capability: "admin" }
			}
		}, "test-admin-secret")
		assert.equal(adminRevoke.result.isError, undefined)
		const revokedData = JSON.parse(adminRevoke.result.content[0].text)
		assert.ok(!revokedData.capabilities.includes("admin"))
		assert.ok(revokedData.capabilities.includes("analyst"))

		// 7. Non-existent user returns error
		const notFoundCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 36,
			method: "tools/call",
			params: {
				name: "grant_capability",
				arguments: { user: "does-not-exist@example.com", capability: "admin" }
			}
		}, "test-admin-secret")
		assert.equal(notFoundCall.result.isError, true)
		assert.ok(notFoundCall.result.content[0].text.includes("User not found"))

		// 8. User gets own profile via get_user
		const getUserSelf = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 37,
			method: "tools/call",
			params: { name: "get_user", arguments: {} }
		}, authToken)
		assert.equal(getUserSelf.result.isError, undefined)
		const userSelfData = JSON.parse(getUserSelf.result.content[0].text)
		assert.equal(userSelfData.email, "trader@market.io")

		// 9. User updates own username via update_user
		const updateSelf = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 38,
			method: "tools/call",
			params: { name: "update_user", arguments: { username: "trader_pro" } }
		}, authToken)
		assert.equal(updateSelf.result.isError, undefined)
		const updatedSelfData = JSON.parse(updateSelf.result.content[0].text)
		assert.equal(updatedSelfData.username, "trader_pro")

		// 10. Admin gets another user by ID via get_user
		const adminGetUser = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 39,
			method: "tools/call",
			params: { name: "get_user", arguments: { id: targetUser.id } }
		}, "test-admin-secret")
		assert.equal(adminGetUser.result.isError, undefined)
		const adminGetUserData = JSON.parse(adminGetUser.result.content[0].text)
		assert.equal(adminGetUserData.email, "mcp_target@market.io")
	})

	await t.test("MCP Extended Tools (sources, ingestion, entity extraction)", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl, adminKey: "test-admin-secret" })

		// 1. Create source via MCP
		const createSrc = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 40,
			method: "tools/call",
			params: {
				name: "create_source",
				arguments: {
					id: "reuters_wire",
					name: "Reuters Wire",
					mode: "push",
					url: "https://reuters.com/wire/rss",
					is_public: true
				}
			}
		}, authToken)
		assert.equal(createSrc.result.isError, undefined)
		const srcData = JSON.parse(createSrc.result.content[0].text)
		assert.equal(srcData.id, "reuters_wire")

		// 2. List sources
		const listSrc = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 41,
			method: "tools/call",
			params: {
				name: "list_sources",
				arguments: {}
			}
		}, authToken)
		assert.equal(listSrc.result.isError, undefined)
		const sourcesList = JSON.parse(listSrc.result.content[0].text)
		assert.ok(sourcesList.some(function(s) { return s.id === "reuters_wire" }))

		// 2b. Update source
		const updateSrc = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 411,
			method: "tools/call",
			params: {
				name: "update_source",
				arguments: {
					id: "reuters_wire",
					name: "Reuters Wire (Updated)"
				}
			}
		}, authToken)
		assert.equal(updateSrc.result.isError, undefined)
		const updatedSrcData = JSON.parse(updateSrc.result.content[0].text)
		assert.equal(updatedSrcData.name, "Reuters Wire (Updated)")

		// 3. Ingest article via MCP
		const ingestRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 42,
			method: "tools/call",
			params: {
				name: "ingest_article",
				arguments: {
					title: "NVIDIA announces new AI chips",
					content: "NVIDIA launched next-generation datacenter GPUs.",
					url: "https://reuters.com/tech/nvidia-ai-chips",
					source: "reuters_wire"
				}
			}
		}, authToken)
		assert.equal(ingestRes.result.isError, undefined)
		const ingestData = JSON.parse(ingestRes.result.content[0].text)
		assert.equal(ingestData.ok, true)

		// 4. Insert evaluation log with extracted entities
		testDb.logs.insert({
			event: "analysis",
			article_id: ingestData.id,
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.65,
			new_score: 0.75,
			score_delta: 0.10,
			reason: "Positive GPU announcement",
			entities: [{ name: "Blackwell", type: "PRODUCT" }]
		})

		// 5. Get topic logs via MCP
		const entitiesRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 43,
			method: "tools/call",
			params: {
				name: "get_logs",
				arguments: { topic: "NVDA", event: "analysis" }
			}
		}, authToken)
		assert.equal(entitiesRes.result.isError, undefined)
		const entitiesData = JSON.parse(entitiesRes.result.content[0].text)
		assert.ok(Array.isArray(entitiesData))
		assert.ok(entitiesData.length > 0)
		assert.equal(entitiesData[0].entities[0].name, "Blackwell")

		// 5b. Get source by ID via get_source
		const getSrcRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 431,
			method: "tools/call",
			params: {
				name: "get_source",
				arguments: { id: "reuters_wire" }
			}
		}, authToken)
		assert.equal(getSrcRes.result.isError, undefined)
		const getSrcData = JSON.parse(getSrcRes.result.content[0].text)
		assert.equal(getSrcData.id, "reuters_wire")
		assert.equal(getSrcData.name, "Reuters Wire (Updated)")

		// 5c. Get entities for topic via get_entities
		const getEntitiesRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 432,
			method: "tools/call",
			params: {
				name: "get_entities",
				arguments: { topic: "NVDA" }
			}
		}, authToken)
		assert.equal(getEntitiesRes.result.isError, undefined)
		const entitiesTopicData = JSON.parse(getEntitiesRes.result.content[0].text)
		assert.ok(Array.isArray(entitiesTopicData))
		assert.ok(entitiesTopicData.some(function (row) { return row.entities && row.entities.some(function (e) { return e.name === "Blackwell" }) }))

		// 5d. Get shifts for topic via get_shifts
		const getShiftsRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 433,
			method: "tools/call",
			params: {
				name: "get_shifts",
				arguments: { topic: "NVDA" }
			}
		}, authToken)
		assert.equal(getShiftsRes.result.isError, undefined)
		const shiftsData = JSON.parse(getShiftsRes.result.content[0].text)
		assert.ok(Array.isArray(shiftsData))
		assert.ok(shiftsData.length > 0)

		// 6. Delete source via MCP
		const delSrc = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 44,
			method: "tools/call",
			params: {
				name: "delete_source",
				arguments: { id: "reuters_wire" }
			}
		}, authToken)
		assert.equal(delSrc.result.isError, undefined)
	})

	await t.test("MCP get_logs Lifecycle Stage Inspection Suite", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl, adminKey: "test-admin-secret" })

		// Populate logs across different stages
		const articleId = "art_trace_123"
		const now = Date.now()

		// Ingest article
		testDb.articles.insert({
			id: articleId,
			title: "Quantum Leap in AI Acceleration",
			url: "https://news.example.com/ai-accel",
			source: "tech_feed",
			content: "Breakthrough quantum accelerator improves LLM compute by 10x.",
			published_at: now
		})

		// Stage 1: Routing log
		testDb.logs.insert({
			event: "routing",
			article_id: articleId,
			topic_id: "NVDA",
			owner_id: "",
			matched: 1,
			metadata_json: { score: 0.92, reason: "Keyword AI and accelerator matched" },
			created_at: now - 3000
		})

		// Stage 2: Analysis log (processing entities + analysis delta)
		testDb.logs.insert({
			event: "analysis",
			article_id: articleId,
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.5,
			new_score: 0.8,
			score_delta: 0.3,
			reason: "Strong commercial impact for datacenter market",
			entities: [{ name: "Quantum-1", type: "HARDWARE" }],
			created_at: now - 1000
		})

		// Another article for processing gate test
		const gatedArtId = "art_gated_456"
		testDb.articles.insert({
			id: gatedArtId,
			title: "Unrelated Consumer Article",
			url: "https://news.example.com/unrelated",
			source: "tech_feed",
			content: "Smart electric kettle announcement.",
			published_at: now
		})
		testDb.logs.insert({
			event: "routing",
			article_id: gatedArtId,
			topic_id: "NVDA",
			owner_id: "",
			matched: 1,
			metadata_json: { score: 0.5 },
			created_at: now - 2500
		})
		testDb.logs.insert({
			event: "analysis",
			article_id: gatedArtId,
			topic_id: "NVDA",
			owner_id: "",
			matched: 0,
			old_score: 0.5,
			new_score: 0.5,
			score_delta: 0,
			reason: "Analysis: criteria not matched for datacenter topic",
			entities: null,
			created_at: now - 2000
		})

		// Stage 3: Synthesis log (composite rollup / thesis update)
		testDb.logs.insert({
			event: "synthesis",
			article_id: null,
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.5,
			new_score: 0.8,
			score_delta: 0.3,
			reason: "Drift threshold exceeded (+0.30) triggering thesis synthesis",
			entities: null,
			created_at: now
		})

		// 1. Query all stages for the specific article
		const traceRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 50,
			method: "tools/call",
			params: {
				name: "get_logs",
				arguments: { article_id: articleId, stage: "all" }
			}
		}, authToken)
		assert.equal(traceRes.result.isError, undefined)
		const traceLogs = JSON.parse(traceRes.result.content[0].text)
		assert.ok(traceLogs.length >= 2)
		assert.ok(traceLogs.some(function (l) { return l.event === "routing" && l.matched === true }))
		assert.ok(traceLogs.some(function (l) { return l.article_id === articleId && l.score_delta === 0.3 }))

		// 2. Query routing logs specifically
		const routingRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 51,
			method: "tools/call",
			params: {
				name: "get_logs",
				arguments: { topic: "NVDA", event: "routing" }
			}
		}, authToken)
		assert.equal(routingRes.result.isError, undefined)
		const routingLogs = JSON.parse(routingRes.result.content[0].text)
		assert.ok(routingLogs.length > 0)
		assert.equal(routingLogs[0].event, "routing")
		assert.equal(routingLogs[0].topic_id, "NVDA")

		// 3. Query analysis logs with min_delta filter
		const deltaRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 52,
			method: "tools/call",
			params: {
				name: "get_logs",
				arguments: { topic: "NVDA", event: "analysis", min_delta: 0.2 }
			}
		}, authToken)
		assert.equal(deltaRes.result.isError, undefined)
		const deltaLogs = JSON.parse(deltaRes.result.content[0].text)
		assert.ok(deltaLogs.length > 0)
		assert.ok(deltaLogs.every(function (l) { return Math.abs(l.score_delta) >= 0.2 }))

		// 4. Query synthesis logs specifically
		const synthRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 53,
			method: "tools/call",
			params: {
				name: "get_logs",
				arguments: { topic: "NVDA", event: "synthesis" }
			}
		}, authToken)
		assert.equal(synthRes.result.isError, undefined)
		const synthLogs = JSON.parse(synthRes.result.content[0].text)
		assert.ok(synthLogs.length > 0)
		assert.equal(synthLogs[0].event, "synthesis")
		assert.equal(synthLogs[0].article_id, null)

		// 5. Pagination (limit and offset)
		const pagedRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 54,
			method: "tools/call",
			params: {
				name: "get_logs",
				arguments: { topic: "NVDA", limit: 2, offset: 0 }
			}
		}, authToken)
		assert.equal(pagedRes.result.isError, undefined)
		const pagedLogs = JSON.parse(pagedRes.result.content[0].text)
		assert.equal(pagedLogs.length, 2)
	})

	await t.test("get_articles tool returns all ingested articles by default with pagination, and filters by topic", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })
		testDb.articles.insert({
			id: "art_unrouted_mcp_1",
			title: "Unrouted Global Macro Story",
			content: "General economy notes",
			published_at: 1700000000000,
			source: "Reuters"
		})
		testDb.articles.insert({
			id: "art_nvda_mcp_2",
			title: "NVIDIA Next Gen AI Chips",
			content: "Blackwell chip details",
			published_at: 1700000005000,
			source: "Bloomberg"
		})
		testDb.logs.insert({
			event: "routing",
			article_id: "art_nvda_mcp_2",
			topic_id: "NVDA",
			owner_id: "",
			matched: 1,
			created_at: 1700000005000
		})
		const allRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 60,
			method: "tools/call",
			params: {
				name: "get_articles",
				arguments: { limit: 10 }
			}
		}, authToken)
		assert.equal(allRes.result.isError, undefined)
		const allArticles = JSON.parse(allRes.result.content[0].text)
		assert.ok(allArticles.some(function (a) { return a.id === "art_unrouted_mcp_1" }))
		assert.ok(allArticles.some(function (a) { return a.id === "art_nvda_mcp_2" }))
		const page1Res = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 61,
			method: "tools/call",
			params: {
				name: "get_articles",
				arguments: { limit: 1, offset: 0 }
			}
		}, authToken)
		const page1 = JSON.parse(page1Res.result.content[0].text)
		assert.equal(page1.length, 1)
		const topicRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 62,
			method: "tools/call",
			params: {
				name: "get_articles",
				arguments: { topic: "NVDA", limit: 10 }
			}
		}, authToken)
		assert.equal(topicRes.result.isError, undefined)
		const topicArticles = JSON.parse(topicRes.result.content[0].text)
		assert.ok(topicArticles.some(function (a) { return a.id === "art_nvda_mcp_2" }))
		assert.ok(!topicArticles.some(function (a) { return a.id === "art_unrouted_mcp_1" }))
	})

	await t.test("MCP backfill_topic: enforces ownership permissions and runs on-demand backfill", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const mockEngine = {
			backfillTopic: async function(topicQualified, options) {
				return {
					ok: true,
					topic: topicQualified,
					window: options.duration,
					total_fetched: 5,
					total_inserted: 2,
					total_routed: 2,
					total_scored: 2,
					thesis: { score: 0.8, confidence: 0.9, thesis: "Backfill thesis" }
				}
			}
		}
		const handler = createMcpHandler({ db: testDb, engine: mockEngine, appName: "Sentinel Test", appUrl: baseUrl })

		// Non-admin attempting to backfill public/shared topic -> Forbidden
		const sharedBackfillRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 70,
			method: "tools/call",
			params: {
				name: "backfill_topic",
				arguments: { topic: "NVDA" }
			}
		}, authToken)
		assert.equal(sharedBackfillRes.result.isError, true)
		assert.match(sharedBackfillRes.result.content[0].text, /Only admins can backfill shared\/public topics/)

		// Create user-owned private topic
		const user = testDb.users.getByEmail("trader@market.io")
		testDb.topics.upsert({
			id: "my_tech",
			owner_id: user.id,
			name: "Trader Tech",
			extends: "EQUITY"
		})

		// Topic owner backfills their private topic -> Success
		const ownerBackfillRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 71,
			method: "tools/call",
			params: {
				name: "backfill_topic",
				arguments: { topic: "my_tech", duration: "3d" }
			}
		}, authToken)
		assert.equal(ownerBackfillRes.result.isError, undefined)
		const backfillData = JSON.parse(ownerBackfillRes.result.content[0].text)
		assert.equal(backfillData.ok, true)
		assert.equal(backfillData.total_scored, 2)

		// Admin user backfills public topic -> Success
		testDb.users.grantCapability(user.id, "admin")
		const adminBackfillRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 72,
			method: "tools/call",
			params: {
				name: "backfill_topic",
				arguments: { topic: "NVDA", duration: "5d" }
			}
		}, authToken)
		assert.equal(adminBackfillRes.result.isError, undefined)
		const adminBackfillData = JSON.parse(adminBackfillRes.result.content[0].text)
		assert.equal(adminBackfillData.ok, true)
		assert.equal(adminBackfillData.topic, "NVDA")
	})
})

