import { UnixPeer } from "./peer/unix.js"
import { DatabaseSync } from "node:sqlite"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { parseTopicId } from "./topic.js"

function extractArticleUrl(rawJson) {
	if (!rawJson) return null
	try {
		const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson
		let url = parsed.url || parsed.link || parsed.expanded_url || parsed.canonical_url || null
		if (!url && Array.isArray(parsed.links) && parsed.links.length > 0) {
			url = parsed.links[0].url || parsed.links[0].expanded_url || parsed.links[0].full_url || null
		}
		return url
	} catch (e) {
		return null
	}
}

export class SentinelBridge extends EventEmitter {
	constructor(options = {}) {
		super()
		this.dbPath = options.dbPath || "var/sentinel/sentinel.db"
		this.socketPath = options.socketPath || "var/sentinel/sentinel.sock"
		this.peer = null
		this.conn = null
		this.db = null
		this.connectPromise = null
	}

	getDb() {
		if (!this.db) {
			if (!existsSync(this.dbPath)) return null
			this.db = new DatabaseSync(this.dbPath, { open: true, readOnly: true })
		}
		return this.db
	}

	getLatestThesis(topicRef) {
		const db = this.getDb()
		if (!db || !topicRef) return null
		const parsed = parseTopicId(topicRef)
		const stmt = db.prepare(`
			SELECT t.*, a.title as last_article_title, a.raw_json
			FROM theses t
			LEFT JOIN articles a ON t.last_article_id = a.id
			WHERE t.owner_id = ? AND t.topic_id = ?
		`)
		const row = stmt.get(parsed.owner_id, parsed.id)
		if (row) {
			row.symbol = row.topic_id
			if (row.top_drivers) {
				try { row.top_drivers = JSON.parse(row.top_drivers) } catch (e) { row.top_drivers = [] }
			}
			if (row.factor_attribution) {
				try { row.factor_attribution = JSON.parse(row.factor_attribution) } catch (e) { row.factor_attribution = null }
			}
			if (row.raw_json) {
				row.last_article_url = extractArticleUrl(row.raw_json)
				delete row.raw_json
			}
		}
		return row
	}

	getAllTheses() {
		const db = this.getDb()
		if (!db) return []
		const stmt = db.prepare(`
			SELECT t.*, a.title as last_article_title, a.raw_json
			FROM theses t
			LEFT JOIN articles a ON t.last_article_id = a.id
			ORDER BY t.updated_at DESC
		`)
		const rows = stmt.all()
		return rows.map(function(r) {
			r.symbol = r.topic_id
			if (r.top_drivers) {
				try { r.top_drivers = JSON.parse(r.top_drivers) } catch (e) { r.top_drivers = [] }
			}
			if (r.factor_attribution) {
				try { r.factor_attribution = JSON.parse(r.factor_attribution) } catch (e) { r.factor_attribution = null }
			}
			if (r.raw_json) {
				r.last_article_url = extractArticleUrl(r.raw_json)
				delete r.raw_json
			}
			return r
		})
	}

	getShiftHistory(topicRef = null, limit = 50) {
		const db = this.getDb()
		if (!db) return []
		let rows
		if (topicRef) {
			const parsed = parseTopicId(topicRef)
			const stmt = db.prepare("SELECT * FROM shift_events WHERE owner_id = ? AND topic_id = ? ORDER BY created_at DESC LIMIT ?")
			rows = stmt.all(parsed.owner_id, parsed.id, limit)
		} else {
			const stmt = db.prepare("SELECT * FROM shift_events ORDER BY created_at DESC LIMIT ?")
			rows = stmt.all(limit)
		}

		const artStmt = db.prepare("SELECT id, title, source, raw_json FROM articles WHERE id = ?")

		return rows.map(function(r) {
			r.symbol = r.topic_id
			let ids = []
			if (r.trigger_article_ids) {
				try {
					ids = typeof r.trigger_article_ids === "string" ? JSON.parse(r.trigger_article_ids) : r.trigger_article_ids
				} catch (e) {}
			}
			r.trigger_article_ids = ids
			r.trigger_articles = (ids || []).map(function(id) {
				const art = artStmt.get(id)
				if (!art) return { id: id, title: null, url: null }
				let url = null
				if (art.raw_json) {
					url = extractArticleUrl(art.raw_json)
				}
				return { id: art.id, title: art.title, source: art.source, url: url }
			})
			return r
		})
	}

