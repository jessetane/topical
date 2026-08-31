import { createServer, createConnection } from "node:net"
import { dirname } from "node:path"
import { mkdirSync, unlinkSync, existsSync } from "node:fs"
import { EventEmitter } from "node:events"
import RpcEngine from "rpc-engine"
import TerminalStream from "terminal-stream"
import { pack, unpack } from "msgpackr"

class SocketWireStream extends TerminalStream {
	constructor(socket) {
		super()
		this.socket = socket
	}
	_send(data) {
		if (this.socket && !this.socket.destroyed) {
			this.socket.write(data)
		}
	}
}

export class UnixPeer extends EventEmitter {
	constructor(options = {}) {
		super()
		this.path = options.path
		this.methods = options.methods || {}
		this.server = null
		this.socket = null
		this.connections = new Set()
		this.reconnectTimer = null
		this.reconnectDelayMs = 1000
		this.maxReconnectDelayMs = 30000
	}

	// Server Mode: Listen on Unix Domain Socket
	listen() {
		if (!this.path) throw new Error("Unix path is required to listen")

		mkdirSync(dirname(this.path), { recursive: true })
		if (existsSync(this.path)) {
			try { unlinkSync(this.path) } catch (err) {}
		}

		this.server = createServer(function(socket) {
			const conn = this._bindSocket(socket, true)
			this.connections.add(conn)

			this.emit("connection", conn)

			socket.on("close", function() {
				this.connections.delete(conn)
			}.bind(this))

			socket.on("error", function() {
				this.connections.delete(conn)
			}.bind(this))
		}.bind(this))

		this.server.listen(this.path, function() {
			this.emit("listening", this.path)
		}.bind(this))

		return this
	}

	// Client Mode: Connect to Unix Domain Socket
	connect() {
		if (!this.path) throw new Error("Unix path is required to connect")
		if (this.socket) return this.activeConn

		this.socket = createConnection(this.path)
		const conn = this._bindSocket(this.socket, false)
		this.activeConn = conn

		this.socket.on("connect", function() {
			this.reconnectDelayMs = 1000
			this.emit("connect", conn)
		}.bind(this))

		this.socket.on("error", function(err) {
			this.emit("socket_error", err)
			this._cleanupClientSocket()
			if (!this.isClosed) this._scheduleReconnect()
		}.bind(this))

		this.socket.on("close", function() {
			this.emit("disconnect")
			this._cleanupClientSocket()
			if (!this.isClosed) this._scheduleReconnect()
		}.bind(this))

		return conn
	}

	_bindSocket(socket, isServer = false) {
		const wireStream = new SocketWireStream(socket)
		const rpc = new RpcEngine({
			send: function(evt) {
				wireStream.send(pack(evt))
			}
		})

		rpc.methods = Object.assign({}, this.methods)

		socket.on("data", function(chunk) {
			wireStream.receive(chunk)
		})

		wireStream.addEventListener("message", function(e) {
			try {
				const msg = unpack(e.data)
				rpc.receive(msg)
			} catch (err) {
				this.emit("error", new Error(`RPC unpack error: ${err.message}`))
			}
		}.bind(this))

		return { socket, wireStream, rpc }
	}

	_scheduleReconnect() {
		if (this.isClosed || this.reconnectTimer) return
		const delay = this.reconnectDelayMs
		this.reconnectDelayMs = Math.min(this.maxReconnectDelayMs, this.reconnectDelayMs * 2)

		console.error(`[UnixPeer] Connection error/closed. Retrying connection to ${this.path} in ${(delay / 1000).toFixed(1)}s...`)
		this.reconnectTimer = setTimeout(function() {
			this.reconnectTimer = null
			this.connect()
		}.bind(this), delay)
	}

	_cleanupClientSocket() {
		this.activeConn = null
		if (this.socket) {
			this.socket.destroy()
			this.socket = null
		}
	}

	close() {
		this.isClosed = true
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
		this._cleanupClientSocket()
		for (const conn of this.connections) {
			conn.socket.destroy()
		}
		this.connections.clear()

		if (this.server) {
			this.server.close()
			this.server = null
		}
	}
}
