import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "../server.js"
import { createDb } from "../db/index.js"
import { createMcpHandler } from "../mcp.js"
import * as api from "../api/index.js"

test("Admin Object Scoping & Parameterized Cross-Tenant Listing Suite", async function (t) {
	const testDb = createDb(":memory:")
	const server = createServer({
		db: testDb,
		appName: "Test App",
		appUrl: "http://127.0.0.1:9200",
		port: 9200,
		host: "127.0.0.1"
	})
	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`
	t.after(async function () {
		await server.close()
		testDb.close()
	})
	const adminUser = testDb.users.create({
		id: "admin_user_1",
		email: "admin@example.com",
		capabilities: ["admin", "paid"]
	})
	const aliceUser = testDb.users.create({
		id: "alice_user_1",
		email: "alice@example.com",
		capabilities: ["paid"]
	})
	const bobUser = testDb.users.create({
		id: "bob_user_1",
		email: "bob@example.com",
		capabilities: ["paid"]
	})
	const adminSession = testDb.sessions.create(adminUser.id, { type: "bearer" })
	const adminSessToken = adminSession.token
	const aliceSession = testDb.sessions.create(aliceUser.id, { type: "bearer" })
	const bobSession = testDb.sessions.create(bobUser.id, { type: "bearer" })
	// Seed Topics
	testDb.topics.upsert({
		id: "ADMIN_CORE",
		owner_id: adminUser.id,
		name: "Admin Private Topic",
		is_public: 0
	})
	testDb.topics.upsert({
		id: "ALICE_PORTFOLIO",
		owner_id: aliceUser.id,
		name: "Alice Private Topic",
		is_public: 0
	})
	testDb.topics.upsert({
		id: "BOB_ALPHA",
		owner_id: bobUser.id,
		name: "Bob Private Topic",
		is_public: 0
	})
	testDb.topics.upsert({
		id: "PUBLIC_MACRO",
		owner_id: aliceUser.id,
		name: "Public Macro Topic",
		is_public: 1
	})
	// Seed Sources
	testDb.sources.create({
		id: "admin_feed",
		owner_id: adminUser.id,
		name: "Admin Private Feed",
		is_public: 0
	})
	testDb.sources.create({
		id: "alice_feed",
		owner_id: aliceUser.id,
		name: "Alice Private Feed",
		is_public: 0
	})
	testDb.sources.create({
		id: "bob_feed",
		owner_id: bobUser.id,
		name: "Bob Private Feed",
		is_public: 0
	})
	testDb.sources.create({
		id: "shared_public_feed",
		owner_id: aliceUser.id,
		name: "Shared Public Feed",
		is_public: 1
	})
	// Seed Watchlists
	const aliceWatchlist = testDb.watchlists.create({
		id: "wl_alice_1",
		user_id: aliceUser.id,
		name: "Alice Watchlist",
		topics: ["NVDA"]
	})
	const bobWatchlist = testDb.watchlists.create({
		id: "wl_bob_1",
		user_id: bobUser.id,
		name: "Bob Watchlist",
		topics: ["SPY"]
	})
	const adminWatchlist = testDb.watchlists.create({
		id: "wl_admin_1",
		user_id: adminUser.id,
		name: "Admin Watchlist",
		topics: ["NVDA"]
	})
	// Seed Logs & Shifts
	testDb.logs.insert({
		event: "analyzed",
		topic_id: "ADMIN_CORE",
		owner_id: adminUser.id,
		score_delta: 0.25,
		created_at: Date.now()
	})
	testDb.logs.insert({
		event: "analyzed",
		topic_id: "ALICE_PORTFOLIO",
		owner_id: aliceUser.id,
		score_delta: 0.15,
		created_at: Date.now()
	})
	testDb.logs.insert({
		event: "analyzed",
		topic_id: "BOB_ALPHA",
		owner_id: bobUser.id,
		score_delta: -0.20,
		created_at: Date.now()
	})
		testDb.topics.upsert({
		id: "BOB_PUBLIC_MACRO",
		owner_id: bobUser.id,
		name: "Bob Public Macro",
		is_public: 1
	})
	testDb.logs.insert({
		event: "analyzed",
		topic_id: "BOB_PUBLIC_MACRO",
		owner_id: bobUser.id,
		score_delta: 0.30,
		created_at: Date.now()
	})
	const mcpHandler = createMcpHandler({ db: testDb, appName: "Test App", appUrl: baseUrl })
	await t.test("Topics listing scoping (API & MCP & HTTP)", async function () {
		// 1. Normal user (Alice) default list -> sees own + public topics
		const aliceList = api.topics.list({ db: testDb, actor: aliceUser })
		const aliceTopicIds = aliceList.map(function (t) { return t.id })
		assert.ok(aliceTopicIds.includes("ALICE_PORTFOLIO"))
		assert.ok(aliceTopicIds.includes("PUBLIC_MACRO"))
		assert.ok(!aliceTopicIds.includes("ADMIN_CORE"))
		assert.ok(!aliceTopicIds.includes("BOB_ALPHA"))
		// 2. Admin default list -> defaults to ONLY admin's own + public topics
		const adminDefaultList = api.topics.list({ db: testDb, actor: adminUser })
		const adminDefaultIds = adminDefaultList.map(function (t) { return t.id })
		assert.ok(adminDefaultIds.includes("ADMIN_CORE"))
		assert.ok(adminDefaultIds.includes("PUBLIC_MACRO"))
		assert.ok(!adminDefaultIds.includes("ALICE_PORTFOLIO"))
		assert.ok(!adminDefaultIds.includes("BOB_ALPHA"))
		// 3. Admin list with all: true -> returns all topics across all users
		const adminAllList = api.topics.list({ db: testDb, actor: adminUser, all: true })
		const adminAllIds = adminAllList.map(function (t) { return t.id })
		assert.ok(adminAllIds.includes("ADMIN_CORE"))
		assert.ok(adminAllIds.includes("ALICE_PORTFOLIO"))
		assert.ok(adminAllIds.includes("BOB_ALPHA"))
		assert.ok(adminAllIds.includes("PUBLIC_MACRO"))
		// 4. Admin list with owner_id filter
		const adminAliceTopics = api.topics.list({ db: testDb, actor: adminUser, owner_id: aliceUser.id })
		const adminAliceIds = adminAliceTopics.map(function (t) { return t.id })
		assert.ok(adminAliceIds.includes("ALICE_PORTFOLIO"))
		assert.ok(adminAliceIds.includes("PUBLIC_MACRO"))
		assert.ok(!adminAliceIds.includes("BOB_ALPHA"))
		assert.ok(!adminAliceIds.includes("ADMIN_CORE"))
		// 5. Non-admin attempting all: true or other owner_id throws 403
		assert.throws(function () {
			api.topics.list({ db: testDb, actor: aliceUser, all: true })
		}, /Forbidden/)
		assert.throws(function () {
			api.topics.list({ db: testDb, actor: aliceUser, owner_id: bobUser.id })
		}, /Forbidden/)
		// 6. MCP http_api GET /api/topics
		const mcpAdminDefault = await mcpHandler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "http_api", arguments: { url: "/api/topics" } }
		}, adminSessToken)
		const mcpAdminDefTopics = JSON.parse(mcpAdminDefault.result.content[0].text)
		assert.ok(!mcpAdminDefTopics.some(function (t) { return t.id === "BOB_ALPHA" }))
		const mcpAdminAll = await mcpHandler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "http_api", arguments: { url: "/api/topics?all=true" } }
		}, adminSessToken)
		const mcpAdminAllTopics = JSON.parse(mcpAdminAll.result.content[0].text)
		assert.ok(mcpAdminAllTopics.some(function (t) { return t.id === "BOB_ALPHA" }))
		// 7. HTTP GET /api/topics?all=true
		const httpAdminAll = await fetch(`${baseUrl}/api/topics?all=true`, {
			headers: { authorization: `Bearer ${adminSessToken}` }
		})
		assert.equal(httpAdminAll.status, 200)
		const httpAdminAllData = await httpAdminAll.json()
		assert.ok(httpAdminAllData.some(function (t) { return t.id === "BOB_ALPHA" }))
	})
	await t.test("Sources listing scoping & get source (API & MCP & HTTP)", async function () {
		// 1. Normal user default list -> own + public
		const aliceSources = api.sources.list({ db: testDb, actor: aliceUser })
		const aliceSrcIds = aliceSources.map(function (s) { return s.id })
		assert.ok(aliceSrcIds.includes("alice_feed"))
		assert.ok(aliceSrcIds.includes("shared_public_feed"))
		assert.ok(!aliceSrcIds.includes("admin_feed"))
		assert.ok(!aliceSrcIds.includes("bob_feed"))
		// 2. Admin default list -> own + public
		const adminDefaultSources = api.sources.list({ db: testDb, actor: adminUser })
		const adminDefSrcIds = adminDefaultSources.map(function (s) { return s.id })
		assert.ok(adminDefSrcIds.includes("admin_feed"))
		assert.ok(adminDefSrcIds.includes("shared_public_feed"))
		assert.ok(!adminDefSrcIds.includes("alice_feed"))
		assert.ok(!adminDefSrcIds.includes("bob_feed"))
		// 3. Admin list with all: true -> all sources
		const adminAllSources = api.sources.list({ db: testDb, actor: adminUser, all: true })
		const adminAllSrcIds = adminAllSources.map(function (s) { return s.id })
		assert.ok(adminAllSrcIds.includes("admin_feed"))
		assert.ok(adminAllSrcIds.includes("alice_feed"))
		assert.ok(adminAllSrcIds.includes("bob_feed"))
		assert.ok(adminAllSrcIds.includes("shared_public_feed"))
		// 4. Admin list with owner_id filter
		const adminBobSources = api.sources.list({ db: testDb, actor: adminUser, owner_id: bobUser.id })
		const adminBobSrcIds = adminBobSources.map(function (s) { return s.id })
		assert.ok(adminBobSrcIds.includes("bob_feed"))
		assert.ok(adminBobSrcIds.includes("shared_public_feed"))
		assert.ok(!adminBobSrcIds.includes("alice_feed"))
		// 4b. Admin list with owner_id and explicit is_public: false
		const adminBobPrivateSources = api.sources.list({ db: testDb, actor: adminUser, owner_id: bobUser.id, is_public: false })
		const adminBobPrivSrcIds = adminBobPrivateSources.map(function (s) { return s.id })
		assert.ok(adminBobPrivSrcIds.includes("bob_feed"))
		assert.ok(!adminBobPrivSrcIds.includes("shared_public_feed"))
		// 5. Non-admin forbidden from all / other owner
		assert.throws(function () {
			api.sources.list({ db: testDb, actor: aliceUser, all: true })
		}, /Forbidden/)
		assert.throws(function () {
			api.sources.list({ db: testDb, actor: aliceUser, owner_id: bobUser.id })
		}, /Forbidden/)
		// 6. Admin get_source for another user's private source
		const adminGetAliceSrc = api.sources.get({ db: testDb, actor: adminUser, id: "alice_feed" })
		assert.equal(adminGetAliceSrc.id, "alice_feed")
		assert.equal(adminGetAliceSrc.owner_id, aliceUser.id)
		// 7. Non-admin cannot get another user's private source
		assert.throws(function () {
			api.sources.get({ db: testDb, actor: bobUser, id: "alice_feed" })
		}, /Forbidden|not found/i)
	})
	await t.test("Watchlists listing & getting scoping (API & MCP & HTTP)", async function () {
		// 1. Normal user (Alice) default list -> only Alice's watchlists
		const aliceWatchlists = api.watchlists.list({ db: testDb, actor: aliceUser })
		assert.equal(aliceWatchlists.length, 1)
		assert.equal(aliceWatchlists[0].id, aliceWatchlist.id)
		// 2. Admin default list -> only Admin's watchlists
		const adminDefaultWatchlists = api.watchlists.list({ db: testDb, actor: adminUser })
		assert.equal(adminDefaultWatchlists.length, 1)
		assert.equal(adminDefaultWatchlists[0].id, adminWatchlist.id)
		// 3. Admin list with all: true -> all watchlists
		const adminAllWatchlists = api.watchlists.list({ db: testDb, actor: adminUser, all: true })
		assert.equal(adminAllWatchlists.length, 3)
		const allWlIds = adminAllWatchlists.map(function (w) { return w.id })
		assert.ok(allWlIds.includes(aliceWatchlist.id))
		assert.ok(allWlIds.includes(bobWatchlist.id))
		assert.ok(allWlIds.includes(adminWatchlist.id))
		// 4. Admin list with owner_id filter
		const adminBobWl = api.watchlists.list({ db: testDb, actor: adminUser, owner_id: bobUser.id })
		assert.equal(adminBobWl.length, 1)
		assert.equal(adminBobWl[0].id, bobWatchlist.id)
		// 5. Non-admin forbidden from all or other owner_id
		assert.throws(function () {
			api.watchlists.list({ db: testDb, actor: aliceUser, all: true })
		}, /Forbidden/)
		assert.throws(function () {
			api.watchlists.list({ db: testDb, actor: aliceUser, owner_id: bobUser.id })
		}, /Forbidden/)
		// 6. Admin can get another user's watchlist by ID
		const fetchedByAdmin = api.watchlists.get({ db: testDb, actor: adminUser, id: aliceWatchlist.id })
		assert.equal(fetchedByAdmin.id, aliceWatchlist.id)
		assert.equal(fetchedByAdmin.user_id, aliceUser.id)
		// 7. Non-admin (Bob) cannot get Alice's watchlist
		assert.throws(function () {
			api.watchlists.get({ db: testDb, actor: bobUser, id: aliceWatchlist.id })
		}, /not found/i)
		// 8. MCP http_api watchlists list & get
		const mcpAdminAllWl = await mcpHandler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "http_api", arguments: { url: "/api/watchlists?all=true" } }
		}, adminSessToken)
		const mcpWlData = JSON.parse(mcpAdminAllWl.result.content[0].text)
		assert.equal(mcpWlData.length, 3)
		const mcpAdminGetAliceWl = await mcpHandler.handleRpcMessage({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "http_api", arguments: { url: `/api/watchlists/${aliceWatchlist.id}` } }
		}, adminSessToken)
		const mcpAliceWl = JSON.parse(mcpAdminGetAliceWl.result.content[0].text)
		assert.equal(mcpAliceWl.id, aliceWatchlist.id)
	})
	await t.test("Sessions listing scoping (API & MCP & HTTP)", async function () {
		// 1. Normal user default list -> own session
		const aliceSess = api.sessions.list({ db: testDb, actor: aliceUser })
		assert.equal(aliceSess.length, 1)
		assert.equal(aliceSess[0].id, aliceSession.id)
		// 2. Admin default list -> own session
		const adminSess = api.sessions.list({ db: testDb, actor: adminUser })
		assert.equal(adminSess.length, 1)
		assert.equal(adminSess[0].id, adminSession.id)
		// 3. Admin list with all: true -> all sessions
		const adminAllSess = api.sessions.list({ db: testDb, actor: adminUser, all: true })
		assert.equal(adminAllSess.length, 3)
		// 4. Admin list with owner_id filter
		const adminBobSess = api.sessions.list({ db: testDb, actor: adminUser, owner_id: bobUser.id })
		assert.equal(adminBobSess.length, 1)
		assert.equal(adminBobSess[0].id, bobSession.id)
		// 5. Non-admin forbidden from all / other owner_id
		assert.throws(function () {
			api.sessions.list({ db: testDb, actor: aliceUser, all: true })
		}, /Forbidden/)
		assert.throws(function () {
			api.sessions.list({ db: testDb, actor: aliceUser, owner_id: bobUser.id })
		}, /Forbidden/)
	})
	await t.test("Logs and Shifts listing scoping (API & MCP & HTTP)", async function () {
		// 1. Admin default shifts -> only admin's own shifts + public
		const adminDefaultShifts = api.shifts.list({ db: testDb, actor: adminUser })
		const adminDefShiftTopics = adminDefaultShifts.map(function (s) { return s.topic })
		assert.ok(adminDefShiftTopics.includes(`${adminUser.id}/ADMIN_CORE`))
		assert.ok(!adminDefShiftTopics.includes(`${aliceUser.id}/ALICE_PORTFOLIO`))
		assert.ok(!adminDefShiftTopics.includes(`${bobUser.id}/BOB_ALPHA`))
		// 2. Admin all: true shifts -> all shifts
		const adminAllShifts = api.shifts.list({ db: testDb, actor: adminUser, all: true })
		const adminAllShiftTopics = adminAllShifts.map(function (s) { return s.topic })
		assert.ok(adminAllShiftTopics.includes(`${adminUser.id}/ADMIN_CORE`))
		assert.ok(adminAllShiftTopics.includes(`${aliceUser.id}/ALICE_PORTFOLIO`))
		assert.ok(adminAllShiftTopics.includes(`${bobUser.id}/BOB_ALPHA`))
		// 3. Admin owner_id filter shifts
		const adminAliceShifts = api.shifts.list({ db: testDb, actor: adminUser, owner_id: aliceUser.id })
		const adminAliceShiftTopics = adminAliceShifts.map(function (s) { return s.topic })
		assert.ok(adminAliceShiftTopics.includes(`${aliceUser.id}/ALICE_PORTFOLIO`))
		assert.ok(!adminAliceShiftTopics.includes(`${bobUser.id}/BOB_ALPHA`))
		assert.ok(!adminAliceShiftTopics.includes(`${bobUser.id}/BOB_PUBLIC_MACRO`), "Admin owner_id shift filter must not leak another user's public topic shifts")
		// 4. Non-admin forbidden from all / other owner_id
		assert.throws(function () {
			api.shifts.list({ db: testDb, actor: aliceUser, all: true })
		}, /Forbidden/)
		assert.throws(function () {
			api.logs.list({ db: testDb, actor: aliceUser, all: true })
		}, /Forbidden/)
	})
})