	getArticles(topicRef = null, limit = 20, options = {}) {
		const db = this.getDb()
		if (!db) return []
		const changedOnly = Boolean(options && options.changedOnly)
		let rows
		if (topicRef) {
			const parsed = parseTopicId(topicRef)
			const sql = changedOnly
				? `
				SELECT a.*, e.created_at as evaluated_at, e.significance, e.reason, e.score_delta
				FROM evaluation_logs e
				JOIN articles a ON e.article_id = a.id
				WHERE e.owner_id = ? AND e.topic_id = ? AND e.score_delta != 0
				ORDER BY e.created_at DESC
				LIMIT ?
			`
				: `
				SELECT a.*, e.created_at as evaluated_at, e.significance, e.reason, e.score_delta
				FROM evaluation_logs e
				JOIN articles a ON e.article_id = a.id
				WHERE e.owner_id = ? AND e.topic_id = ?
				ORDER BY e.created_at DESC
				LIMIT ?
			`
			const stmt = db.prepare(sql)
			rows = stmt.all(parsed.owner_id, parsed.id, limit)
		} else {
			const sql = changedOnly
				? `
				SELECT a.*, MAX(e.created_at) as evaluated_at
				FROM articles a
				JOIN evaluation_logs e ON e.article_id = a.id
				WHERE e.score_delta != 0
				GROUP BY a.id
				ORDER BY a.published_at DESC
				LIMIT ?
			`
				: "SELECT * FROM articles ORDER BY published_at DESC LIMIT ?"
			const stmt = db.prepare(sql)
			rows = stmt.all(limit)
		}

		const evalStmt = db.prepare("SELECT topic_id, owner_id, old_score, new_score, score_delta, significance, reason FROM evaluation_logs WHERE article_id = ?")

		return rows.map(function(r) {
			if (r.symbols) {
				try { r.symbols = JSON.parse(r.symbols) } catch (e) {}
			}
			if (r.raw_json) {
				r.url = extractArticleUrl(r.raw_json)
				delete r.raw_json
			}
			r.evaluations = evalStmt.all(r.id)
			return r
		})
	}

	getScoreHistory(topicRef, windowMs = 86400000, limit = 500) {
		const db = this.getDb()
		if (!db || !topicRef) return { topic_id: null, owner_id: null, baseline_score: 0, events: [] }
		const parsed = parseTopicId(topicRef)
		const sinceTimestamp = windowMs ? (Date.now() - windowMs) : 0
		const evalStmt = db.prepare(`
			SELECT e.created_at, e.old_score, e.new_score, e.score_delta, e.significance, e.reason,
			       a.title as article_title
			FROM evaluation_logs e
			LEFT JOIN articles a ON e.article_id = a.id
			WHERE e.owner_id = ? AND e.topic_id = ? AND e.created_at >= ?
			ORDER BY e.created_at ASC
			LIMIT ?
		`)
		const shiftStmt = db.prepare(`
			SELECT created_at, old_score, new_score, score_delta, significance, summary as reason,
			       NULL as article_title
			FROM shift_events
			WHERE owner_id = ? AND topic_id = ? AND created_at >= ?
			ORDER BY created_at ASC
			LIMIT ?
		`)
		const priorStmt = db.prepare(`
			SELECT new_score FROM evaluation_logs
			WHERE owner_id = ? AND topic_id = ? AND created_at < ?
			ORDER BY created_at DESC LIMIT 1
		`)
		const evals = evalStmt.all(parsed.owner_id, parsed.id, sinceTimestamp, limit)
		const shifts = shiftStmt.all(parsed.owner_id, parsed.id, sinceTimestamp, limit)
		const combined = [...evals, ...shifts]
		combined.sort(function(a, b) { return a.created_at - b.created_at })
		const priorEval = sinceTimestamp > 0 ? priorStmt.get(parsed.owner_id, parsed.id, sinceTimestamp) : null
		const baselineScore = priorEval ? priorEval.new_score : (combined.length > 0 ? combined[0].old_score : null)
		return {
			topic_id: parsed.id,
			owner_id: parsed.owner_id,
			baseline_score: baselineScore,
			events: combined.map(function(item) {
				return {
					time: item.created_at,
					score: item.new_score,
					oldScore: item.old_score,
					delta: item.score_delta,
					significance: item.significance,
					reason: item.reason,
					article_title: item.article_title
				}
			})
		}
	}

