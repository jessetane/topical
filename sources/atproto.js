import { createHash } from "node:crypto"
import { BaseSource, BoundedCache } from "./base.js"
import { loadSourceConfig, resolveUserAgent } from "../config.js"
import { normalizeHttpUrl } from "./url.js"
import { isSafePublicHttpUrl } from "./article_text.js"

const atprotoConfig = loadSourceConfig("atproto")
const DEFAULT_JETSTREAM_URL = "wss://jetstream2.us-east.bsky.network/subscribe"
const DEFAULT_PLC_DIRECTORY_URL = "https://plc.directory"
const DEFAULT_IDENTITY_TTL_MS = 60 * 60 * 1000
const DEFAULT_CURSOR_FLUSH_MS = 5000
const DEFAULT_MAX_RECORDS_PER_REPO = 50
const DEFAULT_RECONNECT_BASE_MS = 1000
const DEFAULT_RECONNECT_MAX_MS = 30000
const MAX_JETSTREAM_DIDS = 10000
const MAX_JETSTREAM_COLLECTIONS = 100
const DID_REGEX = /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/
const BAD_AUTHORITY_REGEX = /[\/\\?#@\s]/
const BAD_PATH_SEG_REGEX = /[\/\\?#\s]/

export function isDid (value) {
	return typeof value === "string" && DID_REGEX.test(value.trim())
}

export function validateEndpointUrl (raw, allowedProtocols, label) {
	if (typeof raw !== "string" || !raw.trim()) throw new TypeError(`${label} must be a non-empty URL string`)
	let u
	try {
		u = new URL(raw.trim())
	} catch {
		throw new TypeError(`Invalid ${label}: ${raw}`)
	}
	if (!allowedProtocols.includes(u.protocol)) throw new TypeError(`${label} must use ${allowedProtocols.join(" or ")} protocol: ${raw}`)
	return u.toString().replace(/\/$/, "")
}

export function validateNumber (value, label, allowZero = false) {
	const num = Number(value)
	if (!Number.isFinite(num) || (allowZero ? num < 0 : num <= 0)) {
		throw new TypeError(`${label} must be a ${allowZero ? "non-negative" : "positive"} finite number`)
	}
	return num
}

export function resolveDidWebDocumentUrl (did) {
	if (typeof did !== "string" || !did.startsWith("did:web:")) throw new Error(`Invalid did:web identifier: ${did}`)
	const raw = did.slice("did:web:".length)
	if (!raw) throw new Error(`Invalid did:web identifier: ${did}`)
	const parts = raw.split(":")
	const host = decodeURIComponent(parts[0]).trim()
	if (!host || BAD_AUTHORITY_REGEX.test(host)) throw new Error(`Invalid did:web host: ${did}`)
	if (parts.length === 1) return `https://${host}/.well-known/did.json`
	const pathParts = parts.slice(1).map(function (p) { return decodeURIComponent(p) })
	if (pathParts.some(function (p) { return !p || p === "." || p === ".." || BAD_PATH_SEG_REGEX.test(p) })) {
		throw new Error(`Invalid did:web path: ${did}`)
	}
	return `https://${host}/${pathParts.join("/")}/did.json`
}

export function parseAtprotoUri (rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return null
	const trimmed = rawUrl.trim()
	const lower = trimmed.toLowerCase()
	if (lower.startsWith("at://")) {
		const noHash = trimmed.slice(5).split("#")[0]
		const qIdx = noHash.indexOf("?")
		const pathPart = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash
		const queryPart = qIdx >= 0 ? noHash.slice(qIdx + 1) : ""
		const cleanPath = pathPart.endsWith("/") && !pathPart.endsWith("//") ? pathPart.slice(0, -1) : pathPart
		const segments = cleanPath.split("/")
		const actor = decodeURIComponent(segments[0] || "").trim()
		if (!actor) throw new Error(`Invalid at:// URI (missing authority): ${rawUrl}`)
		if (segments.length > 3) throw new Error(`Invalid at:// URI (too many path segments): ${rawUrl}`)
		const collection = segments.length >= 2 && segments[1] !== "" ? decodeURIComponent(segments[1]).trim() : null
		const rkey = segments.length === 3 && segments[2] !== "" ? decodeURIComponent(segments[2]).trim() : null
		if (segments.length >= 2 && !collection) throw new Error(`Invalid at:// URI (empty collection): ${rawUrl}`)
		if (segments.length === 3 && !rkey) throw new Error(`Invalid at:// URI (empty rkey): ${rawUrl}`)
		return { kind: "at", actor, collection, rkey, q: new URLSearchParams(queryPart).get("q")?.trim() || null }
	}
	if (lower.startsWith("jetstream://")) {
		const rest = trimmed.slice("jetstream://".length)
		if (!rest || rest.startsWith("/") || rest.startsWith("?") || rest.startsWith("#")) {
			throw new Error(`Invalid jetstream:// URI (missing host): ${rawUrl}`)
		}
		let u
		try {
			u = new URL("wss://" + rest.replaceAll("{", "%7B").replaceAll("}", "%7D"))
		} catch {
			throw new Error(`Invalid jetstream:// URI: ${rawUrl}`)
		}
		if (!u.hostname) throw new Error(`Invalid jetstream:// URI (missing host): ${rawUrl}`)
		const pathname = (!u.pathname || u.pathname === "/") ? "/subscribe" : u.pathname
		return {
			kind: "jetstream",
			endpoint: `wss://${u.host}${pathname}`.replace(/\/$/, ""),
			wantedCollections: u.searchParams.getAll("wantedCollections").map(function (c) { return c.trim() }).filter(Boolean),
			wantedDids: u.searchParams.getAll("wantedDids").map(function (d) { return d.trim() }).filter(Boolean),
			q: u.searchParams.get("q")?.trim() || null
		}
	}
	return null
}

export function safeParseAtprotoUri (rawUrl) {
	try {
		return parseAtprotoUri(rawUrl)
	} catch {
		return null
	}
}

export function deriveHeadline (text) {
	const firstLine = String(text || "").split(/\r?\n/).map(function (line) { return line.trim() }).find(Boolean) || ""
	const compact = firstLine.replace(/\s+/g, " ").trim()
	if (!compact) return ""
	if (compact.length <= 120) return compact
	const slice = compact.slice(0, 117)
	const lastSpace = slice.lastIndexOf(" ")
	return `${(lastSpace > 40 ? slice.slice(0, lastSpace) : slice).trimEnd()}...`
}

export function parseRecordTimestamp (value, timeUs = null) {
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value)
		if (Number.isFinite(parsed)) return parsed
	}
	if (typeof timeUs === "number" && Number.isSafeInteger(timeUs) && timeUs > 0) return Math.floor(timeUs / 1000)
	return Date.now()
}

