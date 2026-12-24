import { createServer } from "../server.js"
import { createDb } from "../db/index.js"

export async function startTestServer (t, options = {}) {
	const ownsDb = !options.db
	const db = options.db || createDb(":memory:")
	const server = createServer({
		host: "127.0.0.1",
		port: 0,
		...options,
		db
	})
	const listenInfo = await server.listen(0, "127.0.0.1")
	const baseUrl = `http://127.0.0.1:${listenInfo.port}`
	t.after(async function () {
		await server.close()
		if (ownsDb) db.close()
	})
	return { db, server, baseUrl, port: listenInfo.port }
}
