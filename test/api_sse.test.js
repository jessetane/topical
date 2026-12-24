import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { Engine } from "../index.js"
import { startTestServer } from "./helpers.js"

test("HTTP Logs, Shifts filtering, and standalone backfill 503", async function (t) {
	const { db: testDb, baseUrl } = await startTestServer(t, {
		appName: "Test App"
	})
	testDb.topics.upsert({ id: "SPY", name: "S&P 500 ETF", extends: "equity", meta: { tickers: ["SPY"] } })
	testDb.users.create({ email: "superadmin@example.com", capabilities: ["admin"] })
const adminUser = testDb.users.getByEmail("superadmin@example.com")
const adminToken = testDb.sessions.create(adminUser.id, { type: "bearer" }).token
	testDb.logs.insert({
		event: "analyzed",
		article_id: "art_test_log_1",
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.35,
		new_score: 0.45,
		score_delta: 0.10,
		reason: "Positive macro indicator",
		created_at: Date.now()
	})
	testDb.logs.insert({
		event: "error",
		article_id: "art_test_err_1",
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.35,
		new_score: 0.35,
		score_delta: 0.0,
		reason: "LLM rate limit exceeded",
		created_at: Date.now()
	})
	// 2. Query logs via GET /api/logs
	const logsRes = await fetch(`${baseUrl}/api/logs?topics=SPY`, {
		headers: { "authorization": `Bearer ${adminToken}` }
	})
	assert.equal(logsRes.status, 200)
	const logsData = await logsRes.json()
	assert.ok(Array.isArray(logsData))
	assert.ok(logsData.some(function(l) { return l.article_id === "art_test_log_1" }))
	const shiftTs = Date.now()
	testDb.logs.insert({
		event: "analyzed",
		article_id: null,
		topic_id: "SPY",
		owner_id: "",
		old_score: 0.45,
		new_score: 0.70,
		score_delta: 0.25,
		reason: "Second SPY shift",
		created_at: shiftTs + 10
	})
	const shiftsFilteredRes = await fetch(`${baseUrl}/api/shifts?topics=SPY&min_delta=0.20&since=${shiftTs}&until=${shiftTs + 20}&limit=1&offset=0`, {
		headers: { "authorization": `Bearer ${adminToken}` }
	})
	assert.equal(shiftsFilteredRes.status, 200)
	const shiftsFiltered = await shiftsFilteredRes.json()
	assert.equal(shiftsFiltered.length, 1)
	assert.equal(shiftsFiltered[0].score_delta, 0.25)
	const topicShiftsPagedRes = await fetch(`${baseUrl}/api/shifts?topics=SPY&limit=1&offset=1`, {
		headers: { "authorization": `Bearer ${adminToken}` }
	})
	assert.equal(topicShiftsPagedRes.status, 200)
	const topicShiftsPaged = await topicShiftsPagedRes.json()
	assert.equal(topicShiftsPaged.length, 1)
	assert.equal(topicShiftsPaged[0].score_delta, 0.10)
	// 3. Query errors via GET /api/logs?event=error
	const errorsRes = await fetch(`${baseUrl}/api/logs?topics=SPY&event=error`, {
		headers: { "authorization": `Bearer ${adminToken}` }
	})
	assert.equal(errorsRes.status, 200)
	const errorsData = await errorsRes.json()
	assert.ok(Array.isArray(errorsData))
	assert.ok(errorsData.some(function(e) { return e.article_id === "art_test_err_1" }))
	// 4. Backfill topic endpoint check (returns 503 when engine is not mounted in standalone test)
	const backfillRes = await fetch(`${baseUrl}/api/topics/SPY/backfill`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"authorization": `Bearer ${adminToken}`
		},
		body: JSON.stringify({ duration: "24h" })
	})
	assert.equal(backfillRes.status, 503)
	const backfillData = await backfillRes.json()
	assert.match(backfillData.error, /unavailable in standalone mode/)
})