function pickFirstString (obj, keys) {
	for (const key of keys) {
		if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim()
	}
	return ""
}

export function mapAtprotoRecord ({ did, handle = null, collection, rkey, record, uri = null, cid = null, timeUs = null } = {}) {
	if (!did || !collection || !rkey || !record || typeof record !== "object") return null
	const atUri = uri || `at://${did}/${collection}/${rkey}`
	const explicitTitle = pickFirstString(record, ["title", "headline"])
	const content = pickFirstString(record, ["content", "text", "body", "summary"])
	if (!explicitTitle && !content) return null
	const candidateUrl = pickFirstString(record, ["url", "link", "uri"])
	const rawTs = pickFirstString(record, ["publishedAt", "createdAt", "updatedAt", "timestamp"])
	return {
		id: "at_" + createHash("sha256").update(atUri).digest("hex").slice(0, 16),
		url: (candidateUrl && normalizeHttpUrl(candidateUrl)) || atUri,
		title: explicitTitle || deriveHeadline(content),
		content: content || explicitTitle,
		source: `ATProto (${collection})`,
		author: pickFirstString(record, ["author"]) || handle || did,
		published_at: parseRecordTimestamp(rawTs, timeUs),
		metadata: { at_uri: atUri, collection },
		raw: { uri: atUri, cid: cid || null, did, handle: handle || null, collection, rkey, record }
	}
}

function parsePositiveSafeInt (value) {
	const num = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value
	return (typeof num === "number" && Number.isSafeInteger(num) && num > 0) ? num : null
}

function buildSubscriptionKey (state) {
	const dids = state.unfilteredDids ? "*" : Array.from(state.wantedDids).sort().join(",")
	const cols = state.unfilteredCollections ? "*" : Array.from(state.wantedCollections).sort().join(",")
	return `${dids}|${cols}`
}

function buildJetstreamUrl (endpoint, cursor) {
	const u = new URL(endpoint)
	u.searchParams.set("requireHello", "true")
	if (Number.isSafeInteger(cursor) && cursor > 0) u.searchParams.set("cursor", String(cursor))
	return u.toString()
}

function buildOptionsUpdate (state) {
	const payload = {}
	if (!state.unfilteredDids) payload.wantedDids = Array.from(state.wantedDids).sort()
	if (!state.unfilteredCollections) payload.wantedCollections = Array.from(state.wantedCollections).sort()
	return { type: "options_update", payload }
}

function routeMatchesCommit (route, did, collection, rkey, article) {
	if (route.dids && !route.dids.has(did)) return false
	if (route.collections && !route.collections.has(collection)) return false
	if (route.rkey && route.rkey !== rkey) return false
	if (route.q && !`${article.title}\n${article.content}`.toLowerCase().includes(route.q.toLowerCase())) return false
	return true
}

function buildRouteSources (routes, atUri) {
	const sources = routes.map(function (r) { return r.spec.url.toLowerCase() })
	sources.push(atUri.toLowerCase())
	for (const route of routes) {
		if (route.spec.templates) for (const tpl of route.spec.templates) sources.push(tpl)
	}
	return Array.from(new Set(sources))
}

async function assertSafePublicUrl (rawUrl, label) {
	const checkUrl = rawUrl.replace(/^ws(s?):/i, "http$1:")
	if (await isSafePublicHttpUrl(checkUrl)) return
	console.warn(`[AtprotoSource] Blocked unsafe outbound ${label}: ${rawUrl}`)
	throw new Error(`Blocked unsafe outbound ${label}: ${rawUrl}`)
}

