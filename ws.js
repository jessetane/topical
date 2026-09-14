import { WebSocketServer, WebSocket } from "ws"
import * as dbModule from "./db/index.js"
import { parseTopicId, toQualifiedTopicId } from "./topic.js"

export function createWsServer (options = {}) {
	const db = options.db || dbModule
	const appName = options.appName || process.env.APP_NAME || ""
	const appSlugLower = appName.toLowerCase().replace(/\s+/g, "-")
	const appSlugUpper = appName.toUpperCase().replace(/\s+/g, "_")
	const adminKey = options.adminKey || process.env.ADMIN_API_KEY || (appSlugUpper ? process.env[`${appSlugUpper}_API_KEY`] : null)
	const wss = new WebSocketServer({ noServer: true })

	const clients = new Map()

	function authenticateToken (token) {
		if (!token) return null
		if (adminKey && token === adminKey) {
			return { id: "admin", email: `admin@${appSlugLower || "app"}.local`, capabilities: ["admin"] }
		}
		const session = db.sessions.getByToken(token)
		if (session && session.verified) {
			const capabilities = Array.isArray(session.capabilities) ? session.capabilities : []
			return { id: session.userId, email: session.email, capabilities: capabilities }
		}
		return null
	}

	wss.on("connection", function(ws, req) {
		const clientState = {
			ws: ws,
			user: null,
			subscriptions: new Set(),
			connectedAt: Date.now()
		}
		clients.set(ws, clientState)

		// Check auth via query param or header if present
		const parsedUrl = new URL(req.url, "http://localhost")
		const tokenParam = parsedUrl.searchParams.get("token") || parsedUrl.searchParams.get("authorization")
		if (tokenParam) {
			const user = authenticateToken(tokenParam)
			if (user) {
				clientState.user = user
				send(ws, { event: "authenticated", user: user })
			}
		}

		send(ws, { event: "connected", message: appName ? `Connected to ${appName} WebSocket stream` : "Connected to WebSocket stream", time: Date.now() })

		ws.on("message", function(messageData) {
			let data
			try {
				data = JSON.parse(messageData.toString())
			} catch (err) {
				send(ws, { event: "error", message: "Invalid JSON frame" })
				return
			}

			const action = data.action || data.type || ""

			if (action === "auth") {
				const user = authenticateToken(data.token)
				if (user) {
					clientState.user = user
					send(ws, { event: "authenticated", user: user })
				} else {
					send(ws, { event: "auth_failed", message: "Invalid or unverified token" })
				}
				return
			}

			if (action === "subscribe") {
				const list = Array.isArray(data.topics) ? data.topics : (data.topic ? [data.topic] : [])
				for (const t of list) {
					if (t === "*") {
						clientState.subscriptions.add("*")
					} else {
						const parsed = parseTopicId(t)
						clientState.subscriptions.add(toQualifiedTopicId(parsed))
						clientState.subscriptions.add(parsed.id)
					}
				}
				send(ws, { event: "subscribed", topics: Array.from(clientState.subscriptions) })
				return
			}

			if (action === "unsubscribe") {
				const list = Array.isArray(data.topics) ? data.topics : (data.topic ? [data.topic] : [])
				for (const t of list) {
					clientState.subscriptions.delete(t)
					const parsed = parseTopicId(t)
					clientState.subscriptions.delete(toQualifiedTopicId(parsed))
					clientState.subscriptions.delete(parsed.id)
				}
				send(ws, { event: "unsubscribed", topics: Array.from(clientState.subscriptions) })
				return
			}

			if (action === "ping") {
				send(ws, { event: "pong", time: Date.now() })
				return
			}
		})

		ws.on("close", function() {
			clients.delete(ws)
		})

		ws.on("error", function() {
			clients.delete(ws)
		})
	})

	function send (ws, payload) {
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify(payload))
		}
	}

	function broadcast (topicRef, payload) {
		const parsed = topicRef ? parseTopicId(topicRef) : null
		const qualified = parsed ? toQualifiedTopicId(parsed) : null
		const bare = parsed ? parsed.id : null

		for (const [ws, state] of clients.entries()) {
			if (state.subscriptions.has("*") || (qualified && state.subscriptions.has(qualified)) || (bare && state.subscriptions.has(bare)) || !topicRef) {
				send(ws, payload)
			}
		}
	}

	function handleUpgrade (req, socket, head) {
		const parsedUrl = new URL(req.url, "http://localhost")
		if (parsedUrl.pathname === "/ws" || parsedUrl.pathname === "/events") {
			wss.handleUpgrade(req, socket, head, function(ws) {
				wss.emit("connection", ws, req)
			})
			return true
		}
		return false
	}

	function attachToEngine (engine) {
		if (!engine) return
		engine.addEventListener("shift", function(event) {
			const e = event.detail || event
			const rawTopic = e.topic_id || e.symbol
			const topicRef = (e.owner_id && !String(rawTopic).includes("/")) ? `${e.owner_id}/${rawTopic}` : rawTopic
			const msg = {
				event: "shift",
				topic: toQualifiedTopicId(topicRef),
				old_score: e.old_score,
				new_score: e.new_score,
				delta: e.score_delta,
				significance: e.significance,
				summary: e.summary,
				created_at: e.created_at || Date.now()
			}
			if (e.article) {
				msg.article = {
					id: e.article.id,
					title: e.article.title,
					url: e.article.url || null,
					source: e.article.source,
					published_at: e.article.published_at || null
				}
			}
			broadcast(topicRef, msg)
		})
		engine.addEventListener("signal", function(event) {
			const d = event.detail || event
			const topicRef = d.topic || (d.result?.topicId ? (d.result.ownerId ? `${d.result.ownerId}/${d.result.topicId}` : d.result.topicId) : null)
			const res = d.result || d
			const art = d.article || null
			const msg = {
				event: "signal",
				topic: toQualifiedTopicId(topicRef),
				confidence: res.confidence !== undefined ? res.confidence : 1.0,
				reason: res.reason || "",
				entities: res.entities !== undefined ? res.entities : null,
				article: art ? {
					id: art.id,
					title: art.title,
					url: art.url || null,
					source: art.source,
					published_at: art.published_at || null
				} : null,
				created_at: Date.now()
			}
			broadcast(topicRef, msg)
		})
		engine.addEventListener("routed", function(event) {
			const d = event.detail || event
			const topicRef = d.topic || (d.topic_id ? (d.owner_id ? `${d.owner_id}/${d.topic_id}` : d.topic_id) : null)
			const art = d.article || null
			const msg = {
				event: "routed",
				topic: toQualifiedTopicId(topicRef),
				confidence: d.confidence !== undefined ? d.confidence : 1.0,
				threshold: d.threshold !== undefined ? d.threshold : null,
				rule: d.rule || null,
				match: true,
				article: art ? {
					id: art.id,
					title: art.title,
					url: art.url || null,
					source: art.source,
					published_at: art.published_at || null
				} : null,
				created_at: Date.now()
			}
			broadcast(topicRef, msg)
		})
		engine.addEventListener("processed", function(event) {
			const d = event.detail || event
			const topicRef = d.topic || (d.result?.topicId ? (d.result.ownerId ? `${d.result.ownerId}/${d.result.topicId}` : d.result.topicId) : null)
			const res = d.result || d
			const art = d.article || null
			const msg = {
				event: "processed",
				topic: toQualifiedTopicId(topicRef),
				match: res.match !== false,
				confidence: res.confidence !== undefined ? res.confidence : 1.0,
				reason: res.reason || "",
				entities: res.entities !== undefined ? res.entities : null,
				article: art ? {
					id: art.id,
					title: art.title,
					url: art.url || null,
					source: art.source,
					published_at: art.published_at || null
				} : null,
				created_at: Date.now()
			}
			broadcast(topicRef, msg)
		})
		engine.addEventListener("analyzed", function(event) {
			const d = event.detail || event
			const topicRef = d.topic || (d.result?.topicId ? (d.result.ownerId ? `${d.result.ownerId}/${d.result.topicId}` : d.result.topicId) : null)
			const res = d.result || d
			const art = d.article || null
			const msg = {
				event: "analyzed",
				topic: toQualifiedTopicId(topicRef),
				score_delta: d.score_delta !== undefined ? d.score_delta : res.score_delta,
				score: d.thesis ? d.thesis.score : (res.score !== undefined ? res.score : null),
				confidence: res.confidence !== undefined ? res.confidence : (d.thesis ? d.thesis.confidence : null),
				significance: res.significance || null,
				reason: res.reason || "",
				thesis: d.thesis || null,
				article: art ? {
					id: art.id,
					title: art.title,
					url: art.url || null,
					source: art.source,
					published_at: art.published_at || null
				} : null,
				created_at: Date.now()
			}
			broadcast(topicRef, msg)
		})
		engine.addEventListener("synthesized", function(event) {
			const d = event.detail || event
			const topicRef = (d.owner_id && !String(d.topic_id).includes("/")) ? `${d.owner_id}/${d.topic_id}` : (d.topic_id || d.topic)
			const th = d.thesis || {}
			const msg = {
				event: "synthesized",
				topic: toQualifiedTopicId(topicRef),
				score: th.score !== undefined ? th.score : null,
				confidence: th.confidence !== undefined ? th.confidence : null,
				thesis_summary: th.thesis_summary || "",
				top_drivers: th.top_drivers || [],
				updated_at: th.updated_at || Date.now()
			}
			broadcast(topicRef, msg)
		})
		engine.addEventListener("thesis_update", function(event) {
			const u = event.detail || event
			const topicRef = (u.owner_id && !String(u.topic_id).includes("/")) ? `${u.owner_id}/${u.topic_id}` : u.topic_id
			broadcast(topicRef, {
				event: "thesis_update",
				topic: toQualifiedTopicId(topicRef),
				score: u.score,
				confidence: u.confidence,
				summary: u.thesis_summary,
				updated_at: u.updated_at || Date.now()
			})
		})
	}

	function close () {
		for (const client of wss.clients) {
			try {
				client.terminate()
			} catch (e) {}
		}
		clients.clear()
		return new Promise(function(resolve) {
			wss.close(function() {
				resolve()
			})
		})
	}

	return {
		wss,
		handleUpgrade,
		broadcast,
		attachToEngine,
		close
	}
}