test("Live SSE Stream (GET /api/sse) and Gapless Shift Cursors (GET /api/shifts?after_id=...)", async function (t) {
	const db = createDb(":memory:")
	const mockProvider = {
		async evaluateArticleMultiTopic (article, topicsList) {
			const out = new Map()
			for (const entry of topicsList) {
				const qId = entry.qualifiedTopic || entry.topicRef
				out.set(qId, {
					match: true,
					score_delta: 0.70,
					confidence: 0.9,
					reason: `Catalyst for ${qId}: ${article.title}`,
					summary: `Catalyst for ${qId}: ${article.title}`,
					entities: []
				})
			}
			return out
		}
	}
	db.topics.upsert({
		id: "SEMI_COMP",
		owner_id: "",
		name: "Semiconductor Composite",
		is_public: 1,
		dependencies: { NVDA: 0.6, AMD: 0.4 },
		synthesize: "Synthesize semiconductor composite."
	})
	const engine = new Engine({ db, topics: ["NVDA", "SEMI_COMP"], synthesizer: null })
	engine.scorer.provider = mockProvider
	const { baseUrl } = await startTestServer(t, {
		db,
		engine,
		appName: "Stream Test"
	})
	t.after(function () {
		engine.stop()
	})
	const trader = db.users.create({ email: "quant@example.com", capabilities: ["paid"] })
	const other = db.users.create({ email: "private@example.com", capabilities: ["paid"] })
	db.topics.upsert({ id: "SECRET_ALPHA", owner_id: other.id, name: "Secret Alpha", score: "+1 good -1 bad", is_public: 0 })
	const daemonSess = db.sessions.create(trader.id, { type: "bearer", name: "market-muxer", client_id: "api", ttlDays: null })
	const daemonToken = daemonSess.token
	function parseSseChunks (rawText) {
		const frames = []
		const blocks = rawText.split("\n\n")
		for (const block of blocks) {
			const trimmed = block.trim()
			if (!trimmed || trimmed.startsWith(":")) continue
			let id = null
			let event = "message"
			let dataStr = ""
			for (const line of trimmed.split("\n")) {
				if (line.startsWith("id:")) id = Number(line.slice(3).trim())
				else if (line.startsWith("event:")) event = line.slice(6).trim()
				else if (line.startsWith("data:")) dataStr += line.slice(5).trim()
			}
			frames.push({ id, event, data: dataStr ? JSON.parse(dataStr) : null })
		}
		return frames
	}
	await t.test("enforces 401 when unauthenticated and 403 on unauthorized private topics", async function () {
		const unauth = await fetch(`${baseUrl}/api/sse?topics=SPX,NVDA`)
		assert.equal(unauth.status, 401)
		const forbidden = await fetch(`${baseUrl}/api/sse?topics=SPX,${other.id}/SECRET_ALPHA`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(forbidden.status, 403)
	})
	let firstShiftId = 0
	let secondShiftId = 0
	await t.test("supports multi-topic GET /api/shifts?topics=...&after_id=... in chronological ASC order", async function () {
		const now = Date.now()
		db.articles.insert({ id: "art_sse_1", title: "NVDA beats datacenter guidance", content: "Full Q3 release details.", url: "https://nvidianews.nvidia.com/q3", source: "rss:https://nvidianews.nvidia.com/releases.xml", published_at: now - 5000 })
		db.articles.insert({ id: "art_sse_2", title: "Fed signals rate hold", source: "rss:https://www.federalreserve.gov/feeds/press_monetary.xml", published_at: now - 3000 })
		firstShiftId = Number(db.logs.insert({
			event: "analyzed",
			article_id: "art_sse_1",
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.0,
			new_score: 0.22,
			score_delta: 0.22,
			confidence: 0.88,
			reason: "NVDA datacenter beat",
			entities: [{ name: "Rubin" }],
			metadata_json: {
				burst_factor: 0.85
			},
			created_at: now - 5000
		}))
		secondShiftId = Number(db.logs.insert({
			event: "analyzed",
			article_id: null,
			topic_id: "SEMI_COMP",
			owner_id: "",
			old_score: 0.0,
			new_score: 0.132,
			score_delta: 0.132,
			confidence: 0.85,
			reason: null,
			metadata_json: {
				gross_score: 0.132,
				conflict: 0.0,
				dispersion: 0.10,
				attribution_shift: 0.132,
				trigger_article_ids: ["art_sse_1"],
				factor_attribution: {
					NVDA: { norm_weight: 0.6, score: 0.22, contribution: 0.132, evaluated: true, thesis: "Long prose should be stripped in compact SSE" }
				}
			},
			created_at: now - 4900
		}))
		db.topicState.upsert({
			topic_id: "NVDA",
			owner_id: "",
			score: 0.22,
			confidence: 0.88,
			score_at_last_shift: 0.22,
			thesis: "Large prose thesis that compact mode omits",
			top_drivers: ["Driver 1"],
			last_article_id: "art_sse_1",
			updated_at: now - 5000
		})
		db.topicState.upsert({
			topic_id: "SEMI_COMP",
			owner_id: "",
			score: 0.132,
			confidence: 0.85,
			gross_score: 0.132,
			conflict: 0.0,
			dispersion: 0.10,
			score_at_last_shift: 0.132,
			thesis: "Composite prose thesis",
			factor_attribution: { NVDA: { norm_weight: 0.6, score: 0.22, contribution: 0.132, evaluated: true } },
			updated_at: now - 4900
		})
		const catchupRes = await fetch(`${baseUrl}/api/shifts?topics=NVDA,SEMI_COMP&after_id=0`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(catchupRes.status, 200)
		const catchup = await catchupRes.json()
		assert.equal(catchup.length, 2)
		assert.equal(catchup[0].id, firstShiftId)
		assert.equal(catchup[0].topic, "NVDA")
		assert.equal(catchup[0].type, "article")
		assert.equal(catchup[0].score, 0.22)
		assert.equal(catchup[0].old_score, 0.0)
		assert.equal(catchup[0].article_id, "art_sse_1")
		assert.equal(catchup[0].article, undefined, "Default /api/shifts skips LEFT JOIN articles unless include=article")
		assert.equal(catchup[0].burst_factor, 0.85)
		assert.equal(catchup[0].reason, "NVDA datacenter beat", "Default /api/shifts returns all base shift fields")
		assert.deepEqual(catchup[0].entities, [{ name: "Rubin" }])
		assert.equal(catchup[1].id, secondShiftId)
		assert.equal(catchup[1].topic, "SEMI_COMP")
		assert.equal(catchup[1].type, "rollup")
		assert.equal(catchup[1].gross_score, 0.132)
		assert.equal(catchup[1].conflict, 0.0)
		assert.equal(catchup[1].dispersion, 0.10)
		assert.equal(catchup[1].attribution_shift, 0.132)
		assert.deepEqual(catchup[1].trigger_article_ids, ["art_sse_1"])
		assert.equal(catchup[1].factor_attribution.NVDA.contribution, 0.132)
		assert.equal(catchup[1].factor_attribution.NVDA.thesis, undefined, "factor_attribution on shifts strips constituent factor thesis")
		const joinedArtRes = await fetch(`${baseUrl}/api/shifts?topics=NVDA,SEMI_COMP&after_id=0&include=article`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(joinedArtRes.status, 200)
		const joinedArtShifts = await joinedArtRes.json()
		assert.equal(joinedArtShifts.length, 2)
		assert.ok(joinedArtShifts[0].article, "include=article must join and attach full canonical article resource")
		assert.equal(joinedArtShifts[0].article.id, "art_sse_1")
		assert.equal(joinedArtShifts[0].article.title, "NVDA beats datacenter guidance")
		assert.equal(joinedArtShifts[0].article.content, "Full Q3 release details.")
		assert.equal(joinedArtShifts[0].article.url, "https://nvidianews.nvidia.com/q3")
		assert.equal(joinedArtShifts[0].article.raw, undefined, "Joined article must never leak internal raw blob")
		assert.equal(joinedArtShifts[1].article, undefined, "Rollup shift has no single article join")
		const sparseRes = await fetch(`${baseUrl}/api/shifts?topics=NVDA,SEMI_COMP&after_id=0&include=article&fields=id,topic,score_delta,article.title,article.url`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(sparseRes.status, 200)
		const sparseShifts = await sparseRes.json()
		assert.deepEqual(Object.keys(sparseShifts[0]).sort(), ["article", "id", "score_delta", "topic"])
		assert.deepEqual(Object.keys(sparseShifts[0].article).sort(), ["title", "url"])
		assert.equal(sparseShifts[0].reason, undefined, "fields= projection omits unselected base fields")
		assert.equal(sparseShifts[0].article.content, undefined, "fields=article.title,article.url omits unselected article.content")
		const topicSparseRes = await fetch(`${baseUrl}/api/topics/SEMI_COMP?include=state&fields=id,state.score,state.gross_score`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(topicSparseRes.status, 200)
		const topicSparse = await topicSparseRes.json()
		assert.deepEqual(topicSparse, { id: "SEMI_COMP", state: { score: 0.132, gross_score: 0.132 } }, "Generic fields= dot-path projection works across GET /api/topics/:topic?include=state")
		const singleTopicShiftsRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(singleTopicShiftsRes.status, 200)
		const topicShifts = await singleTopicShiftsRes.json()
		assert.equal(topicShifts.length, 1)
		assert.equal(topicShifts[0].topic, "SEMI_COMP")
		assert.equal(topicShifts[0].type, "rollup")
		assert.equal(topicShifts[0].gross_score, 0.132)
		assert.equal(topicShifts[0].factor_attribution.NVDA.thesis, undefined)
		const cursorRes = await fetch(`${baseUrl}/api/shifts?topics=NVDA,SEMI_COMP&after_id=${firstShiftId}`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		const cursorShifts = await cursorRes.json()
		assert.equal(cursorShifts.length, 1)
		assert.equal(cursorShifts[0].id, secondShiftId)
	})
	await t.test("streams Last-Event-ID replay, live Engine shifts, include=article + fields= projection, and empty keepalive comments", async function () {
		const ac = new AbortController()
		const res = await fetch(`${baseUrl}/api/sse?topics=SEMI_COMP,NVDA`, {
			headers: {
				"authorization": `Bearer ${daemonToken}`,
				"Last-Event-ID": String(firstShiftId)
			},
			signal: ac.signal
		})
		assert.equal(res.status, 200)
		assert.match(res.headers.get("content-type") || "", /text\/event-stream/)
		const reader = res.body.getReader()
		const decoder = new TextDecoder()
		let buffer = ""
		async function waitForFrames (predicate, timeoutMs = 4000) {
			const deadline = Date.now() + timeoutMs
			while (Date.now() < deadline) {
				const parsed = parseSseChunks(buffer)
				if (predicate(parsed)) return parsed
				const remaining = Math.max(20, deadline - Date.now())
				let timer
				const raceRes = await Promise.race([
					reader.read(),
					new Promise(function (resolve) {
						timer = setTimeout(function () { resolve({ timeout: true }) }, remaining)
					})
				])
				clearTimeout(timer)
				if (raceRes.timeout || raceRes.done) break
				buffer += decoder.decode(raceRes.value, { stream: true })
			}
			return parseSseChunks(buffer)
		}
		let frames = await waitForFrames(function (list) {
			return list.some(function (f) { return f.event === "shift" && f.id === secondShiftId })
		})
		assert.ok(buffer.includes(": keepalive\n\n"), "SSE stream must emit empty ': keepalive' comment")
		assert.equal(frames.length, 1, "Only missed shift frames are emitted on connect (no snapshot/state events)")
		const replayedRollup = frames[0]
		assert.equal(replayedRollup.event, "shift")
		assert.equal(replayedRollup.id, secondShiftId)
		assert.equal(replayedRollup.data.topic, "SEMI_COMP")
		assert.equal(replayedRollup.data.gross_score, 0.132)
		assert.equal(replayedRollup.data.factor_attribution.NVDA.thesis, undefined, "Rollup shift strips constituent prose")
		const acProj = new AbortController()
		const resProj = await fetch(`${baseUrl}/api/sse?topics=NVDA&include=article&fields=id,topic,score,score_delta,article.title`, {
			headers: { "authorization": `Bearer ${daemonToken}` },
			signal: acProj.signal
		})
		assert.equal(resProj.status, 200)
		const readerProj = resProj.body.getReader()
		let projBuffer = ""
		async function waitForProjFrames (predicate, timeoutMs = 4000) {
			const deadline = Date.now() + timeoutMs
			while (Date.now() < deadline) {
				const parsed = parseSseChunks(projBuffer)
				if (predicate(parsed)) return parsed
				const remaining = Math.max(20, deadline - Date.now())
				let timer
				const raceRes = await Promise.race([
					readerProj.read(),
					new Promise(function (resolve) {
						timer = setTimeout(function () { resolve({ timeout: true }) }, remaining)
					})
				])
				clearTimeout(timer)
				if (raceRes.timeout || raceRes.done) break
				projBuffer += decoder.decode(raceRes.value, { stream: true })
			}
			return parseSseChunks(projBuffer)
		}
		await waitForProjFrames(function () { return projBuffer.includes(": keepalive\n\n") })
		const liveArt = {
			id: "art_sse_live_3",
			title: "NVDA announces next-gen Rubin Ultra rack shipments",
			content: "Official release confirming volume rack shipments.",
			url: "https://nvidianews.nvidia.com/rubin-ultra",
			source: "Yahoo Finance RSS",
			source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
			source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US",
			sources: ["https://feeds.finance.yahoo.com/rss/2.0/headline?s=NVDA&region=US&lang=en-US"],
			published_at: Date.now()
		}
		db.articles.insert(liveArt)
		engine.subscriptionIndex.rebuild(await engine.getActiveLeafTopics(), db)
		await engine.routeArticles([db.articles.get("art_sse_live_3")])
		frames = await waitForFrames(function (list) {
			return list.filter(function (f) { return f.event === "shift" && f.id > secondShiftId }).length >= 2
		})
		assert.ok(frames.every(function (f) { return f.event === "shift" }), "SSE must only emit event: shift data frames")
		const liveNvda = frames.find(function (f) { return f.event === "shift" && f.id > secondShiftId && f.data.topic === "NVDA" })
		const liveComp = frames.find(function (f) { return f.event === "shift" && f.id > secondShiftId && f.data.topic === "SEMI_COMP" })
		assert.ok(liveNvda && liveNvda.id > secondShiftId, "Live leaf shift must stream immediately with monotonic log ID")
		assert.equal(liveNvda.data.article_id, "art_sse_live_3")
		assert.equal(liveNvda.data.article, undefined, "Live shift omits joined article unless include=article")
		assert.ok(typeof liveNvda.data.reason === "string" && liveNvda.data.reason.length > 0, "Default live shift includes base reason unless filtered via fields=")
		assert.ok(typeof liveNvda.data.burst_factor === "number" && liveNvda.data.burst_factor < 1.0, "Live SSE shift must preserve burst_factor to match REST /api/shifts")
		assert.ok(liveComp && liveComp.id > liveNvda.id, "Live composite Rollup shift must stream immediately after leaf shift")
		assert.ok(typeof liveComp.data.gross_score === "number")
		const projFrames = await waitForProjFrames(function (list) { return list.length >= 1 })
		assert.equal(projFrames.length, 1)
		assert.deepEqual(Object.keys(projFrames[0].data).sort(), ["article", "id", "score", "score_delta", "topic"])
		assert.deepEqual(projFrames[0].data.article, { title: "NVDA announces next-gen Rubin Ultra rack shipments" })
		acProj.abort()
		ac.abort()
		try {
			await readerProj.cancel()
		} catch {}
		try {
			await reader.cancel()
		} catch {}
	})
	await t.test("documents limit bounds/include in OpenAPI and enforces 5000 compact vs 500 prose limit caps", async function () {
		const specRes = await fetch(`${baseUrl}/api/openapi.json`)
		assert.equal(specRes.status, 200)
		const spec = await specRes.json()
		const params = spec.paths["/api/shifts"].get.parameters
		const globalShiftParamNames = params.map(function (p) { return p.name })
		assert.ok(globalShiftParamNames.includes("topics"), "GET /api/shifts must expose topics param")
		const limitParam = params.find(function (p) { return p.name === "limit" })
		const includeParam = params.find(function (p) { return p.name === "include" })
		assert.ok(limitParam, "/api/shifts must document limit")
		assert.equal(limitParam.schema.type, "integer")
		assert.equal(limitParam.schema.default, 20)
		assert.equal(limitParam.schema.minimum, 1)
		assert.equal(limitParam.schema.maximum, 5000)
		assert.ok(includeParam, "/api/shifts must document include")
		assert.equal(includeParam.schema.type, "string")
		const bulkNow = Date.now()
		const bulkLogs = []
		for (let i = 0; i < 650; i++) {
			bulkLogs.push({
				event: "analyzed",
				article_id: null,
				topic_id: "SEMI_COMP",
				owner_id: "",
				old_score: 0.0,
				new_score: 0.05,
				score_delta: 0.05,
				confidence: 0.8,
				reason: null,
				metadata_json: {
					gross_score: 0.05,
					conflict: 0.0,
					dispersion: 0.01
				},
				created_at: bulkNow + i
			})
		}
		db.logs.insertBatch(bulkLogs)
		const defaultLimitRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&after_id=0`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(defaultLimitRes.status, 200)
		assert.equal((await defaultLimitRes.json()).length, 20, "Default limit must remain 20")
		const compactBulkRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&after_id=0&limit=5000&fields=id,topic,type,score,score_delta,created_at`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(compactBulkRes.status, 200)
		const compactBulk = await compactBulkRes.json()
		assert.ok(compactBulk.length >= 652, "No-join default must return >500 shifts (up to 5000)")
		assert.equal(compactBulk[0].type, "rollup")
		assert.equal(typeof compactBulk[0].score, "number")
		assert.equal(compactBulk[0].reason, undefined, "fields= projection omits unselected reason")
		assert.equal(compactBulk[0].factor_attribution, undefined, "fields= projection omits unselected factor_attribution")
		const joinCappedRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&after_id=0&include=article&limit=5000`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(joinCappedRes.status, 200)
		const joinCapped = await joinCappedRes.json()
		assert.equal(joinCapped.length, 500, "include=article join must fall back to max limit 500 when article.content is included")
		assert.equal(joinCapped[0].type, "rollup")
		assert.equal(joinCapped[0].reason, undefined, "Rollup shifts omit synthetic reason strings")
		const sparseJoinBulkRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP,NVDA&after_id=0&include=article&fields=id,topic,type,score_delta,created_at,article.published_at&limit=5000`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(sparseJoinBulkRes.status, 200)
		const sparseJoinBulk = await sparseJoinBulkRes.json()
		assert.ok(sparseJoinBulk.length >= 654, "include=article with sparse fields omitting article.content must allow up to 5000 shifts")
		const sparseLeaf = sparseJoinBulk.find(function (s) { return s.topic === "NVDA" && s.type === "article" })
		assert.ok(sparseLeaf && typeof sparseLeaf.article?.published_at === "number", "Sparse article.published_at projection must populate published_at without content")
		assert.equal(sparseLeaf.article.content, undefined)
		const durSinceRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&since=1h&limit=5`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(durSinceRes.status, 200)
		assert.equal((await durSinceRes.json()).length, 5, "GET /api/shifts must support relative duration since=1h")
		const isoSinceRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&since=${encodeURIComponent(new Date(bulkNow - 60000).toISOString())}&limit=5`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(isoSinceRes.status, 200)
		assert.equal((await isoSinceRes.json()).length, 5, "GET /api/shifts must support ISO-8601 since timestamps")
		const limitZeroRes = await fetch(`${baseUrl}/api/shifts?topics=SEMI_COMP&after_id=0&limit=0`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(limitZeroRes.status, 200)
		assert.equal((await limitZeroRes.json()).length, 1, "limit=0 must clamp to 1 instead of silently falling back to 20")
		for (const badQuery of ["limit=abc", "limit=1.5", "offset=-1", "offset=abc", "min_delta=abc", "since=abc", "until=abc", "after_id=-1", "after_id=abc", "include=bogus", "fields=,,,", "fields=bad-field!", "unknown_param=1", "all=bogus", "topics=,,,"]) {
			const badRes = await fetch(`${baseUrl}/api/shifts?${badQuery}`, {
				headers: { "authorization": `Bearer ${daemonToken}` }
			})
			assert.equal(badRes.status, 400, `Malformed /api/shifts query '${badQuery}' must fail loud with 400`)
		}
		for (const badSseQuery of ["min_delta=abc", "include=bogus", "include=state", "fields=,,,", "fields=bad$field", "after_id=abc", "unknown_param=1", "topics=,,,"]) {
			const badEvRes = await fetch(`${baseUrl}/api/sse?${badSseQuery}`, {
				headers: { "authorization": `Bearer ${daemonToken}` }
			})
			assert.equal(badEvRes.status, 400, `Malformed /api/sse query '${badSseQuery}' must fail loud with 400`)
		}
		const nonAdminOwnerProbe = await fetch(`${baseUrl}/api/shifts?owner_id=nonexistent_user_probe`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(nonAdminOwnerProbe.status, 403, "Non-admin owner_id probe must fail with 403 before user lookup")
		const literalStarShifts = await fetch(`${baseUrl}/api/shifts?topics=*`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(literalStarShifts.status, 404, "topics=* on /api/shifts is treated as a literal topic reference, returning 404")
		const literalStarSse = await fetch(`${baseUrl}/api/sse?topics=*`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(literalStarSse.status, 404, "topics=* on /api/sse is treated as a literal topic reference, returning 404")
		db.logs.insert({
			event: "analyzed",
			article_id: "art_sse_2",
			topic_id: "SECRET_ALPHA",
			owner_id: other.id,
			old_score: 0.0,
			new_score: 0.4,
			score_delta: 0.4,
			confidence: 0.9,
			reason: "Private alpha shift",
			created_at: bulkNow + 900
		})
		const omittedTopicsRes = await fetch(`${baseUrl}/api/shifts?after_id=0&limit=5000`, {
			headers: { "authorization": `Bearer ${daemonToken}` }
		})
		assert.equal(omittedTopicsRes.status, 200)
		const omittedTopicsShifts = await omittedTopicsRes.json()
		assert.ok(omittedTopicsShifts.some(function (s) { return s.topic === "NVDA" }))
		assert.ok(!omittedTopicsShifts.some(function (s) { return s.topic === `${other.id}/SECRET_ALPHA` }), "Omitting topics returns accessible shifts without leaking private topics")
		const { formatShift } = await import("../api/shifts.js")
		const zeroDeltaLeaf = formatShift({
			id: 9992,
			event: "analyzed",
			article_id: "art_sse_1",
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.2,
			new_score: 0.2,
			score_delta: 0,
			confidence: 0.7,
			reason: "Matched with neutral 0.0000 score_delta",
			created_at: bulkNow + 960
		}, { includeArticle: true })
		assert.equal(zeroDeltaLeaf, null, "Zero-delta leaf matches must return null from formatShift even when includeArticle=true")
		const lateLeafShift = formatShift({
			id: 9993,
			event: "analyzed",
			article_id: "art_sse_1",
			topic_id: "NVDA",
			owner_id: "",
			old_score: 0.4,
			new_score: 0.45,
			score_delta: 0.05,
			confidence: 0.8,
			metadata_json: { age_factor: 0.5, burst_factor: 0.8 },
			created_at: bulkNow + 970
		})
		assert.equal(lateLeafShift.age_factor, 0.5, "formatShift must surface out-of-order age_factor")
		assert.equal(lateLeafShift.burst_factor, 0.8)
	})
})

