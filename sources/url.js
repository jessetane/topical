const URI_SCHEME_REGEX = /^[a-z][a-z0-9+.-]*:\/\//i
const HTTP_URL_REGEX = /^https?:\/\//i
const TRACKING_PARAMS = new Set(["fbclid", "gclid", "mrfcid", "at_medium", "at_campaign"])

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
	"co.uk", "org.uk", "gov.uk", "ac.uk", "net.uk", "me.uk", "plc.uk", "ltd.uk",
	"com.au", "net.au", "org.au", "edu.au", "gov.au",
	"co.jp", "ne.jp", "or.jp", "go.jp", "ac.jp",
	"co.nz", "org.nz", "govt.nz",
	"co.za", "org.za", "gov.za",
	"co.kr", "or.kr", "go.kr",
	"co.in", "net.in", "org.in", "gov.in",
	"co.il", "org.il", "ac.il", "gov.il",
	"com.br", "org.br", "gov.br",
	"com.cn", "net.cn", "org.cn", "gov.cn",
	"com.hk", "org.hk", "gov.hk",
	"com.sg", "org.sg", "gov.sg",
	"com.tw", "org.tw", "gov.tw",
	"com.mx", "org.mx", "gob.mx",
	"com.tr", "org.tr", "gov.tr",
	"com.ar", "gov.ar",
	"co.id", "or.id", "go.id",
	"co.th", "or.th", "go.th",
	"com.my", "gov.my",
	"com.ph", "gov.ph",
	"com.vn", "gov.vn",
	"gc.ca", "gov.ie", "europa.eu"
])

export function isSourceUri (raw) {
	return typeof raw === "string" && URI_SCHEME_REGEX.test(raw.trim())
}

export function isHttpUrl (raw) {
	return typeof raw === "string" && HTTP_URL_REGEX.test(raw.trim())
}

export function normalizeHttpUrl (raw, baseUrl = null) {
	if (!raw || typeof raw !== "string") return null
	const trimmed = raw.trim()
	if (!trimmed) return null
	let u
	try {
		u = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed)
	} catch {
		return null
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return null
	u.hash = ""
	for (const key of Array.from(u.searchParams.keys())) {
		const lower = key.toLowerCase()
		if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) u.searchParams.delete(key)
	}
	return u.toString()
}

export function extractDomainDescriptors (urlOrDomain) {
	if (!urlOrDomain || typeof urlOrDomain !== "string") return []
	const raw = urlOrDomain.trim()
	let host = ""
	try {
		if (isHttpUrl(raw)) {
			const parsed = new URL(raw)
			host = parsed.hostname.toLowerCase()
		} else if (isSourceUri(raw)) {
			return []
		} else {
			host = raw.split("/")[0].split(":")[0].toLowerCase()
		}
	} catch {
		if (isSourceUri(raw)) return []
		host = raw.toLowerCase()
	}
	host = host.replace(/^www\./, "").replace(/\.$/, "")
	if (!host || !host.includes(".") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return []
	const parts = host.split(".").filter(Boolean)
	if (parts.length < 2) return []
	const suffix2 = parts.slice(-2).join(".")
	if (MULTI_LABEL_PUBLIC_SUFFIXES.has(suffix2)) {
		if (parts.length <= 2) return []
		const descriptors = [host]
		if (parts.length > 3) {
			descriptors.push(parts.slice(-3).join("."))
		}
		return Array.from(new Set(descriptors))
	}
	const descriptors = [host]
	if (parts.length > 2) {
		descriptors.push(suffix2)
	}
	return Array.from(new Set(descriptors))
}
