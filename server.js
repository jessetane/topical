import http from "node:http"
import { createHttpHandler } from "./http.js"
import { createNotifier } from "./notify.js"
import { createDb } from "./db/index.js"

export function createServer (options = {}) {
	const db = options.db || (options.engine && options.engine.db) || createDb(options.dbPath)
	const appName = options.appName || process.env.APP_NAME || ""
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const host = options.host || process.env.HOST || "::"
	const port = options.port !== undefined && options.port !== null ? options.port : parseInt(process.env.PORT || "8080", 10)
	const httpServer = http.createServer()
	httpServer.keepAliveTimeout = options.keepAliveTimeout || 65000
	httpServer.headersTimeout = options.headersTimeout || Math.max(66000, httpServer.keepAliveTimeout + 1000)
	const notifier = createNotifier(Object.assign({ db, appName, appUrl }, options.notifier))
	const httpHandler = createHttpHandler({ db, appName, appUrl, engine: options.engine, notifier, adminKey: options.adminKey, authProviders: options.authProviders })
	httpServer.on("request", httpHandler)
	if (options.engine) {
		notifier.attachToEngine(options.engine)
	}
	function listen (overridePort = null, overrideHost = null) {
		const p = overridePort !== null && overridePort !== undefined ? overridePort : port
		const h = overrideHost || host
		return new Promise(function(resolve, reject) {
			httpServer.once("error", reject)
			httpServer.listen(p, h, function() {
				httpServer.removeListener("error", reject)
				const addr = httpServer.address()
				const actualPort = typeof addr === "object" ? addr.port : p
				const displayHost = h.includes(":") ? `[${h}]` : h
				console.log(`[Server] HTTP server listening on http://${displayHost}:${actualPort}`)
				resolve({ port: actualPort, host: h })
			})
		})
	}
	async function close () {
		if (notifier && typeof notifier.clear === "function") {
			notifier.clear()
		}
		if (typeof httpServer.closeAllConnections === "function") {
			httpServer.closeAllConnections()
		}
		return new Promise(function(resolve) {
			httpServer.close(function() {
				resolve()
			})
		})
	}
	return {
		httpServer,
		notifier,
		listen,
		close
	}
}

export default createServer
