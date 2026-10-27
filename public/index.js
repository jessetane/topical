const state = {
	authenticated: false,
	user: null,
	providers: ["email"]
}

const listeners = new Set()

function notify () {
	for (const fn of listeners) {
		fn(state)
	}
}

export async function apiFetch (path, options = {}) {
	const headers = Object.assign({ "Accept": "application/json" }, options.headers || {})
	if (options.body && typeof options.body === "object") {
		headers["Content-Type"] = "application/json"
		options.body = JSON.stringify(options.body)
	}
	const res = await fetch(path, {
		...options,
		headers,
		credentials: "same-origin"
	})
	const data = await res.json().catch(function () { return {} })
	if (!res.ok) {
		const err = new Error(data.error_description || data.error || `HTTP ${res.status}`)
		err.status = res.status
		err.data = data
		throw err
	}
	return data
}

export async function refreshAuth () {
	try {
		const status = await apiFetch("/api/auth/status")
		state.authenticated = Boolean(status.authenticated)
		state.user = status.user || null
		state.providers = Array.isArray(status.providers) ? status.providers : ["email"]
	} catch (e) {
		state.authenticated = false
		state.user = null
	}
	notify()
	return state
}

export function navigate (url) {
	window.history.pushState({}, "", url)
	renderRoute()
}

