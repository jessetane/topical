import { createHash } from "node:crypto"
import { BoundedCache } from "./base.js"
import { normalizeHttpUrl } from "./url.js"
import { AtprotoSource, isDid, validateEndpointUrl, validateNumber, safeParseAtprotoUri, deriveHeadline, parseRecordTimestamp, mapAtprotoRecord } from "./atproto.js"

export const BSKY_POST_COLLECTION = "app.bsky.feed.post"
export const BSKY_LIST_COLLECTION = "app.bsky.graph.list"
export const BSKY_DEFAULT_APPVIEW_URL = "https://public.api.bsky.app"

const DEFAULT_MAX_LIST_MEMBERS = 5000
const BSKY_HOSTS = new Set(["bsky.app", "www.bsky.app"])
const TRUNCATED_LINK_REGEX = /^(?:https?:\/\/|[a-z0-9-]+(?:\.[a-z0-9-]+)+\/)\S*(?:\.{3}|\u2026)$/i

export function parseBlueskyUrl (rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return null
	try {
		const u = new URL(rawUrl.trim().replaceAll("{", "%7B").replaceAll("}", "%7D"))
		if ((u.protocol !== "https:" && u.protocol !== "http:") || !BSKY_HOSTS.has(u.hostname.toLowerCase())) return null
		const segments = u.pathname.split("/").filter(Boolean)
		if (segments.length < 2 || segments[0].toLowerCase() !== "profile") return null
		const actor = decodeURIComponent(segments[1]).trim()
		if (!actor) return null
		const q = u.searchParams.get("q")?.trim() || null
		if (segments.length === 2) return { kind: "bsky_profile", actor, collection: BSKY_POST_COLLECTION, rkey: null, q }
		if (segments.length === 4 && segments[2].toLowerCase() === "lists") {
			const rkey = decodeURIComponent(segments[3]).trim()
			return rkey ? { kind: "bsky_list", actor, collection: BSKY_POST_COLLECTION, rkey, q } : null
		}
		return null
	} catch {
		return null
	}
}

function buildPostUrl (actor, rkey) {
	if (!actor || !rkey) return null
	const raw = String(actor).trim()
	return `https://bsky.app/profile/${raw.startsWith("did:") ? raw : encodeURIComponent(raw)}/post/${encodeURIComponent(String(rkey))}`
}

export function extractBlueskyFacetLinks (text, facets) {
	const rawText = typeof text === "string" ? text : ""
	if (!Array.isArray(facets) || facets.length === 0) return { urls: [], expandedText: rawText }
	const bytes = Buffer.from(rawText, "utf8")
	const replacements = []
	const urlSet = new Set()
	for (const facet of facets) {
		const link = Array.isArray(facet?.features) && facet.features.find(function (f) { return f?.$type === "app.bsky.richtext.facet#link" && typeof f.uri === "string" })
		if (!link) continue
		const normalized = normalizeHttpUrl(link.uri)
		if (!normalized) continue
		urlSet.add(normalized)
		const start = facet.index?.byteStart
		const end = facet.index?.byteEnd
		if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= bytes.length) {
			if (TRUNCATED_LINK_REGEX.test(bytes.subarray(start, end).toString("utf8"))) replacements.push({ start, end, uri: normalized })
		}
	}
	if (replacements.length === 0) return { urls: Array.from(urlSet), expandedText: rawText }
	replacements.sort(function (a, b) { return a.start - b.start })
	const parts = []
	let cursor = 0
	for (const rep of replacements) {
		if (rep.start < cursor) continue
		parts.push(bytes.subarray(cursor, rep.start).toString("utf8"), rep.uri)
		cursor = rep.end
	}
	parts.push(bytes.subarray(cursor).toString("utf8"))
	return { urls: Array.from(urlSet), expandedText: parts.join("") }
}

function extractHydratedQuote (viewEmbed) {
	const node = viewEmbed?.record?.record || viewEmbed?.record
	if (!node || typeof node !== "object" || typeof node.uri !== "string") return null
	return {
		uri: node.uri,
		text: typeof node.value?.text === "string" ? node.value.text.trim() : "",
		author: node.author?.handle || node.author?.did || null
	}
}

