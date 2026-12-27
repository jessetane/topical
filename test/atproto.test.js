import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { loadSourceConfig, listSourceConfigs } from "../config.js"
import { SOURCE_TYPES, AtprotoSource, BlueskySource, RssSource, SecSource, matchSource, allowsDomainMatch, getDomainMatchDescriptors, createDefaultSources, partitionTopicSources } from "../sources/index.js"
import { parseAtprotoUri, resolveDidWebDocumentUrl, mapAtprotoRecord } from "../sources/atproto.js"
import { parseBlueskyUrl, extractBlueskyFacetLinks, mapBlueskyPostRecord } from "../sources/bluesky.js"
import { SubscriptionIndex, isArticleSourceAllowedForTopic } from "../resolver.js"
import { fetchAndIngestFromSources } from "../backfill.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"
import { MockScorer } from "../scorers/mock.js"

function jsonResponse (data, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: function () { return "application/json" } },
		json: async function () { return data },
		text: async function () { return JSON.stringify(data) },
		arrayBuffer: async function () { return new ArrayBuffer(0) }
	}
}

function textResponse (body, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: function () { return "text/plain" } },
		text: async function () { return body },
		arrayBuffer: async function () { return new ArrayBuffer(0) }
	}
}

function createFakeWebSocketClass (options = {}) {
	const instances = []
	let remainingThrows = options.throwCount || 0
	class FakeWebSocket extends EventTarget {
		static CONNECTING = 0
		static OPEN = 1
		static CLOSING = 2
		static CLOSED = 3
		constructor (url) {
			super()
			if (remainingThrows > 0) {
				remainingThrows--
				throw new Error("socket ctor failure")
			}
			this.url = url
			this.readyState = FakeWebSocket.CONNECTING
			this.closed = false
			this.sent = []
			instances.push(this)
		}
		send (data) {
			this.sent.push(JSON.parse(data))
		}
		open () {
			if (this.closed) return
			this.readyState = FakeWebSocket.OPEN
			this.dispatchEvent(new Event("open"))
		}
		emitMessage (payload) {
			const data = typeof payload === "string" ? payload : JSON.stringify(payload)
			this.dispatchEvent(new MessageEvent("message", { data }))
		}
		drop () {
			if (this.readyState === FakeWebSocket.CLOSED) return
			this.readyState = FakeWebSocket.CLOSED
			this.dispatchEvent(new Event("close"))
		}
		close () {
			this.closed = true
			if (this.readyState === FakeWebSocket.CLOSED) return
			this.readyState = FakeWebSocket.CLOSED
			this.dispatchEvent(new Event("close"))
		}
	}
	return { FakeWebSocket, instances }
}

function deferred () {
	let resolve
	let reject
	const promise = new Promise(function (res, rej) { resolve = res; reject = rej })
	return { promise, resolve, reject }
}

