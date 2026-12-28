import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { normalizeTitle } from "../db/articles.js"
import { findDuplicateCandidates, rankPriorCandidates } from "../dedup.js"
import { Scorer } from "../scorer.js"
import { JevScorer } from "../scorers/jev.js"

test("Deduplication - Ingest fingerprint collapses wire prefix/suffix reprints and upgrades stubs in place", function () {
	assert.equal(
		normalizeTitle("14 rescued by helicopter after cargo ship sinks in China - South China Morning Post"),
		"14 rescued by helicopter after cargo ship sinks in China"
	)
	assert.equal(
		normalizeTitle("Analysis | Fed chair hints at pause - The Washington Post"),
		"Fed chair hints at pause"
	)
	assert.equal(
		normalizeTitle("[Wire] UPDATE: Amazon opens regional fulfillment center in Ohio - Reuters"),
		"Amazon opens regional fulfillment center in Ohio"
	)
	const db = createDb(":memory:")
	const now = Date.now()
	const r1 = db.articles.insert({
		id: "wire_1",
		url: "https://example.com/wire-1",
		title: "Amazon opens regional fulfillment center in Ohio",
		content: "Amazon opened a regional fulfillment warehouse in Ohio with marginal local hiring.",
		published_at: now - 5000
	})
	assert.equal(r1.inserted, true)
	const r2 = db.articles.insert({
		id: "wire_2",
		url: "https://example.com/wire-2",
		title: "Amazon opens regional fulfillment center in Ohio - Reuters",
		content: "Amazon opened a regional fulfillment warehouse in Ohio with marginal local hiring.",
		published_at: now - 4000
	})
	assert.equal(r2.inserted, false)
	assert.equal(r2.reason, "duplicate_fingerprint")
	assert.equal(r2.id, "wire_1")
	const r3 = db.articles.insert({
		id: "wire_3",
		url: "https://example.com/wire-3",
		title: "UPDATE: Amazon opens regional fulfillment center in Ohio",
		content: "Amazon opened a regional fulfillment warehouse in Ohio with marginal local hiring.",
		published_at: now - 3000
	})
	assert.equal(r3.inserted, false)
	assert.equal(r3.reason, "duplicate_fingerprint")
	const fullBody = "Amazon opened a regional fulfillment warehouse in Ohio with marginal local hiring, adding automated robotics sorting lanes and parcel dispatch docks across a 650,000-square-foot facility near Columbus."
	const rUpgrade = db.articles.insert({
		id: "wire_4",
		url: "https://example.com/wire-1",
		title: "Amazon opens regional fulfillment center in Ohio",
		content: fullBody,
		published_at: now - 2000
	})
	assert.equal(rUpgrade.inserted, false)
	assert.equal(rUpgrade.reason, "duplicate_url")
	assert.equal(db.articles.get("wire_1").content, fullBody)
	db.close()
})