function escapeHtml (str) {
	return String(str ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
}

class XNav extends HTMLElement {
	connectedCallback () {
		this.unsubscribe = function () { listeners.delete(this.renderBound) }.bind(this)
		this.renderBound = this.render.bind(this)
		listeners.add(this.renderBound)
		this.render()
	}
	disconnectedCallback () {
		if (this.unsubscribe) this.unsubscribe()
	}
	render () {
		if (state.authenticated && state.user) {
			this.innerHTML = `
				<nav>
					<a href="/topics" data-nav>Topics</a>
					<a href="/account" data-nav>Account</a>
					<a href="#" id="nav-logout-btn">Logout</a>
				</nav>
			`
			const btn = this.querySelector("#nav-logout-btn")
			if (btn) {
				btn.addEventListener("click", async function (e) {
					e.preventDefault()
					await apiFetch("/api/sessions", { method: "DELETE" }).catch(function () {})
					await refreshAuth()
					navigate("/")
				})
			}
		} else {
			this.innerHTML = `
				<nav>
					<a href="/login" data-nav>Sign in</a>
				</nav>
			`
		}
	}
}

class XHome extends HTMLElement {
	connectedCallback () {
		this.copyTimer = null
		this.unsubscribe = function () { listeners.delete(this.renderBound) }.bind(this)
		this.renderBound = this.render.bind(this)
		listeners.add(this.renderBound)
		this.render()
	}
	disconnectedCallback () {
		if (this.copyTimer) {
			clearTimeout(this.copyTimer)
			this.copyTimer = null
		}
		if (this.unsubscribe) this.unsubscribe()
	}
	render () {
		const self = this
		const origin = window.location.origin
		const appName = document.title || "Topical"
		this.copyUrlValue = `${origin}/mcp`
		this.innerHTML = `
			<h1>${escapeHtml(appName)}</h1>
			<h2><code id="mcp-url">${escapeHtml(this.copyUrlValue)}</code></h2>
			${state.authenticated
				? `<p><a href="/topics" data-nav>Topics</a> &middot; <a href="/account" data-nav>Account</a> &middot; <a href="#" id="home-logout">Logout</a></p>`
				: `<p><a href="/login" data-nav>Sign in</a></p>`
			}
		`
		const mcpCode = this.querySelector("#mcp-url")
		if (mcpCode) {
			mcpCode.addEventListener("click", function (evt) {
				const target = evt.currentTarget
				const value = self.copyUrlValue
				if (self.copyTimer) {
					clearTimeout(self.copyTimer)
				}
				target.textContent = "Copied!"
				if (navigator.clipboard && navigator.clipboard.writeText) {
					navigator.clipboard.writeText(value).catch(function () {})
				}
				self.copyTimer = setTimeout(function () {
					target.textContent = value
					self.copyTimer = null
				}, 500)
			})
		}
		const logoutLink = this.querySelector("#home-logout")
		if (logoutLink) {
			logoutLink.addEventListener("click", async function (e) {
				e.preventDefault()
				await apiFetch("/api/sessions", { method: "DELETE" }).catch(function () {})
				await refreshAuth()
				navigate("/")
			})
		}
	}
}

class XLogin extends HTMLElement {
	connectedCallback () {
		this.error = null
		this.render()
	}
	render () {
		const self = this
		const url = new URL(window.location.href)
		const returnTo = url.searchParams.get("return_to") || "/account"
		const allowPhone = state.providers.includes("phone")
		const placeholder = allowPhone ? "you@example.com or +15551234567" : "you@example.com"
		const labelText = allowPhone ? "Email Address or Phone Number" : "Email Address"
		this.innerHTML = `
			<section class="panel narrow-panel">
				<h2>Sign In</h2>
				${this.error ? `<div class="error-msg">${escapeHtml(this.error)}</div>` : ""}
				<form id="login-form">
					<div class="field">
						<label for="login-identifier">${labelText}</label>
						<input id="login-identifier" name="identifier" type="text" required placeholder="${placeholder}" autocomplete="username">
					</div>
					<button type="submit">Send Verification Code</button>
				</form>
			</section>
		`
		const form = this.querySelector("#login-form")
		form.addEventListener("submit", async function (e) {
			e.preventDefault()
			const identifier = form.identifier.value.trim()
			try {
				const res = await apiFetch("/api/auth", {
					method: "POST",
					body: { identifier, return_to: returnTo }
				})
				const nextUrl = `/login/verify?id=${encodeURIComponent(res.id)}&return_to=${encodeURIComponent(returnTo)}`
				navigate(nextUrl)
			} catch (err) {
				self.error = err.message
				self.render()
			}
		})
	}
}

class XLoginVerify extends HTMLElement {
	connectedCallback () {
		this.error = null
		this.challenge = null
		this.loadChallenge()
	}
	async loadChallenge () {
		const url = new URL(window.location.href)
		const id = url.searchParams.get("id")
		if (!id) {
			navigate("/login")
			return
		}
		try {
			this.challenge = await apiFetch(`/api/auth?id=${encodeURIComponent(id)}`)
			if (this.challenge.status === "authenticated" || this.challenge.verified) {
				await refreshAuth()
				navigate(url.searchParams.get("return_to") || this.challenge.return_to || "/account")
				return
			}
		} catch (err) {
			this.error = err.message
		}
		this.render()
	}
	render () {
		const self = this
		const url = new URL(window.location.href)
		const id = url.searchParams.get("id") || ""
		const ch = this.challenge
		const returnTo = url.searchParams.get("return_to") || (ch && ch.return_to) || "/account"
		const availableFactors = (ch && Array.isArray(ch.available_factors)) ? ch.available_factors : []
		const needsFactorSelection = ch && ch.status === "mfa_required" && availableFactors.length > 0 && !this.factorSelected
		this.innerHTML = `
			<section class="panel narrow-panel">
				<h2>Verify Sign In</h2>
				${this.error ? `<div class="error-msg">${escapeHtml(this.error)}</div>` : ""}
				${ch ? `<p class="muted">Target: ${escapeHtml(ch.identifier || "")} (${escapeHtml(ch.status)})</p>` : ""}
				${needsFactorSelection ? `
					<div class="field">
						<label>Select Secondary MFA Factor (${ch.verified_count}/${ch.required_factors} verified)</label>
						<div class="row">
							${availableFactors.map(function (f) {
								return `<button type="button" class="factor-btn" data-factor-id="${escapeHtml(f.id)}">${escapeHtml(f.provider)}: ${escapeHtml(f.masked)}</button>`
							}).join("")}
						</div>
					</div>
				` : `
					<form id="verify-form">
						<div class="field">
							<label for="verify-code">6-Digit Verification Code</label>
							<input id="verify-code" name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required placeholder="123456" autocomplete="one-time-code">
						</div>
						<div class="row">
							<button type="submit">Verify Code</button>
							<button type="button" class="secondary" id="cancel-btn">Cancel</button>
						</div>
					</form>
				`}
			</section>
		`
		for (const btn of this.querySelectorAll(".factor-btn")) {
			btn.addEventListener("click", async function () {
				const factorId = btn.getAttribute("data-factor-id")
				try {
					self.challenge = await apiFetch("/api/auth", {
						method: "PATCH",
						body: { id, factor_id: factorId }
					})
					self.factorSelected = true
					self.error = null
					self.render()
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		const form = this.querySelector("#verify-form")
		if (form) {
			form.addEventListener("submit", async function (e) {
				e.preventDefault()
				const code = form.code.value.trim()
				try {
					const res = await apiFetch("/api/auth", {
						method: "PATCH",
						body: { id, code }
					})
					if (res.status === "authenticated" || res.verified) {
						await refreshAuth()
						navigate(res.return_to || returnTo)
					} else {
						self.challenge = res
						self.factorSelected = false
						self.error = null
						self.render()
					}
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		const cancelBtn = this.querySelector("#cancel-btn")
		if (cancelBtn) {
			cancelBtn.addEventListener("click", async function () {
				await apiFetch(`/api/auth?id=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(function () {})
				navigate("/login")
			})
		}
	}
}

class XAuth extends HTMLElement {
	connectedCallback () {
		this.verifyMagicLink()
	}
	async verifyMagicLink () {
		const url = new URL(window.location.href)
		const id = url.searchParams.get("id")
		const code = url.searchParams.get("code")
		const queryReturnTo = url.searchParams.get("return_to")
		if (!id || !code) {
			this.innerHTML = `<section class="panel narrow-panel"><div class="error-msg">Missing challenge id or verification code.</div></section>`
			return
		}
		this.innerHTML = `<section class="panel narrow-panel"><p>Verifying authentication link...</p></section>`
		try {
			const res = await apiFetch("/api/auth", {
				method: "PATCH",
				body: { id, code }
			})
			const finalReturnTo = queryReturnTo || res.return_to || "/account"
			if (res.status === "authenticated" || res.verified) {
				await refreshAuth()
				navigate(finalReturnTo)
			} else {
				navigate(`/login/verify?id=${encodeURIComponent(id)}&return_to=${encodeURIComponent(finalReturnTo)}`)
			}
		} catch (err) {
			this.innerHTML = `<section class="panel narrow-panel"><div class="error-msg">${escapeHtml(err.message)}</div><a href="/login" data-nav>Return to Sign In</a></section>`
		}
	}
}

class XOAuthAuthorize extends HTMLElement {
	connectedCallback () {
		this.details = null
		this.error = null
		this.loadDetails()
	}
	async loadDetails () {
		if (!state.authenticated) {
			const returnTo = window.location.pathname + window.location.search
			navigate(`/login?return_to=${encodeURIComponent(returnTo)}`)
			return
		}
		try {
			this.details = await apiFetch(`/oauth/authorize${window.location.search}`)
		} catch (err) {
			if (err.status === 401) {
				const returnTo = window.location.pathname + window.location.search
				navigate(`/login?return_to=${encodeURIComponent(returnTo)}`)
				return
			}
			this.error = err.message
		}
		this.render()
	}
	render () {
		const self = this
		if (this.error) {
			this.innerHTML = `<section class="panel narrow-panel"><h2>OAuth Authorization Error</h2><div class="error-msg">${escapeHtml(this.error)}</div></section>`
			return
		}
		if (!this.details) {
			this.innerHTML = `<section class="panel narrow-panel"><p>Loading authorization request...</p></section>`
			return
		}
		const d = this.details
		const clientName = escapeHtml(d.client && (d.client.client_name || d.client.client_id))
		const userLabel = escapeHtml(d.user && (d.user.username || d.user.email || d.user.id))
		this.innerHTML = `
			<section class="panel narrow-panel">
				<h2>Authorize Application</h2>
				<p><strong>${clientName}</strong> is requesting access to your account (<strong>${userLabel}</strong>).</p>
				<p class="muted">Requested Scope: <code>${escapeHtml(d.scope || "mcp")}</code></p>
				<p class="muted">Redirect URI: <code>${escapeHtml(d.redirect_uri)}</code></p>
				<div class="row">
					<button type="button" id="oauth-approve-btn">Approve Access</button>
					<button type="button" class="secondary" id="oauth-deny-btn">Deny</button>
				</div>
			</section>
		`
		async function submitDecision (approve) {
			try {
				const url = new URL(window.location.href)
				const payload = Object.fromEntries(url.searchParams.entries())
				payload.approve = approve
				const res = await apiFetch("/oauth/authorize/consent", {
					method: "POST",
					body: payload
				})
				if (res.redirect_uri) {
					window.location.href = res.redirect_uri
				}
			} catch (err) {
				self.error = err.message
				self.render()
			}
		}
		this.querySelector("#oauth-approve-btn").addEventListener("click", function () { submitDecision(true) })
		this.querySelector("#oauth-deny-btn").addEventListener("click", function () { submitDecision(false) })
	}
}

class XAccount extends HTMLElement {
	connectedCallback () {
		this.account = null
		this.sessions = []
		this.linkChallenge = null
		this.conflictState = null
		this.mfaMergeState = null
		this.mfaFactorSelected = false
		this.message = null
		this.error = null
		this.loadData()
	}
	async loadData () {
		if (!state.authenticated) {
			navigate("/login?return_to=%2Faccount")
			return
		}
		try {
			const [acc, sessRes] = await Promise.all([
				apiFetch("/api/account"),
				apiFetch("/api/sessions")
			])
			this.account = acc
			this.sessions = sessRes.sessions || []
		} catch (err) {
			this.error = err.message
		}
		this.render()
	}
	render () {
		if (!this.account) {
			this.innerHTML = `<section class="panel"><p>${this.error ? escapeHtml(this.error) : "Loading account..."}</p></section>`
			return
		}
		const acc = this.account
		const identities = Array.isArray(acc.identities) ? acc.identities : []
		const mergeFactors = (this.mfaMergeState && Array.isArray(this.mfaMergeState.available_factors)) ? this.mfaMergeState.available_factors : []
		const needsMergeFactorSelection = Boolean(this.mfaMergeState && mergeFactors.length > 0 && !this.mfaFactorSelected)
		this.innerHTML = `
			${this.error ? `<div class="error-msg">${escapeHtml(this.error)}</div>` : ""}
			${this.message ? `<div class="ok-msg">${escapeHtml(this.message)}</div>` : ""}
			<section class="panel">
				<h2>Profile</h2>
				<form id="profile-form">
					<div class="field">
						<label>User ID</label>
						<input type="text" value="${escapeHtml(acc.id)}" disabled>
					</div>
					<div class="field">
						<label for="acc-username">Username</label>
						<input id="acc-username" name="username" type="text" value="${escapeHtml(acc.username)}" required>
					</div>
					<div class="field">
						<label for="acc-display">Display Name</label>
						<input id="acc-display" name="display_name" type="text" value="${escapeHtml(acc.display_name || "")}">
					</div>
					<div class="field">
						<label>Capabilities</label>
						<div class="row">
							${(acc.capabilities && acc.capabilities.length > 0)
								? acc.capabilities.map(function (c) { return `<span class="badge">${escapeHtml(c)}</span>` }).join("")
								: `<span class="muted">standard</span>`
							}
						</div>
					</div>
					<button type="submit">Save Profile</button>
				</form>
			</section>
			<section class="panel">
				<h2>Linked Identities &amp; MFA Security</h2>
				<table>
					<thead>
						<tr>
							<th>Provider</th>
							<th>Identifier</th>
							<th>Flags</th>
							<th>Actions</th>
						</tr>
					</thead>
					<tbody>
						${identities.map(function (ident) {
							return `
								<tr>
									<td data-label="Provider">${escapeHtml(ident.provider)}</td>
									<td data-label="Identifier">${escapeHtml(ident.identifier)}</td>
									<td data-label="Flags">
										${ident.is_profile ? `<span class="badge">profile</span>` : ""}
										${ident.is_contact ? `<span class="badge">contact</span>` : ""}
										${!ident.is_profile && !ident.is_contact ? `<span class="muted">-</span>` : ""}
									</td>
									<td class="row">
										<button type="button" class="secondary toggle-profile-btn" data-id="${escapeHtml(ident.id)}" data-val="${ident.is_profile ? "1" : "0"}">${ident.is_profile ? "Unset Profile" : "Set Profile"}</button>
										<button type="button" class="secondary toggle-contact-btn" data-id="${escapeHtml(ident.id)}" data-val="${ident.is_contact ? "1" : "0"}">${ident.is_contact ? "Unset Contact" : "Set Contact"}</button>
										<button type="button" class="danger unlink-btn" data-id="${escapeHtml(ident.id)}">Unlink</button>
									</td>
								</tr>
							`
						}).join("")}
					</tbody>
				</table>
				<form id="mfa-form">
					<div class="field">
						<label for="req-factors">Required Authentication Factors (MFA)</label>
						<div class="row">
							<input id="req-factors" name="required_factors" type="number" min="1" max="${Math.max(1, identities.length)}" value="${acc.required_factors || 1}" class="input-short">
							<button type="submit" class="secondary">Update MFA</button>
						</div>
					</div>
				</form>
				<hr class="divider">
				<h3>Link New Identity</h3>
				${!this.linkChallenge ? `
					<form id="link-req-form" class="row">
						<input name="identifier" type="text" required placeholder="Add email or phone" class="flex-1">
						<button type="submit">Send Code</button>
					</form>
				` : needsMergeFactorSelection ? `
					<div class="field">
						<label>Select Secondary MFA Factor to Merge Account (${this.mfaMergeState.verified_count}/${this.mfaMergeState.required_factors} verified)</label>
						<div class="row">
							${mergeFactors.map(function (f) {
								return `<button type="button" class="merge-factor-btn" data-factor-id="${escapeHtml(f.id)}">${escapeHtml(f.provider)}: ${escapeHtml(f.masked)}</button>`
							}).join("")}
							<button type="button" class="secondary" id="cancel-link-btn">Cancel</button>
						</div>
					</div>
				` : `
					<form id="link-verify-form">
						<p class="muted">Enter code sent to ${escapeHtml(this.linkChallenge.identifier)}</p>
						<div class="row">
							<input name="code" type="text" required placeholder="6-digit code" maxlength="6" class="input-code">
							<button type="submit">${this.conflictState ? "Confirm Account Merge" : "Verify & Link"}</button>
							<button type="button" class="secondary" id="cancel-link-btn">Cancel</button>
						</div>
					</form>
				`}
			</section>
			<section class="panel">
				<div class="section-header">
					<h2>Active Sessions (${this.sessions.length})</h2>
					<button type="button" class="secondary" id="revoke-others-btn">Revoke Other Sessions</button>
				</div>
				<table>
					<thead>
						<tr>
							<th>Type</th>
							<th>Client / Agent</th>
							<th>Created</th>
							<th>Action</th>
						</tr>
					</thead>
					<tbody>
						${this.sessions.map(function (s) {
							return `
								<tr>
									<td data-label="Type"><span class="badge">${escapeHtml(s.type || "cookie")}</span> ${s.current ? `<span class="badge">current</span>` : ""}</td>
									<td data-label="Client">${escapeHtml(s.name || s.client_id || s.user_agent || "-")}</td>
									<td data-label="Created">${escapeHtml(s.created_at || "")}</td>
									<td class="row"><button type="button" class="danger revoke-sess-btn" data-id="${escapeHtml(s.id)}">Revoke</button></td>
								</tr>
							`
						}).join("")}
					</tbody>
				</table>
			</section>
		`
		this.bindEvents()
	}
	bindEvents () {
		const self = this
		const profileForm = this.querySelector("#profile-form")
		if (profileForm) {
			profileForm.addEventListener("submit", async function (e) {
				e.preventDefault()
				try {
					self.account = await apiFetch("/api/account", {
						method: "PATCH",
						body: {
							username: profileForm.username.value.trim(),
							display_name: profileForm.display_name.value.trim()
						}
					})
					self.message = "Profile updated."
					self.error = null
					await refreshAuth()
					self.render()
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		const mfaForm = this.querySelector("#mfa-form")
		if (mfaForm) {
			mfaForm.addEventListener("submit", async function (e) {
				e.preventDefault()
				try {
					self.account = await apiFetch("/api/account/security", {
						method: "PATCH",
						body: { required_factors: Number(mfaForm.required_factors.value) }
					})
					self.message = "Security settings updated."
					self.error = null
					self.render()
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		for (const btn of this.querySelectorAll(".toggle-profile-btn")) {
			btn.addEventListener("click", async function () {
				const id = btn.getAttribute("data-id")
				const cur = btn.getAttribute("data-val") === "1"
				try {
					await apiFetch(`/api/account/identities/${encodeURIComponent(id)}`, {
						method: "PATCH",
						body: { is_profile: !cur }
					})
					self.message = "Identity profile preference updated."
					self.error = null
					await refreshAuth()
					await self.loadData()
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		for (const btn of this.querySelectorAll(".toggle-contact-btn")) {
			btn.addEventListener("click", async function () {
				const id = btn.getAttribute("data-id")
				const cur = btn.getAttribute("data-val") === "1"
				try {
					await apiFetch(`/api/account/identities/${encodeURIComponent(id)}`, {
						method: "PATCH",
						body: { is_contact: !cur }
					})
					self.message = "Identity contact preference updated."
					self.error = null
					await self.loadData()
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		for (const btn of this.querySelectorAll(".unlink-btn")) {
			btn.addEventListener("click", async function () {
				const id = btn.getAttribute("data-id")
				try {
					await apiFetch(`/api/account/identities/${encodeURIComponent(id)}`, { method: "DELETE" })
					self.message = "Identity unlinked."
					self.error = null
					await self.loadData()
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		const linkReqForm = this.querySelector("#link-req-form")
		if (linkReqForm) {
			linkReqForm.addEventListener("submit", async function (e) {
				e.preventDefault()
				try {
					self.linkChallenge = await apiFetch("/api/account/identities/request", {
						method: "POST",
						body: { identifier: linkReqForm.identifier.value.trim() }
					})
					self.conflictState = null
					self.mfaMergeState = null
					self.mfaFactorSelected = false
					self.error = null
					self.render()
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		for (const btn of this.querySelectorAll(".merge-factor-btn")) {
			btn.addEventListener("click", async function () {
				const factorId = btn.getAttribute("data-factor-id")
				try {
					const res = await apiFetch("/api/account/identities/verify", {
						method: "POST",
						body: {
							id: self.linkChallenge.id,
							factor_id: factorId
						}
					})
					self.linkChallenge = Object.assign({}, self.linkChallenge, res)
					self.mfaFactorSelected = true
					self.error = null
					self.render()
				} catch (err) {
					self.error = err.message
					self.render()
				}
			})
		}
		const linkVerifyForm = this.querySelector("#link-verify-form")
		if (linkVerifyForm) {
			linkVerifyForm.addEventListener("submit", async function (e) {
				e.preventDefault()
				const code = linkVerifyForm.code.value.trim()
				try {
					await apiFetch("/api/account/identities/verify", {
						method: "POST",
						body: {
							id: self.linkChallenge.id,
							code,
							merge: Boolean(self.conflictState)
						}
					})
					self.linkChallenge = null
					self.conflictState = null
					self.mfaMergeState = null
					self.mfaFactorSelected = false
					self.message = "Identity linked."
					self.error = null
					await self.loadData()
				} catch (err) {
					if (err.status === 409 && err.data && err.data.conflict) {
						self.conflictState = err.data
						self.error = "This identity belongs to another account. Submit again to merge that account into yours."
					} else if (err.status === 403 && err.data && err.data.code === "MFA_REQUIRED") {
						self.mfaMergeState = err.data
						self.mfaFactorSelected = false
						self.error = err.message
					} else {
						self.error = err.message
					}
					self.render()
				}
			})
		}
		const cancelLinkBtn = this.querySelector("#cancel-link-btn")
		if (cancelLinkBtn) {
			cancelLinkBtn.addEventListener("click", function () {
				self.linkChallenge = null
				self.conflictState = null
				self.mfaMergeState = null
				self.mfaFactorSelected = false
				self.error = null
				self.render()
			})
		}
		const revokeOthersBtn = this.querySelector("#revoke-others-btn")
		if (revokeOthersBtn) {
			revokeOthersBtn.addEventListener("click", async function () {
				await apiFetch("/api/sessions/others", { method: "DELETE" })
				self.message = "Other sessions revoked."
				await self.loadData()
			})
		}
		for (const btn of this.querySelectorAll(".revoke-sess-btn")) {
			btn.addEventListener("click", async function () {
				const id = btn.getAttribute("data-id")
				await apiFetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" })
				await refreshAuth()
				await self.loadData()
			})
		}
	}
}

class XTopics extends HTMLElement {
	connectedCallback () {
		this.topics = []
		this.error = null
		this.loadTopics()
	}
	async loadTopics () {
		if (!state.authenticated) {
			navigate("/login?return_to=%2Ftopics")
			return
		}
		try {
			const topicsList = await apiFetch("/api/topics")
			this.topics = (Array.isArray(topicsList) ? topicsList : []).filter(function (t) { return !t.is_template })
		} catch (err) {
			this.error = err.message
		}
		this.render()
	}
	render () {
		this.innerHTML = `
			${this.error ? `<div class="error-msg">${escapeHtml(this.error)}</div>` : ""}
			<section class="panel">
				<h2>Tracked Topics (${this.topics.length})</h2>
				<table>
					<thead>
						<tr>
							<th>Topic</th>
							<th>Name</th>
							<th>Score</th>
							<th>Confidence</th>
						</tr>
					</thead>
					<tbody>
						${this.topics.map(function (t) {
							const hasScore = t.score !== undefined && t.score !== null
							const s = hasScore ? Number(t.score) : 0
							const cls = hasScore ? (s > 0.05 ? "score-pos" : (s < -0.05 ? "score-neg" : "")) : "muted"
							const sign = hasScore && s > 0 ? "+" : ""
							const scoreText = hasScore ? `${sign}${s.toFixed(2)}` : "-"
							const confText = hasScore ? Number(t.confidence || 0).toFixed(2) : "-"
							const confCls = hasScore ? "" : "muted"
							const isSelf = state.user && t.owner_id === state.user.id
							const topicKey = t.owner_id ? (isSelf ? `~/${t.id}` : `${t.owner_id}/${t.id}`) : t.id
							return `
								<tr>
									<td data-label="Topic"><code>${escapeHtml(topicKey)}</code></td>
									<td data-label="Name">${escapeHtml(t.name || t.id)}</td>
									<td data-label="Score" class="${cls}">${scoreText}</td>
									<td data-label="Confidence"${confCls ? ` class="${confCls}"` : ""}>${confText}</td>
								</tr>
							`
						}).join("")}
					</tbody>
				</table>
			</section>
		`
	}
}

customElements.define("x-nav", XNav)
customElements.define("x-home", XHome)
customElements.define("x-login", XLogin)
customElements.define("x-login-verify", XLoginVerify)
customElements.define("x-auth", XAuth)
customElements.define("x-oauth-authorize", XOAuthAuthorize)
customElements.define("x-account", XAccount)
customElements.define("x-topics", XTopics)

export function renderRoute () {
	const root = document.getElementById("app-root")
	if (!root) return
	const pathname = window.location.pathname
	let tag = "x-home"
	if (pathname === "/login") tag = "x-login"
	else if (pathname === "/login/verify") tag = "x-login-verify"
	else if (pathname === "/auth") tag = "x-auth"
	else if (pathname === "/oauth/authorize") tag = "x-oauth-authorize"
	else if (pathname === "/account") tag = "x-account"
	else if (pathname === "/topics" || pathname.startsWith("/topics/")) tag = "x-topics"
	document.body.classList.toggle("home-route", tag === "x-home")
	root.innerHTML = `<${tag}></${tag}>`
}

document.addEventListener("click", function (e) {
	const link = e.target.closest("a[data-nav]")
	if (link && link.href && link.origin === window.location.origin) {
		e.preventDefault()
		navigate(link.pathname + link.search)
	}
})

window.addEventListener("popstate", function () {
	renderRoute()
})

await refreshAuth()
renderRoute()