test("Pure AtprotoSource layering, config trimming, registry priority, and option validation", async function () {
	const cfg = loadSourceConfig("atproto")
	assert.equal(cfg.id, "atproto")
	assert.equal(cfg.mode, "stream")
	assert.match(cfg.jetstream_url, /^wss:\/\//)
	assert.equal(cfg.bsky_appview_url, undefined)
	assert.equal(cfg.reconnect_base_ms, undefined)
	assert.equal(cfg.reconnect_max_ms, undefined)
	assert.equal(cfg.cursor_flush_interval_ms, undefined)
	assert.ok(listSourceConfigs().some(function (c) { return c.id === "atproto" }))
	assert.equal(AtprotoSource.matchesUrl("at://did:plc:abc123/org.example.note"), true)
	assert.equal(AtprotoSource.matchesUrl("jetstream://stream.example.org"), true)
	assert.equal(AtprotoSource.matchesUrl("https://bsky.app/profile/alice.bsky.social"), false)
	assert.deepEqual(SOURCE_TYPES, [SecSource, BlueskySource, RssSource])
	assert.deepEqual(createDefaultSources().map(function (s) { return s.sourceId }), ["SEC", "ATPROTO", "RSS"])
	assert.equal(matchSource("at://did:plc:abc123/app.bsky.feed.post", SOURCE_TYPES), BlueskySource)
	assert.equal(matchSource("jetstream://stream.example.org", SOURCE_TYPES), BlueskySource)
	assert.equal(matchSource("https://bsky.app/profile/alice.bsky.social", SOURCE_TYPES), BlueskySource)
	assert.equal(matchSource("https://bsky.app/profile/alice.bsky.social/lists/3k2abc", SOURCE_TYPES), BlueskySource)
	assert.equal(matchSource("https://bsky.app/profile/alice.bsky.social/rss", SOURCE_TYPES), RssSource)
	assert.equal(allowsDomainMatch("https://bsky.app/profile/alice.bsky.social"), false)
	assert.deepEqual(getDomainMatchDescriptors("https://bsky.app/profile/alice.bsky.social"), [])
	assert.throws(function () { new AtprotoSource({ jetstreamUrl: "https://not-a-ws.example.org" }) }, TypeError)
	assert.throws(function () { new AtprotoSource({ reconnectBaseMs: 0 }) }, TypeError)
	assert.throws(function () { new AtprotoSource({ reconnectBaseMs: 50, reconnectMaxMs: 20 }) }, TypeError)
	assert.throws(function () { new AtprotoSource({ cursorFlushIntervalMs: -1 }) }, TypeError)
	assert.throws(function () { new AtprotoSource({ maxRecordsPerRepo: NaN }) }, TypeError)
	assert.throws(function () { new BlueskySource({ maxListMembers: 0 }) }, TypeError)
	// BlueskySource inherits AtprotoSource.resolveDid handle validation (no network hit)
	let bskyFetches = 0
	const bskyHandleCheck = new BlueskySource({ fetchImpl: async function () { bskyFetches++; throw new Error("should not fetch") } })
	await assert.rejects(function () { return bskyHandleCheck.resolveDid("notahandle") }, /Invalid ATProto handle/)
	assert.equal(bskyFetches, 0)
	// Pure AtprotoSource resolves handles via .well-known/atproto-did with zero AppView dependency
	const seenUrls = []
	const pure = new AtprotoSource({
		fetchImpl: async function (url) {
			seenUrls.push(String(url))
			if (String(url) === "https://lab.example.org/.well-known/atproto-did") return textResponse("did:plc:lab123\n")
			throw new Error(`Unexpected fetch: ${url}`)
		}
	})
	assert.equal(await pure.resolveDid("lab.example.org"), "did:plc:lab123")
	assert.deepEqual(seenUrls, ["https://lab.example.org/.well-known/atproto-did"])
	// BlueskySource keeps at:// specs on .well-known/atproto-did and uses AppView only for bsky.app specs
	const bskyUrls = []
	const bsky = new BlueskySource({
		fetchImpl: async function (url) {
			const u = String(url)
			bskyUrls.push(u)
			if (u === "https://lab.example.org/.well-known/atproto-did") return textResponse("did:plc:lab123\n")
			if (u.includes("public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=alice.bsky.social")) return jsonResponse({ did: "did:plc:alice" })
			throw new Error(`Unexpected fetch: ${u}`)
		}
	})
	await bsky.compileSpec({ url: "at://lab.example.org/org.example.note" })
	await bsky.compileSpec({ url: "https://bsky.app/profile/alice.bsky.social" })
	assert.equal(bskyUrls[0], "https://lab.example.org/.well-known/atproto-did")
	assert.ok(bskyUrls[1].includes("public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=alice.bsky.social"))
	// RssSource.normalizeUrl delegates to normalizeHttpUrl while preserving invalid-URL fallback
	const rss = new RssSource()
	assert.equal(rss.normalizeUrl("https://example.org/story?utm_source=feed&UTM_ID=7&mrfcid=abc&at_medium=RSS&at_campaign=rss&fbclid=x&gclid=y&a=1#frag"), "https://example.org/story?a=1")
	assert.equal(rss.normalizeUrl("not a url"), "not a url")
})

test("URI parsing defaults jetstream:// path to /subscribe and validates did:web strictly", function () {
	assert.equal(parseAtprotoUri("jetstream://relay.example.org").endpoint, "wss://relay.example.org/subscribe")
	assert.equal(parseAtprotoUri("jetstream://relay.example.org/").endpoint, "wss://relay.example.org/subscribe")
	assert.equal(parseAtprotoUri("jetstream://relay.example.org/custom?wantedCollections=org.example.note").endpoint, "wss://relay.example.org/custom")
	assert.deepEqual(parseAtprotoUri("at://did:plc:abc123/org.example.note/3k9?q=solar"), { kind: "at", actor: "did:plc:abc123", collection: "org.example.note", rkey: "3k9", q: "solar" })
	assert.deepEqual(parseBlueskyUrl("https://www.bsky.app/profile/did:plc:xyz/lists/3klist1"), { kind: "bsky_list", actor: "did:plc:xyz", collection: "app.bsky.feed.post", rkey: "3klist1", q: null })
	assert.equal(parseBlueskyUrl("https://bsky.app/profile/alice.bsky.social/rss"), null)
	assert.equal(parseBlueskyUrl("https://bsky.app/profile/%E0%A4%A"), null)
	assert.equal(BlueskySource.matchesUrl("https://bsky.app/profile/%E0%A4%A"), false)
	assert.equal(resolveDidWebDocumentUrl("did:web:example.org"), "https://example.org/.well-known/did.json")
	assert.equal(resolveDidWebDocumentUrl("did:web:example.org%3A8443:u:alice"), "https://example.org:8443/u/alice/did.json")
	assert.throws(function () { parseAtprotoUri("at://") }, /missing authority/)
	assert.throws(function () { parseAtprotoUri("at://did:plc:abc//rkey") }, /empty collection/)
	assert.throws(function () { parseAtprotoUri("jetstream:///subscribe") }, /missing host/)
	assert.throws(function () { resolveDidWebDocumentUrl("did:web:example.org%2Fevil") }, /Invalid did:web host/)
	assert.throws(function () { resolveDidWebDocumentUrl("did:web:example.org%5Cevil.com") }, /Invalid did:web host/)
	assert.throws(function () { resolveDidWebDocumentUrl("did:web:user@example.org") }, /Invalid did:web host/)
	assert.throws(function () { resolveDidWebDocumentUrl("did:web:example.org:..") }, /Invalid did:web path/)
	assert.throws(function () { resolveDidWebDocumentUrl("did:web:example.org:a%2Fb") }, /Invalid did:web path/)
	assert.throws(function () { resolveDidWebDocumentUrl("did:web:example.org:.") }, /Invalid did:web path/)
})

test("Record mappers reject metadata objects, empty quote posts, cross-author replies, and reposts", function () {
	assert.equal(mapAtprotoRecord({ did: "did:plc:a", collection: "app.bsky.actor.profile", rkey: "self", record: { displayName: "Alice", description: "Marine biologist" } }), null)
	assert.equal(mapAtprotoRecord({ did: "did:plc:a", collection: "org.example.config", rkey: "c1", record: { name: "Feed config", description: "Internal settings" } }), null)
	const generic = mapAtprotoRecord({
		did: "did:plc:sensor1",
		handle: "station4.example.org",
		collection: "org.example.observation",
		rkey: "obs42",
		record: { title: "River Gauge Exceeds Flood Stage", summary: "Station 4 measured 12.4m.", url: "https://hydro.example.org/gauges/4?utm_source=at#chart", createdAt: "2026-12-26T08:00:00.000Z" }
	})
	assert.equal(generic.url, "https://hydro.example.org/gauges/4")
	assert.equal(generic.source, "ATProto (org.example.observation)")
	// Commentary-free quote post returns null even when hydrated quote text is present (live/backfill parity)
	assert.equal(mapBlueskyPostRecord({
		did: "did:plc:alice",
		rkey: "3kq",
		record: { text: "", createdAt: "2026-12-26T09:00:00.000Z", embed: { $type: "app.bsky.embed.record", record: { uri: "at://did:plc:bob/app.bsky.feed.post/3kb" } } },
		quoted: { uri: "at://did:plc:bob/app.bsky.feed.post/3kb", author: "bob.bsky.social", text: "Hydrated quote body." }
	}), null)
	// UTF-8 multi-byte emoji before truncated link facet expands untruncated URI accurately
	const emojiText = "🔬 Full paper: example.org/papers/2026/..."
	const facetInfo = extractBlueskyFacetLinks(emojiText, [{
		index: { byteStart: Buffer.byteLength("🔬 Full paper: ", "utf8"), byteEnd: Buffer.byteLength(emojiText, "utf8") },
		features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://example.org/papers/2026/urban-canopy-study?utm_campaign=launch" }]
	}])
	assert.equal(facetInfo.expandedText, "🔬 Full paper: https://example.org/papers/2026/urban-canopy-study")
	// Self-reply kept, cross-author reply dropped, link card in recordWithMedia extracted
	const linkCard = mapBlueskyPostRecord({
		did: "did:plc:alice",
		handle: "alice.bsky.social",
		rkey: "3kcard",
		record: {
			text: "Transit report published.",
			createdAt: "2026-12-26T09:00:00.000Z",
			embed: {
				$type: "app.bsky.embed.recordWithMedia",
				record: { record: { uri: "at://did:plc:bob/app.bsky.feed.post/3korig" } },
				media: { external: { uri: "https://transit.example.org/rail-2026?utm_medium=social", title: "Rail Electrification Complete", description: "400km energized." } }
			}
		}
	})
	assert.equal(linkCard.url, "https://transit.example.org/rail-2026")
	assert.equal(linkCard.metadata.quoted_uri, "at://did:plc:bob/app.bsky.feed.post/3korig")
	assert.equal(mapBlueskyPostRecord({ did: "did:plc:a", rkey: "3kr", record: { text: "Agreed", reply: { parent: { uri: "at://did:plc:b/app.bsky.feed.post/3kx" } } } }), null)
	assert.ok(mapBlueskyPostRecord({ did: "did:plc:a", rkey: "3kbadreply", record: { text: "Survives bad parent uri", reply: { parent: { uri: "at://%E0%A4%A" } } } }))
	assert.ok(mapBlueskyPostRecord({ did: "did:plc:a", rkey: "3kt", record: { text: "Thread 2", reply: { parent: { uri: "at://did:plc:a/app.bsky.feed.post/3k1" } } } }))
	const bsky = new BlueskySource()
	assert.equal(bsky.mapRecord({ did: "did:plc:a", collection: "app.bsky.feed.repost", rkey: "r1", record: { $type: "app.bsky.feed.repost" } }), null)
	assert.equal(bsky.mapRecord({ did: "did:plc:a", collection: "app.bsky.actor.profile", rkey: "self", record: { $type: "app.bsky.actor.profile", text: "Bio" } }), null)
})

test("Ordered FIFO cursor commits strictly after async emit, halts on failure, and ignores post-stop resolves", async function () {
	const db = createDb(":memory:")
	const { FakeWebSocket, instances } = createFakeWebSocketClass()
	const pending = []
	const src = new BlueskySource({
		jetstreamUrl: "wss://jetstream.example.test/subscribe",
		reconnectBaseMs: 15,
		reconnectMaxMs: 40,
		cursorFlushIntervalMs: 60000,
		fetchImpl: async function () { return jsonResponse({ did: "did:plc:alice" }) },
		WebSocketImpl: FakeWebSocket
	})
	const specs = partitionTopicSources([{ id: "A", owner_id: "", sources: ["https://bsky.app/profile/alice.bsky.social"] }], [src], db).get(src)
	await src.start({
		db,
		specs,
		emit: function () {
			const d = deferred()
			pending.push(d)
			return d.promise
		}
	})
	const ws = instances[0]
	assert.equal(ws.url, "wss://jetstream.example.test/subscribe?requireHello=true")
	const beforeOpenUs = Date.now() * 1000
	ws.open()
	const afterOpenUs = Date.now() * 1000
	assert.deepEqual(ws.sent, [{ type: "options_update", payload: { wantedDids: ["did:plc:alice"], wantedCollections: ["app.bsky.feed.post"] } }])
	const cursorKey = "atproto_jetstream_cursor:wss://jetstream.example.test/subscribe"
	function sendPost (timeUs, rkey) {
		ws.emitMessage({ did: "did:plc:alice", time_us: timeUs, kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey, record: { text: `Post ${rkey}`, createdAt: "2026-12-26T12:00:00.000Z" } } })
	}
	sendPost(1766700000100000, "p1")
	ws.emitMessage({ did: "did:plc:alice", time_us: 1766700000200000, kind: "identity" })
	sendPost(1766700000300000, "p2")
	ws.emitMessage({ did: "did:plc:alice", time_us: 1766700000400000, kind: "account" })
	// Out-of-order resolve of p2 must NOT leapfrog pending p1 or identity frame
	pending[1].resolve()
	await new Promise(function (r) { setImmediate(r) })
	assert.equal(db.kv.get(cursorKey, null), null)
	// Rejecting p1 holds cursor, closes the socket, and automatically reconnects from last committed cursor
	pending[0].reject(new Error("ingest down"))
	await new Promise(function (r) { setImmediate(r) })
	assert.equal(db.kv.get(cursorKey, null), null)
	assert.equal(ws.closed, true)
	ws.emitMessage({ did: "did:plc:alice", time_us: 1766700000500000, kind: "identity" })
	assert.equal(db.kv.get(cursorKey, null), null)
	const deadline = Date.now() + 500
	while (instances.length < 2 && Date.now() < deadline) {
		await new Promise(function (r) { setTimeout(r, 5) })
	}
	assert.equal(instances.length, 2)
	const ws2 = instances[1]
	ws2.open()
	const anchorCursor = Number(new URL(ws2.url).searchParams.get("cursor"))
	assert.ok(Number.isSafeInteger(anchorCursor) && anchorCursor >= beforeOpenUs && anchorCursor <= afterOpenUs, "Cold-start reconnect must anchor cursor to first open time without persisting a synthetic cursor")
	assert.equal(db.kv.get(cursorKey, null), null)
	pending.length = 0
	ws2.emitMessage({ did: "did:plc:alice", time_us: 1766700000600000, kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey: "p3", record: { text: "Post p3", createdAt: "2026-12-26T12:00:00.000Z" } } })
	ws2.emitMessage({ did: "did:plc:alice", time_us: 1766700000700000, kind: "identity" })
	pending[0].resolve()
	await new Promise(function (r) { setImmediate(r) })
	assert.equal(db.kv.get(cursorKey), 1766700000700000)
	// Resolve arriving after stop() must not write to a closed DB
	ws2.emitMessage({ did: "did:plc:alice", time_us: 1766700000800000, kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey: "p4", record: { text: "Post p4", createdAt: "2026-12-26T12:00:00.000Z" } } })
	src.stop()
	db.close()
	pending[1].resolve()
	await new Promise(function (r) { setImmediate(r) })
})