test("Deduplication - Post-Stage-1 dedup skips non-matches, Pass-2 score, and Stage-2 extract while catching zero-overlap & clock-skewed rewrites", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "geopolitics", owner_id: "", name: "Geopolitics", match: "Match geopolitics", score: "Score geopolitics" })
	db.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA", match: "Match Nvidia", score: "Score Nvidia" })
	db.topics.upsert({ id: "UNRELATED_1", owner_id: "", name: "Unrelated 1", match: "Match u1", score: "Score u1" })
	db.topics.upsert({ id: "UNRELATED_2", owner_id: "", name: "Unrelated 2", match: "Match u2", score: "Score u2" })
	db.topics.upsert({ id: "UNRELATED_3", owner_id: "", name: "Unrelated 3", match: "Match u3", score: "Score u3" })
	db.topics.upsert({
		id: "NYC_RE_PROJECTS",
		owner_id: "",
		name: "NYC Real Estate",
		match: "Match NYC development projects",
		extract: { project_name: "string", architect: "string" }
	})
	let verifyCalls = 0
	let scorePassCalls = 0
	let extractCalls = 0
	let htmlFetchCalls = 0
	const jev = new JevScorer("test-key", "jev-latest", {
		articleFetch: async function () {
			htmlFetchCalls++
			return {
				ok: true,
				status: 200,
				headers: new Headers({ "content-type": "text/html" }),
				body: null,
				text: async function () {
					return `<html><body><article><p>${"Detailed architectural plans for 80 Pine Street by CetraRuddy. ".repeat(35)}</p></article></body></html>`
				}
			}
		},
		geminiScorer: {
			evaluateAnalysis: async function () {
				extractCalls++
				return {
					match: true,
					confidence: 0.95,
					summary: "80 Pine Street residential conversion",
					entities: { project_name: "Pearl & Pine", architect: "CetraRuddy" }
				}
			}
		},
		fetch: async function (_url, opts) {
			const body = JSON.parse(opts.body)
			const qKeys = Object.keys(body.questions)
			if (qKeys[0].startsWith("dup_")) {
				verifyCalls++
				const ans = {}
				for (const k of qKeys) ans[k] = { noul: 0.82 }
				return { ok: true, json: async function () { return { answers: ans } } }
			}
			if (qKeys.some(function (k) { return k.endsWith("_score") })) {
				scorePassCalls++
			}
			const answers = {}
			for (const k of qKeys) {
				const instr = body.questions[k].instructions
				if (k.endsWith("_match")) {
					if (instr.startsWith("UNRELATED")) answers[k] = { noul: 0.05 }
					else if (instr.startsWith("NVDA")) answers[k] = { noul: body.state.includes("Nvidia") ? 0.94 : 0.02 }
					else if (instr.startsWith("NYC_RE_PROJECTS")) answers[k] = { noul: body.state.includes("Pine") || body.state.includes("FiDi") ? 0.91 : 0.04 }
					else if (instr.startsWith("geopolitics")) answers[k] = { noul: body.state.includes("China") || body.state.includes("Beijing") ? 0.93 : 0.03 }
					else answers[k] = { noul: 0.05 }
				} else if (k.endsWith("_score")) {
					answers[k] = { score: 1.2, confidence: 0.85 }
				}
			}
			return { ok: true, json: async function () { return { answers } } }
		}
	})
	const scorer = new Scorer(jev)
	const allTopics = ["geopolitics", "NVDA", "UNRELATED_1", "UNRELATED_2", "UNRELATED_3", "NYC_RE_PROJECTS"]
	const now = Date.now()
	const china1 = {
		id: "cn_1",
		url: "https://example.com/cn1",
		title: "US warns companies of rising business risks in China",
		content: "The administration warned American companies of asset seizures and travel restrictions in China.",
		published_at: now - 60000
	}
	db.articles.insert(china1)
	const res1 = await scorer.evaluateArticleAcrossTopics(db, china1, allTopics)
	assert.equal(verifyCalls, 0, "First article on empty topic and rejected UNRELATED topics must make 0 verify calls")
	assert.equal(scorePassCalls, 1)
	const geoScoreAfterFirst = db.topicState.get("geopolitics", "").score
	assert.ok(geoScoreAfterFirst < 0)
	assert.equal(res1.find(function (r) { return r.topicId === "UNRELATED_1" }).match, false)
	const noiseNonMatch = {
		id: "noise_1",
		url: "https://example.com/noise1",
		title: "Local sports team wins championship game",
		content: "Fans celebrated downtown after overtime victory.",
		published_at: now - 45000
	}
	db.articles.insert(noiseNonMatch)
	await scorer.evaluateArticleAcrossTopics(db, noiseNonMatch, allTopics)
	assert.equal(verifyCalls, 0, "Articles rejected by Stage-1 match must never invoke verifyDuplicateCandidates")
	assert.equal(scorePassCalls, 1)
	const chinaParaphrase = {
		id: "cn_2",
		url: "https://example.com/cn2",
		title: "White House cautions corporate executives over Beijing commercial exposure",
		content: "Federal agencies issued an advisory highlighting legal perils for enterprises operating in Beijing.",
		published_at: now - 180000
	}
	db.articles.insert(chinaParaphrase)
	const res2 = await scorer.evaluateArticleAcrossTopics(db, chinaParaphrase, allTopics)
	assert.equal(verifyCalls, 1, "Matched topic with prior history must verify candidate via System 1 even with -2m pubDate clock skew")
	assert.equal(scorePassCalls, 1, "Duplicate caught after Pass-1 match must skip Pass-2 score rubric call")
	const geoDupRes = res2.find(function (r) { return r.topicId === "geopolitics" })
	assert.equal(geoDupRes.duplicate, true, "Zero-word-overlap paraphrase must be caught via post-match System-1 verification")
	assert.equal(db.topicState.get("geopolitics", "").score, geoScoreAfterFirst, "Duplicate must not shift topic score")
	assert.equal(db.logs.countMatchedArticlesInWindow("geopolitics", "", now - 300000, now + 1000), 1)
	const dupLogs = db.logs.list({ articleId: "cn_2", event: "duplicate" })
	assert.equal(dupLogs.length, 1)
	assert.equal(dupLogs[0].score_delta, 0)
	const chinaNvidiaAngle = {
		id: "cn_3_nvda",
		url: "https://example.com/cn3",
		title: "Officials warn US companies of China risks amid Nvidia chip scrutiny",
		content: "The advisory coincided with heightened scrutiny on Nvidia export controls.",
		published_at: now - 25000
	}
	db.articles.insert(chinaNvidiaAngle)
	const res3 = await scorer.evaluateArticleAcrossTopics(db, chinaNvidiaAngle, allTopics)
	assert.equal(res3.find(function (r) { return r.topicId === "geopolitics" }).duplicate, true, "Follow-up angle remains duplicate on geopolitics")
	const nvdaFirstMatch = res3.find(function (r) { return r.topicId === "NVDA" })
	assert.equal(nvdaFirstMatch.duplicate, undefined, "Asymmetric follow-up must still score as first-time match on NVDA")
	assert.ok(nvdaFirstMatch.score_delta < 0)
	const re1 = {
		id: "re_1",
		url: "https://83.184.216.34/re1",
		title: "80 Pine Street office-to-residential conversion launches leasing",
		content: "Short RSS teaser about 80 Pine Street conversion.",
		published_at: now - 20000
	}
	const re2 = {
		id: "re_2",
		url: "https://83.184.216.34/re2",
		title: "Newly converted FiDi residential tower opens lottery applications",
		content: "Short RSS teaser about FiDi residential conversion.",
		published_at: now - 10000
	}
	db.articles.insert(re1)
	db.articles.insert(re2)
	const reRes1 = await scorer.evaluateArticleAcrossTopics(db, re1, ["NYC_RE_PROJECTS"])
	assert.equal(reRes1[0].duplicate, undefined)
	assert.equal(extractCalls, 1)
	const fetchesAfterRe1 = htmlFetchCalls
	const reRes2 = await scorer.evaluateArticleAcrossTopics(db, re2, ["NYC_RE_PROJECTS"])
	assert.equal(reRes2[0].duplicate, true, "Duplicate extraction article must be suppressed before Stage 2")
	assert.equal(extractCalls, 1, "Duplicate extraction article must skip Gemini Stage-2 extraction")
	assert.equal(htmlFetchCalls, fetchesAfterRe1, "Duplicate extraction article must skip lazy HTML fetch")
	assert.equal(db.logs.list({ articleId: "re_2", event: "duplicate" })[0].score_delta, null)
	db.close()
})

