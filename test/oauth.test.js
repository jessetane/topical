import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import { startTestServer } from "./helpers.js"

test("OAuth 2.1, Dynamic Client Registration, PKCE S256 & RFC 9728 Protected Resource Suite", async function (t) {
	const { db: testDb, baseUrl } = await startTestServer(t, {
		appName: "Topical",
		appUrl: "http://127.0.0.1:9199",
		port: 9199
	})
	await t.test("Discovery endpoints: Protected Resource (RFC 9728), Authorization Server (RFC 8414), and OIDC", async function () {
		const prRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
		assert.equal(prRes.status, 200)
		const prData = await prRes.json()
		assert.ok(prData.resource.endsWith("/mcp"))
		assert.ok(Array.isArray(prData.authorization_servers))
		const prMcpRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`)
		assert.equal(prMcpRes.status, 200)
		assert.deepEqual(await prMcpRes.json(), prData)
		const prNestedRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/api/mcp`)
		assert.equal(prNestedRes.status, 200)
		assert.deepEqual(await prNestedRes.json(), prData)
		const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
		assert.equal(asRes.status, 200)
		const asData = await asRes.json()
		assert.ok(asData.authorization_endpoint.endsWith("/oauth/authorize"))
		assert.ok(asData.token_endpoint.endsWith("/oauth/token"))
		assert.ok(asData.registration_endpoint.endsWith("/oauth/register"))
		assert.deepEqual(asData.code_challenge_methods_supported, ["S256"])
		assert.deepEqual(asData.response_modes_supported, ["query"])
		assert.deepEqual(asData.grant_types_supported, ["authorization_code", "refresh_token"])
		assert.ok(asData.scopes_supported.includes("offline_access"))
		assert.equal(asData.client_id_metadata_document_supported, true)
		const asMcpRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server/mcp`)
		assert.equal(asMcpRes.status, 200)
		assert.deepEqual(await asMcpRes.json(), asData)
		const asNestedRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server/api/mcp`)
		assert.equal(asNestedRes.status, 200)
		assert.deepEqual(await asNestedRes.json(), asData)
		const oidcRes = await fetch(`${baseUrl}/.well-known/openid-configuration`)
		assert.equal(oidcRes.status, 200)
		const oidcData = await oidcRes.json()
		assert.equal(oidcData.authorization_endpoint, asData.authorization_endpoint)
		const oidcMcpRes = await fetch(`${baseUrl}/.well-known/openid-configuration/mcp`)
		assert.equal(oidcMcpRes.status, 200)
		assert.deepEqual(await oidcMcpRes.json(), oidcData)
	})
	await t.test("Unauthenticated POST /mcp and GET /mcp return 401 with RFC 9728 WWW-Authenticate header", async function () {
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
		const expose = res.headers.get("access-control-expose-headers") || ""
		assert.ok(expose.includes("WWW-Authenticate"))
		const allowHeaders = res.headers.get("access-control-allow-headers") || ""
		assert.ok(allowHeaders.includes("Mcp-Session-Id"))
		assert.ok(allowHeaders.includes("MCP-Protocol-Version"))
		assert.ok(allowHeaders.includes("Last-Event-ID"))
		const getMcpRes = await fetch(`${baseUrl}/mcp`, {
			method: "GET",
			headers: { "accept": "text/event-stream" }
		})
		assert.equal(getMcpRes.status, 401)
		assert.ok((getMcpRes.headers.get("www-authenticate") || "").includes("/.well-known/oauth-protected-resource"))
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
				redirect_uris: ["javascript:alert(1)"]
			})
		})
		assert.equal(evilRes.status, 400)
		assert.equal((await evilRes.json()).error, "invalid_redirect_uri")
		const httpRemoteRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Insecure HTTP Remote Client",
				redirect_uris: ["http://evil.example.com/steal"]
			})
		})
		assert.equal(httpRemoteRes.status, 400)
		assert.equal((await httpRemoteRes.json()).error, "invalid_redirect_uri")
		const prevDomains = process.env.ALLOWED_REDIRECT_DOMAINS
		process.env.ALLOWED_REDIRECT_DOMAINS = "claude.ai,anthropic.com"
		try {
			const blockedDomainRes = await fetch(`${baseUrl}/oauth/register`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					client_name: "Blocked Domain Client",
					redirect_uris: ["https://evil.example.com/steal"]
				})
			})
			assert.equal(blockedDomainRes.status, 400)
			assert.equal((await blockedDomainRes.json()).error, "invalid_redirect_uri")
		} finally {
			if (prevDomains === undefined) delete process.env.ALLOWED_REDIRECT_DOMAINS
			else process.env.ALLOWED_REDIRECT_DOMAINS = prevDomains
		}
		const fragRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Fragment Client",
				redirect_uris: ["http://127.0.0.1:54321/callback#frag"]
			})
		})
		assert.equal(fragRes.status, 400)
		assert.equal((await fragRes.json()).error, "invalid_redirect_uri")
		const agyRegRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Google Antigravity CLI",
				redirect_uris: ["https://antigravity.google/oauth-callback"]
			})
		})
		assert.equal(agyRegRes.status, 201)
		const customSchemeRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "IDE Custom Scheme Client",
				redirect_uris: [
					"cursor://anysphere.cursor-mcp/oauth/callback",
					"vscode://mcp/callback"
				]
			})
		})
		assert.equal(customSchemeRes.status, 201)
		const customClient = await customSchemeRes.json()
		assert.deepEqual(customClient.redirect_uris, [
			"cursor://anysphere.cursor-mcp/oauth/callback",
			"vscode://mcp/callback"
		])
		const autoSecretRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_id: "fixed_dcr_client",
				client_name: "Auto Secret Confidential Client",
				redirect_uris: ["http://127.0.0.1:54321/callback"],
				token_endpoint_auth_method: "client_secret_basic"
			})
		})
		assert.equal(autoSecretRes.status, 201)
		const autoSecretClient = await autoSecretRes.json()
		assert.equal(autoSecretClient.client_id, "fixed_dcr_client")
		assert.ok(autoSecretClient.client_secret && autoSecretClient.client_secret.startsWith("cs_"))
		assert.equal(autoSecretClient.client_secret_expires_at, 0)
		// Attempting to overwrite existing client_id via unauthenticated DCR issues a new client_id
		const overwriteAttemptRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_id: "fixed_dcr_client",
				client_name: "Hijacker",
				redirect_uris: ["https://attacker.example.com/cb"]
			})
		})
		assert.equal(overwriteAttemptRes.status, 201)
		const overwriteAttemptClient = await overwriteAttemptRes.json()
		assert.notEqual(overwriteAttemptClient.client_id, "fixed_dcr_client")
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
		// Browser HTML navigation to /oauth/authorize serves the SPA shell (both Accept: text/html and Accept: */*)
		const htmlRes = await fetch(`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}`, {
			headers: { "accept": "text/html" }
		})
		assert.equal(htmlRes.status, 200)
		const htmlText = await htmlRes.text()
		assert.ok(htmlText.includes("<x-nav></x-nav>"))
		const wildcardHtmlRes = await fetch(`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(client.client_id)}`, {
			headers: { "accept": "*/*" }
		})
		assert.equal(wildcardHtmlRes.status, 200)
		assert.ok((wildcardHtmlRes.headers.get("content-type") || "").includes("text/html"))
		assert.ok((await wildcardHtmlRes.text()).includes("<x-nav></x-nav>"))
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
		// 5. Submit consent via POST /oauth/authorize
		const consentRes = await fetch(`${baseUrl}/oauth/authorize`, {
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
		const consentRes2 = await fetch(`${baseUrl}/oauth/authorize`, {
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
		assert.ok(tokenData.refresh_token && tokenData.refresh_token.startsWith("mcp_rt_"))
		assert.equal(tokenData.token_type, "Bearer")
		// 7b. Rotate access_token and refresh_token via grant_type: "refresh_token"
		const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				grant_type: "refresh_token",
				refresh_token: tokenData.refresh_token,
				client_id: client.client_id
			})
		})
		assert.equal(refreshRes.status, 200)
		assert.equal(refreshRes.headers.get("cache-control"), "no-store")
		const refreshedData = await refreshRes.json()
		assert.ok(refreshedData.access_token.startsWith("mcp_"))
		assert.notEqual(refreshedData.access_token, tokenData.access_token)
		assert.ok(refreshedData.refresh_token.startsWith("mcp_rt_"))
		assert.notEqual(refreshedData.refresh_token, tokenData.refresh_token)
		// Old refresh_token is single-use and rejected after rotation
		const replayRefreshRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				grant_type: "refresh_token",
				refresh_token: tokenData.refresh_token,
				client_id: client.client_id
			})
		})
		assert.equal(replayRefreshRes.status, 400)
		assert.equal((await replayRefreshRes.json()).error, "invalid_grant")
		// 8. Call POST /mcp with the rotated OAuth Bearer token
		const mcpRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${refreshedData.access_token}`
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 10,
				method: "tools/call",
				params: { name: "http_api", arguments: { url: "/api/account" } }
			})
		})
		assert.equal(mcpRes.status, 200)
		const mcpJson = await mcpRes.json()
		assert.equal(mcpJson.result.isError, false)
		const acc = JSON.parse(mcpJson.result.content[0].text)
		assert.equal(acc.email, "oauth_user@example.com")
		// 9. Revoke session via POST /oauth/revoke using refresh_token
		const revRes = await fetch(`${baseUrl}/oauth/revoke`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: refreshedData.refresh_token })
		})
		assert.equal(revRes.status, 200)
		// Subsequent MCP call with revoked token returns 401
		const afterRevokeRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${refreshedData.access_token}`
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" })
		})
		assert.equal(afterRevokeRes.status, 401)
		// 10. Client ID Metadata Document flow (e.g. Google Antigravity CLI)
		const agyClientId = "https://antigravity.google/oauth/client-metadata.json"
		const agyRedirectUri = "https://antigravity.google/oauth-callback"
		const agyDetailsRes = await fetch(
			`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(agyClientId)}&redirect_uri=${encodeURIComponent(agyRedirectUri)}&response_type=code&state=agy_state&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`,
			{
				headers: {
					"accept": "application/json",
					"authorization": `Bearer ${userToken}`
				}
			}
		)
		assert.equal(agyDetailsRes.status, 200)
		const agyDetails = await agyDetailsRes.json()
		assert.equal(agyDetails.client.client_id, agyClientId)
		assert.equal(agyDetails.client.client_name, "Google Antigravity")
		// Mismatched non-loopback HTTPS redirect_uri for an unregistered URL client_id is rejected
		const spoofedCimdRes = await fetch(
			`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(agyClientId)}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&response_type=code&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`,
			{
				headers: {
					"accept": "application/json",
					"authorization": `Bearer ${userToken}`
				}
			}
		)
		assert.equal(spoofedCimdRes.status, 400)
		// Loopback redirect_uri remains allowed for URL client_id (native/CLI flows)
		const loopbackCimdRes = await fetch(
			`${baseUrl}/oauth/authorize?client_id=${encodeURIComponent(agyClientId)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:54321/cb")}&response_type=code&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`,
			{
				headers: {
					"accept": "application/json",
					"authorization": `Bearer ${userToken}`
				}
			}
		)
		assert.equal(loopbackCimdRes.status, 200)
		const agyConsentRes = await fetch(`${baseUrl}/oauth/authorize`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${userToken}`
			},
			body: JSON.stringify({
				client_id: agyClientId,
				redirect_uri: agyRedirectUri,
				state: "agy_state",
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
				approve: true
			})
		})
		assert.equal(agyConsentRes.status, 200)
		const agyConsent = await agyConsentRes.json()
		assert.ok(agyConsent.code)
		const agyTokenRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				grant_type: "authorization_code",
				code: agyConsent.code,
				redirect_uri: agyRedirectUri,
				client_id: agyClientId,
				code_verifier: codeVerifier
			})
		})
		assert.equal(agyTokenRes.status, 200)
		assert.equal(agyTokenRes.headers.get("cache-control"), "no-store")
		assert.equal(agyTokenRes.headers.get("pragma"), "no-cache")
		const agyTokenData = await agyTokenRes.json()
		assert.ok(agyTokenData.access_token.startsWith("mcp_"))
		const agyMcpRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${agyTokenData.access_token}`
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 12,
				method: "tools/call",
				params: { name: "http_api", arguments: { url: "/api/account" } }
			})
		})
		assert.equal(agyMcpRes.status, 200)
		const agyMcpData = await agyMcpRes.json()
		assert.equal(agyMcpData.result.isError, false)
		assert.equal(JSON.parse(agyMcpData.result.content[0].text).email, "oauth_user@example.com")
		// 11. client_secret_basic authentication on POST /oauth/token
		const secretRegRes = await fetch(`${baseUrl}/oauth/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_id: "confidential_mcp_client",
				client_secret: "s3cr3t:p@ss!",
				client_name: "Confidential MCP Client",
				redirect_uris: ["http://127.0.0.1:56789/cb"],
				token_endpoint_auth_method: "client_secret_basic"
			})
		})
		assert.equal(secretRegRes.status, 201)
		const secretConsent1 = await (await fetch(`${baseUrl}/oauth/authorize`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${userToken}` },
			body: JSON.stringify({
				client_id: "confidential_mcp_client",
				redirect_uri: "http://127.0.0.1:56789/cb",
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
				approve: true
			})
		})).json()
		// Missing or wrong client_secret returns 401 invalid_client
		const wrongSecretRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Basic ${Buffer.from("confidential_mcp_client:wrong").toString("base64")}`
			},
			body: JSON.stringify({
				grant_type: "authorization_code",
				code: secretConsent1.code,
				redirect_uri: "http://127.0.0.1:56789/cb",
				code_verifier: codeVerifier
			})
		})
		assert.equal(wrongSecretRes.status, 401)
		assert.equal(wrongSecretRes.headers.get("www-authenticate"), 'Basic realm="oauth"')
		assert.equal((await wrongSecretRes.json()).error, "invalid_client")
		// Valid RFC 6749 percent-encoded Basic auth succeeds
		const secretConsent2 = await (await fetch(`${baseUrl}/oauth/authorize`, {
			method: "POST",
			headers: { "content-type": "application/json", "authorization": `Bearer ${userToken}` },
			body: JSON.stringify({
				client_id: "confidential_mcp_client",
				redirect_uri: "http://127.0.0.1:56789/cb",
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
				approve: true
			})
		})).json()
		const basicCreds = `${encodeURIComponent("confidential_mcp_client")}:${encodeURIComponent("s3cr3t:p@ss!")}`
		const okSecretRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Basic ${Buffer.from(basicCreds).toString("base64")}`
			},
			body: JSON.stringify({
				grant_type: "authorization_code",
				code: secretConsent2.code,
				redirect_uri: "http://127.0.0.1:56789/cb",
				code_verifier: codeVerifier
			})
		})
		assert.equal(okSecretRes.status, 200)
		const okSecretToken = await okSecretRes.json()
		assert.ok(okSecretToken.access_token.startsWith("mcp_"))
		assert.ok(okSecretToken.refresh_token.startsWith("mcp_rt_"))
		// Failed refresh_token attempts with wrong client_id or wrong client_secret do NOT destroy the session
		const badClientRefreshRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				grant_type: "refresh_token",
				refresh_token: okSecretToken.refresh_token,
				client_id: "wrong_client_id"
			})
		})
		assert.equal(badClientRefreshRes.status, 400)
		assert.equal((await badClientRefreshRes.json()).error, "invalid_grant")
		const badSecretRefreshRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Basic ${Buffer.from("confidential_mcp_client:wrong_secret").toString("base64")}`
			},
			body: JSON.stringify({
				grant_type: "refresh_token",
				refresh_token: okSecretToken.refresh_token
			})
		})
		assert.equal(badSecretRefreshRes.status, 401)
		assert.equal((await badSecretRefreshRes.json()).error, "invalid_client")
		// Existing access_token and refresh_token remain intact and usable
		const stillValidMcpRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Bearer ${okSecretToken.access_token}`
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 13, method: "tools/list" })
		})
		assert.equal(stillValidMcpRes.status, 200)
		const goodSecretRefreshRes = await fetch(`${baseUrl}/oauth/token`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"authorization": `Basic ${Buffer.from(basicCreds).toString("base64")}`
			},
			body: JSON.stringify({
				grant_type: "refresh_token",
				refresh_token: okSecretToken.refresh_token
			})
		})
		assert.equal(goodSecretRefreshRes.status, 200)
		const goodRefreshed = await goodSecretRefreshRes.json()
		assert.ok(goodRefreshed.access_token.startsWith("mcp_"))
		assert.notEqual(goodRefreshed.access_token, okSecretToken.access_token)
	})
})