test("List caching, transient reconcile failure preserves healthy socket, and socket ctor throw backs off", async function () {
	const db = createDb(":memory:")
	const { FakeWebSocket, instances } = createFakeWebSocketClass({ throwCount: 1 })
	let listCalls = 0
	let failOwner = false
	const src = new BlueskySource({
		jetstreamUrl: "wss://jetstream.example.test/subscribe",
		reconnectBaseMs: 15,
		reconnectMaxMs: 40,
		fetchImpl: async function (url) {
			const u = String(url)
			if (u.includes("resolveHandle?handle=owner.bsky.social")) {
				if (failOwner) return jsonResponse({ error: "temporary" }, 503)
				return jsonResponse({ did: "did:plc:owner" })
			}
			if (u.includes("app.bsky.graph.getList")) {
				listCalls++
				if (failOwner) return jsonResponse({ error: "temporary" }, 503)
				return jsonResponse({ items: [{ subject: { did: "did:plc:m1", handle: "m1.bsky.social" } }] })
			}
			throw new Error(`Unexpected fetch: ${u}`)
		},
		WebSocketImpl: FakeWebSocket
	})
	const listSpecs = partitionTopicSources([{ id: "L", owner_id: "", sources: ["https://bsky.app/profile/owner.bsky.social/lists/3k1"] }], [src], db).get(src)
	await src.start({ db, specs: listSpecs, emit: function () {} })
	// First WebSocket ctor threw synchronously; retry timer opens socket cleanly
	const openDeadline = Date.now() + 500
	while (instances.length < 1 && Date.now() < openDeadline) {
		await new Promise(function (r) { setTimeout(r, 5) })
	}
	assert.equal(instances.length, 1)
	assert.equal(listCalls, 1)
	const liveWs = instances[0]
	liveWs.open()
	// Repeated updateSpecs reuses cached list members without re-fetching getList
	await src.updateSpecs(listSpecs)
	assert.equal(listCalls, 1)
	// Simulate cache expiry + transient failure: live socket must be preserved
	src._listCache.set("at://did:plc:owner/app.bsky.graph.list/3k1", { value: ["did:plc:m1"], expiresAt: 0 })
	failOwner = true
	await src.updateSpecs(listSpecs)
	assert.equal(liveWs.closed, false, "Transient resolution failure must preserve healthy active socket")
	assert.equal(instances.length, 1)
	// Removing spec cleanly closes socket
	await src.updateSpecs([])
	assert.equal(liveWs.closed, true)
	src.stop()
	db.close()
})