test("Deduplication - Verifier rescues opposing moves, distinct events, and post-preview outcomes while batching across topics", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "VIX", owner_id: "", name: "Volatility Index", match: "Match VIX", score: "Score VIX" })
	db.topics.upsert({ id: "finance", owner_id: "", name: "Finance", match: "Match Finance", score: "Score Finance" })
	let verifyCalls = 0
	const jev = new JevScorer("test-key", "jev-latest", {
		articleFetch: null,
		fetch: async function (_url, opts) {
			const body = JSON.parse(opts.body)
			const qKeys = Object.keys(body.questions)
			if (qKeys[0].startsWith("dup_")) {
				verifyCalls++
				const incSeg = body.state.split("INCOMING ARTICLE:\n")[1] || ""
				return {
					ok: true,
					json: async function () {
						const ans = {}
						for (let i = 0; i < qKeys.length; i++) {
							const tag = qKeys.length === 1 ? "PRIOR ARTICLE:\n" : `PRIOR ARTICLE ${i}:\n`
							const priorSeg = body.state.split(tag)[1]?.split(/\n\n(?:PRIOR|INCOMING)/)[0] || ""
							const isSameRise = incSeg.includes("VIX climbs above 27") && priorSeg.includes("Fear Gauge Rises")
							ans[qKeys[i]] = { noul: isSameRise ? 0.91 : 0.04 }
						}
						return { answers: ans }
					}
				}
			}
			const answers = {}
			for (const k of qKeys) {
				if (k.endsWith("_match")) answers[k] = { noul: 0.92 }
				if (k.endsWith("_score")) {
					const scoreVal = (body.state.includes("Fear Gauge Rises") || body.state.includes("Signals Rate Cut")) ? 3.2 : (body.state.includes("Scheduled to Speak") ? 2.0 : 1.0)
					answers[k] = { score: scoreVal, confidence: 0.88 }
				}
			}
			return { ok: true, json: async function () { return { answers } } }
		}
	})
	const scorer = new Scorer(jev)
	const now = Date.now()
	const vixFall = {
		id: "vix_fall",
		title: "Wall Street’s Fear Gauge Tumbles But Volatility Remains High",
		content: "Wall Street’s main volatility benchmark retreated sharply this morning as stock futures rebounded.",
		published_at: now - 60000
	}
	const vixRise = {
		id: "vix_rise",
		title: "Market's Fear Gauge Rises",
		content: "The Cboe Volatility Index rose 4.2% to 27.75 in premarket trading as tech futures pulled back.",
		published_at: now - 50000
	}
	db.articles.insert(vixFall)
	await scorer.evaluateArticleAcrossTopics(db, vixFall, ["VIX", "finance"])
	assert.equal(verifyCalls, 0)
	db.articles.insert(vixRise)
	const riseRes = await scorer.evaluateArticleAcrossTopics(db, vixRise, ["VIX", "finance"])
	assert.equal(verifyCalls, 1, "Candidate verification must run in one batched call across all matched topics")
	assert.equal(riseRes.every(function (r) { return !r.duplicate && r.score_delta > 0 }), true)
	const vixParaphrase = {
		id: "vix_rise_dup",
		title: "VIX climbs above 27 as equity futures slide ahead of open",
		content: "Wall Street's volatility gauge advanced more than 4% before the opening bell amid tech weakness.",
		published_at: now - 40000
	}
	db.articles.insert(vixParaphrase)
	const dupMultiRes = await scorer.evaluateArticleAcrossTopics(db, vixParaphrase, ["VIX", "finance"])
	assert.equal(verifyCalls, 2, "Shared candidates across multiple matched topics must be verified in a single batched call")
	assert.equal(dupMultiRes.length, 2)
	assert.equal(dupMultiRes[0].duplicate, true, "First matched topic must suppress shared duplicate candidate")
	assert.equal(dupMultiRes[1].duplicate, true, "Second matched topic must also suppress shared duplicate candidate despite fresh SQLite row hydration")
	const previewStub = {
		id: "fed_preview",
		title: "Fed Chair Powell Scheduled to Speak at Noon",
		content: "Watch live stream of remarks from Washington.",
		published_at: now - 30000
	}
	const outcomeReport = {
		id: "fed_outcome",
		title: "Fed Chair Powell Signals Rate Cut in Noon Remarks",
		content: "Jerome Powell signaled policymakers are prepared to lower rates by 25 bps next month.",
		published_at: now - 20000
	}
	db.articles.insert(previewStub)
	db.articles.insert(outcomeReport)
	await scorer.evaluateArticleAcrossTopics(db, previewStub, ["finance"])
	const outcomeRes = await scorer.evaluateArticleAcrossTopics(db, outcomeReport, ["finance"])
	assert.equal(outcomeRes[0].duplicate, undefined, "Substantive outcome following empty schedule preview must be rescued by verifier")
	assert.ok(outcomeRes[0].score_delta > 0)
	let chunkCalls = 0
	const chunkStates = []
	const chunkJev = new JevScorer("test-key", "jev-latest", {
		maxDupCandidates: 5,
		articleFetch: null,
		fetch: async function (_url, opts) {
			chunkCalls++
			const body = JSON.parse(opts.body)
			chunkStates.push(body.state)
			const qKeys = Object.keys(body.questions)
			const ans = {}
			for (const k of qKeys) {
				const idx = Number(k.split("_")[1])
				const tag = qKeys.length === 1 ? "PRIOR ARTICLE:" : `PRIOR ARTICLE ${idx}:`
				const seg = body.state.split(tag)[1]?.split(/\n\n(?:PRIOR|INCOMING)/)[0] || ""
				if (seg.includes("Prior 12")) ans[k] = { noul: 0.88 }
				else if (seg.includes("Prior 0")) ans[k] = {}
				else ans[k] = { noul: 0.04 }
			}
			return { ok: true, json: async function () { return { answers: ans } } }
		}
	})
	const thirteenCandidates = Array.from({ length: 13 }, function (_, idx) {
		return { id: `c_${idx}`, title: `Prior ${idx}`, content: `Body ${idx}` }
	})
	const chunkVerdicts = await chunkJev.verifyDuplicateCandidates(vixRise, thirteenCandidates)
	assert.equal(chunkCalls, 3, "Candidate sets exceeding maxDupCandidates must chunk cleanly without starving later topics")
	assert.equal(chunkVerdicts.get("c_12"), true, "Candidate in final chunk must be verified rather than silently dropped")
	assert.equal(chunkVerdicts.get("c_0"), false, "Missing noul field must fail open (false) rather than silently suppressing real articles")
	assert.equal(chunkStates[0].includes("PRIOR ARTICLE 0:\nTitle: Prior 0\nPublished At:"), false, "Candidates without published_at omit Published At line")
	assert.ok(chunkStates[0].includes(`INCOMING ARTICLE:\nTitle: ${vixRise.title}\nPublished At: ${new Date(vixRise.published_at).toISOString()}\nContent:`))
	db.close()
})

