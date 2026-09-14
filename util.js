import qs from "node:querystring"

export {
	getBody,
	normalizeEmail,
	sendMail
}

function getBody (req) {
	return new Promise(function(resolve, reject) {
		const buffers = []
		req.on("data", function(chunk) { buffers.push(chunk) })
		req.on("error", reject)
		req.on("end", function() { resolve(Buffer.concat(buffers).toString()) })
	})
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