test("Backfill handles pinned/out-of-order posts, passes author thread filter, skips Bluesky non-posts on wildcard at://, and merges shared URLs", async function () {
	const db = createDb(":memory:")
	const nowIso = new Date().toISOString()
	const staleIso = new Date(Date.now() - 48 * 3600000).toISOString()
	const fetchCalls = []
	const fetchImpl = async function (url) {
		const u = String(url)
		fetchCalls.push(u)
		if (u.includes("resolveHandle?handle=alice.bsky.social")) return jsonResponse({ did: "did:plc:alice" })
		if (u.includes("resolveHandle?handle=bob.bsky.social")) return jsonResponse({ did: "did:plc:bob" })
		if (u.includes("app.bsky.feed.getAuthorFeed") && u.includes("did%3Aplc%3Aalice") && !u.includes("cursor=")) {
			assert.ok(u.includes("filter=posts_and_author_threads"))
			return jsonResponse({
				cursor: "page2",
				feed: [
					{ reason: { $type: "app.bsky.feed.defs#reasonPin" }, post: { uri: "at://did:plc:alice/app.bsky.feed.post/pin", author: { did: "did:plc:alice", handle: "alice.bsky.social" }, record: { text: "Pinned old intro", createdAt: staleIso } } },
					{ post: { uri: "at://did:plc:alice/app.bsky.feed.post/p1", author: { did: "did:plc:alice", handle: "alice.bsky.social" }, record: { text: "Out of order old post", createdAt: staleIso } } },
					{ post: { uri: "at://did:plc:alice/app.bsky.feed.post/p2", author: { did: "did:plc:alice", handle: "alice.bsky.social" }, record: { text: "Fresh shared link", createdAt: nowIso, embed: { external: { uri: "https://shared.example.org/report", title: "Shared Report", description: "Summary" } } } } }
				]
			})
		}
		if (u.includes("app.bsky.feed.getAuthorFeed") && u.includes("cursor=page2")) {
			return jsonResponse({
				feed: [
					{ post: { uri: "at://%E0%A4%A", author: { did: "did:plc:alice", handle: "alice.bsky.social" }, record: { text: "Bad URI skipped", createdAt: nowIso } } },
					{ post: { uri: "at://did:plc:alice/app.bsky.feed.post/p3", author: { did: "did:plc:alice", handle: "alice.bsky.social" }, record: { text: "Page 2 fresh post", createdAt: nowIso } } }
				]
			})
		}
		if (u.includes("app.bsky.feed.getAuthorFeed") && u.includes("did%3Aplc%3Abob")) {
			return jsonResponse({
				feed: [{ post: { uri: "at://did:plc:bob/app.bsky.feed.post/b1", author: { did: "did:plc:bob", handle: "bob.bsky.social" }, record: { text: "Bob also shared", createdAt: nowIso, embed: { external: { uri: "https://shared.example.org/report", title: "Shared Report", description: "Summary" } } } } }]
			})
		}
		if (u.includes("plc.directory/did%3Aplc%3Awild")) {
			return jsonResponse({ id: "did:plc:wild", service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.org" }] })
		}
		if (u.includes("com.atproto.repo.describeRepo")) {
			return jsonResponse({ did: "did:plc:wild", collections: ["app.bsky.actor.profile", "app.bsky.graph.list", "app.bsky.feed.like", "org.example.bulletin"] })
		}
		if (u.includes("com.atproto.repo.listRecords") && u.includes("org.example.bulletin")) {
			return jsonResponse({ records: [
				{ uri: "at://%E0%A4%A", value: { title: "Bad entry skipped", content: "Malformed uri.", createdAt: nowIso } },
				{ uri: "at://did:plc:wild/org.example.bulletin/b1", value: { title: "Bulletin 1", content: "Details here.", createdAt: nowIso } }
			] })
		}
		throw new Error(`Unexpected fetch: ${u}`)
	}
	const src = new BlueskySource({ fetchImpl })
	const topics = [
		{ id: "ALICE", owner_id: "", sources: ["https://bsky.app/profile/alice.bsky.social"] },
		{ id: "BOB", owner_id: "", sources: ["https://bsky.app/profile/bob.bsky.social"] },
		{ id: "WILD", owner_id: "", sources: ["at://did:plc:wild"] }
	]
	const res = await fetchAndIngestFromSources({ db, sources: [src], leafTopics: topics, lookbackMs: 24 * 3600000 })
	assert.equal(res.totalInserted, 3)
	assert.ok(fetchCalls.some(function (u) { return u.includes("cursor=page2") }), "Pinned/out-of-order old items on page 1 must not abort pagination")
	assert.ok(!fetchCalls.some(function (u) { return u.includes("app.bsky.actor.profile") || u.includes("app.bsky.feed.like") || u.includes("app.bsky.graph.list") }), "Wildcard at:// must skip Bluesky non-post collections")
	const shared = db.articles.list(10).find(function (a) { return a.url === "https://shared.example.org/report" })
	assert.ok(shared.sources.includes("https://bsky.app/profile/alice.bsky.social"))
	assert.ok(shared.sources.includes("https://bsky.app/profile/bob.bsky.social"), "Second author sharing same external URL must merge into sources")
	db.close()
})

test("Live Engine ingest merges distinct authors sharing URL and upgrades stub content on update commits", async function () {
	const db = createDb(":memory:")
	const { FakeWebSocket, instances } = createFakeWebSocketClass()
	const topicAlice = db.topics.upsert({ id: "ALICE", owner_id: "", name: "Alice", sources: ["https://bsky.app/profile/alice.bsky.social"] })
	const topicBob = db.topics.upsert({ id: "BOB", owner_id: "", name: "Bob", sources: ["https://bsky.app/profile/bob.bsky.social"] })
	const src = new BlueskySource({
		jetstreamUrl: "wss://jetstream.example.test/subscribe",
		fetchImpl: async function (url) {
			if (String(url).includes("alice.bsky.social")) return jsonResponse({ did: "did:plc:alice" })
			if (String(url).includes("bob.bsky.social")) return jsonResponse({ did: "did:plc:bob" })
			throw new Error(`Unexpected fetch: ${url}`)
		},
		WebSocketImpl: FakeWebSocket
	})
	const engine = new Engine({
		db,
		sources: [src],
		pollIntervalMs: 60000,
		scorer: new Scorer(new MockScorer({ evaluator: async function () { return { match: true, confidence: 0.9, reason: "Matched" } } }))
	})
	engine.addWatchedTopic("ALICE")
	engine.addWatchedTopic("BOB")
	await engine.start()
	const ws = instances[0]
	assert.equal(ws.url, "wss://jetstream.example.test/subscribe?requireHello=true")
	ws.open()
	assert.deepEqual(ws.sent, [{ type: "options_update", payload: { wantedDids: ["did:plc:alice", "did:plc:bob"], wantedCollections: ["app.bsky.feed.post"] } }])
	ws.emitMessage({ did: "did:plc:alice", time_us: 1766700001000000, kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey: "a1", record: { text: "Short stub", createdAt: "2026-12-26T15:00:00.000Z", embed: { external: { uri: "https://example.org/shared", title: "Shared Story", description: "" } } } } })
	ws.emitMessage({ did: "did:plc:bob", time_us: 1766700001100000, kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey: "b1", record: { text: "Bob linked it too", createdAt: "2026-12-26T15:01:00.000Z", embed: { external: { uri: "https://example.org/shared", title: "Shared Story", description: "" } } } } })
	ws.emitMessage({ did: "did:plc:alice", time_us: 1766700001200000, kind: "commit", commit: { operation: "update", collection: "app.bsky.feed.post", rkey: "a1", record: { text: "Expanded post with substantial technical details about the regional coastal restoration project exceeding the stub upgrade threshold cleanly.", createdAt: "2026-12-26T15:02:00.000Z", embed: { external: { uri: "https://example.org/shared", title: "Shared Story", description: "" } } } } })
	await engine.flush()
	const stored = db.articles.list(10)
	assert.equal(stored.length, 1)
	assert.ok(isArticleSourceAllowedForTopic(topicAlice, stored[0]))
	assert.ok(isArticleSourceAllowedForTopic(topicBob, stored[0]), "Second author route must merge via Engine._ingestBatch")
	assert.ok(stored[0].content.includes("substantial technical details"), "Update commit must upgrade stub content via db.articles.insert")
	engine.stop()
})