test("Deduplication - Sequential SQLite batch and >20-article IDF + recency retrieval surface relevant prior matches", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA Corp", match: "Match NVDA", score: "Score NVDA" })
	db.topics.upsert({ id: "trade", owner_id: "", name: "Trade", match: "Match trade", score: "Score trade" })
	let lastVerifyBatchSize = 0
	let lastVerifyState = ""
	const jev = new JevScorer("test-key", "jev-latest", {
		articleFetch: null,
		fetch: async function (_url, opts) {
			const body = JSON.parse(opts.body)
			const qKeys = Object.keys(body.questions)
			if (qKeys[0].startsWith("dup_")) {
				lastVerifyBatchSize = qKeys.length
				lastVerifyState = body.state
				const answers = {}
				for (let i = 0; i < qKeys.length; i++) {
					const tag = qKeys.length === 1 ? "PRIOR ARTICLE:" : `PRIOR ARTICLE ${i}:`
					const seg = body.state.split(tag)[1]?.split(/\n\n(?:PRIOR|INCOMING)/)[0] || ""
					const isSameTariff = body.state.includes("Canada tariff pause") || body.state.includes("Canadian imports after deal")
					const isSameBlackwell = seg.includes("NVL72") && body.state.includes("INCOMING ARTICLE:\nTitle: Blackwell Ultra NVL72:")
					const isSameLatest = seg.includes("packaging update number 25") && body.state.includes("Taiwan substrate bottleneck")
					answers[qKeys[i]] = { noul: (isSameTariff || isSameBlackwell || isSameLatest) ? 0.85 : 0.05 }
				}
				return { ok: true, json: async function () { return { answers } } }
			}
			const answers = {}
			for (const k of qKeys) {
				if (k.endsWith("_match")) answers[k] = { noul: 0.90 }
				if (k.endsWith("_score")) answers[k] = { score: 2.8, confidence: 0.85 }
			}
			return { ok: true, json: async function () { return { answers } } }
		}
	})
	const scorer = new Scorer(jev)
	const now = Date.now()
	const batch = [
		{ id: "bf_1", title: "Trump pauses 50% tariffs on goods from Canada", content: "Planned 50% duties on Canadian goods were paused.", published_at: now - 50000 },
		{ id: "bf_2", title: "Canada tariff pause announced as sides negotiate", content: "Officials confirmed temporary tariff relief during talks.", published_at: now - 49000 },
		{ id: "bf_3", title: "US halts planned levies on Canadian imports after deal", content: "Cross-border tariff hike suspended following bilateral talks.", published_at: now - 48000 }
	]
	for (const art of batch) {
		db.articles.insert(art)
		await scorer.evaluateArticle(db, "trade", art)
	}
	assert.equal(db.logs.list({ topicId: "trade", ownerId: "", event: "analyzed" }).length, 1)
	assert.equal(db.logs.list({ topicId: "trade", ownerId: "", event: "duplicate" }).length, 2)
	const target = {
		id: "nvda_target",
		title: "Nvidia announces new AI supercomputing cluster Blackwell Ultra NVL72",
		content: "Nvidia officially reveals the Blackwell Ultra NVL72 rack-scale system for hyperscale datacenter training.",
		published_at: now - 3600000 * 20
	}
	db.articles.insert(target)
	await scorer.evaluateArticle(db, "NVDA", target)
	for (let i = 1; i <= 25; i++) {
		const filler = {
			id: `nvda_filler_${i}`,
			title: `Semiconductor wafer packaging update number ${i}`,
			content: `Foundry utilization commentary ${i} covering assembly capacity.`,
			published_at: now - 3600000 * (20 - i * 0.5)
		}
		db.articles.insert(filler)
		await scorer.evaluateArticle(db, "NVDA", filler)
	}
	const reprint = {
		id: "nvda_reprint",
		title: "Blackwell Ultra NVL72: AI supercomputing cluster unveiled by Nvidia",
		content: "The chipmaker unveiled its rack-scale Blackwell Ultra NVL72 architecture for AI cloud operators.",
		published_at: now - 2000
	}
	db.articles.insert(reprint)
	const reprintRes = await scorer.evaluateArticle(db, "NVDA", reprint)
	assert.equal(reprintRes.duplicate, true, "IDF + recency retrieval must surface matching article from >20 articles ago into <=5 verifier batch")
	assert.ok(lastVerifyBatchSize <= 5, "Per-topic verifier candidate batch must stay capped at <= 5")
	assert.ok(lastVerifyState.includes("NVL72"))
	const zeroOverlapRecent = {
		id: "nvda_recent_paraphrase",
		title: "Taiwan substrate bottleneck eases in latest check",
		content: "Channel checks point to steadier backend throughput this quarter.",
		published_at: now - 1000
	}
	db.articles.insert(zeroOverlapRecent)
	const recentRes = await scorer.evaluateArticle(db, "NVDA", zeroOverlapRecent)
	assert.equal(recentRes.duplicate, true, "Recency slot on busy topic must still catch back-to-back zero-overlap paraphrase")
	db.close()
})

