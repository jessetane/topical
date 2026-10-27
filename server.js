import http from "node:http"
import { createHttpHandler } from "./http.js"
import { createWsServer } from "./ws.js"
import { createNotifier } from "./notify.js"
import * as dbModule from "./db/index.js"

export function createServer (options = {}) {
	const db = options.db || dbModule
	const appName = options.appName || process.env.APP_NAME || ""
	const appUrl = options.appUrl || process.env.APP_URL || "http://localhost:8080"
	const host = options.host || process.env.HOST || "::"
	const port = options.port || parseInt(process.env.PORT || "8080", 10)

	const httpServer = http.createServer()
	const notifier = createNotifier(Object.assign({ db, appName, appUrl }, options.notifier))
	const httpHandler = createHttpHandler({ db, appName, appUrl, engine: options.engine, notifier, adminKey: options.adminKey, authProviders: options.authProviders })
	const wsServer = createWsServer({ db, appName, adminKey: options.adminKey })

	httpServer.on("request", httpHandler)

	httpServer.on("upgrade", function(req, socket, head) {
		const handled = wsServer.handleUpgrade(req, socket, head)
		if (!handled) {
			socket.destroy()
		}
	})

	if (options.engine) {
		wsServer.attachToEngine(options.engine)
		notifier.attachToEngine(options.engine)
	}

	function listen (overridePort = null, overrideHost = null) {
		const p = overridePort || port
		const h = overrideHost || host
		return new Promise(function(resolve, reject) {
			httpServer.once("error", reject)
			httpServer.listen(p, h, function() {
				httpServer.removeListener("error", reject)
				const addr = httpServer.address()
				const actualPort = typeof addr === "object" ? addr.port : p
				const displayHost = h.includes(":") ? `[${h}]` : h
				console.log(`[Server] HTTP & WebSocket server listening on http://${displayHost}:${actualPort}`)
				resolve({ port: actualPort, host: h })
			})
		})
	}

	async function close () {
		if (notifier && typeof notifier.clear === "function") {
			notifier.clear()
		}
		if (wsServer && typeof wsServer.close === "function") {
			await wsServer.close()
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
		wsServer,
		notifier,
		listen,
		close
	}
}

export default createServer