test("Large DID lists keep Jetstream URL short via requireHello + options_update and omit unfiltered keys", async function () {
	const db = createDb(":memory:")
	const { FakeWebSocket, instances } = createFakeWebSocketClass()
	const manyDids = Array.from({ length: 5000 }, function (_, i) { return `did:plc:m${String(i).padStart(4, "0")}` })
	const src = new BlueskySource({
		jetstreamUrl: "wss://jetstream.example.test/subscribe",
		fetchImpl: async function (url) {
			const u = String(url)
			if (u.includes("resolveHandle?handle=owner.bsky.social")) return jsonResponse({ did: "did:plc:owner" })
			if (u.includes("app.bsky.graph.getList")) return jsonResponse({ items: manyDids.map(function (did) { return { subject: { did } } }) })
			throw new Error(`Unexpected fetch: ${u}`)
		},
		WebSocketImpl: FakeWebSocket
	})
	const cursorKey = "atproto_jetstream_cursor:wss://jetstream.example.test/subscribe"
	const recentCursor = (Date.now() - 60_000) * 1000
	db.kv.set(cursorKey, recentCursor)
	const listSpecs = partitionTopicSources([{ id: "BIG", owner_id: "", sources: ["https://bsky.app/profile/owner.bsky.social/lists/3kbig"] }], [src], db).get(src)
	await src.start({ db, specs: listSpecs, emit: function () {} })
	const ws1 = instances[0]
	assert.equal(ws1.url, `wss://jetstream.example.test/subscribe?requireHello=true&cursor=${recentCursor}`)
	ws1.open()
	assert.deepEqual(ws1.sent, [{ type: "options_update", payload: { wantedDids: manyDids, wantedCollections: ["app.bsky.feed.post"] } }])
	// Unfiltered jetstream:// omits wantedDids and wantedCollections keys from options_update
	const firehoseSpecs = partitionTopicSources([{ id: "ALL", owner_id: "", sources: ["jetstream://firehose.example.test"] }], [src], db).get(src)
	await src.updateSpecs(firehoseSpecs)
	assert.equal(instances[1].url, "wss://firehose.example.test/subscribe?requireHello=true")
	instances[1].open()
	assert.deepEqual(instances[1].sent, [{ type: "options_update", payload: {} }])
	src.stop()
	db.close()
})