test("Deduplication - Semantic verifier defers until post-hydration, widens snippet to 3000 chars, and honors 0.7 threshold", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "INFRA", owner_id: "", name: "Grid Infrastructure", match: "Match grid updates", score: "Score grid updates" })
	let verifyCalls = 0
	let lastVerifyState = ""
	let htmlFetches = 0
	let nextHtmlBody = ""
	const jev = new JevScorer("test-key", "jev-latest", {
		articleFetch: async function () {
			htmlFetches++
			return {
				ok: true,
				status: 200,
				headers: new Headers({ "content-type": "text/html" }),
				text: async function () { return nextHtmlBody }
			}
		},
		geminiScorer: { apiKey: "" },
		fetch: async function (_url, opts) {
			const body = JSON.parse(opts.body)
			const qKeys = Object.keys(body.questions)
			if (qKeys[0].startsWith("dup_")) {
				verifyCalls++
				lastVerifyState = body.state
				const incSeg = body.state.split("INCOMING ARTICLE:\n")[1] || ""
				const isHydratedDistinct = incSeg.includes("DISTINCT_TAIL_EVIDENCE_1200C")
				const ans = {}
				for (const k of qKeys) ans[k] = { noul: isHydratedDistinct ? 0.62 : 0.91 }
				return { ok: true, json: async function () { return { answers: ans } } }
			}
			const answers = {}
			for (const k of qKeys) {
				if (k.endsWith("_match")) answers[k] = { noul: 0.93 }
				if (k.endsWith("_score")) answers[k] = { score: 3.2, confidence: 0.9 }
			}
			return { ok: true, json: async function () { return { answers } } }
		}
	})
	assert.equal(jev.dupVerifyThreshold, 0.7)
	assert.equal(jev.dupSnippetChars, 3000)
	const scorer = new Scorer(jev)
	const now = Date.now()
	const prior = {
		id: "infra_prior",
		url: "https://example.com/prior",
		title: "Regional utility outlines capital plans across transmission lines",
		content: "Broad sector commentary discussing grid reliability and briefly noting regional substation financing.",
		published_at: now - 60000
	}
	db.articles.insert(prior)
	await scorer.evaluateArticle(db, "INFRA", prior)
	htmlFetches = 0
	verifyCalls = 0
	const exactStub = {
		id: "infra_exact_stub",
		url: "https://example.com/exact-stub",
		title: "Regional utility outlines capital plans across transmission lines - Reuters",
		content: "Broad sector commentary discussing grid reliability and briefly noting regional substation financing.",
		published_at: now - 50000
	}
	const exactRes = await scorer.evaluateArticle(db, "INFRA", exactStub)
	assert.equal(exactRes.duplicate, true, "Exact content duplicate still suppresses pre-hydration")
	assert.equal(htmlFetches, 0, "Exact content duplicate skips HTTP hydration fetch")
	assert.equal(verifyCalls, 0, "Exact content duplicate skips LLM verification")
	nextHtmlBody = `<html><body><article><p>Paywall teaser</p></article></body></html>`
	const unhydratableChopped = {
		id: "infra_chopped",
		url: "https://example.com/chopped",
		title: "Update: Corridor utility secures project financing",
		content: "(Updates with fourth paragraph details) Utility announce",
		published_at: now - 40000
	}
	db.articles.insert(unhydratableChopped)
	const choppedRes = await scorer.evaluateArticle(db, "INFRA", unhydratableChopped)
	assert.equal(htmlFetches, 1)
	assert.equal(verifyCalls, 0, "Unhydratable chopped stub must not trigger semantic duplicate verification")
	assert.equal(choppedRes.match, false)
	assert.equal(db.logs.list({ articleId: "infra_chopped", event: "duplicate" }).length, 0)
	const padding = "Regional utility filings cover substation engineering details and timelines. ".repeat(14)
	nextHtmlBody = `<html><body><article><p>${padding}DISTINCT_TAIL_EVIDENCE_1200C confirms a separate multi-party accord.</p></article></body></html>`
	const deferredDistinct = {
		id: "infra_deferred",
		url: "https://example.com/deferred",
		title: "Corridor utility signs separate multi-party grid accord",
		content: "(Updates with fourth paragraph response) Regional substation fi",
		published_at: now - 30000
	}
	db.articles.insert(deferredDistinct)
	const deferredRes = await scorer.evaluateArticle(db, "INFRA", deferredDistinct)
	assert.equal(htmlFetches, 2)
	assert.equal(verifyCalls, 1, "Semantic verification must run once post-hydration rather than twice or pre-hydration")
	assert.ok(lastVerifyState.includes("DISTINCT_TAIL_EVIDENCE_1200C"), "Verifier must receive content past 700 chars up to 3000 chars")
	assert.ok(lastVerifyState.includes(`Published At: ${new Date(prior.published_at).toISOString()}`), "Verifier must receive prior Published At timestamp")
	assert.ok(lastVerifyState.includes(`Published At: ${new Date(deferredDistinct.published_at).toISOString()}`), "Verifier must receive incoming Published At timestamp")
	assert.equal(deferredRes.duplicate, undefined, "0.62 post-hydration noul below 0.7 threshold must not be falsely dropped")
	assert.ok(deferredRes.score_delta > 0)
	db.close()
})