export function mapBlueskyPostRecord ({ did, handle = null, rkey, record, uri = null, cid = null, quoted = null, timeUs = null } = {}) {
	if (!record || typeof record !== "object") return null
	const replyParentUri = record.reply?.parent?.uri || null
	if (replyParentUri) {
		const parent = safeParseAtprotoUri(replyParentUri)
		if (parent?.actor && did && parent.actor !== did) return null
	}
	const { urls: facetUrls, expandedText } = extractBlueskyFacetLinks(record.text, record.facets)
	const postText = expandedText.trim()
	const external = record.embed?.external || record.embed?.media?.external || null
	const externalUrl = external?.uri ? normalizeHttpUrl(external.uri) : null
	const externalTitle = typeof external?.title === "string" ? external.title.trim() : ""
	const externalDesc = typeof external?.description === "string" ? external.description.trim() : ""
	if (!postText && !externalUrl && !externalTitle && !externalDesc) return null
	const postUrl = buildPostUrl(handle || did, rkey)
	const targetUrl = externalUrl || facetUrls[0] || postUrl
	const title = externalTitle || deriveHeadline(postText) || deriveHeadline(externalDesc)
	if (!targetUrl || !title) return null
	const contentParts = []
	if (postText) contentParts.push(postText)
	if (externalDesc && !postText.includes(externalDesc)) contentParts.push(externalDesc)
	const quotedUri = quoted?.uri || record.embed?.record?.uri || record.embed?.record?.record?.uri || null
	const quotedText = typeof quoted?.text === "string" ? quoted.text.trim() : ""
	if (quotedText) contentParts.push(`${quoted?.author ? `Quoted (@${quoted.author}): ` : "Quoted: "}${quotedText}`)
	const atUri = uri || `at://${did}/${BSKY_POST_COLLECTION}/${rkey}`
	const metadata = { at_uri: atUri }
	if (postUrl) metadata.post_url = postUrl
	if (facetUrls.length > 0) metadata.links = facetUrls
	if (quotedUri) metadata.quoted_uri = quotedUri
	if (replyParentUri) metadata.reply_to = replyParentUri
	if (externalUrl) metadata.external_url = externalUrl
	return {
		id: "at_" + createHash("sha256").update(atUri).digest("hex").slice(0, 16),
		url: targetUrl,
		title,
		content: contentParts.join("\n\n") || title,
		source: "Bluesky",
		author: handle || did || null,
		published_at: parseRecordTimestamp(record.createdAt, timeUs),
		metadata,
		raw: { uri: atUri, cid: cid || null, did, handle: handle || null, collection: BSKY_POST_COLLECTION, rkey, record }
	}
}

export class BlueskySource extends AtprotoSource {
	static matchesUrl (rawUrl) {
		return AtprotoSource.matchesUrl(rawUrl) || parseBlueskyUrl(rawUrl) !== null
	}

	constructor (options = {}) {
		const appviewUrl = validateEndpointUrl(options.appviewUrl || BSKY_DEFAULT_APPVIEW_URL, ["http:", "https:"], "appviewUrl")
		super(options)
		this.appviewUrl = appviewUrl
		this.maxListMembers = validateNumber(options.maxListMembers ?? DEFAULT_MAX_LIST_MEMBERS, "maxListMembers")
		this._listCache = new BoundedCache(500)
	}

	parseSpecUrl (rawUrl) {
		return parseBlueskyUrl(rawUrl) || super.parseSpecUrl(rawUrl)
	}

	shouldSkipCollection (collection) {
		return typeof collection === "string" && collection.startsWith("app.bsky.") && collection !== BSKY_POST_COLLECTION
	}

	mapRecord (input) {
		const collection = input?.collection
		const recordType = typeof input?.record?.$type === "string" ? input.record.$type : collection
		if (recordType === BSKY_POST_COLLECTION || collection === BSKY_POST_COLLECTION) return mapBlueskyPostRecord(input)
		if (this.shouldSkipCollection(recordType) || this.shouldSkipCollection(collection)) return null
		return mapAtprotoRecord(input)
	}

