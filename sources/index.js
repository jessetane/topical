import { BaseSource, BoundedCache, matchSource } from "./base.js"
import { SecSource, extractSecSymbolFromUrl } from "./sec.js"
import { RssSource } from "./rss.js"
import { resolveTopicSources, interpolateTopicTemplate } from "./url.js"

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
