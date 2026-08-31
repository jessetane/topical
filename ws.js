import { WebSocketServer, WebSocket } from "ws"
import * as dbModule from "./db/index.js"
import { parseTopicId } from "./topic.js"

export function createWsServer (options = {}) {
	const db = options.db || dbModule
	const adminKey = process.env.ADMIN_API_KEY || process.env.SENTINEL_API_KEY
	const wss = new WebSocketServer({ noServer: true })

	const clients = new Map()

	function authenticateToken (token) {
		if (!token) return null
		if (adminKey && token === adminKey) {
			return { id: "admin", email: "admin@example.com", role: "admin" }
		}
		const session = db.sessions.getByToken(token)
		if (session && session.verified) {
			return { id: session.userId, email: session.email, role: "user" }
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

		send(ws, { event: "connected", message: "Connected to Sentinel WebSocket stream", time: Date.now() })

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
						clientState.subscriptions.add(`${parsed.owner_id}/${parsed.id}`)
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
					clientState.subscriptions.delete(`${parsed.owner_id}/${parsed.id}`)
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
		const qualified = parsed ? `${parsed.owner_id}/${parsed.id}` : null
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
		engine.on("shift", function(event) {
			broadcast(event.topic_id || event.symbol, {
				event: "shift",
				topic: `${event.owner_id || "global"}/${event.topic_id || event.symbol}`,
				old_score: event.old_score,
				new_score: event.new_score,
				delta: event.score_delta,
				significance: event.significance,
				summary: event.summary,
				created_at: event.created_at || Date.now()
			})
		})

		engine.on("thesis_update", function(update) {
			broadcast(update.topic_id, {
				event: "thesis_update",
				topic: `${update.owner_id || "global"}/${update.topic_id}`,
				score: update.score,
				confidence: update.confidence,
				summary: update.thesis_summary,
				updated_at: update.updated_at || Date.now()
			})
		})
	}

	return {
		wss,
		handleUpgrade,
		broadcast,
		attachToEngine
	}
}