	async resolveListMembers (listUri, signal = null) {
		const cached = this._readCache(this._listCache, listUri)
		if (cached) return cached
		const seen = new Set()
		const members = await this._paginateXrpc({
			urlBase: `${this.appviewUrl}/xrpc/app.bsky.graph.getList`,
			paramsObj: { list: listUri },
			itemsKey: "items",
			errorLabel: `getList for ${listUri}`,
			maxItems: this.maxListMembers,
			signal,
			mapEntry: function (item) {
				const did = item?.subject?.did
				if (!isDid(did) || seen.has(did)) return null
				seen.add(did)
				if (item.subject.handle) this._writeCache(this._handleCache, did, item.subject.handle)
				return did
			}.bind(this)
		})
		this._writeCache(this._listCache, listUri, members)
		return members
	}

	async compileSpec (spec, signal = null) {
		const parsed = this.parseSpecUrl(spec.url)
		const bskyResolver = this.handleResolverUrl || this.appviewUrl
		if (parsed?.kind === "bsky_profile") {
			await this.resolveDid(parsed.actor, signal, bskyResolver)
			return await super.compileSpec(spec, signal)
		}
		if (parsed?.kind !== "bsky_list") return await super.compileSpec(spec, signal)
		const did = await this.resolveDid(parsed.actor, signal, bskyResolver)
		const listUri = `at://${did}/${BSKY_LIST_COLLECTION}/${parsed.rkey}`
		const members = await this.resolveListMembers(listUri, signal)
		return {
			spec,
			parsed: { ...parsed, listUri, did },
			endpoint: this.jetstreamUrl,
			dids: new Set(members),
			collections: new Set([BSKY_POST_COLLECTION]),
			rkey: null,
			q: parsed.q
		}
	}

	async _fetchBlueskyFeed (endpointPath, paramsObj, cutoff, signal) {
		return this._paginateXrpc({
			urlBase: `${this.appviewUrl}/xrpc/${endpointPath}`,
			paramsObj,
			itemsKey: "feed",
			errorLabel: endpointPath,
			maxItems: this.maxRecordsPerRepo,
			cutoff,
			signal,
			mapEntry: function (item) {
				if (!item || typeof item !== "object" || item.reason?.$type === "app.bsky.feed.defs#reasonRepost") return null
				const post = item.post
				if (!post || typeof post !== "object" || typeof post.uri !== "string" || !post.record) return null
				const parsed = safeParseAtprotoUri(post.uri)
				if (!parsed || parsed.kind !== "at" || parsed.collection !== BSKY_POST_COLLECTION || !parsed.rkey) return null
				const article = mapBlueskyPostRecord({
					did: parsed.actor,
					handle: post.author?.handle || null,
					rkey: parsed.rkey,
					uri: post.uri,
					cid: post.cid || null,
					record: post.record,
					quoted: extractHydratedQuote(post.embed)
				})
				return article ? { article, isPinned: item.reason?.$type === "app.bsky.feed.defs#reasonPin" } : null
			}
		})
	}

	async fetchSpecItems (parsed, cutoff, signal) {
		const bskyResolver = this.handleResolverUrl || this.appviewUrl
		if (parsed.kind === "bsky_profile") {
			const did = await this.resolveDid(parsed.actor, signal, bskyResolver)
			return await this._fetchBlueskyFeed("app.bsky.feed.getAuthorFeed", { actor: did, filter: "posts_and_author_threads" }, cutoff, signal)
		}
		if (parsed.kind === "bsky_list") {
			const did = await this.resolveDid(parsed.actor, signal, bskyResolver)
			return await this._fetchBlueskyFeed("app.bsky.feed.getListFeed", { list: `at://${did}/${BSKY_LIST_COLLECTION}/${parsed.rkey}` }, cutoff, signal)
		}
		return await super.fetchSpecItems(parsed, cutoff, signal)
	}
}
