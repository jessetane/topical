import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "../server.js"
import { createHttpHandler } from "../http.js"
import { createDb } from "../db/index.js"
import { startTestServer } from "./helpers.js"

test("HTTP, Static Files & Magic Link Auth Suite", async function (t) {
	const { db: testDb, server, baseUrl } = await startTestServer(t, {
		appName: "Test App",
		appUrl: "http://127.0.0.1:8999",
		port: 8999
	})
	await t.test("GET /api/health returns ok", async function () {
		assert.equal(server.httpServer.keepAliveTimeout, 65000)
		assert.equal(server.httpServer.headersTimeout, 66000)
		const res = await fetch(`${baseUrl}/api/health`)
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.equal(data.status, "ok")
		assert.equal(data.service, "test-app")
		const engineDb = createDb(":memory:")
		const fakeEngine = {
			_loopDelay: { max: 12_000_000 },
			lastSlowPoll: { timestamp: 1794920000000, elapsed_ms: 4200, fetch_ms: 4100, ingest_ms: 50, backfill_ms: 50, cpu_ms: 40, loop_lag_max_ms: 12, fetched: 1, sources: [{ name: "RSS", ms: 4100 }] }
		}
		const engineServer = createServer({ db: engineDb, appName: "Test App", engine: fakeEngine, port: 0, host: "127.0.0.1" })
		const engineListen = await engineServer.listen(0, "127.0.0.1")
		try {
			const eRes = await fetch(`http://127.0.0.1:${engineListen.port}/api/health`)
			assert.equal(eRes.status, 200)
			const eData = await eRes.json()
			assert.equal(typeof eData.uptime_sec, "number")
			assert.equal(eData.loop_lag_max_ms, 12)
			assert.deepEqual(eData.last_slow_poll, fakeEngine.lastSlowPoll)
		} finally {
			await engineServer.close()
			engineDb.close()
		}
	})
	await t.test("Static files and SPA routes render with app variables", async function () {
		const homeRes = await fetch(`${baseUrl}/`, { headers: { "accept": "text/html" } })
		assert.equal(homeRes.status, 200)
		const homeHtml = await homeRes.text()
		assert.ok(homeHtml.includes("<h1>Test App</h1>"))
		assert.ok(homeHtml.includes("<body class=\"home-route\">"))
		const watchlistsSpaRes = await fetch(`${baseUrl}/watchlists`, { headers: { "accept": "text/html" } })
		assert.equal(watchlistsSpaRes.status, 200)
		const watchlistsHtml = await watchlistsSpaRes.text()
		assert.ok(watchlistsHtml.includes("<h1>Test App</h1>"))
		const cssRes = await fetch(`${baseUrl}/index.css`)
		assert.equal(cssRes.status, 200)
		const cssText = await cssRes.text()
		assert.ok(cssText.includes("body.home-route .site-header"))
		const jsRes = await fetch(`${baseUrl}/index.js`)
		assert.equal(jsRes.status, 200)
		const jsText = await jsRes.text()
		assert.ok(jsText.includes("id=\"account-logout-btn\""))
		assert.ok(jsText.includes("href=\"/watchlists\""))
	})
	await t.test("GET /api/auth returns unauthenticated / authenticated user details", async function () {
		const unauthRes = await fetch(`${baseUrl}/api/auth`)
		assert.equal(unauthRes.status, 200)
		const unauthData = await unauthRes.json()
		assert.equal(unauthData.authenticated, false)
		assert.equal(unauthData.mode, "public")
	})
	let authToken = null
	let sessionId = null
	await t.test("Challenge auth flow: POST /api/auth, GET /api/auth, and PATCH /api/auth", async function () {
		const signinRes = await fetch(`${baseUrl}/api/auth`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier: "analyst@example.com" })
		})
		assert.equal(signinRes.status, 200)
		const signinData = await signinRes.json()
		assert.equal(signinData.status, "pending")
		assert.ok(signinData.id)
		assert.ok(signinData.dev_code)
		sessionId = signinData.id
		// GET /api/auth?id=... inspects the challenge without verifying
		const getChallengeRes = await fetch(`${baseUrl}/api/auth?id=${encodeURIComponent(sessionId)}`)
		assert.equal(getChallengeRes.status, 200)
		const challengeInfo = await getChallengeRes.json()
		assert.equal(challengeInfo.status, "pending")
		assert.equal(challengeInfo.verified, false)
		// PATCH /api/auth verifies the 6-digit OTP code
		const verifyRes = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "accept": "application/json" },
			body: JSON.stringify({ id: sessionId, code: signinData.dev_code })
		})
		assert.equal(verifyRes.status, 200)
		const verifyData = await verifyRes.json()
		assert.ok(verifyData.token)
		assert.equal(verifyData.verified, true)
		assert.equal(verifyData.user.email, "analyst@example.com")
		authToken = verifyData.token
	})
	await t.test("GET /api/auth returns authenticated info when token provided", async function () {
		const authRes = await fetch(`${baseUrl}/api/auth`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(authRes.status, 200)
		const authData = await authRes.json()
		assert.equal(authData.authenticated, true)
		assert.equal(authData.user.email, "analyst@example.com")
	})
	await t.test("GET /api/sessions, POST /api/sessions headless Bearer tokens, and DELETE /api/sessions", async function () {
		const res = await fetch(`${baseUrl}/api/sessions`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(res.status, 200)
		const sessionsList = await res.json()
		assert.equal(sessionsList.length, 1)
		assert.equal(sessionsList[0].token, undefined)
		const mintRes = await fetch(`${baseUrl}/api/sessions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ name: "market-muxer" })
		})
		assert.equal(mintRes.status, 201)
		const minted = await mintRes.json()
		assert.match(minted.id, /^tok_/)
		assert.match(minted.token, /^top_/)
		assert.notEqual(minted.id, minted.token)
		assert.equal(minted.name, "market-muxer")
		assert.equal(minted.expires_at, null)
		const daemonCheck = await fetch(`${baseUrl}/api/auth`, {
			headers: { "authorization": `Bearer ${minted.token}` }
		})
		assert.equal(daemonCheck.status, 200)
		const daemonData = await daemonCheck.json()
		assert.equal(daemonData.authenticated, true)
		assert.equal(daemonData.user.email, "analyst@example.com")
		const userObj = testDb.users.getByEmail("analyst@example.com")
		const extraCookie = testDb.sessions.create(userObj.id, { type: "cookie" })
		const revokeOthersRes = await fetch(`${baseUrl}/api/sessions?others=true`, {
			method: "DELETE",
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(revokeOthersRes.status, 200)
		const revokeOthersData = await revokeOthersRes.json()
		assert.equal(revokeOthersData.revoked_count, 1)
		assert.equal(testDb.sessions.get(extraCookie.token), null)
		assert.ok(testDb.sessions.get(minted.token))
		const afterAddRes = await fetch(`${baseUrl}/api/sessions`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		const afterAddData = await afterAddRes.json()
		assert.equal(afterAddData.length, 2)
		for (const sess of afterAddData) {
			assert.equal(sess.token, undefined)
		}
		const delIdRes = await fetch(`${baseUrl}/api/sessions/${minted.id}`, {
			method: "DELETE",
			headers: { "authorization": `Bearer ${authToken}` }
		})
		assert.equal(delIdRes.status, 200)
		const delIdData = await delIdRes.json()
		assert.equal(delIdData.ok, true)
		assert.equal(delIdData.deleted, minted.id)
		const afterDelRes = await fetch(`${baseUrl}/api/sessions`, {
			headers: { "authorization": `Bearer ${authToken}` }
		})
		const afterDelData = await afterDelRes.json()
		assert.equal(afterDelData.length, 1)
	})
	await t.test("PATCH /api/account updates username and enforces collision safety", async function () {
		const patchRes = await fetch(`${baseUrl}/api/account`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ username: "senior_analyst" })
		})
		assert.equal(patchRes.status, 200)
		const updated = await patchRes.json()
		assert.equal(updated.username, "senior_analyst")
		const otherUser = testDb.users.findOrCreateByEmail("taken_handle@example.com")
		const conflictRes = await fetch(`${baseUrl}/api/account`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${authToken}`
			},
			body: JSON.stringify({ username: otherUser.username })
		})
		assert.equal(conflictRes.status, 400)
		const conflictBody = await conflictRes.json()
		assert.match(conflictBody.error, /already taken/)
	})
	await t.test("Admin User & Capability Management REST API Suite (GET, PATCH capabilities)", async function () {
		// Create an admin user and session
		const adminUser = testDb.users.findOrCreateByEmail("superadmin@example.com", { capabilities: ["admin"] })
		testDb.users.grantCapability(adminUser.id, "admin")
		const adminSession = testDb.sessions.create(adminUser.id, { type: "bearer" })
		const adminToken = adminSession.token
		// Create a regular user
		const regularUser = testDb.users.findOrCreateByEmail("regular@example.com")
		const regSession = testDb.sessions.create(regularUser.id, { type: "bearer" })
		const regToken = regSession.token
		// 1. Unauthenticated request to GET /api/users returns 401
		const unauthUsers = await fetch(`${baseUrl}/api/users`)
		assert.equal(unauthUsers.status, 401)
		// 2. Non-admin request to GET /api/users returns 403
		const nonAdminUsers = await fetch(`${baseUrl}/api/users`, {
			headers: { "authorization": `Bearer ${regToken}` }
		})
		assert.equal(nonAdminUsers.status, 403)
		// 3. Admin request to GET /api/users returns 200 list
		const listRes = await fetch(`${baseUrl}/api/users`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(listRes.status, 200)
		const listData = await listRes.json()
		assert.ok(Array.isArray(listData))
		assert.ok(listData.some(function(u) { return u.email === "regular@example.com" }))
		// 4. Admin GET /api/users/:id and /api/users/:email
		const getUserRes = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(getUserRes.status, 200)
		const userData = await getUserRes.json()
		assert.equal(userData.id, regularUser.id)
		assert.equal(userData.email, "regular@example.com")
		assert.deepEqual(userData.capabilities, [])
		const getUserByEmailRes = await fetch(`${baseUrl}/api/users/regular@example.com`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(getUserByEmailRes.status, 200)
		const userByEmailData = await getUserByEmailRes.json()
		assert.equal(userByEmailData.id, regularUser.id)
		// 5. Non-admin cannot set capabilities (403)
		const hackedGrant = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${regToken}`
			},
			body: JSON.stringify({ capabilities: ["admin"] })
		})
		assert.equal(hackedGrant.status, 403)
		// 6. Admin grants capability via PATCH /api/users/:id
		const grantRes = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${adminToken}`
			},
			body: JSON.stringify({ capabilities: ["admin"] })
		})
		assert.equal(grantRes.status, 200)
		const grantedUser = await grantRes.json()
		assert.ok(grantedUser.capabilities.includes("admin"))
		// 7. Admin revokes capability via PATCH /api/users/:id
		const revokeRes = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${adminToken}`
			},
			body: JSON.stringify({ capabilities: [] })
		})
		assert.equal(revokeRes.status, 200)
		const revokedUser = await revokeRes.json()
		assert.ok(!revokedUser.capabilities.includes("admin"))
		// 8. Admin sets capabilities via PATCH /api/users/:id
		const setCapsRes = await fetch(`${baseUrl}/api/users/${regularUser.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${adminToken}`
			},
			body: JSON.stringify({ capabilities: ["admin", "analyst"] })
		})
		assert.equal(setCapsRes.status, 200)
		const setCapsUser = await setCapsRes.json()
		assert.ok(setCapsUser.capabilities.includes("admin"))
		assert.ok(setCapsUser.capabilities.includes("analyst"))
		// 9. Unknown user returns 404
		const notFoundRes = await fetch(`${baseUrl}/api/users/nonexistent-user-id`, {
			headers: { "authorization": `Bearer ${adminToken}` }
		})
		assert.equal(notFoundRes.status, 404)
	})
	await t.test("Account identity linking, MFA challenge verification, and 409 account merge HTTP flow", async function () {
		// 1. User A signs in
		const initA = await fetch(`${baseUrl}/api/auth`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier: "mfa_primary@example.com" })
		})
		const dataA = await initA.json()
		const verA = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: dataA.id, code: dataA.dev_code })
		})
		const tokenA = (await verA.json()).token
		// 2. User A links a second email identity
		const reqLink = await fetch(`${baseUrl}/api/account/identities`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ identifier: "mfa_secondary@example.com" })
		})
		assert.equal(reqLink.status, 200)
		const linkCh = await reqLink.json()
		const verLink = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ id: linkCh.id, code: linkCh.dev_code })
		})
		assert.equal(verLink.status, 200)
		const verLinkData = await verLink.json()
		assert.equal(verLinkData.status, "linked")
		assert.equal(verLinkData.identities.length, 2)
		const unsetAttempt = await fetch(`${baseUrl}/api/account/identities/${verLinkData.identities[0].id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ is_profile: false })
		})
		assert.equal(unsetAttempt.status, 400)
		// 3. Enable 2-factor MFA on User A
		const secRes = await fetch(`${baseUrl}/api/account`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ required_factors: 2 })
		})
		assert.equal(secRes.status, 200)
		assert.equal((await secRes.json()).required_factors, 2)
		// 4. Test 2-factor MFA challenge login
		const mfaLoginInit = await fetch(`${baseUrl}/api/auth`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier: "mfa_primary@example.com" })
		})
		const mfaCh1 = await mfaLoginInit.json()
		const mfaStep1 = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: mfaCh1.id, code: mfaCh1.dev_code })
		})
		const step1Data = await mfaStep1.json()
		assert.equal(step1Data.status, "mfa_required")
		assert.equal(step1Data.verified, false)
		assert.equal(step1Data.available_factors.length, 1)
		// Trigger factor 2 code
		const factor2Id = step1Data.available_factors[0].id
		const mfaSelect = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: mfaCh1.id, factor_id: factor2Id })
		})
		const selectData = await mfaSelect.json()
		assert.ok(selectData.dev_code)
		const mfaStep2 = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: mfaCh1.id, code: selectData.dev_code })
		})
		const step2Data = await mfaStep2.json()
		assert.equal(step2Data.status, "authenticated")
		assert.equal(step2Data.verified, true)
		assert.ok(step2Data.token)
		// 5. Create standalone User B, then link User B's email into User A (testing 409 conflict -> merge: true)
		testDb.users.findOrCreateByEmail("standalone_b@example.com", { capabilities: ["paid"] })
		const reqMerge = await fetch(`${baseUrl}/api/account/identities`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ identifier: "standalone_b@example.com" })
		})
		const mergeCh = await reqMerge.json()
		const conflictRes = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ id: mergeCh.id, code: mergeCh.dev_code, merge: false })
		})
		assert.equal(conflictRes.status, 409)
		const conflictJson = await conflictRes.json()
		assert.equal(conflictJson.conflict, true)
		const confirmMergeRes = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenA}`
			},
			body: JSON.stringify({ id: mergeCh.id, code: mergeCh.dev_code, merge: true })
		})
		assert.equal(confirmMergeRes.status, 200)
		const mergedJson = await confirmMergeRes.json()
		assert.equal(mergedJson.status, "merged")
		assert.equal(mergedJson.identities.length, 3)
		assert.ok(mergedJson.user.capabilities.includes("paid"))
		// 6. Verify identity link ownership check (403 when another user tries to claim challenge) and MFA-protected merge check
		const victimUser = testDb.users.ensureUserAndIdentity("email", "victim1@example.com")
		testDb.users.ensureUserAndIdentity("email", "victim2@example.com", victimUser.id)
		testDb.users.updateSecuritySettings(victimUser.id, { required_factors: 2 })
		const attackerUser = testDb.users.ensureUserAndIdentity("email", "attacker@example.com")
		const attackerSession = testDb.sessions.create(attackerUser.id, { type: "bearer" })
		const attackerToken = attackerSession.token
		// Challenge belonging to User A cannot be verified by Attacker (403)
		const reqForA = await fetch(`${baseUrl}/api/account/identities`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${tokenA}` },
			body: JSON.stringify({ identifier: "extra_a@example.com" })
		})
		const chForA = await reqForA.json()
		const hijackRes = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ id: chForA.id, code: chForA.dev_code })
		})
		assert.equal(hijackRes.status, 403)
		// Merging a 2FA victim account with only 1 factor verified is blocked with 403 MFA_REQUIRED
		const reqMergeMfa = await fetch(`${baseUrl}/api/account/identities`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ identifier: "victim1@example.com" })
		})
		const mfaMergeCh = await reqMergeMfa.json()
		const mfaMergeBlocked = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ id: mfaMergeCh.id, code: mfaMergeCh.dev_code, merge: true })
		})
		assert.equal(mfaMergeBlocked.status, 403)
		const mfaBlockedJson = await mfaMergeBlocked.json()
		assert.equal(mfaBlockedJson.code, "MFA_REQUIRED")
		assert.equal(mfaBlockedJson.required_factors, 2)
		assert.equal(mfaBlockedJson.available_factors.length, 1)
		// Complete MFA-protected merge by selecting the secondary factor and verifying its OTP
		const mergeFactorId = mfaBlockedJson.available_factors[0].id
		const dispatchMergeFactor = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ id: mfaMergeCh.id, factor_id: mergeFactorId })
		})
		assert.equal(dispatchMergeFactor.status, 200)
		const factorDispatchJson = await dispatchMergeFactor.json()
		assert.ok(factorDispatchJson.dev_code)
		const completeMfaMerge = await fetch(`${baseUrl}/api/account/identities`, {
			method: "PATCH",
			headers: { "content-type": "application/json", "authorization": `Bearer ${attackerToken}` },
			body: JSON.stringify({ id: mfaMergeCh.id, code: factorDispatchJson.dev_code, merge: true })
		})
		assert.equal(completeMfaMerge.status, 200)
		const completeMergeJson = await completeMfaMerge.json()
		assert.equal(completeMergeJson.status, "merged")
		assert.equal(completeMergeJson.identities.length, 3)
	})
})