test("Engine does not swallow stream ingest rejections so AtprotoSource holds persisted cursor without unhandled rejections", async function () {
	const db = createDb(":memory:")
	const { FakeWebSocket, instances } = createFakeWebSocketClass()
	const unhandled = []
	function onUnhandled (err) { unhandled.push(err) }
	process.on("unhandledRejection", onUnhandled)
	try {
		db.topics.upsert({ id: "ALICE", owner_id: "", name: "Alice", sources: ["https://bsky.app/profile/alice.bsky.social"] })
		const cursorKey = "atproto_jetstream_cursor:wss://jetstream.example.test/subscribe"
		const initialCursor = (Date.now() - 60_000) * 1000
		db.kv.set(cursorKey, initialCursor)
		const src = new BlueskySource({
			jetstreamUrl: "wss://jetstream.example.test/subscribe",
			reconnectBaseMs: 10,
			reconnectMaxMs: 50,
			cursorFlushIntervalMs: 0,
			fetchImpl: async function () { return jsonResponse({ did: "did:plc:alice" }) },
			WebSocketImpl: FakeWebSocket
		})
		const engine = new Engine({
			db,
			sources: [src],
			pollIntervalMs: 60000,
			scorer: new Scorer(new MockScorer({ evaluator: async function () { return { match: true, confidence: 0.9, reason: "Matched" } } }))
		})
		engine.addWatchedTopic("ALICE")
		await engine.start()
		const ws = instances[0]
		ws.open()
		const origInsert = db.articles.insert.bind(db.articles)
		let failWrites = true
		db.articles.insert = function (art) {
			if (failWrites) throw new Error("simulated sqlite write failure")
			return origInsert(art)
		}
		// Rejecting commit with missing time_us closes the socket, holds cursor, and schedules reconnect
		ws.emitMessage({ did: "did:plc:alice", kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey: "t0", record: { text: "Missing time_us failure", createdAt: "2026-12-26T15:59:00.000Z" } } })
		await engine.flush()
		await new Promise(function (r) { setImmediate(r) })
		assert.equal(ws.closed, true)
		assert.equal(db.kv.get(cursorKey), initialCursor)
		async function waitForSocket (count) {
			const end = Date.now() + 500
			while (instances.length < count && Date.now() < end) {
				await new Promise(function (r) { setTimeout(r, 5) })
			}
			assert.equal(instances.length, count)
		}
		await waitForSocket(2)
		const ws2 = instances[1]
		ws2.open()
		// Sustained write failures across reconnects (and already-halted emits) must produce zero unhandled rejections
		ws2.emitMessage({ did: "did:plc:alice", time_us: initialCursor + 100_000, kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey: "t1", record: { text: "First failing commit", createdAt: "2026-12-26T16:00:00.000Z" } } })
		ws2.emitMessage({ did: "did:plc:alice", time_us: initialCursor + 200_000, kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey: "t2", record: { text: "Second failing commit", createdAt: "2026-12-26T16:01:00.000Z" } } })
		await engine.flush()
		await new Promise(function (r) { setImmediate(r) })
		assert.equal(db.kv.get(cursorKey), initialCursor)
		// Reconnect after storage recovers replays from initialCursor and advances the cursor normally
		failWrites = false
		await waitForSocket(3)
		const ws3 = instances[2]
		assert.equal(new URL(ws3.url).searchParams.get("cursor"), String(initialCursor))
		ws3.open()
		ws3.emitMessage({ did: "did:plc:alice", time_us: initialCursor + 300_000, kind: "commit", commit: { operation: "create", collection: "app.bsky.feed.post", rkey: "t3", record: { text: "Post after recovery", createdAt: "2026-12-26T16:02:00.000Z" } } })
		await engine.flush()
		await new Promise(function (r) { setImmediate(r) })
		assert.equal(unhandled.length, 0, "Rejecting stream emits must never trigger unhandledRejection")
		assert.equal(db.kv.get(cursorKey), initialCursor + 300_000, "Persisted cursor must advance once reconnect recovers")
		engine.stop()
	} finally {
		process.off("unhandledRejection", onUnhandled)
	}
})