function extractPdsEndpoint (didDoc, did) {
	const services = Array.isArray(didDoc?.service) ? didDoc.service : []
	const pds = services.find(function (svc) {
		return svc && typeof svc === "object" && (svc.id === "#atproto_pds" || svc.id === `${did}#atproto_pds` || svc.type === "AtprotoPersonalDataServer")
	})
	if (!pds || typeof pds.serviceEndpoint !== "string") throw new Error(`DID document missing #atproto_pds service endpoint for ${did}`)
	return validateEndpointUrl(pds.serviceEndpoint, ["https:"], `PDS endpoint for ${did}`)
}

function extractHandleFromDidDoc (didDoc) {
	const aka = Array.isArray(didDoc?.alsoKnownAs) ? didDoc.alsoKnownAs : []
	const entry = aka.find(function (item) { return typeof item === "string" && item.startsWith("at://") })
	return entry ? entry.slice(5).trim() || null : null
}

function decodeMessageText (rawData) {
	if (typeof rawData === "string") return rawData
	if (rawData instanceof ArrayBuffer) return Buffer.from(rawData).toString("utf8")
	return Buffer.from(rawData.buffer || rawData, rawData.byteOffset || 0, rawData.byteLength).toString("utf8")
}

export class AtprotoSource extends BaseSource {
	static sourceId = "ATPROTO"
	static allowDomainMatch = false
	static scheduled = false

	static matchesUrl (rawUrl) {
		if (typeof rawUrl !== "string") return false
		const lower = rawUrl.trim().toLowerCase()
		return lower.startsWith("at://") || lower.startsWith("jetstream://")
	}

	constructor (options = {}) {
		super(options.name || "ATProto", {
			sourceId: AtprotoSource.sourceId,
			maxAgeMs: options.maxAgeMs,
			fetchTimeoutMs: options.fetchTimeoutMs,
			slowFetchMs: options.slowFetchMs
		})
		this.jetstreamUrl = validateEndpointUrl(options.jetstreamUrl || atprotoConfig.jetstream_url || DEFAULT_JETSTREAM_URL, ["ws:", "wss:"], "jetstreamUrl")
		this.plcDirectoryUrl = validateEndpointUrl(options.plcDirectoryUrl || atprotoConfig.plc_directory_url || DEFAULT_PLC_DIRECTORY_URL, ["http:", "https:"], "plcDirectoryUrl")
		this.handleResolverUrl = options.handleResolverUrl ? validateEndpointUrl(options.handleResolverUrl, ["http:", "https:"], "handleResolverUrl") : null
		this.reconnectBaseMs = validateNumber(options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS, "reconnectBaseMs")
		this.reconnectMaxMs = validateNumber(options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS, "reconnectMaxMs")
		if (this.reconnectMaxMs < this.reconnectBaseMs) throw new TypeError("reconnectMaxMs must be >= reconnectBaseMs")
		this.cursorFlushIntervalMs = validateNumber(options.cursorFlushIntervalMs ?? DEFAULT_CURSOR_FLUSH_MS, "cursorFlushIntervalMs", true)
		this.maxRecordsPerRepo = validateNumber(options.maxRecordsPerRepo ?? atprotoConfig.max_records_per_repo ?? DEFAULT_MAX_RECORDS_PER_REPO, "maxRecordsPerRepo")
		this.identityCacheTtlMs = validateNumber(options.identityCacheTtlMs ?? DEFAULT_IDENTITY_TTL_MS, "identityCacheTtlMs")
		this.userAgent = resolveUserAgent(options.userAgent, { envVar: "ATPROTO_USER_AGENT" })
		this._fetchImpl = options.fetchImpl || null
		this._WebSocketImpl = options.WebSocketImpl || null
		this._didCache = new BoundedCache(2000)
		this._handleCache = new BoundedCache(2000)
		this._pdsCache = new BoundedCache(2000)
		this._connections = new Map()
		this._prevRoutesByUrl = new Map()
		this._running = false
		this._generation = 0
		this._db = null
		this._emit = null
		this._abortController = null
	}

	parseSpecUrl (rawUrl) {
		return parseAtprotoUri(rawUrl)
	}

	shouldSkipCollection () {
		return false
	}

	mapRecord (input) {
		return mapAtprotoRecord(input)
	}

	_buildSignal (outerSignal = null) {
		const timeoutSignal = AbortSignal.timeout(this.fetchTimeoutMs || 15000)
		return outerSignal ? AbortSignal.any([outerSignal, timeoutSignal]) : timeoutSignal
	}

	_readCache (cache, key) {
		const entry = cache.get(key)
		return (entry && entry.expiresAt > Date.now()) ? entry.value : null
	}

	_writeCache (cache, key, value) {
		cache.set(key, { value, expiresAt: Date.now() + this.identityCacheTtlMs })
	}