test("APP_NAME environment variable and option configurability suite", async function (t) {
	const prevAppName = process.env.APP_NAME
	process.env.APP_NAME = "CustomApp"
	t.after(function () {
		if (prevAppName !== undefined) {
			process.env.APP_NAME = prevAppName
		} else {
			delete process.env.APP_NAME
		}
	})
	await t.test("HTTP handler health and template rendering use APP_NAME", async function () {
		const db = createDb(":memory:")
		const handler = createHttpHandler({ db })
		async function makeReq (path) {
			return new Promise(function (resolve) {
				const req = {
					method: "GET",
					url: path,
					headers: { "accept": "text/html, application/json, text/markdown" },
					on: function (event, cb) {
						if (event === "end") cb()
					}
				}
				const headers = {}
				let resBody = ""
				const res = {
					statusCode: 200,
					setHeader: function (k, v) { headers[k] = v },
					end: function (data) {
						if (data) resBody += data
						resolve({
							status: res.statusCode,
							body: resBody,
							json: function () { return JSON.parse(resBody) }
						})
					}
				}
				handler(req, res)
			})
		}
		const healthRes = await makeReq("/api/health")
		assert.equal(healthRes.status, 200)
		const healthData = healthRes.json()
		assert.equal(healthData.status, "ok")
		assert.equal(healthData.service, "customapp")
		const rootRes = await makeReq("/")
		assert.equal(rootRes.status, 200)
		assert.ok(rootRes.body.includes("<h1>CustomApp</h1>"))
		assert.ok(rootRes.body.includes("<title>CustomApp</title>"))
		db.close()
	})
})

