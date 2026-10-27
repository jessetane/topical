import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import { createServer } from "../server.js"
import { createDb } from "../db/index.js"

test("OAuth 2.1, Dynamic Client Registration, PKCE S256 & RFC 9728 Protected Resource Suite", async function (t) {
	const testDb = createDb(":memory:")
	const server = createServer({
		db: testDb,
		appName: "Topical",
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
	await t.test("Discovery endpoints: Protected Resource (RFC 9728), Authorization Server (RFC 8414), and OIDC", async function () {
		const prRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
		assert.equal(prRes.status, 200)
		const prData = await prRes.json()
		assert.ok(prData.resource.endsWith("/mcp"))
		assert.ok(Array.isArray(prData.authorization_servers))
		const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
		assert.equal(asRes.status, 200)
		const asData = await asRes.json()
		assert.ok(asData.authorization_endpoint.endsWith("/oauth/authorize"))
		assert.ok(asData.token_endpoint.endsWith("/oauth/token"))
		assert.ok(asData.registration_endpoint.endsWith("/oauth/register"))
		assert.deepEqual(asData.code_challenge_methods_supported, ["S256"])
		const oidcRes = await fetch(`${baseUrl}/.well-known/openid-configuration`)
		assert.equal(oidcRes.status, 200)
		const oidcData = await oidcRes.json()
		assert.equal(oidcData.authorization_endpoint, asData.authorization_endpoint)
	})
	await t.test("Unauthenticated POST /mcp returns 401 with RFC 9728 WWW-Authenticate header", async function () {
		const res = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
		})
		assert.equal(res.status, 401)
		const wwwAuth = res.headers.get("www-authenticate")
		assert.ok(wwwAuth)
		assert.ok(wwwAuth.includes("Bearer"))
		assert.ok(wwwAuth.includes("/.well-known/oauth-protected-resource"))
		assert.ok(wwwAuth.includes("/oauth/authorize"))
	})
	await t.test("Dynamic Client Registration (RFC 7591) via POST /oauth/register", async function () {
		const badRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_name: "No Redirects" })
		})
		assert.equal(badRes.status, 400)
		const evilRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Evil Client",
				redirect_uris: ["https://evil.example.com/steal"]
			})
		})
		assert.equal(evilRes.status, 400)
		assert.equal((await evilRes.json()).error, "invalid_redirect_uri")
		const regRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Claude Desktop MCP",
				redirect_uris: ["http://127.0.0.1:54321/callback"]
			})
		})
		assert.equal(regRes.status, 201)
		const client = await regRes.json()
		assert.ok(client.client_id.startsWith("client_"))
		assert.equal(client.client_name, "Claude Desktop MCP")
		assert.deepEqual(client.redirect_uris, ["http://127.0.0.1:54321/callback"])
	})
	await t.test("Full OAuth 2.1 Authorization Code + PKCE S256 Flow and Token Revocation", async function () {
		// 1. Register client
		const regRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Cursor MCP Client",
				redirect_uris: ["http://127.0.0.1:55555/cb"]
			})
		})
		const client = await regRes.json()
		// 2. Authenticate user via /api/auth challenge
		const initRes = await fetch(`${baseUrl}/api/auth`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier: "oauth_user@example.com" })
		})
		assert.equal(initRes.status, 200)
		const initData = await initRes.json()
		assert.ok(initData.id)
		assert.ok(initData.dev_code)
		const verifyRes = await fetch(`${baseUrl}/api/auth`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: initData.id, code: initData.dev_code })
		})
		assert.equal(verifyRes.status, 200)
		const verifyData = await verifyRes.json()
		assert.equal(verifyData.verified, true)
		const userToken = verifyData.token
		// 3. Generate PKCE verifier and S256 challenge
		const codeVerifier = crypto.randomBytes(32).toString("base64url")
		const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url")
		// 4. Inspect GET /oauth/authorize (JSON mode for SPA consent view)
		const authDetailsRes = await fetch(
			`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:55555/cb")}&response_type=code&state=xyz123&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`,
			{
				headers: {
					"accept": "application/json",
					"authorization": `Bearer ${userToken}`
				}
			}
		)
		assert.equal(authDetailsRes.status, 200)
		const authDetails = await authDetailsRes.json()
		assert.equal(authDetails.client.client_name, "Cursor MCP Client")
		assert.equal(authDetails.state, "xyz123")
		// Browser HTML navigation to /oauth/authorize serves the SPA shell
		const htmlRes = await fetch(`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}`, {
			headers: { "accept": "text/html" }
		})
		assert.equal(htmlRes.status, 200)
		const htmlText = await htmlRes.text()
		assert.ok(htmlText.includes("<x-nav></x-nav>"))
		// Rejects mismatched redirect_uri or plain code_challenge_method on /oauth/authorize
		const mismatchRes = await fetch(
			`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/other")}&response_type=code&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`,
			{ headers: { "accept": "application/json", "authorization": `Bearer ${userToken}` } }
		)
		assert.equal(mismatchRes.status, 400)
		const plainMethodRes = await fetch(
			`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:55555/cb")}&response_type=code&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=plain`,
			{ headers: { "accept": "application/json", "authorization": `Bearer ${userToken}` } }
		)
		assert.equal(plainMethodRes.status, 400)
		// 5. Submit consent via POST /oauth/authorize/consent
		const consentRes = await fetch(`${baseUrl}/oauth/authorize/consent`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${userToken}`
			},
			body: JSON.stringify({
				client_id: client.client_id,
				redirect_uri: "http://127.0.0.1:55555/cb",
				state: "xyz123",
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
				approve: true
			})
		})
		assert.equal(consentRes.status, 200)
		const consentData = await consentRes.json()
		assert.equal(consentData.approved, true)
		assert.ok(consentData.code)
		assert.ok(consentData.redirect_uri.includes(`code=${consentData.code}`))
		assert.ok(consentData.redirect_uri.includes("state=xyz123"))
		// 6. Attempt token exchange with wrong PKCE verifier -> 400 invalid_grant
		const badExchange = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				grant_type: "authorization_code",
				code: consentData.code,
				redirect_uri: "http://127.0.0.1:55555/cb",
				client_id: client.client_id,
				code_verifier: "wrong_verifier"
			})
		})
		assert.equal(badExchange.status, 400)
		const badErr = await badExchange.json()
		assert.equal(badErr.error, "invalid_grant")
		// Issue a fresh code since auth codes are single-use
		const consentRes2 = await fetch(`${baseUrl}/oauth/authorize/consent`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${userToken}`
			},
			body: JSON.stringify({
				client_id: client.client_id,
				redirect_uri: "http://127.0.0.1:55555/cb",
				state: "xyz123",
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
				approve: true
			})
		})
		const consentData2 = await consentRes2.json()
		// 7. Exchange valid code + PKCE code_verifier for Bearer access_token
		const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				grant_type: "authorization_code",
				code: consentData2.code,
				redirect_uri: "http://127.0.0.1:55555/cb",
				client_id: client.client_id,
				code_verifier: codeVerifier
			})
		})
		assert.equal(tokenRes.status, 200)
		const tokenData = await tokenRes.json()
		assert.ok(tokenData.access_token.startsWith("mcp_"))
		assert.equal(tokenData.token_type, "Bearer")
		// 8. Call POST /mcp with the OAuth Bearer token
		const mcpRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenData.access_token}`
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 10,
				method: "tools/call",
				params: { name: "account", arguments: { action: "get" } }
			})
		})
		assert.equal(mcpRes.status, 200)
		const mcpJson = await mcpRes.json()
		assert.equal(mcpJson.result.isError, false)
		const acc = JSON.parse(mcpJson.result.content[0].text)
		assert.equal(acc.email, "oauth_user@example.com")
		// 9. Revoke token via POST /oauth/revoke
		const revRes = await fetch(`${baseUrl}/oauth/revoke`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: tokenData.access_token })
		})
		assert.equal(revRes.status, 200)
		// Subsequent MCP call with revoked token returns 401
		const afterRevokeRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${tokenData.access_token}`
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" })
		})
		assert.equal(afterRevokeRes.status, 401)
	})
})