	async _fetchResponse (url, accept, signal = null) {
		await assertSafePublicUrl(url, "HTTP request")
		const impl = this._fetchImpl || globalThis.fetch
		if (typeof impl !== "function") throw new Error("fetch implementation is not available")
		const res = await impl(url, {
			headers: { "User-Agent": this.userAgent, "Accept": accept },
			redirect: "manual",
			signal: this._buildSignal(signal)
		})
		if (res && res.status >= 300 && res.status < 400) {
			const loc = res.headers?.get?.("location") || "unknown"
			if (res.body) await res.arrayBuffer().catch(function () {})
			console.warn(`[AtprotoSource] Rejected HTTP ${res.status} redirect for ${url} -> ${loc}`)
			throw new Error(`HTTP ${res.status} redirect rejected for ${url}`)
		}
		if (!res || !res.ok) {
			const status = res?.status || 0
			if (res?.body) await res.arrayBuffer().catch(function () {})
			throw new Error(`HTTP ${status} fetching ${url}`)
		}
		return res
	}

	async _fetchJson (url, signal = null) {
		const res = await this._fetchResponse(url, "application/json", signal)
		return await res.json()
	}

	async _resolveHandleViaXrpc (baseUrl, handle, signal = null) {
		const url = `${baseUrl}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`
		const payload = await this._fetchJson(url, signal)
		if (!isDid(payload?.did)) throw new Error(`Invalid resolveHandle response for ${handle}`)
		this._writeCache(this._didCache, handle.toLowerCase(), payload.did)
		this._writeCache(this._handleCache, payload.did, handle)
		return payload.did
	}

	async resolveDid (actor, signal = null, resolverUrl = this.handleResolverUrl) {
		if (typeof actor !== "string" || !actor.trim()) throw new Error(`Invalid ATProto actor: ${actor}`)
		const trimmed = actor.trim()
		if (isDid(trimmed)) return trimmed
		const cached = this._readCache(this._didCache, trimmed.toLowerCase())
		if (cached) return cached
		if (!trimmed.includes(".") || BAD_AUTHORITY_REGEX.test(trimmed)) throw new Error(`Invalid ATProto handle: ${trimmed}`)
		if (resolverUrl) return await this._resolveHandleViaXrpc(resolverUrl, trimmed, signal)
		const res = await this._fetchResponse(`https://${trimmed}/.well-known/atproto-did`, "text/plain", signal)
		const did = (await res.text()).trim()
		if (!isDid(did)) throw new Error(`Invalid .well-known/atproto-did response for ${trimmed}`)
		this._writeCache(this._didCache, trimmed.toLowerCase(), did)
		this._writeCache(this._handleCache, did, trimmed)
		return did
	}

	async resolvePdsEndpoint (did, signal = null) {
		if (!isDid(did)) throw new Error(`Invalid DID: ${did}`)
		const cached = this._readCache(this._pdsCache, did)
		if (cached) return cached
		const docUrl = did.startsWith("did:plc:")
			? `${this.plcDirectoryUrl}/${encodeURIComponent(did)}`
			: did.startsWith("did:web:")
				? resolveDidWebDocumentUrl(did)
				: null
		if (!docUrl) throw new Error(`Unsupported DID method: ${did}`)
		const didDoc = await this._fetchJson(docUrl, signal)
		const endpoint = extractPdsEndpoint(didDoc, did)
		const handle = extractHandleFromDidDoc(didDoc)
		if (handle && !this._readCache(this._handleCache, did)) this._writeCache(this._handleCache, did, handle)
		this._writeCache(this._pdsCache, did, endpoint)
		return endpoint
	}

	async compileSpec (spec, signal = null) {
		const parsed = this.parseSpecUrl(spec.url)
		if (!parsed) throw new Error(`Unsupported ATProto source URI: ${spec.url}`)
		if (parsed.kind === "jetstream") {
			await assertSafePublicUrl(parsed.endpoint, "Jetstream endpoint")
			const dids = new Set()
			for (const rawActor of parsed.wantedDids) dids.add(await this.resolveDid(rawActor, signal))
			return {
				spec,
				parsed,
				endpoint: parsed.endpoint,
				dids: dids.size > 0 ? dids : null,
				collections: parsed.wantedCollections.length > 0 ? new Set(parsed.wantedCollections) : null,
				rkey: null,
				q: parsed.q
			}
		}
		const did = await this.resolveDid(parsed.actor, signal)
		return {
			spec,
			parsed: { ...parsed, did },
			endpoint: this.jetstreamUrl,
			dids: new Set([did]),
			collections: parsed.collection ? new Set([parsed.collection]) : null,
			rkey: parsed.rkey || null,
			q: parsed.q
		}
	}

	_cursorKey (endpoint) {
		return `atproto_jetstream_cursor:${endpoint}`
	}

	_loadCursor (cursorKey) {
		if (!this._db?.kv || typeof this._db.kv.get !== "function") return null
		return parsePositiveSafeInt(this._db.kv.get(cursorKey, null))
	}