test("AtprotoSource refuses oversized subscriptions past Jetstream limits while keeping healthy connections", async function () {
	const db = createDb(":memory:")
	const { FakeWebSocket, instances } = createFakeWebSocketClass()
	const errors = []
	const origError = console.error
	console.error = function (...args) { errors.push(args.join(" ")) }
	try {
		const src = new AtprotoSource({
			jetstreamUrl: "wss://jetstream.example.test/subscribe",
			WebSocketImpl: FakeWebSocket
		})
		const dids = []
		for (let i = 0; i < 10001; i++) dids.push(`did:plc:user${i}`)
		const oversizedSpec = {
			url: `jetstream://jetstream.example.test/subscribe?wantedCollections=org.example.note&${dids.map(function (d) { return `wantedDids=${d}` }).join("&")}`,
			templates: new Set()
		}
		await src.start({ db, specs: [oversizedSpec], emit: async function () {} })
		assert.equal(instances.length, 0, "Oversized fresh subscription must not open a doomed socket")
		assert.ok(errors.some(function (msg) { return msg.includes("Subscription limit exceeded") }))
		errors.length = 0
		const healthySpec = { url: "at://did:plc:alice/org.example.note", templates: new Set() }
		await src.updateSpecs([healthySpec])
		assert.equal(instances.length, 1)
		const ws = instances[0]
		ws.open()
		await src.updateSpecs([oversizedSpec])
		assert.equal(ws.closed, false, "Oversized update must preserve existing healthy connection")
		assert.equal(instances.length, 1)
		assert.ok(errors.some(function (msg) { return msg.includes("Subscription limit exceeded") }))
		src.stop()
	} finally {
		console.error = origError
		db.close()
	}
})