test("Deduplication - Zero or negligible prior deltas on scored topics never semantically block substantive follow-ups while preserving exact reprint suppression", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "GRID_STATUS", owner_id: "", name: "Grid Status", match: "Match grid status", score: "Score grid status" })
	let verifyCalls = 0
	const jev = new JevScorer("test-key", "jev-latest", {
		articleFetch: null,
		fetch: async function (_url, opts) {
			const body = JSON.parse(opts.body)
			const qKeys = Object.keys(body.questions)
			if (qKeys[0].startsWith("dup_")) {
				verifyCalls++
				const ans = {}
				for (const k of qKeys) ans[k] = { noul: 0.92 }
				return { ok: true, json: async function () { return { answers: ans } } }
			}
			const answers = {}
			for (const k of qKeys) {
				if (k.endsWith("_match")) answers[k] = { noul: 0.92 }
				if (k.endsWith("_score")) {
					if (body.state.includes("bulletin unchanged")) answers[k] = { score: 2.0, confidence: 0.5 }
					else if (body.state.includes("marginal telemetry")) answers[k] = { score: 1.78, confidence: 0.45 }
					else answers[k] = { score: 0.9, confidence: 0.92 }
				}
			}
			return { ok: true, json: async function () { return { answers } } }
		}
	})
	const scorer = new Scorer(jev)
	const now = Date.now()
	const zeroBulletin = {
		id: "grid_zero_1",
		title: "Agency releases routine monthly bulletin unchanged",
		content: "Routine bulletin unchanged from prior monthly telemetry summary.",
		published_at: now - 60000
	}
	db.articles.insert(zeroBulletin)
	const zRes = await scorer.evaluateArticle(db, "GRID_STATUS", zeroBulletin)
	assert.equal(zRes.score_delta, 0)
	const exactReprint = {
		id: "grid_zero_exact",
		title: "Agency releases routine monthly bulletin unchanged - Wire",
		content: "Routine bulletin unchanged from prior monthly telemetry summary.",
		published_at: now - 55000
	}
	db.articles.insert(exactReprint)
	const exactRes = await scorer.evaluateArticle(db, "GRID_STATUS", exactReprint)
	assert.equal(exactRes.duplicate, true, "Exact content reprint of a 0.0 log must still suppress without LLM verification")
	assert.equal(verifyCalls, 0)
	const microTick = {
		id: "grid_micro_1",
		title: "Regional operator posts marginal telemetry note",
		content: "Operator marginal telemetry note shows slight variance in output.",
		published_at: now - 50000
	}
	db.articles.insert(microTick)
	const microRes = await scorer.evaluateArticle(db, "GRID_STATUS", microTick)
	assert.ok(Math.abs(microRes.score_delta) > 0 && Math.abs(microRes.score_delta) < 0.02, `Expected micro delta < 0.02, got ${microRes.score_delta}`)
	assert.equal(verifyCalls, 0, "Zero-delta prior log must not trigger semantic dedup verification")
	const substantiveWire = {
		id: "grid_substantive_1",
		title: "Regional grid suffers unexpected generation shortfall",
		content: "Independent grid data revealed an unexpected generation shortfall far below seasonal forecasts.",
		published_at: now - 40000
	}
	db.articles.insert(substantiveWire)
	const subRes = await scorer.evaluateArticle(db, "GRID_STATUS", substantiveWire)
	assert.equal(verifyCalls, 0, "Negligible (< 0.02) prior log must not semantically block substantive follow-up")
	assert.equal(subRes.duplicate, undefined)
	assert.ok(subRes.score_delta < -0.20, `Substantive follow-up must score freely (got ${subRes.score_delta})`)
	const followOnRewrite = {
		id: "grid_rewrite_1",
		title: "Power shortfall hits regional grid below forecasts",
		content: "Syndicated report summarizing the unexpected regional generation shortfall.",
		published_at: now - 30000
	}
	db.articles.insert(followOnRewrite)
	const dupRes = await scorer.evaluateArticle(db, "GRID_STATUS", followOnRewrite)
	assert.equal(verifyCalls, 1, "Substantive scored log (|delta| >= 0.02) must enter semantic dedup pool")
	assert.equal(dupRes.duplicate, true, "Syndicated rewrite after substantive shift must be suppressed as duplicate")
	db.close()
})

