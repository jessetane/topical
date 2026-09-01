import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { createHttpHandler } from "../http.js"
import { RedditSource } from "../sources/reddit.js"
import { SecSource } from "../sources/sec.js"
import { StockTwitsSource } from "../sources/stocktwits.js"

test("APP_NAME environment variable and option configurability suite", async function (t) {
	const prevAppName = process.env.APP_NAME
	process.env.APP_NAME = "CustomApp"

	t.after(function () {
		if (prevAppName !== undefined) {
			process.env.APP_NAME = prevAppName
		} else {
			delete process.env.APP_NAME
		}
	})

	await t.test("HTTP handler health and template rendering use APP_NAME", async function () {
		const db = createDb(":memory:")
		const handler = createHttpHandler({ db, appName: "CustomApp" })

		async function makeReq(path) {
			return new Promise(function(resolve) {
				const req = {
					method: "GET",
					url: path,
					headers: { "accept": "text/html, application/json, text/markdown" },
					on: function(event, cb) {
						if (event === "end") cb()
					}
				}
				const headers = {}
				let resBody = ""
				const res = {
					statusCode: 200,
					setHeader: function(k, v) { headers[k] = v },
					end: function(data) {
						if (data) resBody += data
						resolve({
							status: res.statusCode,
							body: resBody,
							json: function() { return JSON.parse(resBody) }
						})
					}
				}
				handler(req, res)
			})
		}

		const healthRes = await makeReq("/api/health")
		assert.equal(healthRes.status, 200)
		const healthData = healthRes.json()
		assert.equal(healthData.status, "ok")
		assert.equal(healthData.service, "customapp")

		const skillRes = await makeReq("/skill")
		assert.equal(skillRes.status, 200)
		assert.ok(skillRes.body.includes("CustomApp API Reference") || skillRes.body.includes("CustomApp API Skill"))
		assert.ok(skillRes.body.includes("CUSTOMAPP_TOKEN"))

		const rootRes = await makeReq("/")
		assert.equal(rootRes.status, 200)
		assert.ok(rootRes.body.includes("<h1>CustomApp</h1>"))
		assert.ok(rootRes.body.includes("<title>CustomApp</title>"))

		db.close()
	})

	await t.test("Source default User-Agents derive dynamically from APP_NAME", function () {
		const reddit = new RedditSource()
		assert.ok(reddit.userAgent.includes("CustomAppBot/1.0"))

		const stocktwits = new StockTwitsSource()
		assert.ok(stocktwits.userAgent.includes("CustomAppBot/1.0"))
	})
})