test("AtprotoSource logs full Jetstream WebSocket lifecycle transitions", async function () {
	const db = createDb(":memory:")
	const { FakeWebSocket, instances } = createFakeWebSocketClass()
	const logs = []
	const warns = []
	const errors = []
	const origLog = console.log
	const origWarn = console.warn
	const origError = console.error
	console.log = function (...args) { logs.push(args.join(" ")) }
	console.warn = function (...args) { warns.push(args.join(" ")) }
	console.error = function (...args) { errors.push(args.join(" ")) }
	try {
		const src = new AtprotoSource({
			jetstreamUrl: "wss://jetstream.example.test/subscribe",
			WebSocketImpl: FakeWebSocket,
			reconnectBaseMs: 500,
			reconnectMaxMs: 5000
		})
		await src.start({
			db,
			specs: [{ url: "at://did:plc:alice/org.example.note", templates: new Set() }],
			emit: async function () {}
		})
		const ws = instances[0]
		ws.open()
		ws.dispatchEvent(Object.assign(new Event("error"), { message: "socket reset" }))
		ws.readyState = FakeWebSocket.CLOSED
		ws.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "idle timeout", wasClean: false }))
		assert.ok(logs.some(function (m) { return m.includes("Connecting to Jetstream") && m.includes("dids=1") && m.includes("cursor=live") }))
		assert.ok(logs.some(function (m) { return m.includes("Connected to Jetstream") && m.includes("options_update:") }))
		assert.ok(errors.some(function (m) { return m.includes("Jetstream WebSocket error") && m.includes("socket reset") }))
		assert.ok(warns.some(function (m) { return m.includes("Jetstream WebSocket closed") && m.includes("code=1006") && m.includes("idle timeout") && m.includes("wasClean=false") }))
		assert.ok(logs.some(function (m) { return m.includes("Reconnecting to Jetstream") && m.includes("in 500ms") && m.includes("attempt=1") }))
		warns.length = 0
		src.stop()
		assert.equal(warns.length, 0, "Intentional stop must not log an unexpected close warning")
		// Also verify intentional close logs reason=shutdown on an open socket
		await src.start({
			db,
			specs: [{ url: "at://did:plc:alice/org.example.note", templates: new Set() }],
			emit: async function () {}
		})
		instances[1].open()
		logs.length = 0
		src.stop()
		assert.ok(logs.some(function (m) { return m.includes("Closing Jetstream WebSocket") && m.includes("reason=shutdown") }))
		assert.equal(warns.length, 0)
		// Verify stale cursors older than maxAgeMs clamp to the replay floor without rewriting db.kv prematurely
		const staleCursor = (Date.now() - 48 * 3600_000) * 1000
		const cursorKey = "atproto_jetstream_cursor:wss://jetstream.example.test/subscribe"
		db.kv.set(cursorKey, staleCursor)
		const beforeMinUs = (Date.now() - src.maxAgeMs) * 1000
		await src.start({
			db,
			specs: [{ url: "at://did:plc:alice/org.example.note", templates: new Set() }],
			emit: async function () {}
		})
		const afterMinUs = (Date.now() - src.maxAgeMs) * 1000
		const clampedCursor = Number(new URL(instances[2].url).searchParams.get("cursor"))
		assert.ok(clampedCursor >= beforeMinUs && clampedCursor <= afterMinUs)
		assert.ok(warns.some(function (m) { return m.includes("Clamping stale Jetstream cursor") }))
		// Reconnect must re-clamp an aged reconnectAnchorUs / lastCursorUs on every open
		const conn = src._connections.get("wss://jetstream.example.test/subscribe")
		conn.lastCursorUs = null
		conn.reconnectAnchorUs = staleCursor
		warns.length = 0
		const reconnBeforeUs = (Date.now() - src.maxAgeMs) * 1000
		src._openConnection(conn)
		const reconnAfterUs = (Date.now() - src.maxAgeMs) * 1000
		const reconnCursor = Number(new URL(instances[3].url).searchParams.get("cursor"))
		assert.ok(reconnCursor >= reconnBeforeUs && reconnCursor <= reconnAfterUs)
		assert.ok(warns.some(function (m) { return m.includes("Clamping stale Jetstream cursor") }))
		src.stop()
		assert.equal(db.kv.get(cursorKey), staleCursor, "Clamped synthetic cursor must not overwrite db.kv before a real frame arrives")
	} finally {
		console.log = origLog
		console.warn = origWarn
		console.error = origError
		db.close()
	}
})

test("AtprotoSource blocks unsafe outbound URLs, non-HTTPS PDS endpoints, and HTTP redirects", async function () {
	const { FakeWebSocket, instances } = createFakeWebSocketClass()
	const warns = []
	const origWarn = console.warn
	console.warn = function (...args) { warns.push(args.join(" ")) }
	const fetched = []
	const src = new AtprotoSource({
		jetstreamUrl: "wss://jetstream.example.test/subscribe",
		WebSocketImpl: FakeWebSocket,
		fetchImpl: async function (url, opts) {
			fetched.push({ url, redirect: opts.redirect })
			if (url.includes("redirect.example.test")) {
				return {
					ok: false,
					status: 302,
					headers: { get: function (k) { return k.toLowerCase() === "location" ? "http://127.0.0.1/secret" : null } },
					body: {},
					arrayBuffer: async function () { return new ArrayBuffer(0) }
				}
			}
			if (url.endsWith("/did%3Aplc%3Ahttppds")) {
				return jsonResponse({ id: "did:plc:httppds", service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "http://pds.example.test" }] })
			}
			if (url.endsWith("/did%3Aplc%3Aprivpds")) {
				return jsonResponse({ id: "did:plc:privpds", service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://169.254.169.254" }] })
			}
			throw new Error(`unexpected fetch: ${url}`)
		}
	})
	try {
		await assert.rejects(function () { return src.compileSpec({ url: "jetstream://127.0.0.1:9222/subscribe" }) }, /Blocked unsafe outbound Jetstream endpoint/)
		assert.equal(instances.length, 0)
		await assert.rejects(function () { return src.resolveDid("127.0.0.1") }, /Blocked unsafe outbound HTTP request/)
		await assert.rejects(function () { return src.resolvePdsEndpoint("did:web:127.0.0.1%3A8080") }, /Blocked unsafe outbound HTTP request/)
		assert.equal(fetched.length, 0)
		await assert.rejects(function () { return src.resolveDid("redirect.example.test") }, /HTTP 302 redirect rejected/)
		assert.equal(fetched[0].redirect, "manual")
		await assert.rejects(function () { return src.resolvePdsEndpoint("did:plc:httppds") }, /must use https: protocol/)
		const privEndpoint = await src.resolvePdsEndpoint("did:plc:privpds")
		assert.equal(privEndpoint, "https://169.254.169.254")
		await assert.rejects(function () { return src.fetchSpecItems({ kind: "at", actor: "did:plc:privpds", did: "did:plc:privpds", collection: "org.example.note" }, 0, null) }, /Blocked unsafe outbound HTTP request/)
		assert.ok(fetched.every(function (f) { return !f.url.includes("169.254.169.254") && !f.url.includes("127.0.0.1") }))
		assert.ok(warns.some(function (m) { return m.includes("Blocked unsafe outbound Jetstream endpoint") }))
		assert.ok(warns.some(function (m) { return m.includes("Blocked unsafe outbound HTTP request") }))
		assert.ok(warns.some(function (m) { return m.includes("Rejected HTTP 302 redirect") && m.includes("http://127.0.0.1/secret") }))
	} finally {
		console.warn = origWarn
	}
})
