import { BaseSource, BoundedCache, matchSource } from "./base.js"
import { SecSource } from "./sec.js"
import { RssSource } from "./rss.js"
import { isSourceUri, extractDomainDescriptors } from "./url.js"
import { resolveEffectiveTopic, extractSourceSpec } from "../topic.js"
import { loadSourceConfig } from "../config.js"
import { resolveMaxIntervalMs } from "../db/feeds.js"

export { BaseSource, BoundedCache, matchSource, SecSource, RssSource }

export const SOURCE_TYPES = [
	SecSource,
	RssSource
]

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

function resolveSourceTypes (types) {
	if (!Array.isArray(types) || types.length === 0) return SOURCE_TYPES
	const matchable = types.filter(function (s) { return s && typeof s.matchesUrl === "function" })
	return matchable.length > 0 ? matchable : SOURCE_TYPES
}

export function matchSourceType (url, types = SOURCE_TYPES) {
	return matchSource(url, resolveSourceTypes(types))
}

export function allowsDomainMatch (url, types = SOURCE_TYPES) {
	const matched = matchSourceType(url, types)
	return Boolean(matched && matched.allowDomainMatch !== false)
}

export function getDomainMatchDescriptors (url, types = SOURCE_TYPES) {
	if (!isSourceUri(url) || url.includes("{") || !allowsDomainMatch(url, types)) return []
	try {
		const u = new URL(url)
		if (u.search) return []
		return extractDomainDescriptors(url)
	} catch {
		return []
	}
}

export function createDefaultSources () {
	return SOURCE_TYPES.map(function (SourceType) {
		return new SourceType()
	})
}

export function partitionTopicSources (leafTopics = [], sources = SOURCE_TYPES, db = null) {
	const specsBySource = new Map()
	for (const source of sources) {
		if (source) specsBySource.set(source, new Map())
	}
	for (const topic of leafTopics) {
		const effective = resolveEffectiveTopic(topic, db)
		const entries = resolveTopicSourceEntries(effective, db)
		for (const entry of entries) {
			const rawUrl = entry?.url ? String(entry.url).trim() : ""
			if (!rawUrl) continue
			const owner = matchSource(rawUrl, sources)
			if (!owner) continue
			const specMap = specsBySource.get(owner)
			const entryMaxMs = resolveMaxIntervalMs(entry)
			const isPlatform = Boolean(entry.isPlatform)
			const expanded = interpolateTopicTemplate(rawUrl, effective)
			for (const concreteUrl of expanded) {
				if (!concreteUrl) continue
				let spec = specMap.get(concreteUrl)
				if (!spec) {
					spec = {
						url: concreteUrl,
						maxIntervalMs: entryMaxMs,
						isPlatform,
						templates: new Set(),
						primaryTemplate: concreteUrl,
						lastFetchedAt: null,
						watermarkAt: 0
					}
					specMap.set(concreteUrl, spec)
				} else {
					if (entryMaxMs < spec.maxIntervalMs) spec.maxIntervalMs = entryMaxMs
					if (isPlatform) spec.isPlatform = true
				}
				spec.templates.add(rawUrl.toLowerCase())
			}
		}
	}
	const result = new Map()
	for (const [source, specMap] of specsBySource.entries()) {
		const specs = Array.from(specMap.values())
		for (const spec of specs) {
			for (const tpl of spec.templates) {
				if (isSourceUri(tpl)) {
					spec.primaryTemplate = tpl
					break
				}
			}
		}
		result.set(source, specs)
	}
	return result
}

export function syncFeedSchedules (db, partitioned, options = {}) {
	if (!db?.feeds || !(partitioned instanceof Map)) return
	const shouldPrune = Boolean(options.prune)
	const allActiveUrls = []
	const managedSourceIds = []
	for (const [source, specs] of partitioned.entries()) {
		if (!source?.sourceId || typeof source.matchesUrl !== "function") continue
		managedSourceIds.push(source.sourceId)
		if (Array.isArray(specs) && specs.length > 0) {
			for (const spec of specs) allActiveUrls.push(spec.url)
			if (typeof db.feeds.syncUrls === "function") {
				db.feeds.syncUrls(
					specs.map(function (s) { return { url: s.url, maxIntervalMs: s.maxIntervalMs } }),
					source.sourceId
				)
			}
		}
	}
	if (shouldPrune && managedSourceIds.length > 0 && typeof db.feeds.pruneOrphans === "function") {
		db.feeds.pruneOrphans(allActiveUrls, managedSourceIds)
	}
}

export function expandTopicSources (topic, db = null, options = {}) {
	const types = Array.isArray(options.types) && options.types.length > 0 ? options.types : SOURCE_TYPES
	const targetSourceId = options.sourceId || null
	const effective = resolveEffectiveTopic(topic, db)
	const sources = resolveTopicSources(effective, db)
	const urls = []
	for (const src of sources) {
		if (typeof src !== "string") continue
		const rawUrl = src.trim()
		const owner = matchSourceType(rawUrl, types)
		if (!owner) continue
		if (targetSourceId && owner.sourceId !== targetSourceId) continue
		for (const u of interpolateTopicTemplate(rawUrl, effective)) {
			if (u && !urls.includes(u)) urls.push(u)
		}
	}
	return urls
}
