import test from "node:test"
import assert from "node:assert/strict"
import { createSentinelServer } from "../server.js"
import { createDb } from "../db/index.js"

test("MCP Server Suite (Streamable HTTP, JSON-RPC, Magic-Link Auth, Tools)", async function (t) {
	const testDb = createDb(":memory:")
	const server = createSentinelServer({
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

	// Populate test topic & thesis
	testDb.topics.upsert({
		id: "NVDA",
		name: "NVIDIA Corporation",
		type: "EQUITY",
		queries_json: { tickers: ["NVDA"] }
	})
	testDb.theses.upsert({
		topic_id: "NVDA",
		score: 0.65,
		confidence: 0.92,
		thesis_summary: "Strong enterprise datacenter AI demand.",
		top_catalysts: ["Blackwell chip shipments", "Enterprise LLM adoption"]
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
		assert.ok(initData.result.capabilities.prompts)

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

	await t.test("MCP initialize and prompts/list & prompts/get return assistant workflow", async function () {
		const { createMcpHandler } = await import("../mcp.js")
		const handler = createMcpHandler({ db: testDb, appName: "Sentinel Test", appUrl: baseUrl })

		const initRes = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {}
		})
		assert.equal(initRes.id, 1)
		assert.ok(initRes.result.capabilities.prompts)
		assert.ok(initRes.result.capabilities.tools)

		const promptsList = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "prompts/list",
			params: {}
		})
		assert.ok(Array.isArray(promptsList.result.prompts))
		assert.equal(promptsList.result.prompts.length, 1)
		assert.equal(promptsList.result.prompts[0].name, "assistant")

		const promptGet = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "prompts/get",
			params: { name: "assistant" }
		})
		assert.ok(promptGet.result.messages[0].content.text.includes("Sentinel Test Topic Intelligence Assistant"))
		assert.ok(promptGet.result.messages[0].content.text.includes("Initialization Protocol"))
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
		assert.ok(toolNames.includes("list_topics"))
		assert.ok(toolNames.includes("get_topic_thesis"))
		assert.ok(toolNames.includes("list_watchlists"))
		assert.ok(toolNames.includes("create_watchlist"))
		assert.ok(toolNames.includes("update_watchlist"))
		assert.ok(toolNames.includes("delete_watchlist"))
		assert.ok(toolNames.includes("list_users"))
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
	})

	await t.test("MCP Domain Tools (topics, theses, watchlists)", async function () {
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

		// Get topic thesis with defaultToken
		const thesisCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "get_topic_thesis", arguments: { topic: "NVDA" } }
		}, authToken)
		const thesisData = JSON.parse(thesisCall.result.content[0].text)
		assert.equal(thesisData.topic.id, "NVDA")
		assert.equal(thesisData.thesis.score, 0.65)
		assert.equal(thesisData.thesis.thesis_summary, "Strong enterprise datacenter AI demand.")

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

		// Update watchlist (change name and notification channels) via MCP
		const updateWl = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: {
				name: "update_watchlist",
				arguments: {
					id: createdWl.id,
					name: "AI & Semi Equities",
					channels: ["email", "webhook"],
					webhook_url: "https://example.com/alerts",
					min_delta: 0.12,
					min_confidence: 0.88
				}
			}
		}, authToken)
		const updatedWl = JSON.parse(updateWl.result.content[0].text)
		assert.equal(updatedWl.name, "AI & Semi Equities")
		assert.deepEqual(updatedWl.channels, ["email", "webhook"])
		assert.equal(updatedWl.webhook_url, "https://example.com/alerts")
		assert.equal(updatedWl.min_delta, 0.12)
		assert.equal(updatedWl.min_confidence, 0.88)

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
					type: "CUSTOM",
					eval_mode: "signal",
					is_public: false,
					sources: ["rss:https://newyorkyimby.com/feed", "rss:https://www.brownstoner.com/feed/"],
					keywords: ["Topping Out", "Interior Renderings", "Façade Installation"]
				}
			}
		}, authToken)
		assert.equal(createTopicCall.result.isError, undefined)
		const createdTopic = JSON.parse(createTopicCall.result.content[0].text)
		assert.equal(createdTopic.id, "NYC_INTERIORS")
		assert.equal(createdTopic.eval_mode, "signal")
		assert.equal(createdTopic.is_public, false)
		assert.ok(createdTopic.sources.includes("rss:https://newyorkyimby.com/feed"))

		// Inspect topic types via list_topic_types tool (all types)
		const listTypesCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 109,
			method: "tools/call",
			params: {
				name: "list_topic_types",
				arguments: {}
			}
		}, authToken)
		assert.equal(listTypesCall.result.isError, undefined)
		const allTypesList = JSON.parse(listTypesCall.result.content[0].text)
		assert.ok(Array.isArray(allTypesList))
		assert.ok(allTypesList.length >= 5)

		// Inspect single topic type via list_topic_types
		const customPromptsCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 110,
			method: "tools/call",
			params: {
				name: "list_topic_types",
				arguments: { type: "CUSTOM", eval_mode: "sentiment" }
			}
		}, authToken)
		assert.equal(customPromptsCall.result.isError, undefined)
		const customPrompts = JSON.parse(customPromptsCall.result.content[0].text)
		assert.equal(customPrompts.type, "CUSTOM")
		assert.equal(customPrompts.eval_mode, "sentiment")
		assert.ok(customPrompts.prompts.routing_rules.includes("domain-specific catalysts"))
		assert.ok(customPrompts.prompts.evaluation_rules.includes("Evaluate user-defined"))

		const signalPromptsCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 111,
			method: "tools/call",
			params: {
				name: "list_topic_types",
				arguments: { type: "EQUITY", eval_mode: "signal" }
			}
		}, authToken)
		const signalPrompts = JSON.parse(signalPromptsCall.result.content[0].text)
		assert.equal(signalPrompts.type, "EQUITY")
		assert.equal(signalPrompts.eval_mode, "signal")
		assert.ok(signalPrompts.prompts.extract !== undefined)

		// Invalid topic type returns error
		const invalidCreateCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 112,
			method: "tools/call",
			params: {
				name: "create_topic",
				arguments: {
					id: "INVALID_MCP_TOPIC",
					type: "INVALID_TYPE"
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
			params: { name: "get_topic_thesis", arguments: { topic: "   " } }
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
		testDb.shifts.insert({
			topic_id: "PRIVATE_VAULT",
			owner_id: privateTopicData.owner_id,
			old_score: 0.1,
			new_score: 0.6,
			score_delta: 0.5,
			summary: "Exclusive private vault shift"
		})

		// Create another user session for isolation testing
		const secondUser = testDb.users.findOrCreateByEmail("mcp_other@market.io")
		const secondSession = testDb.sessions.create({ identifier: secondUser.email, channel: "email" })
		testDb.sessions.verify({ id: secondSession.id, userId: secondUser.id })
		const otherToken = secondSession.token

		// Other user can get thesis for public topic COMMUNITY_AI by simple id
		const publicThesisCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 21,
			method: "tools/call",
			params: { name: "get_topic_thesis", arguments: { topic: "COMMUNITY_AI" } }
		}, otherToken)
		assert.equal(publicThesisCall.result.isError, undefined)
		const publicData = JSON.parse(publicThesisCall.result.content[0].text)
		assert.equal(publicData.topic.id, "COMMUNITY_AI")

		// Other user cannot get thesis for private topic
		const privateThesisCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 22,
			method: "tools/call",
			params: { name: "get_topic_thesis", arguments: { topic: `${privateTopicData.owner_id}/PRIVATE_VAULT` } }
		}, otherToken)
		assert.equal(privateThesisCall.result.isError, true)

		// Other user does not see user 1's private shift in get_recent_shifts
		const otherShiftsCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 23,
			method: "tools/call",
			params: { name: "get_recent_shifts", arguments: {} }
		}, otherToken)
		assert.equal(otherShiftsCall.result.isError, undefined)
		const otherShifts = JSON.parse(otherShiftsCall.result.content[0].text)
		assert.ok(!otherShifts.some(function(s) { return s.topic_id === "PRIVATE_VAULT" }))

		// User 1 DOES see their own private shift in get_recent_shifts
		const user1ShiftsCall = await handler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 24,
			method: "tools/call",
			params: { name: "get_recent_shifts", arguments: {} }
		}, authToken)
		assert.equal(user1ShiftsCall.result.isError, undefined)
		const user1Shifts = JSON.parse(user1ShiftsCall.result.content[0].text)
		assert.ok(user1Shifts.some(function(s) { return s.topic_id === "PRIVATE_VAULT" }))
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
	})
})
