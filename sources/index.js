import { BaseSource, BoundedCache, matchSource } from "./base.js"
import { SecSource, extractSecSymbolFromUrl } from "./sec.js"
import { RssSource } from "./rss.js"
import { resolveTopicSources, resolveTopicSourceEntries, interpolateTopicTemplate, isSourceUri } from "./url.js"
import { resolveMaxIntervalMs } from "../db/feeds.js"

export { BaseSource, BoundedCache, matchSource, SecSource, RssSource, extractSecSymbolFromUrl }

export const SOURCE_TYPES = [
	SecSource,
	RssSource
]

export function matchSourceType (url, types = SOURCE_TYPES) {
	return matchSource(url, types)
}

export function allowsDomainMatch (url, types = SOURCE_TYPES) {
	const matched = matchSourceType(url, types)
	return Boolean(matched && matched.allowDomainMatch !== false)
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
		const entries = resolveTopicSourceEntries(topic, db)
		for (const entry of entries) {
			const rawUrl = entry?.url ? String(entry.url).trim() : ""
			if (!rawUrl) continue
			const owner = matchSource(rawUrl, sources)
			if (!owner) continue
			const specMap = specsBySource.get(owner)
			const entryMaxMs = resolveMaxIntervalMs(entry)
			const isPlatform = Boolean(entry.isPlatform)
			const expanded = interpolateTopicTemplate(rawUrl, topic)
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
	const sources = resolveTopicSources(topic, db)
	const urls = []
	for (const src of sources) {
		if (typeof src !== "string") continue
		const rawUrl = src.trim()
		const owner = matchSourceType(rawUrl, types)
		if (!owner) continue
		if (targetSourceId && owner.sourceId !== targetSourceId) continue
		for (const u of interpolateTopicTemplate(rawUrl, topic)) {
			if (u && !urls.includes(u)) urls.push(u)
		}
	}
	return urls
}