test("Deduplication - In-memory IDF ranking skips articles_fts, down-weights stop words/years, and preserves recency slot", function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "CULTURE", owner_id: "", name: "Culture", match: "Match culture", score: "Score culture" })
	const now = Date.now()
	const target = {
		id: "cult_target",
		title: "Kunsthalle Zürich unveils retrospective of sculptor Giacometti",
		content: "Curators unveiled new bronze galleries in the 2026 exhibition schedule.",
		published_at: now - 3600000 * 10
	}
	db.articles.insert(target)
	db.logs.insert({ event: "analyzed", article_id: target.id, topic_id: "CULTURE", owner_id: "", score_delta: 0.25, created_at: target.published_at })
	for (let i = 1; i <= 12; i++) {
		const isLatest = i === 12
		const filler = {
			id: `cult_filler_${i}`,
			title: isLatest ? "Downtown symphony announces autumn program" : `The 2026 museum schedule and gallery guide for the season ${i}`,
			content: isLatest ? "Orchestra conductors previewed chamber repertoire." : `This was a seasonal overview for the 2026 calendar and visitors in wing ${i}.`,
			published_at: now - 3600000 * (9 - i * 0.5)
		}
		db.articles.insert(filler)
		db.logs.insert({ event: "analyzed", article_id: filler.id, topic_id: "CULTURE", owner_id: "", score_delta: 0.2, created_at: filler.published_at })
	}
	const incoming = {
		id: "cult_incoming",
		title: "The 2026 retrospective for Giacometti sculptures opens at Kunsthalle",
		content: "The exhibition schedule and galleries were announced for the 2026 season.",
		published_at: now - 1000
	}
	const candidates = findDuplicateCandidates(db, { id: "CULTURE", owner_id: "" }, incoming, { maxCandidates: 5 })
	assert.equal(candidates.length, 5)
	assert.equal(candidates[0].id, "cult_target", "Rare entity + plural match must outrank stop-word/year overlap")
	assert.equal(candidates[4].id, "cult_filler_12", "Newest prior article must be preserved in recency fallback slot")
	const directRanked = rankPriorCandidates(
		{ title: "Municipalities adopt strict water rules", content: "" },
		[
			{ id: "other", title: "The 2026 water update for the city", content: "" },
			{ id: "plural_match", title: "Municipality unveils strict water rule", content: "" }
		],
		1
	)
	assert.equal(directRanked[0].id, "plural_match", "Simple plural normalization must match singular/plural variants")
	db.close()
})