	connectSocket() {
		if (this.connectPromise) return this.connectPromise

		this.peer = new UnixPeer({
			path: this.socketPath,
			methods: {
				event: async function(envelope) {
					this.emit("event", envelope)
					if (envelope.type) {
						this.emit(envelope.type, envelope.payload, envelope)
					}
				}.bind(this)
			}
		})

		this.peer.on("connect", function(conn) {
			this.conn = conn
			this.emit("connect", conn)
		}.bind(this))

		this.peer.on("disconnect", function() {
			this.conn = null
			this.connectPromise = null
			this.emit("disconnect")
		}.bind(this))

		this.peer.on("socket_error", function(err) {
			this.emit("socket_error", err)
		}.bind(this))

		this.connectPromise = new Promise(function(resolve) {
			if (this.conn) return resolve(this.conn)
			this.peer.once("connect", function(conn) {
				resolve(conn)
			})
		}.bind(this))

		this.conn = this.peer.connect()
		return this.connectPromise
	}

	async _ensureConnected(timeoutMs = 2000) {
		if (this.conn) return this.conn
		if (!existsSync(this.socketPath)) {
			throw new Error(`Sentinel daemon socket not found at ${this.socketPath}. Is the daemon running?`)
		}
		if (!this.peer) this.connectSocket()
		if (!this.connectPromise) {
			this.connectPromise = new Promise(function(resolve, reject) {
				if (this.conn) return resolve(this.conn)
				const timer = setTimeout(function() {
					reject(new Error(`Timed out connecting to Sentinel socket at ${this.socketPath}`))
				}.bind(this), timeoutMs)
				this.peer.once("connect", function(conn) {
					clearTimeout(timer)
					resolve(conn)
				})
			}.bind(this))
		}
		return this.connectPromise
	}

	async _callRpc(method, ...args) {
		const conn = await this._ensureConnected()
		if (!conn || !conn.rpc) {
			throw new Error("RPC connection is not active")
		}
		return conn.rpc.call(method, ...args)
	}

	async watchTopics(topics = []) {
		return this._callRpc("watchTopics", topics)
	}

	async unwatchTopics(topics = []) {
		return this._callRpc("unwatchTopics", topics)
	}

	async getWatchedTopics() {
		return this._callRpc("getWatchedTopics")
	}

	async registerTopic(topicData) {
		return this._callRpc("registerTopic", topicData)
	}

	async deleteTopic(topicRef) {
		return this._callRpc("deleteTopic", topicRef)
	}

	async resetTopic(topicRef) {
		return this._callRpc("resetTopic", topicRef)
	}

	async listTopics(filter = {}) {
		return this._callRpc("listTopics", filter)
	}

	// Legacy aliases
	async watchSymbols(symbols = []) {
		return this.watchTopics(symbols)
	}

	async unwatchSymbols(symbols = []) {
		return this.unwatchTopics(symbols)
	}

	async getWatchedSymbols() {
		return this.getWatchedTopics()
	}

	close() {
		if (this.peer) {
			this.peer.close()
			this.peer = null
			this.conn = null
			this.connectPromise = null
		}
		if (this.db) {
			this.db.close()
			this.db = null
		}
	}
}
