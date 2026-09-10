import test from "node:test"
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { createSentinelServer } from "../server.js"
import { createDb } from "../db/index.js"

test("OAuth 2.1 RFC 8414 & PKCE Authorization Suite for MCP", async function (t) {
	const testDb = createDb(":memory:")
	const server = createSentinelServer({
		db: testDb,
		appName: "Sentinel Test",
		appUrl: "http://127.0.0.1:9299",
		port: 9299,
		host: "127.0.0.1"
	})

	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`

	t.after(async function () {
		await server.close()
		testDb.close()
	})

	// Helper for base64url PKCE
	function base64UrlEncode (buffer) {
		return buffer.toString("base64")
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "")
	}

	// 1. Discover OAuth Authorization Server Metadata (RFC 8414)
	await t.test("GET /.well-known/oauth-authorization-server returns valid metadata", async function () {
		const res = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
		assert.equal(res.status, 200)
		const data = await res.json()
		assert.equal(data.authorization_endpoint, `${baseUrl}/oauth/authorize`)
		assert.equal(data.token_endpoint, `${baseUrl}/oauth/token`)
		assert.equal(data.registration_endpoint, `${baseUrl}/oauth/register`)
		assert.equal(data.revocation_endpoint, `${baseUrl}/oauth/revoke`)
		assert.ok(data.code_challenge_methods_supported.includes("S256"))
		assert.ok(data.grant_types_supported.includes("authorization_code"))
	})

	// 2. Dynamic Client Registration (RFC 7591)
	await t.test("POST /oauth/register registers a dynamic client", async function () {
		const res = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Claude Test",
				redirect_uris: ["https://claude.ai/api/mcp/callback"]
			})
		})
		assert.equal(res.status, 201)
		const data = await res.json()
		assert.ok(data.client_id)
		assert.equal(data.client_name, "Claude Test")
	})

	// 3. GET /oauth/authorize HTML form
	await t.test("GET /oauth/authorize renders authorization HTML", async function () {
		const res = await fetch(`${baseUrl}/oauth/authorize?client_id=claude&redirect_uri=https://claude.ai/callback&state=xyz123`)
		assert.equal(res.status, 200)
		const html = await res.text()
		assert.ok(html.includes("Sentinel Test"))
		assert.ok(html.includes("authForm"))
	})

	// 4. Complete PKCE Authorization Code Flow
	await t.test("PKCE flow: send magic link, verify, exchange auth code for Bearer access token", async function () {
		const codeVerifier = randomBytes(32).toString("hex")
		const codeChallenge = base64UrlEncode(createHash("sha256").update(codeVerifier).digest())
		const redirectUri = "https://claude.ai/api/mcp/callback"
		const state = "state_random_token"

		// User submits email on /api/signin
		const signinRes = await fetch(`${baseUrl}/api/signin`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ email: "trader@market.io" })
		})
		assert.equal(signinRes.status, 200)
		const signinData = await signinRes.json()
		const sessionId = signinData.pollUrl.split("/api/signin/")[1]

		// While pending, /oauth/authorize/poll returns status 202
		const pendingPoll = await fetch(`${baseUrl}/oauth/authorize/poll`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				sessionId,
				redirect_uri: redirectUri,
				state: state,
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
				client_id: "claude"
			})
		})
		assert.equal(pendingPoll.status, 202)

		// User clicks verification link in their email
		const verifyRes = await fetch(`${baseUrl}/api/verify/${sessionId}`, {
			method: "POST",
			headers: { "accept": "application/json" }
		})
		assert.equal(verifyRes.status, 200)

		// Now /oauth/authorize/poll returns redirect_to containing the authorization code
		const approvedPoll = await fetch(`${baseUrl}/oauth/authorize/poll`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				sessionId,
				redirect_uri: redirectUri,
				state: state,
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
				client_id: "claude"
			})
		})
		assert.equal(approvedPoll.status, 200)
		const approvedData = await approvedPoll.json()
		assert.ok(approvedData.redirect_to)
		const targetUrl = new URL(approvedData.redirect_to)
		assert.equal(targetUrl.origin + targetUrl.pathname, redirectUri)
		assert.equal(targetUrl.searchParams.get("state"), state)
		const authCode = targetUrl.searchParams.get("code")
		assert.ok(authCode)

		// Claude exchanges authorization code + code_verifier at /oauth/token
		const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: authCode,
				code_verifier: codeVerifier,
				redirect_uri: redirectUri,
				client_id: "claude"
			}).toString()
		})
		assert.equal(tokenRes.status, 200)
		const tokenData = await tokenRes.json()
		assert.ok(tokenData.access_token)
		assert.equal(tokenData.token_type, "Bearer")

		// Reusing the same authorization code MUST fail (atomic single-use consumption)
		const reuseTokenRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: authCode,
				code_verifier: codeVerifier,
				redirect_uri: redirectUri,
				client_id: "claude"
			}).toString()
		})
		assert.equal(reuseTokenRes.status, 400)
		const reuseErr = await reuseTokenRes.json()
		assert.equal(reuseErr.error, "invalid_grant")

		// The access token works directly against protected MCP & REST endpoints!
		const mcpRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenData.access_token}`
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "auth_status",
					arguments: {}
				}
			})
		})
		assert.equal(mcpRes.status, 200)
		const mcpData = await mcpRes.json()
		const authPayload = JSON.parse(mcpData.result.content[0].text)
		assert.equal(authPayload.authenticated, true)
		assert.equal(authPayload.user.email, "trader@market.io")

		// 5. Token revocation via /oauth/revoke (RFC 7009)
		const revokeRes = await fetch(`${baseUrl}/oauth/revoke`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ token: tokenData.access_token }).toString()
		})
		assert.equal(revokeRes.status, 200)
		const revokeData = await revokeRes.json()
		assert.equal(revokeData.ok, true)

		// Subsequent MCP call with the revoked token is no longer authenticated
		const revokedMcpRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenData.access_token}`
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: "auth_status",
					arguments: {}
				}
			})
		})
		assert.equal(revokedMcpRes.status, 200)
		const revokedMcpData = await revokedMcpRes.json()
		const revokedAuthPayload = JSON.parse(revokedMcpData.result.content[0].text)
		assert.equal(revokedAuthPayload.authenticated, false)
	})
})