test("Deduplication - findDuplicateCandidates omits raw hydration", function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "CULTURE", owner_id: "", name: "Culture", match: "Match culture", score: "Score culture" })
	db.topics.upsert({ id: "OTHER", owner_id: "", name: "Other", match: "Match other", score: "Score other" })
	const now = Date.now()
	db.articles.insert({
		id: "cult_raw_heavy",
		title: "Biennale curatorial archive opens winter symposium",
		content: "Archivists published the complete program.",
		published_at: now - 3600000,
		raw: { payload: "heavy_blob" }
	})
	db.logs.insert({ event: "analyzed", article_id: "cult_raw_heavy", topic_id: "CULTURE", owner_id: "", score_delta: 0.3, created_at: now - 3600000 })
	const candidates = findDuplicateCandidates(db, { id: "CULTURE", owner_id: "" }, {
		id: "cult_incoming",
		title: "Winter symposium opens at Biennale archive",
		content: "Curators unveiled the symposium schedule.",
		published_at: now
	})
	assert.equal(candidates.length, 1)
	assert.equal(candidates[0].id, "cult_raw_heavy")
	assert.equal(candidates[0].raw, undefined, "a.raw must not be selected or JSON-parsed in dedup candidate loading")
	db.close()
})

test("Deduplication - 10d lookback and 1k cap surface matches beyond 200 newer rows while excluding older history", function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "SCIENCE", owner_id: "", name: "Science", match: "Match science", score: "Score science" })
	const now = Date.now()
	const targetTs = now - 9 * 24 * 3600000
	const expiredTs = now - 11 * 24 * 3600000
	db.articles.insert({
		id: "sci_11d_old",
		title: "Observatory detects exoplanet atmospheric methane biosignature",
		content: "Expired telescope reading from 11 days ago.",
		published_at: expiredTs
	})
	db.logs.insert({ event: "analyzed", article_id: "sci_11d_old", topic_id: "SCIENCE", owner_id: "", score_delta: 0.25, created_at: expiredTs })
	db.articles.insert({
		id: "sci_9d_old",
		title: "Observatory confirms exoplanet atmospheric biosignature candidates",
		content: "Spectrographs recorded distinct methane signatures around the dwarf star. " + "filler ".repeat(400),
		sources: [{ name: "Journal", url: "https://example.com/sci" }],
		published_at: targetTs
	})
	db.logs.insert({ event: "analyzed", article_id: "sci_9d_old", topic_id: "SCIENCE", owner_id: "", score_delta: 0.25, created_at: targetTs })
	for (let i = 0; i < 250; i++) {
		const ts = now - (250 - i) * 60000
		db.articles.insert({ id: `sci_new_${i}`, title: `Routine telescope calibration bulletin ${i}`, content: "Standard calibration log.", published_at: ts })
		db.logs.insert({ event: "analyzed", article_id: `sci_new_${i}`, topic_id: "SCIENCE", owner_id: "", score_delta: 0.0, created_at: ts })
	}
	const candidates = findDuplicateCandidates(db, { id: "SCIENCE", owner_id: "" }, {
		id: "sci_incoming",
		title: "Astronomers report biosignature methane signatures from dwarf star",
		content: "New telescope readings replicate the observatory spectrograph findings.",
		published_at: now
	}, { minAbsDelta: 0.02, maxCandidates: 5 })
	assert.equal(candidates.length, 1)
	assert.equal(candidates[0].id, "sci_9d_old")
	assert.ok(Array.isArray(candidates[0].sources) && candidates[0].sources[0].name === "Journal")
	assert.equal(candidates[0].prior_score_delta, undefined, "Internal prior_score_delta column must be stripped from returned candidates")
	db.close()
})

test("Deduplication - two-phase findDuplicateCandidates preserves leading-whitespace exact match and damped metadata check", function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "TECH", owner_id: "", name: "Tech", match: "Match tech", score: "Score tech" })
	const now = Date.now()
	const body = "Semiconductor supply chain shipments rose sharply across regional hubs as major foundries expanded packaging capacity, shortened wafer lead times, and reported stronger institutional order books throughout the quarter."
	db.articles.insert({
		id: "tech_damped",
		title: "Quarterly foundry shipments accelerate across Asia",
		content: "\n\t  " + body + " " + "detail ".repeat(400),
		published_at: now - 3600000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "tech_damped",
		topic_id: "TECH",
		owner_id: "",
		score_delta: 0.0,
		metadata_json: { effective_delta: 0.12 },
		created_at: now - 3600000
	})
	const exact = findDuplicateCandidates(db, { id: "TECH", owner_id: "" }, {
		id: "tech_exact_in",
		title: "Quarterly foundry shipments accelerate across Asia",
		content: body,
		published_at: now
	}, { exactOnly: true, minAbsDelta: 0.02 })
	assert.equal(exact.length, 1)
	assert.equal(exact[0].id, "tech_damped")
	assert.ok(exact[0].content.includes("detail detail"), "Returned winner must be fully hydrated")
	const semantic = findDuplicateCandidates(db, { id: "TECH", owner_id: "" }, {
		id: "tech_sem_in",
		title: "Asian foundry shipments surge in latest quarter",
		content: "Chipmakers reported higher regional wafer volumes.",
		published_at: now
	}, { minAbsDelta: 0.02 })
	assert.equal(semantic.length, 1)
	assert.equal(semantic[0].id, "tech_damped")
	assert.equal(semantic[0].prior_metadata_json, undefined)
	db.close()
})
