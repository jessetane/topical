import { resolveEffectiveTopic, extractSourceSpec } from "../topic.js"
import { loadSourceConfig } from "../config.js"

const URI_SCHEME_REGEX = /^[a-z][a-z0-9+.-]*:\/\//i
const HTTP_URL_REGEX = /^https?:\/\//i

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

export function getTopicTemplateContext (topic) {
	if (!topic) return {}
	const meta = (topic.meta && typeof topic.meta === "object") ? topic.meta : (typeof topic.meta === "string" ? (function () { try { return JSON.parse(topic.meta) } catch { return {} } })() : {})
	const merged = { ...meta, ...topic }
	const cleanCtx = {}
	for (const [k, v] of Object.entries(merged)) {
		let parsedVal = v
		if (typeof v === "string" && ((v.startsWith("[") && v.endsWith("]")) || (v.startsWith("{") && v.endsWith("}")))) {
			try { parsedVal = JSON.parse(v) } catch { parsedVal = v }
		}
		cleanCtx[k] = parsedVal
		if (Array.isArray(parsedVal) && parsedVal.length > 0 && k.endsWith("s") && k.length > 1) {
			const singularKey = k.slice(0, -1)
			if (cleanCtx[singularKey] === undefined) {
				cleanCtx[singularKey] = parsedVal[0]
			}
		} else if (!Array.isArray(parsedVal) && parsedVal !== undefined && parsedVal !== null && parsedVal !== "" && typeof parsedVal !== "object") {
			const pluralKey = `${k}s`
			if (cleanCtx[pluralKey] === undefined) {
				cleanCtx[pluralKey] = [String(parsedVal)]
			}
		}
	}
	return {
		...cleanCtx,
		id: topic.id ? [String(topic.id)] : [],
		name: topic.name || topic.id || "",
		owner_id: topic.owner_id || ""
	}
}

export function interpolateTopicTemplate (templateStr, topic) {
	if (!templateStr || typeof templateStr !== "string" || !topic) return []
	if (!templateStr.includes("{")) return [templateStr]
	const ctx = getTopicTemplateContext(topic)
	const rawMatches = templateStr.match(/\{([a-zA-Z0-9_]+)\}/g) || []
	if (rawMatches.length === 0) return [templateStr]
	const uniqueVars = Array.from(new Set(rawMatches.map(function (m) { return m.slice(1, -1) })))
	let results = [templateStr]
	for (const varName of uniqueVars) {
		const val = ctx[varName]
		if (val === undefined || val === null || val === "" || (Array.isArray(val) && val.length === 0)) {
			return []
		}
		const regex = new RegExp(`\\{${varName}\\}`, "g")
		if (Array.isArray(val)) {
			const nextResults = []
			for (const r of results) {
				for (const item of val) {
					if (item !== null && item !== undefined && item !== "") {
						const encoded = encodeURIComponent(item)
						nextResults.push(r.replace(regex, function () { return encoded }))
					}
				}
			}
			results = nextResults
		} else {
			const encoded = encodeURIComponent(val)
			results = results.map(function (r) {
				return r.replace(regex, function () { return encoded })
			})
		}
	}
	return Array.from(new Set(results))
}

export function resolveTopicSourceEntries (topic, db = null) {
	if (!topic) return []
	const effective = resolveEffectiveTopic(topic, db)
	const rawSources = Array.isArray(effective?.sources) ? effective.sources : []
	const byUrl = new Map()
	const ownerId = effective?.owner_id || ""
	const isPlatformTopic = !ownerId
	function addEntry (url, maxIntervalMs, allowPlatformInterval = false) {
		if (!url || typeof url !== "string") return
		const prev = byUrl.get(url)
		if (!prev) {
			byUrl.set(url, {
				url,
				maxIntervalMs: maxIntervalMs || null,
				isPlatform: isPlatformTopic,
				allowPlatformInterval: Boolean(allowPlatformInterval),
				ownerId
			})
			return
		}
		prev.allowPlatformInterval = prev.allowPlatformInterval || Boolean(allowPlatformInterval)
		if (maxIntervalMs) {
			prev.maxIntervalMs = prev.maxIntervalMs ? Math.min(prev.maxIntervalMs, maxIntervalMs) : maxIntervalMs
		}
	}
	for (const rawEntry of rawSources) {
		const spec = extractSourceSpec(rawEntry)
		if (!spec) continue
		const s = spec.ref
		if (isSourceUri(s)) {
			addEntry(s, spec.maxIntervalMs, isPlatformTopic)
			continue
		}
		let resolvedUrl = null
		let sourceMaxIntervalMs = null
		let fromPlatformSource = false
		if (db && db.sources && typeof db.sources.get === "function") {
			let sourceRow = db.sources.get(s, ownerId)
			if (!sourceRow && ownerId) {
				sourceRow = db.sources.get(s, "")
			}
			if (sourceRow) {
				fromPlatformSource = !sourceRow.owner_id
				if (sourceRow.url) resolvedUrl = sourceRow.url
				const p = sourceRow.parameters && typeof sourceRow.parameters === "object" ? sourceRow.parameters : null
				const rawMax = sourceRow.max_interval_ms ?? p?.max_interval_ms
				if (rawMax !== undefined && rawMax !== null && Number.isFinite(Number(rawMax)) && Number(rawMax) > 0) {
					sourceMaxIntervalMs = Math.round(Number(rawMax))
				}
			}
		} else {
			const cfg = loadSourceConfig(s)
			if (cfg && Object.keys(cfg).length > 0) {
				fromPlatformSource = !cfg.owner_id
				if (cfg.url) resolvedUrl = cfg.url
				const rawMax = cfg.max_interval_ms ?? cfg.parameters?.max_interval_ms
				if (rawMax !== undefined && rawMax !== null && Number.isFinite(Number(rawMax)) && Number(rawMax) > 0) {
					sourceMaxIntervalMs = Math.round(Number(rawMax))
				}
			}
		}
		const mergedMax = isPlatformTopic
			? ((spec.maxIntervalMs && sourceMaxIntervalMs) ? Math.min(spec.maxIntervalMs, sourceMaxIntervalMs) : (spec.maxIntervalMs || sourceMaxIntervalMs))
			: (fromPlatformSource ? sourceMaxIntervalMs : spec.maxIntervalMs)
		const allowPlatformInterval = isPlatformTopic || (fromPlatformSource && Boolean(sourceMaxIntervalMs))
		if (resolvedUrl) {
			addEntry(resolvedUrl, mergedMax, allowPlatformInterval)
			if (!resolvedUrl.includes("{")) {
				addEntry(s, mergedMax, allowPlatformInterval)
			}
		} else {
			addEntry(s, mergedMax, allowPlatformInterval)
		}
	}
	return Array.from(byUrl.values())
}

export function resolveTopicSources (topic, db = null) {
	return resolveTopicSourceEntries(topic, db).map(function (e) { return e.url })
}
