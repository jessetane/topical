import qs from "node:querystring"

export {
	getBody,
	parseJsonBody,
	getCookies,
	setCookie,
	normalizeEmail,
	normalizePhone,
	sendMail,
	sendSms,
	parseDurationMs
}

function getBody (req) {
	return new Promise(function (resolve, reject) {
		const buffers = []
		req.on("data", function (chunk) { buffers.push(chunk) })
		req.on("error", reject)
		req.on("end", function () { resolve(Buffer.concat(buffers).toString()) })
	})
}

async function parseJsonBody (req) {
	if (req.body && typeof req.body === "object") return req.body
	const raw = await getBody(req)
	if (!raw || !raw.trim()) return {}
	const ct = (req.headers && req.headers["content-type"]) || ""
	if (ct.includes("application/x-www-form-urlencoded")) {
		return Object.assign({}, qs.parse(raw))
	}
	try {
		return JSON.parse(raw)
	} catch (err) {
		const e = new Error("Invalid JSON body")
		e.status = 400
		throw e
	}
}

function getCookies (req) {
	const header = req && req.headers ? req.headers.cookie : ""
	const cookies = {}
	if (!header) return cookies
	const parts = header.split(";")
	for (const part of parts) {
		const idx = part.indexOf("=")
		if (idx === -1) continue
		const key = part.slice(0, idx).trim()
		const val = part.slice(idx + 1).trim()
		try {
			cookies[key] = decodeURIComponent(val)
		} catch (e) {
			cookies[key] = val
		}
	}
	return cookies
}

function setCookie (res, name, value, options = {}) {
	const parts = [`${name}=${encodeURIComponent(value)}`]
	if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`)
	if (options.path) parts.push(`Path=${options.path}`)
	else parts.push("Path=/")
	if (options.httpOnly !== false) parts.push("HttpOnly")
	if (options.sameSite) parts.push(`SameSite=${options.sameSite}`)
	else parts.push("SameSite=Lax")
	if (options.secure) parts.push("Secure")
	const cookieStr = parts.join("; ")
	const existing = res.getHeader ? res.getHeader("Set-Cookie") : undefined
	if (existing) {
		const next = Array.isArray(existing) ? [...existing, cookieStr] : [existing, cookieStr]
		res.setHeader("Set-Cookie", next)
	} else {
		res.setHeader("Set-Cookie", cookieStr)
	}
}

function normalizeEmail (email) {
	if (typeof email !== "string") return null
	email = email.toLowerCase().replace(/\s+/g, "")
	let parts = email.split("@")
	if (parts.length !== 2) return null
	if (parts[0].length < 1) return null
	if (parts[1].length < 4) return null
	parts = parts[1].split(".")
	if (parts.length < 2) return null
	if (parts.at(-1).length < 2) return null
	return email
}

function normalizePhone (phone) {
	if (typeof phone !== "string") return null
	const cleaned = phone.replace(/[^\d+]/g, "")
	if (/^\+[1-9]\d{7,14}$/.test(cleaned)) return cleaned
	if (/^\d{10}$/.test(cleaned)) return "+1" + cleaned
	if (/^1\d{10}$/.test(cleaned)) return "+" + cleaned
	return null
}

async function sendMail (opts) {
	const domain = opts.domain || process.env.MAILGUN_DOMAIN
	const apiKey = opts.apiKey || process.env.MAILGUN_API_KEY
	if (!domain || !apiKey) {
		throw new Error("MAILGUN_DOMAIN or MAILGUN_API_KEY environment variable is not configured")
	}
	const appName = opts.appName || process.env.APP_NAME || ""
	const sender = opts.sender || process.env.MAILGUN_SENDER || (appName ? appName.toLowerCase().replace(/\s+/g, "-") : "alerts")
	const fromAddr = `${sender}@${domain}`
	const from = appName ? `${appName} <${fromAddr}>` : fromAddr
	const res = await fetch(`https://api.mailgun.net/v3/${domain}/messages`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Basic ${Buffer.from(`api:${apiKey}`).toString("base64")}`
		},
		body: qs.stringify(Object.assign({ from }, opts))
	})
	if (res.status !== 200) {
		throw new Error(await res.text())
	}
	return res
}

async function sendSms ({ to, body }) {
	const sid = process.env.TWILIO_ACCOUNT_SID
	const token = process.env.TWILIO_AUTH_TOKEN
	const from = process.env.TWILIO_FROM_NUMBER
	if (!sid || !token || !from) {
		console.log(`[SMS DEV] To: ${to} | Body: ${body}`)
		return { ok: true, simulated: true }
	}
	const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`
		},
		body: qs.stringify({ To: to, From: from, Body: body })
	})
	if (!res.ok) {
		throw new Error(await res.text())
	}
	return res.json()
}

function parseDurationMs (windowStr = "3d") {
	if (!windowStr) return 3 * 86400000
	const str = String(windowStr).trim().toLowerCase()
	if (str.endsWith("h")) {
		const hours = parseFloat(str.slice(0, -1)) || 24
		return hours * 3600000
	}
	if (str.endsWith("d")) {
		const days = parseFloat(str.slice(0, -1)) || 1
		return days * 86400000
	}
	if (str.endsWith("m")) {
		const mins = parseFloat(str.slice(0, -1)) || 60
		return mins * 60000
	}
	const num = parseFloat(str)
	return !isNaN(num) ? num : 3 * 86400000
}