	_flushCursor (conn) {
		if (!this._db?.kv || typeof this._db.kv.set !== "function") return
		if (!Number.isSafeInteger(conn.lastCursorUs) || conn.lastCursorUs <= 0 || conn.lastCursorUs === conn.flushedCursorUs) return
		this._db.kv.set(conn.cursorKey, conn.lastCursorUs)
		conn.flushedCursorUs = conn.lastCursorUs
		conn.lastCursorFlushAt = Date.now()
	}

	_haltAndReconnect (conn) {
		if (!this._running || this._connections.get(conn.endpoint) !== conn || conn.cursorHalted) return
		conn.cursorHalted = true
		conn.holdBackoff = true
		conn.cursorQueue.length = 0
		this._closeConnection(conn, "emit_failure")
		this._scheduleReconnect(conn)
	}

	_drainCursorQueue (conn) {
		if (conn.cursorHalted) return
		let shouldFlush = false
		while (conn.cursorQueue.length > 0) {
			const head = conn.cursorQueue[0]
			if (head.state === "pending") break
			if (head.state === "failed") {
				this._haltAndReconnect(conn)
				return
			}
			conn.cursorQueue.shift()
			if (head.timeUs !== null && head.timeUs > (conn.lastCursorUs || 0)) {
				conn.lastCursorUs = head.timeUs
				if (head.forceFlush) shouldFlush = true
			}
		}
		if (conn.lastCursorUs > (conn.flushedCursorUs || 0) && (shouldFlush || (Date.now() - conn.lastCursorFlushAt) >= this.cursorFlushIntervalMs)) {
			this._flushCursor(conn)
		}
	}

	async _awaitEmitCursor (conn, entry, emitPromise) {
		try {
			await emitPromise
			if (entry) {
				entry.state = "ready"
				if (this._running && this._connections.get(conn.endpoint) === conn && conn.holdBackoff && !conn.cursorHalted) {
					conn.holdBackoff = false
					conn.reconnectAttempt = 0
				}
			}
		} catch (err) {
			if (entry) entry.state = "failed"
			console.error(`[AtprotoSource] Stream emit error (cursor held at ${conn.lastCursorUs ?? "none"}): ${err?.message || err}`)
		}
		if (!entry || !this._running || this._connections.get(conn.endpoint) !== conn) return
		this._drainCursorQueue(conn)
	}

	_recordCursor (conn, timeUs, emitPromise = null, forceFlush = false) {
		if (conn.cursorHalted) {
			if (emitPromise) this._awaitEmitCursor(conn, null, emitPromise)
			return
		}
		const parsed = parsePositiveSafeInt(timeUs)
		if (!parsed && !emitPromise) return
		if (!emitPromise && conn.cursorQueue.length === 0) {
			if (parsed <= (conn.lastCursorUs || 0)) return
			conn.lastCursorUs = parsed
			if (forceFlush || (Date.now() - conn.lastCursorFlushAt) >= this.cursorFlushIntervalMs) this._flushCursor(conn)
			return
		}
		const entry = { timeUs: parsed, state: emitPromise ? "pending" : "ready", forceFlush }
		conn.cursorQueue.push(entry)
		if (emitPromise) this._awaitEmitCursor(conn, entry, emitPromise)
	}

	_closeConnection (conn, reason = "shutdown") {
		this._flushCursor(conn)
		if (conn.reconnectTimer) {
			clearTimeout(conn.reconnectTimer)
			conn.reconnectTimer = null
		}
		const ws = conn.ws
		conn.ws = null
		if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
			const openMs = conn.openedAt ? (Date.now() - conn.openedAt) : 0
			console.log(`[AtprotoSource] Closing Jetstream WebSocket on ${conn.endpoint} (reason=${reason}, openMs=${openMs}, cursor=${conn.lastCursorUs ?? "none"})`)
			ws.close()
		}
		conn.openedAt = null
	}

	_scheduleReconnect (conn) {
		if (!this._running || conn.reconnectTimer) return
		const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, Math.min(conn.reconnectAttempt, 20)))
		conn.reconnectAttempt = Math.min(conn.reconnectAttempt + 1, 20)
		console.log(`[AtprotoSource] Reconnecting to Jetstream ${conn.endpoint} in ${delay}ms (attempt=${conn.reconnectAttempt}, cursor=${conn.lastCursorUs ?? conn.reconnectAnchorUs ?? "live"})`)
		conn.reconnectTimer = setTimeout(function () {
			conn.reconnectTimer = null
			if (!this._running || this._connections.get(conn.endpoint) !== conn) return
			this._openConnection(conn)
		}.bind(this), delay)
		if (typeof conn.reconnectTimer.unref === "function") conn.reconnectTimer.unref()
	}

	_openConnection (conn) {
		if (!this._running) return
		conn.cursorHalted = false
		conn.cursorQueue = []
		conn.openedAt = null
		const rawCursor = conn.lastCursorUs ?? conn.reconnectAnchorUs
		const minCursorUs = Math.max(1, (Date.now() - this.maxAgeMs) * 1000)
		let connectCursor = rawCursor
		if (Number.isSafeInteger(rawCursor) && rawCursor > 0 && rawCursor < minCursorUs) {
			console.warn(`[AtprotoSource] Clamping stale Jetstream cursor for ${conn.cursorKey} from ${rawCursor} to ${minCursorUs} (maxAgeMs=${this.maxAgeMs})`)
			connectCursor = minCursorUs
		}
		console.log(`[AtprotoSource] Connecting to Jetstream ${conn.endpoint} (dids=${conn.unfilteredDids ? "*" : conn.wantedDids.size}, collections=${conn.unfilteredCollections ? "*" : conn.wantedCollections.size}, routes=${conn.routes.length}, cursor=${connectCursor ?? "live"})`)
		let ws
		try {
			const WebSocketImpl = this._WebSocketImpl || globalThis.WebSocket
			if (typeof WebSocketImpl !== "function") throw new Error("WebSocket implementation is not available")
			ws = new WebSocketImpl(buildJetstreamUrl(conn.endpoint, connectCursor))
		} catch (err) {
			console.error(`[AtprotoSource] Failed to open Jetstream WebSocket on ${conn.endpoint}: ${err.message}`)
			this._scheduleReconnect(conn)
			return
		}
		conn.ws = ws
		ws.addEventListener("open", function () {
			if (conn.ws !== ws) return
			const now = Date.now()
			conn.openedAt = now
			if (conn.lastCursorUs === null && conn.reconnectAnchorUs === null) conn.reconnectAnchorUs = now * 1000
			if (!conn.holdBackoff) conn.reconnectAttempt = 0
			try {
				const frame = JSON.stringify(buildOptionsUpdate(conn))
				ws.send(frame)
				console.log(`[AtprotoSource] Connected to Jetstream ${conn.endpoint} (sent options_update: ${Buffer.byteLength(frame)} bytes)`)
			} catch (err) {
				console.error(`[AtprotoSource] Failed to send Jetstream options_update on ${conn.endpoint}: ${err.message}`)
				this._closeConnection(conn, "options_update_error")
				this._scheduleReconnect(conn)
			}
		}.bind(this))
		ws.addEventListener("message", function (event) {
			if (conn.ws !== ws || !this._running) return
			this._handleMessage(conn, event.data)
		}.bind(this))
		ws.addEventListener("error", function (event) {
			if (conn.ws !== ws || !this._running) return
			const detail = event?.message || event?.error?.message || ""
			console.error(`[AtprotoSource] Jetstream WebSocket error on ${conn.endpoint}${detail ? `: ${detail}` : ""}`)
		}.bind(this))
		ws.addEventListener("close", function (event) {
			if (conn.ws !== ws) return
			const openMs = conn.openedAt ? (Date.now() - conn.openedAt) : 0
			conn.ws = null
			conn.openedAt = null
			this._flushCursor(conn)
			console.warn(`[AtprotoSource] Jetstream WebSocket closed on ${conn.endpoint} (code=${event?.code ?? "none"}, reason=${JSON.stringify(event?.reason || "")}, wasClean=${Boolean(event?.wasClean)}, openMs=${openMs}, cursor=${conn.lastCursorUs ?? "none"})`)
			if (this._running) this._scheduleReconnect(conn)
		}.bind(this))
	}

	_handleMessage (conn, rawData) {
		let event
		try {
			event = JSON.parse(decodeMessageText(rawData))
		} catch (err) {
			console.warn(`[AtprotoSource] Ignoring malformed Jetstream frame on ${conn.endpoint}: ${err.message}`)
			return
		}
		if (!event || typeof event !== "object") return
		let emitPromise = null
		let emitted = false
		if (event.kind === "commit" && event.commit && (event.commit.operation === "create" || event.commit.operation === "update")) {
			const did = event.did
			const { collection, rkey, record, cid } = event.commit
			if (isDid(did) && collection && rkey && record && typeof record === "object" && !this.shouldSkipCollection(collection)) {
				const atUri = `at://${did}/${collection}/${rkey}`
				const baseArticle = this.mapRecord({ did, handle: this._readCache(this._handleCache, did), collection, rkey, record, uri: atUri, cid, timeUs: parsePositiveSafeInt(event.time_us) })
				if (baseArticle) {
					const matchingRoutes = conn.routes.filter(function (route) { return routeMatchesCommit(route, did, collection, rkey, baseArticle) })
					if (matchingRoutes.length > 0 && typeof this._emit === "function") {
						const primary = matchingRoutes[0].spec
						const art = { ...baseArticle, sources: buildRouteSources(matchingRoutes, atUri), source_instance: primary.url, source_template: primary.primaryTemplate || primary.url }
						emitted = true
						try {
							const res = this._emit([art])
							if (res && typeof res.then === "function") emitPromise = res
						} catch (err) {
							console.error(`[AtprotoSource] Stream emit error (cursor held at ${conn.lastCursorUs ?? "none"}): ${err.message}`)
							this._haltAndReconnect(conn)
							return
						}
					}
				}
			}
		}
		this._recordCursor(conn, event.time_us, emitPromise, emitted)
	}

	async _reconcile (specs, gen) {
		const signal = this._abortController?.signal || null
		const grouped = new Map()
		const nextRoutesByUrl = new Map()
		for (const spec of (Array.isArray(specs) ? specs : [])) {
			if (!spec || !spec.url) continue
			let route
			try {
				route = await this.compileSpec(spec, signal)
			} catch (err) {
				if (!this._running || gen !== this._generation) return
				console.error(`[AtprotoSource] Error resolving stream spec [${spec.url}]: ${err.message}`)
				const prev = this._prevRoutesByUrl.get(spec.url)
				if (!prev || !this._connections.has(prev.endpoint)) continue
				route = { ...prev, spec }
			}
			if (!this._running || gen !== this._generation) return
			if (route.dids && route.dids.size === 0) {
				console.warn(`[AtprotoSource] Skipping empty DID set for [${spec.url}]`)
				continue
			}
			nextRoutesByUrl.set(spec.url, route)
			let group = grouped.get(route.endpoint)
			if (!group) {
				group = { routes: [], wantedDids: new Set(), wantedCollections: new Set(), unfilteredDids: false, unfilteredCollections: false }
				grouped.set(route.endpoint, group)
			}
			group.routes.push(route)
			if (!route.dids) group.unfilteredDids = true
			else for (const did of route.dids) group.wantedDids.add(did)
			if (!route.collections) group.unfilteredCollections = true
			else for (const col of route.collections) group.wantedCollections.add(col)
		}
		if (!this._running || gen !== this._generation) return
		this._prevRoutesByUrl = nextRoutesByUrl
		for (const [endpoint, conn] of Array.from(this._connections.entries())) {
			if (!grouped.has(endpoint)) {
				this._closeConnection(conn, "endpoint_removed")
				this._connections.delete(endpoint)
			}
		}
		for (const [endpoint, group] of grouped.entries()) {
			if ((!group.unfilteredDids && group.wantedDids.size > MAX_JETSTREAM_DIDS) || (!group.unfilteredCollections && group.wantedCollections.size > MAX_JETSTREAM_COLLECTIONS)) {
				console.error(`[AtprotoSource] Subscription limit exceeded on ${endpoint} (${group.wantedDids.size}/${MAX_JETSTREAM_DIDS} DIDs, ${group.wantedCollections.size}/${MAX_JETSTREAM_COLLECTIONS} collections); refusing oversized subscription`)
				continue
			}
			const nextKey = buildSubscriptionKey(group)
			const existing = this._connections.get(endpoint)
			if (existing && existing.subscriptionKey === nextKey && (existing.ws || existing.reconnectTimer)) {
				existing.routes = group.routes
				continue
			}
			if (existing) this._closeConnection(existing, "subscription_changed")
			const cursorKey = this._cursorKey(endpoint)
			const savedCursor = existing ? existing.lastCursorUs : this._loadCursor(cursorKey)
			const conn = {
				endpoint,
				cursorKey,
				routes: group.routes,
				wantedDids: group.wantedDids,
				wantedCollections: group.wantedCollections,
				unfilteredDids: group.unfilteredDids,
				unfilteredCollections: group.unfilteredCollections,
				subscriptionKey: nextKey,
				lastCursorUs: savedCursor,
				reconnectAnchorUs: existing ? existing.reconnectAnchorUs : null,
				flushedCursorUs: existing ? existing.flushedCursorUs : savedCursor,
				lastCursorFlushAt: existing ? existing.lastCursorFlushAt : Date.now(),
				cursorQueue: [],
				cursorHalted: false,
				openedAt: null,
				ws: null,
				reconnectTimer: null,
				reconnectAttempt: 0
			}
			this._connections.set(endpoint, conn)
			this._openConnection(conn)
		}
	}

	async start ({ db = null, specs = [], emit = null } = {}) {
		if (this._running) {
			this._db = db
			this._emit = emit
			await this.updateSpecs(specs)
			return
		}
		this._db = db
		this._emit = emit
		this._running = true
		this._abortController = new AbortController()
		await this._reconcile(Array.isArray(specs) ? specs : [], ++this._generation)
	}

	async updateSpecs (specs = []) {
		if (!this._running) return
		await this._reconcile(Array.isArray(specs) ? specs : [], ++this._generation)
	}

	stop () {
		if (!this._running && this._connections.size === 0 && !this._abortController) return
		this._running = false
		this._generation++
		if (this._abortController) {
			this._abortController.abort()
			this._abortController = null
		}
		for (const conn of this._connections.values()) this._closeConnection(conn)
		this._connections.clear()
		this._prevRoutesByUrl.clear()
		this._emit = null
	}

	async _paginateXrpc ({ urlBase, paramsObj, itemsKey, mapEntry, maxItems, cutoff = null, signal = null, errorLabel }) {
		const out = []
		let cursor = null
		let inspected = 0
		while (inspected < maxItems) {
			const params = new URLSearchParams({ ...paramsObj, limit: String(Math.min(100, Math.max(1, maxItems - inspected))) })
			if (cursor) params.set("cursor", cursor)
			const payload = await this._fetchJson(`${urlBase}?${params}`, signal)
			const entries = payload?.[itemsKey]
			if (!Array.isArray(entries)) throw new Error(`Invalid ${errorLabel} response: missing ${itemsKey} array`)
			if (entries.length === 0) break
			let nonPinnedCount = 0
			let newestNonPinned = -Infinity
			for (const entry of entries) {
				inspected++
				const mapped = mapEntry(entry)
				if (!mapped) continue
				if (cutoff === null) {
					out.push(mapped)
					continue
				}
				const isPinned = Boolean(mapped.isPinned)
				const item = mapped.article
				if (!isPinned) {
					nonPinnedCount++
					if (item.published_at > newestNonPinned) newestNonPinned = item.published_at
				}
				if (item.published_at >= cutoff) out.push(item)
			}
			if (!payload.cursor || (cutoff !== null && nonPinnedCount > 0 && newestNonPinned < cutoff)) break
			cursor = payload.cursor
		}
		return out
	}

	async _fetchAtprotoRepo (parsed, cutoff, signal) {
		const did = await this.resolveDid(parsed.actor, signal)
		const pdsUrl = await this.resolvePdsEndpoint(did, signal)
		const handle = this._readCache(this._handleCache, did)
		if (parsed.rkey && parsed.collection) {
			const params = new URLSearchParams({ repo: did, collection: parsed.collection, rkey: parsed.rkey })
			const entry = await this._fetchJson(`${pdsUrl}/xrpc/com.atproto.repo.getRecord?${params}`, signal)
			if (!entry?.value || typeof entry.value !== "object") throw new Error(`Invalid getRecord response for at://${did}/${parsed.collection}/${parsed.rkey}`)
			const art = this.mapRecord({ did, handle, collection: parsed.collection, rkey: parsed.rkey, uri: entry.uri || `at://${did}/${parsed.collection}/${parsed.rkey}`, cid: entry.cid || null, record: entry.value })
			return (art && art.published_at >= cutoff) ? [art] : []
		}
		let collections = parsed.collection ? [parsed.collection] : []
		if (collections.length === 0) {
			const desc = await this._fetchJson(`${pdsUrl}/xrpc/com.atproto.repo.describeRepo?repo=${encodeURIComponent(did)}`, signal)
			if (!Array.isArray(desc?.collections)) throw new Error(`Invalid describeRepo response for ${did}: missing collections array`)
			collections = desc.collections.filter(function (c) { return typeof c === "string" && c.trim() })
		}
		const out = []
		for (const collection of collections) {
			if (this.shouldSkipCollection(collection)) continue
			const items = await this._paginateXrpc({
				urlBase: `${pdsUrl}/xrpc/com.atproto.repo.listRecords`,
				paramsObj: { repo: did, collection },
				itemsKey: "records",
				errorLabel: `listRecords for at://${did}/${collection}`,
				maxItems: this.maxRecordsPerRepo,
				cutoff,
				signal,
				mapEntry: function (entry) {
					if (!entry?.uri || !entry?.value) return null
					const id = safeParseAtprotoUri(entry.uri)
					if (!id || id.kind !== "at" || !id.collection || !id.rkey) return null
					const article = this.mapRecord({ did: id.actor, handle, collection: id.collection, rkey: id.rkey, uri: entry.uri, cid: entry.cid || null, record: entry.value })
					return article ? { article, isPinned: false } : null
				}.bind(this)
			})
			out.push(...items)
		}
		return out
	}

	async fetchSpecItems (parsed, cutoff, signal) {
		if (parsed.kind === "at") return await this._fetchAtprotoRepo(parsed, cutoff, signal)
		if (parsed.kind === "jetstream" && parsed.wantedDids.length > 0) {
			const items = []
			for (const actor of parsed.wantedDids) {
				const collections = parsed.wantedCollections.length > 0 ? parsed.wantedCollections : [null]
				for (const collection of collections) items.push(...await this._fetchAtprotoRepo({ actor, collection, rkey: null }, cutoff, signal))
			}
			return items
		}
		return []
	}

	async fetchArticles (options = {}) {
		if (!Array.isArray(options.specs)) throw new TypeError("AtprotoSource.fetchArticles requires partitioned options.specs array")
		if (options.specs.length === 0) return []
		const now = options.now || Date.now()
		const cutoff = now - (options.maxAgeMs || options.lookbackMs || this.maxAgeMs)
		const signal = options.signal || null
		const articles = []
		for (const spec of options.specs) {
			if (!spec || !spec.url) continue
			try {
				const parsed = this.parseSpecUrl(spec.url)
				if (!parsed) throw new Error(`Unsupported ATProto source URI: ${spec.url}`)
				const items = await this.fetchSpecItems(parsed, cutoff, signal)
				const routeFilter = { dids: null, collections: null, rkey: null, q: parsed.q || null }
				for (const item of items) {
					if (!routeMatchesCommit(routeFilter, item.raw.did, item.raw.collection, item.raw.rkey, item)) continue
					articles.push({
						...item,
						sources: buildRouteSources([{ spec }], item.raw.uri),
						source_instance: spec.url,
						source_template: spec.primaryTemplate || spec.url
					})
				}
			} catch (err) {
				console.error(`[AtprotoSource] Error backfilling [${spec.url}]: ${err.message}`)
			}
		}
		return articles
	}
}
