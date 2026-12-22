import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { RssSource } from "../sources/rss.js"
import { Engine } from "../index.js"
import { Scorer, createDefaultScorerProvider } from "../scorer.js"
import { BaseScorer, normalizeEntities, buildResponseJsonSchema } from "../scorers/base.js"
import { GeminiScorer } from "../scorers/gemini.js"
import { MockScorer } from "../scorers/mock.js"
import { JevScorer, JEV_MIN_DELTA } from "../scorers/jev.js"
import { Synthesizer, createDefaultSynthesizer } from "../synthesizer.js"
import { createMcpHandler } from "../mcp.js"
import { getSourceConfig } from "../config.js"

test("RssSource parses RSS items cleanly", async function() {
	const source = new RssSource()
	const nowUtc = new Date().toUTCString()
	const xml = `
		<rss version="2.0">
			<channel>
				<item>
					<title>Jasper Wu Seeks Rezoning For Astoria Project</title>
					<link>https://example.com/jasper-wu</link>
					<pubDate>${nowUtc}</pubDate>
					<description>Jasper Wu filed rezoning application.</description>
					<source>The Real Deal</source>
				</item>
				<item>
					<title>Western Union Reports Record Remittance Volume</title>
					<link>https://example.com/wu-news</link>
					<pubDate>${nowUtc}</pubDate>
					<description>Western Union announced record quarterly remittance volume.</description>
					<source>Business Wire</source>
				</item>
			</channel>
		</rss>
	`
	const parsed = source.parseXml(xml)
	assert.equal(parsed.length, 2)
})

test("Engine backfillUnevaluatedArticles filters out false positives before scoring", async function() {
	const engine = new Engine({ dbPath: ":memory:" })
	engine.db.topics.upsert({
		id: "WU",
		owner_id: "",
		name: "Western Union",
		extends: "equity",
		meta: { tickers: ["WU"] }
	})

	engine.db.articles.insert({
		id: "art_jasper_wu",
		url: "https://example.com/jasper-wu",
		title: "Jasper Wu Seeks Rezoning For 214-Unit Astoria Project",
		content: "Jasper Wu announced plans...",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=WU&region=US&lang=en-US",
		published_at: Date.now() - 1000
	})

	engine.db.articles.insert({
		id: "art_western_union",
		url: "https://example.com/western-union",
		title: "Western Union Reports Strong Earnings",
		content: "The Western Union Company published earnings report.",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=WU&region=US&lang=en-US",
		published_at: Date.now()
	})

	const scoredArticles = []
	engine.scorer = new Scorer({
		name: "MockScorer",
		evaluateAnalysis: async function(topicRef, currentState, article) {
			if (article.title && article.title.includes("Western Union")) {
				scoredArticles.push(article.id)
				return { match: true, score_delta: 0.8, confidence: 0.9, reason: "Test" }
			}
			return { match: false, score_delta: 0, confidence: 0, reason: "Not matched" }
		}
	})

	await engine.backfillUnevaluatedArticles(["WU"])

	assert.equal(scoredArticles.length, 1)
	assert.equal(scoredArticles[0], "art_western_union")

	engine.stop()
})

test("Scorer passes metadata context and applies symmetric additive score_delta", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	db.topicState.upsert({
		topic_id: "AAPL",
		owner_id: "",
		score: 0.3,
		confidence: 0.8,
		thesis: "Initial bullish setup",
		top_drivers: ["Strong iPhone demand"],
		last_article_id: "art_1",
		updated_at: now - 1000
	})
	db.articles.insert({
		id: "art_1",
		url: "https://example.com/art1",
		title: "Apple Reports Strong Services Revenue",
		content: "Services revenue grew 12%",
		source: "Bloomberg",
		published_at: now - 1000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_1",
		topic_id: "AAPL",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.3,
		score_delta: 0.3,
		reason: "Services growth confirmed",
		created_at: now - 1000
	})
	const recentLogs = db.logs.getRecentForTopic("AAPL", "", 3)
	assert.equal(recentLogs.length, 1)
	assert.equal(recentLogs[0].article_title, "Apple Reports Strong Services Revenue")
	assert.equal(recentLogs[0].article_source, "Bloomberg")
	assert.equal(recentLogs[0].reason, "Services growth confirmed")
	let capturedContext = null
	const mockProvider = {
		name: "MockContextScorer",
		evaluateAnalysis: async function(topicRef, currentState, article, topicConfig, context) {
			capturedContext = context
			return {
				match: true,
				score_delta: 0.2,
				confidence: 0.85,
				thesis: "Upgraded thesis with supply chain data",
				top_drivers: ["Strong iPhone demand", "Supply chain ramp"],
				reason: "Supplier ramp confirms product momentum"
			}
		}
	}
	const scorer = new Scorer(mockProvider)
	const newArticle = {
		id: "art_2",
		url: "https://example.com/art2",
		title: "Apple Supplier Foxconn Boosts Output",
		content: "Foxconn announced overtime shifts",
		source: "Reuters",
		published_at: now
	}
	const result = await scorer.evaluateArticle(db, "AAPL", newArticle)
	assert.ok(result.state)
	assert.equal(result.state.score, 0.3803)
	assert.ok(capturedContext)
	assert.equal(capturedContext.metadata.name, "Apple Inc.")
	assert.equal(capturedContext.recentLogs, undefined)
	const logsAfter = db.logs.getRecentForTopic("AAPL", "", 3)
	assert.equal(logsAfter.length, 2)
	assert.equal(logsAfter[0].article_id, "art_2")
	db.close()
})

test("Scorer skips state mutation and decay but persists analyzed log on zero-delta matched articles for scored topics", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "ABNB",
		owner_id: "",
		name: "Airbnb",
		extends: "equity",
		meta: { tickers: ["ABNB"] }
	})
	const initialUpdatedAt = Date.now() - 86400000 * 3
	db.topicState.upsert({
		topic_id: "ABNB",
		owner_id: "",
		score: 0.15,
		confidence: 0.85,
		thesis: "Airbnb maintains high gross margins and booking expansion despite localized municipal zoning regulations.",
		top_drivers: ["International booking growth", "EU compliance framework"],
		last_article_id: "art_genuine_1",
		updated_at: initialUpdatedAt
	})
	const pubAt = Date.now()
	db.articles.insert({
		id: "art_noise_airtag",
		title: "Airbnb Minor Local Regulatory Commentary",
		content: "City council discussed short-term rental rules without action.",
		source: "RSS",
		published_at: pubAt
	})
	const mockProvider = {
		evaluateAnalysis: async function() {
			return {
				match: true,
				score_delta: 0.0,
				confidence: 0.85,
				reason: "Immaterial municipal commentary with no net-new impact."
			}
		}
	}
	const scorer = new Scorer(mockProvider, null)
	const res = await scorer.evaluateArticle(db, "ABNB", {
		id: "art_noise_airtag",
		title: "Airbnb Minor Local Regulatory Commentary",
		content: "City council discussed short-term rental rules without action.",
		published_at: pubAt
	})
	assert.equal(res.isShift, false)
	assert.equal(res.applied, false)
	assert.ok(res.analyzed, "Zero-delta matched article must return analyzed result")
	assert.equal(res.analyzed.reason, "Immaterial municipal commentary with no net-new impact.")
	assert.equal(res.score_delta, 0)
	assert.equal(res.match, true)
	const stateAfter = db.topicState.get("ABNB", "", { raw: true })
	assert.equal(stateAfter.score, 0.15, "Zero-delta article must not bake decay into topic_state.score")
	assert.equal(stateAfter.updated_at, initialUpdatedAt, "Zero-delta article must not overwrite topic_state.updated_at")
	assert.equal(stateAfter.confidence, 0.85)
	assert.equal(stateAfter.thesis, "Airbnb maintains high gross margins and booking expansion despite localized municipal zoning regulations.")
	assert.deepEqual(stateAfter.top_drivers, ["International booking growth", "EU compliance framework"])
	assert.equal(stateAfter.last_article_id, "art_genuine_1")
	const logs = db.logs.list({ topicId: "ABNB", ownerId: "", event: "analyzed" })
	assert.equal(logs.length, 1, "Zero-delta matched article on scored topic must persist analyzed log")
	assert.equal(logs[0].article_id, "art_noise_airtag")
	assert.equal(logs[0].score_delta, 0)
	db.close()
})

test("db.logs.reconstructStateBefore and db.logs.getScoreAt ignore zero-delta analyzed logs and preserve parity with live topic_state", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	const tShift = Date.now() - 7200000
	const tZeroAfter = Date.now() - 3600000
	const tZeroBefore = Date.now() - 10800000
	const mockProvider = {
		evaluateAnalysis: async function(topicRef, currentState, article) {
			if (article.id === "art_shift") return { match: true, score_delta: 0.5, confidence: 0.9, reason: "Earnings beat" }
			return { match: true, score_delta: 0.0, confidence: 0.55, reason: "Immaterial commentary" }
		}
	}
	const scorer = new Scorer(mockProvider, null)
	db.articles.insert({ id: "art_shift", title: "Apple Beat", content: "Beat", source: "sec", published_at: tShift })
	db.articles.insert({ id: "art_zero_after", title: "Apple Noise 1", content: "Noise", source: "sec", published_at: tZeroAfter })
	db.articles.insert({ id: "art_zero_before", title: "Apple Noise 2", content: "Noise OOO", source: "sec", published_at: tZeroBefore })
	await scorer.evaluateArticle(db, "AAPL", { id: "art_shift", title: "Apple Beat", content: "Beat", published_at: tShift })
	await scorer.evaluateArticle(db, "AAPL", { id: "art_zero_after", title: "Apple Noise 1", content: "Noise", published_at: tZeroAfter })
	await scorer.evaluateArticle(db, "AAPL", { id: "art_zero_before", title: "Apple Noise 2", content: "Noise OOO", published_at: tZeroBefore })
	const liveState = db.topicState.get("AAPL", "", { raw: true })
	const reconstructed = db.logs.reconstructStateBefore("AAPL", "", Date.now() + 1)
	assert.equal(reconstructed.score, liveState.score)
	assert.equal(reconstructed.confidence, 0.9, "reconstructStateBefore must not overwrite confidence with zero-delta log confidence (0.55)")
	assert.equal(reconstructed.last_article_id, "art_shift", "reconstructStateBefore must preserve last shift article_id over zero-delta logs")
	assert.equal(reconstructed.updated_at, tShift, "reconstructStateBefore must preserve last shift timestamp over zero-delta logs")
	assert.equal(db.logs.getScoreAt("AAPL", "", tShift - 1000), null, "Out-of-order zero-delta log before tShift must not leak post-tShift score into earlier cutoffs")
	assert.equal(db.logs.getScoreAt("AAPL", "", Date.now() + 1), 0.4621)
	db.close()
})

test("Scorer enforces monotonic topic_state.updated_at and attenuates out-of-order older deltas without rewinding state", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "NVDA",
		owner_id: "",
		name: "NVIDIA",
		extends: "equity",
		meta: { tickers: ["NVDA"] }
	})
	const now = Date.now()
	const tNewer = now - 3600000
	const tOlder = now - 24 * 3600000
	const tNewest = now
	const mockProvider = {
		evaluateAnalysis: async function(topicRef, currentState, article) {
			if (article.id === "art_newer") return { match: true, score_delta: 0.5, confidence: 0.9, reason: "Newer catalyst" }
			if (article.id === "art_older_ooo") return { match: true, score_delta: 0.2, confidence: 0.85, reason: "Out-of-order older catalyst" }
			return { match: true, score_delta: 0.2, confidence: 0.9, reason: "Newest catalyst" }
		}
	}
	const scorer = new Scorer(mockProvider, null)
	await scorer.evaluateArticle(db, "NVDA", { id: "art_newer", title: "Newer", content: "C1", published_at: tNewer })
	const state1 = db.topicState.get("NVDA", "", { raw: true })
	assert.equal(state1.score, 0.4621)
	assert.equal(state1.updated_at, tNewer)
	await scorer.evaluateArticle(db, "NVDA", { id: "art_older_ooo", title: "Older OOO", content: "C2", published_at: tOlder })
	const state2 = db.topicState.get("NVDA", "", { raw: true })
	const oooLog = db.logs.list({ topicId: "NVDA", event: "analyzed", isAdmin: true }).find(function(l) { return l.article_id === "art_older_ooo" })
	assert.ok(oooLog.metadata_json.age_factor < 1.0 && oooLog.metadata_json.age_factor > 0.9, `Expected 23h out-of-order age_factor ~0.9537, got ${oooLog.metadata_json.age_factor}`)
	assert.ok(state2.score > state1.score && state2.score < 0.6044, `Out-of-order 23h-older article must apply age-attenuated delta (< 0.6044 undecayed), got ${state2.score}`)
	assert.equal(state2.updated_at, tNewer, "topic_state.updated_at must remain at tNewer and never rewind to tOlder")
	await scorer.evaluateArticle(db, "NVDA", { id: "art_newest", title: "Newest", content: "C3", published_at: tNewest })
	const state3 = db.topicState.get("NVDA", "", { raw: true })
	assert.equal(state3.updated_at, tNewest)
	assert.ok(state3.score > 0.55, `Subsequent article 1h later must only decay by 1h (not 24h), got ${state3.score}`)
	db.close()
})

test("db.articles.insert gracefully handles duplicate IDs without throwing errors", function() {
	const db = createDb(":memory:")

	const res1 = db.articles.insert({
		id: "stocktwits_12345",
		url: "https://example.com/item1",
		title: "[StockTwits: AAPL] Apple earnings preview",
		content: "Looking forward to Apple earnings",
		source: "StockTwits",
		published_at: Date.now()
	})
	assert.equal(res1.inserted, true)
	assert.equal(res1.id, "stocktwits_12345")

	// Attempt to insert duplicate ID with different title/fingerprint
	const res2 = db.articles.insert({
		id: "stocktwits_12345",
		url: "https://example.com/item2",
		title: "[StockTwits: MSFT] Microsoft announcement",
		content: "Different content",
		source: "StockTwits",
		published_at: Date.now()
	})
	assert.equal(res2.inserted, false)
	assert.equal(res2.reason, "duplicate_id")

	db.close()
})

test("createDefaultScorerProvider instantiates JevScorer and GeminiScorer when configured", function() {
	const jevCfg = { scorer: { provider: "jev", endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest" } }
	const provider = createDefaultScorerProvider(jevCfg)
	assert.equal(provider.name, "JevScorer")
	assert.equal(provider.endpoint, "https://api.typesafe.ai/v1/systemone")
	assert.equal(provider.model, "jev-latest")

	const geminiCfg = { scorer: { provider: "gemini" }, default_model: "gemini-3.1-flash-lite" }
	const gemProvider = createDefaultScorerProvider(geminiCfg)
	assert.equal(gemProvider.name, "GeminiScorer")
})

test("JevScorer maps Jev System 1 score rubric via quadratic curve, directional bucket confidence, and JEV_MIN_DELTA floor", async function() {
	const scorer = new JevScorer("test-key", "jev-latest", {
		fetch: async function() {
			return {
				ok: true,
				json: async function() {
					return {
						answers: {
							t_0_match: { noul: 0.92 },
							t_0_score: { score: 3.5, confidence: 0.88 }
						}
					}
				}
			}
		}
	})
	assert.equal(JEV_MIN_DELTA, 0.01)
	const res = await scorer.evaluateAnalysis("AAPL", null, { id: "a1", title: "Apple beats Q3 earnings", content: "Revenue up 15%" }, { match: "Match AAPL", score: "Score earnings" })
	assert.equal(res.match, true)
	assert.equal(res.score_delta, 0.5625)
	assert.equal(res.confidence, 0.88)
	assert.deepEqual(res.metadata_json, {
		jev: {
			noul: 0.92,
			match: { noul: 0.92 },
			raw_score: 3.5,
			score: { score: 3.5, confidence: 0.88 }
		}
	})
	assert.equal(scorer._mapJevScoreToDelta(2.0), 0.0)
	assert.equal(scorer._mapJevScoreToDelta(2.19), 0.0)
	assert.equal(scorer._mapJevScoreToDelta(1.81), 0.0)
	assert.equal(scorer._mapJevScoreToDelta(2.2), 0.01)
	assert.equal(scorer._mapJevScoreToDelta(1.8), -0.01)
	assert.equal(scorer._mapJevScoreToDelta(2.3), 0.0225)
	assert.equal(scorer._mapJevScoreToDelta(1.7), -0.0225)
	assert.equal(scorer._mapJevScoreToDelta(3.0), 0.25)
	assert.equal(scorer._mapJevScoreToDelta(1.0), -0.25)
	assert.equal(scorer._mapJevScoreToDelta(4.0), 1.0)
	assert.equal(scorer._mapJevScoreToDelta(0.0), -1.0)
	const splitBucketScorer = new JevScorer("test-key", "jev-latest", {
		fetch: async function() {
			return {
				ok: true,
				json: async function() {
					return {
						answers: {
							t_0_match: { noul: 0.99 },
							t_0_score: {
								score: 0.84,
								confidence: 0.29,
								probabilities: { "0": 0.40, "1": 0.39, "2": 0.18, "3": 0.02, "4": 0.01 }
							}
						}
					}
				}
			}
		}
	})
	const splitRes = await splitBucketScorer.evaluateAnalysis("NVDA", null, { id: "a2", title: "NVIDIA Announces CEO Transition", content: "Jensen Huang steps down as CEO." }, { match: "Match NVDA", score: "Score NVDA" })
	assert.equal(splitRes.score_delta, -0.3364, "Split -1.0/-0.5 probability mass must NOT be crushed by low single-bucket confidence")
	assert.equal(splitRes.confidence, 0.79, "Confidence must reflect directional negative mass (0.40 + 0.39)")
})

test("Scorer preserves immutable article titles and never updates them", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity"
	})

	const mockProvider = {
		evaluateAnalysis: async function() {
			return {
				match: true,
				score_delta: 0.1,
				confidence: 0.8,
				thesis: "Test thesis",
				top_drivers: ["Driver 1"],
				reason: "Routine update"
			}
		}
	}

	const scorer = new Scorer(mockProvider, null)
	const art = {
		id: "art_immutable_test",
		title: "Original Ingested Title",
		content: "Article content here",
		source: "StockTwits"
	}
	db.articles.insert(art)
	await scorer.evaluateArticle(db, "AAPL", art)

	const dbArt = db.sqlite.prepare("SELECT * FROM articles WHERE id = ?").get("art_immutable_test")
	assert.equal(dbArt.title, "Original Ingested Title")
	db.close()
})

test("db.logs tracks analyzed logs and last_routed_seq watermark avoids infinite re-evaluation", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		extends: "equity"
	})
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons",
		extends: "equity"
	})

	const artRes = db.articles.insert({
		id: "art_apple_1",
		title: "Apple launches new product line",
		content: "Apple Inc. announced updates",
		source: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: Date.now()
	})
	const artRow = db.articles.get("art_apple_1")

	// Before evaluation, art_apple_1 is incomplete for both AAPL and ACI
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }).length, 1)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }).length, 1)

	// Record analyzed log for AAPL and advance last_routed_seq for ACI (non-match does not insert into logs)
	db.logs.insert({
		event: "analyzed",
		article_id: "art_apple_1",
		topic_id: "AAPL",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.5,
		score_delta: 0.5,
		reason: "Product launch",
		created_at: Date.now()
	})
	db.topicState.updateLastRoutedSeq("ACI", "", artRow.seq)

	// After recording, no incomplete articles remain for either topic
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }).length, 0)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "ACI", owner_id: "" }).length, 0)

	db.close()
})

test("db.logs supports insertBatch in a transaction", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity" })
	db.topics.upsert({ id: "MSFT", owner_id: "", name: "Microsoft", extends: "equity" })

	db.articles.insert({
		id: "art_batch_1",
		title: "Tech giants report earnings",
		content: "Earnings season begins",
		source: "Bloomberg",
		published_at: Date.now()
	})

	const logs = [
		{ event: "analyzed", article_id: "art_batch_1", topic_id: "AAPL", owner_id: "", old_score: 0, new_score: 0.4, score_delta: 0.4, reason: "Beat" },
		{ event: "analyzed", article_id: "art_batch_1", topic_id: "MSFT", owner_id: "", old_score: 0, new_score: 0.3, score_delta: 0.3, reason: "Cloud growth" }
	]

	db.logs.insertBatch(logs)

	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }).length, 0)
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "MSFT", owner_id: "" }).length, 0)

	db.close()
})

test("Scorer sets isShift false when topic score is already at asymptotic rail boundary and delta does not move rounded score", async function() {
	const db = createDb(":memory:")
	db.topics.upsert({
		id: "CVX",
		owner_id: "",
		name: "Chevron",
		extends: "equity"
	})
	db.topicState.upsert({
		topic_id: "CVX",
		owner_id: "",
		score: -0.9999,
		confidence: 0.9,
		thesis: "Maximum bearish outlook.",
		top_drivers: ["Refining margin collapse"],
		last_article_id: "art_prev",
		updated_at: Date.now()
	})
	const mockProvider = {
		evaluateAnalysis: async function() {
			return {
				match: true,
				score_delta: -0.3,
				confidence: 0.95,
				reason: "Further oil spill liabilities announced."
			}
		}
	}
	const scorer = new Scorer(mockProvider, null)
	const art = {
		id: "art_cvx_neg",
		title: "Chevron Faces Additional Liabilities",
		content: "New regulatory fines announced.",
		source: "Bloomberg",
		published_at: Date.now()
	}
	const res = await scorer.evaluateArticle(db, "CVX", art)
	assert.equal(res.state.score, -0.9999)
	assert.strictEqual(res.isShift, false)
	assert.strictEqual(res.score_delta, 0)
	db.close()
})

test("Engine: watchTopics triggers 7-day network history backfill and scores latest 10 articles", async function() {
	const engine = new Engine({ dbPath: ":memory:" })

	engine.db.topics.upsert({
		id: "TSLA",
		owner_id: "",
		name: "Tesla Inc",
		extends: "equity",
		meta: { tickers: ["TSLA"] }
	})

	const remoteArticles = []
	const distinctKeywords = [
		"Cybercab autonomy fleet", "Megapack grid storage", "Optimus humanoid robotics", "Supercharger network expansion",
		"Gigafactory Berlin output", "Model Y refresh deliveries", "Dojo supercomputer cluster", "4680 battery cell yield",
		"FSD V13 neural network", "Solar Roof residential installs", "Semi electric freight", "Powerwall virtual power plant",
		"Mexico factory permits", "Lithium refinery Texas", "Insurance telematics underwriting"
	]
	for (let i = 1; i <= 15; i++) {
		remoteArticles.push({
			id: `art_remote_tsla_${i}`,
			url: `https://example.com/remote-tsla-${i}`,
			title: `Tesla ${distinctKeywords[i - 1]} ${i}`,
			content: `Announcement regarding ${distinctKeywords[i - 1]} milestone ${i}.`,
			source: "Yahoo Finance RSS",
			source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
			source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=TSLA&region=US&lang=en-US",
			published_at: Date.now() - (15 - i) * 60000
		})
	}

	let capturedLookbackMs = null
	engine.sources = [{
		name: "MockFeed",
		sourceId: "RSS",
		allowDomainMatch: true,
		matchesUrl: RssSource.matchesUrl,
		fetchArticles: async function(opts) {
			capturedLookbackMs = opts.lookbackMs
			return remoteArticles
		}
	}]

	const scoredArticles = []
	engine.scorer = new Scorer({
		name: "MockScorer",
		evaluateAnalysis: async function(topicRef, currentState, article) {
			scoredArticles.push(article.id)
			return { match: true, score_delta: 0.5, confidence: 0.9, reason: "Test" }
		}
	})

	// Backfill topic should trigger network history fetch and evaluation backfill
	await engine.backfillTopic("TSLA", { lookbackMs: 5 * 24 * 3600000, maxArticles: 10 })

	assert.equal(capturedLookbackMs, 5 * 24 * 3600000)
	assert.equal(scoredArticles.length, 10, "Should only score the latest 10 historical articles")
	assert.ok(scoredArticles.includes("art_remote_tsla_15"), "Should include latest article")
	assert.ok(!scoredArticles.includes("art_remote_tsla_1"), "Should exclude oldest overflow article")

	engine.stop()
})

test("Engine.ingestArticles ingests and normalizes CloudEvents, JSON Feed, and standard articles", async function() {
	const engine = new Engine({ dbPath: ":memory:" })

	const cloudEvent = {
		specversion: "1.0",
		type: "com.example.article.created",
		source: "https://example.com/feed",
		id: "ce-1001",
		time: "2026-08-16T12:00:00Z",
		datacontenttype: "application/json",
		data: {
			title: "CloudEvent Ingested Article",
			content: "Payload content from CloudEvent data wrapper.",
			url: "https://example.com/ce-1001",
			source: "CloudEventSource"
		}
	}

	const jsonFeedItem = {
		id: "jf-2001",
		url: "https://example.com/jf-2001",
		title: "JSON Feed Ingested Article",
		content_text: "Text version of JSON Feed item content.",
		date_published: "2026-08-16T12:05:00Z"
	}

	const standardArticle = {
		id: "std-3001",
		url: "https://example.com/std-3001",
		title: "Standard Ingested Article",
		content: "Regular article format content.",
		source: "RSS",
		published_at: Date.now()
	}

	const result = await engine.ingestArticles([cloudEvent, jsonFeedItem, standardArticle])
	assert.equal(result.ingested, 3)

	const artCE = engine.db.articles.get("ce-1001")
	assert.ok(artCE)
	assert.equal(artCE.title, "CloudEvent Ingested Article")
	const artJF = engine.db.articles.get("jf-2001")
	assert.ok(artJF)
	assert.equal(artJF.title, "JSON Feed Ingested Article")
	const artStd = engine.db.articles.get("std-3001")
	assert.ok(artStd)
	assert.equal(artStd.title, "Standard Ingested Article")
	engine.stop()
})

test("Engine progressive funnel: unscored match topic and scored topic both emit analyzed and write analyzed log", async function() {
	const engine = new Engine({ dbPath: ":memory:" })
	engine.db.topics.upsert({
		id: "ROUTING_ONLY",
		owner_id: "",
		name: "Routing Only Topic",
		sources: ["mock"],
		match: "Match test"
	})
	engine.db.topics.upsert({
		id: "SCORING_TOPIC",
		owner_id: "",
		sources: ["mock"],
		match: "Match test",
		score: "Score impact"
	})
	engine.addWatchedTopic("ROUTING_ONLY")
	engine.addWatchedTopic("SCORING_TOPIC")
	engine.scorer = new Scorer({
		name: "MockScorer",
		evaluateAnalysis: async function(topicRef, currentState, article, topicConfig) {
			if (topicRef === "ROUTING_ONLY") {
				return { match: true, confidence: 0.9, reason: "Matched unscored" }
			}
			return { match: true, score_delta: 0.1, confidence: 0.9, reason: "Scored" }
		}
	})
	const analyzedEvents = []
	engine.addEventListener("analyzed", function(event) {
		analyzedEvents.push(event.detail)
	})
	const testArt = {
		id: "art_funnel_1",
		url: "https://example.com/funnel1",
		title: "Progressive Funnel Test",
		content: "Testing funnel progression",
		source: "mock",
		published_at: Date.now()
	}
	await engine.ingestArticles([testArt])
	assert.equal(analyzedEvents.length, 2)
	const unscoredEvent = analyzedEvents.find(function(e) { return e.topic === "ROUTING_ONLY" })
	const scoredEvent = analyzedEvents.find(function(e) { return e.topic === "SCORING_TOPIC" })
	assert.ok(unscoredEvent)
	assert.equal(unscoredEvent.article.id, "art_funnel_1")
	assert.ok(scoredEvent)
	assert.equal(scoredEvent.article.id, "art_funnel_1")
	engine.stop()
})

test("MockScorer and MockSynthesizer: evaluate offline without token usage", async function () {
	const scorer = new MockScorer({ scoreDelta: 0.08, confidence: 0.95, match: true, entities: ["Nvidia AI"] })
	const currentThesis = { score: 0.2, confidence: 0.8, thesis: "Initial thesis", top_drivers: ["Driver 1"] }
	const article = { id: "art1", title: "Strong quarterly earnings", content: "Revenue up 20%", source: "RSS", published_at: Date.now() }
	const analysisRes = await scorer.evaluateAnalysis("NVDA", currentThesis, article, { score: "score earnings" }, {
		topic: { id: "NVDA", name: "Nvidia", score: "score earnings" }
	})
	assert.equal(analysisRes.match, true)
	assert.equal(analysisRes.score_delta, 0.08)
	assert.equal(analysisRes.score, 0.28)
	assert.equal(analysisRes.confidence, 0.95)
	assert.deepEqual(analysisRes.entities, ["Nvidia AI"])
	const multiRes = await scorer.evaluateArticleMultiTopic(article, [
		{
			topicRef: "NVDA",
			qualifiedTopic: "NVDA",
			currentState: currentThesis,
			topic: { id: "NVDA", name: "Nvidia", score: "score earnings" }
		}
	])
	assert.equal(multiRes.size, 1)
	assert.equal(multiRes.get("NVDA").match, true)
	const synth = new Synthesizer({ provider: "mock" })
	assert.equal(synth.provider, "mock")
	const result = await synth._executeInference("dummy prompt", "SPX")
	assert.ok(result.thesis)
	assert.ok(Array.isArray(result.top_drivers))
	const prevEnv = process.env.NODE_ENV
	process.env.NODE_ENV = "test"
	try {
		assert.equal(createDefaultScorerProvider().name, "MockScorer")
		assert.equal(createDefaultSynthesizer().provider, "mock")
	} finally {
		process.env.NODE_ENV = prevEnv
	}
})

test("BaseScorer: buildAnalysisPrompt and validateAnalysisOutput", async function () {
	const scorer = new BaseScorer("TestScorer")
	const topic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		match: "Match articles reporting NYC new construction reaching topping out.",
		extract: {
			project_name: "Name of the building",
			address: "Street address",
			developer: "Name of the developer"
		}
	}
	const article = {
		id: "art_1",
		title: "450 Union Tops Out in Gowanus",
		source: "Brownstoner",
		published_at: 1757423950000,
		content: "The Mill Building at 450 Union St has officially topped out in Gowanus with Two Trees developing."
	}
	const { prompt, qualifiedTopic } = scorer.buildAnalysisPrompt("alex/nyc_commercial_leads", null, article, { topic })
	assert.equal(qualifiedTopic, "alex/nyc_commercial_leads")
	assert.ok(prompt.includes("Topic: alex/nyc_commercial_leads (NYC Commercial Interiors Leads)"))
	assert.ok(prompt.includes("Match articles reporting NYC new construction reaching topping out."))
	assert.ok(prompt.includes("Extract the requested entity fields based on the text."))
	assert.ok(prompt.includes('"project_name": "Name of the building"'))
	assert.ok(prompt.includes("Source: Brownstoner"))
	const pNoExtract = scorer.buildAnalysisPrompt("mna_alerts", null, article, {
		topic: { id: "mna_alerts", name: "M&A Alerts", match: "Detect all confirmed acquisitions over $1B." }
	})
	assert.ok(!pNoExtract.prompt.includes("Extract the requested entity fields"))
	assert.equal(pNoExtract.hasScoring, false)
	const pFormula = scorer.buildAnalysisPrompt("TOPIC_B", null, article, {
		topic: { id: "TOPIC_B", match: "Relevant news", score_formula: "units > 100 ? 0.5 : 0.1", extract: { units: "number" } }
	})
	assert.equal(pFormula.hasScoring, true)
	assert.equal(pFormula.scoreFormula, "units > 100 ? 0.5 : 0.1")
	const validMatch = {
		match: true,
		confidence: 0.95,
		score_delta: 0.2,
		reason: "Article announces topping out of commercial development.",
		entities: ["The Mill Building", "450 Union St", "Two Trees"]
	}
	assert.equal(scorer.validateAnalysisOutput(validMatch), true)
	const validNonMatch = {
		match: false,
		confidence: 0.99,
		reason: "Article is about general residential sales trends, not topping out.",
		entities: null
	}
	assert.equal(scorer.validateAnalysisOutput(validNonMatch), true)
	assert.equal(validNonMatch.score_delta, 0.0)
	assert.throws(function () {
		scorer.validateAnalysisOutput({ match: "yes", confidence: 0.9, reason: "foo" })
	}, /'match' field must be a boolean/)
	assert.throws(function () {
		scorer.validateAnalysisOutput({ match: true, confidence: 1.5, reason: "foo" })
	}, /'confidence' must be a number between 0.0 and 1.0/)
	assert.throws(function () {
		scorer.validateAnalysisOutput({ match: true, confidence: 0.8 })
	}, /'reason' must be a string/)
	const withNullStrings = {
		match: true,
		confidence: 1.0,
		summary: "Revealed 21-story development at 740 East 13th Street.",
		entities: {
			address: "740 East 13th Street, Alphabet City, Manhattan",
			architect: " SLCE Architects ",
			art_procurement_window: "null",
			common_areas: "NULL",
			construction_firm: null,
			interior_designer: "undefined",
			start_date: "   "
		}
	}
	assert.equal(scorer.validateAnalysisOutput(withNullStrings), true)
	assert.deepEqual(withNullStrings.entities, {
		address: "740 East 13th Street, Alphabet City, Manhattan",
		architect: "SLCE Architects"
	})
	const allNullEntities = {
		match: true,
		confidence: 0.9,
		summary: "Matched with no populated entity values.",
		entities: { a: null, b: "null", c: "" }
	}
	scorer.validateAnalysisOutput(allNullEntities)
	assert.equal(allNullEntities.entities, null)
	assert.equal(normalizeEntities({ a: "null", b: undefined }), null)
	const jsonSchema = buildResponseJsonSchema({
		address: "string (Street address, neighborhood, and NYC borough)",
		units: "number (Residential unit count)",
		is_condo: "boolean: Whether units are condominiums",
		notes: "General project notes"
	})
	const entProps = jsonSchema.properties.results.items.properties.entities.properties
	assert.deepEqual(entProps.address, { type: ["string", "null"], description: "Street address, neighborhood, and NYC borough" })
	assert.deepEqual(entProps.units, { type: ["number", "null"], description: "Residential unit count" })
	assert.deepEqual(entProps.is_condo, { type: ["boolean", "null"], description: "Whether units are condominiums" })
	assert.deepEqual(entProps.notes, { type: ["string", "null"], description: "General project notes" })
	let capturedGeminiConfig = null
	const gemScorer = new GeminiScorer("dummy-key", "gemini-3.1-flash-lite")
	gemScorer.ai = {
		models: {
			generateContent: async function (params) {
				capturedGeminiConfig = params.config
				return {
					text: JSON.stringify({
						results: [{
							article_index: 0,
							match: true,
							summary: "740 East 13th Street revealed.",
							confidence: 1.0,
							entities: {
								project_name: "740 East 13th Street",
								address: "740 East 13th Street",
								developer: "null"
							}
						}]
					}),
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 }
				}
			}
		}
	}
	const gemOut = await gemScorer.evaluateAnalysis("alex/nyc_commercial_leads", null, article, topic, { topic })
	assert.equal(capturedGeminiConfig.responseMimeType, "application/json")
	assert.ok(capturedGeminiConfig.responseJsonSchema, "GeminiScorer must pass responseJsonSchema")
	assert.deepEqual(capturedGeminiConfig.responseJsonSchema.properties.results.items.properties.entities.properties.developer, {
		type: ["string", "null"],
		description: "Name of the developer"
	})
	assert.deepEqual(gemOut.entities, {
		project_name: "740 East 13th Street",
		address: "740 East 13th Street"
	})
})

test("Analysis Pipeline: evaluates topic, extracts entities, skips topic_state when unscored, emits analyzed event, and clamps watermarks", async function () {
	const db = createDb(":memory:")
	const analysisTopic = {
		id: "nyc_commercial_leads",
		owner_id: "alex",
		name: "NYC Commercial Interiors Leads",
		sources: ["https://www.brownstoner.com/feed/"],
		match: "Match articles reporting NYC new construction or conversions reaching topping out.",
		extract: {
			project_name: "Name of building",
			address: "Street address",
			developer: "Name of developer"
		}
	}
	db.topics.upsert(analysisTopic)
	const mockExtraction = {
		match: true,
		confidence: 0.98,
		reason: "Brownstoner announced topping out for Gowanus warehouse conversion.",
		score_delta: 0.0,
		entities: {
			project_name: "The Mill Building",
			address: "450 Union St, Gowanus, Brooklyn",
			developer: "Two Trees Management"
		}
	}
	const mockProvider = {
		name: "MockAnalysisProvider",
		evaluateArticleMultiTopic: async function (article, topicEntries) {
			const map = new Map()
			for (const entry of topicEntries) {
				map.set(entry.qualifiedTopic, mockExtraction)
			}
			return map
		}
	}
	const scorer = new Scorer(mockProvider)
	const article = {
		id: "rss_7a1b3c",
		title: "Workstead-Designed Interiors Revealed at Gowanus Conversion",
		url: "https://www.brownstoner.com/development/450-union-gowanus-interiors",
		source: "RSS News",
		source_template: "https://www.brownstoner.com/feed/",
		source_instance: "https://www.brownstoner.com/feed/",
		published_at: 1757423950000,
		content: "Two Trees Management announced topping out of The Mill Building at 450 Union St in Gowanus."
	}
	const res = await scorer.evaluateArticle(db, "alex/nyc_commercial_leads", article)
	assert.ok(res.analyzed)
	assert.equal(res.analyzed.match, true)
	assert.deepEqual(res.analyzed.entities, mockExtraction.entities)
	assert.equal(db.logs.getShifts("nyc_commercial_leads", "alex").length, 0)
	const logs = db.logs.list({ articleId: "rss_7a1b3c", ownerId: "alex" })
	assert.equal(logs.length, 1)
	assert.equal(logs[0].score_delta, null)
	assert.deepEqual(logs[0].entities, mockExtraction.entities)
	const engine = new Engine({ db, scorer, topics: ["alex/nyc_commercial_leads"] })
	const receivedSignalPromise = new Promise(function (resolve) {
		engine.addEventListener("analyzed", function (ev) { resolve(ev.detail || ev) })
	})
	const newArticle = {
		id: "rss_new_lead_99",
		title: "450 Union Gowanus Reaches Topping Out",
		url: "https://www.brownstoner.com/development/450-union-gowanus-topping-out",
		source: "RSS News",
		source_template: "https://www.brownstoner.com/feed/",
		source_instance: "https://www.brownstoner.com/feed/",
		published_at: 1757424000000,
		content: "The Mill Building has topped out."
	}
	db.articles.insert(newArticle)
	await engine.routeArticles([newArticle])
	const signalMsg = await receivedSignalPromise
	assert.equal(signalMsg.topic, "alex/nyc_commercial_leads")
	assert.equal(signalMsg.article.id, "rss_new_lead_99")
	engine.stop()
})

test("Watermark clamping & Poison Pill Quarantine: persistent evaluation errors log event ERROR and prevent infinite loops", async function () {
	const db = createDb(":memory:")
	let processAttempts = 0
	const mockScorer = {
		init: async function () {},
		shutdown: function () {},
		evaluateArticleAcrossTopics: async function (dbArg, article, candidateTopics) {
			processAttempts++
			if (article.id === "poison_art") {
				throw new Error("LLM context window exceeded / unparseable response")
			}
			const results = []
			for (const t of candidateTopics) {
				const qId = t.owner_id ? `${t.owner_id}/${t.id}` : t.id
				results.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: qId,
					state: { topic_id: t.id, owner_id: t.owner_id || "", score: 0.5, confidence: 0.8 },
					analyzed: { score: 0.5, reason: "Normal article" },
					isShift: false,
					score_delta: 0,
					match: true
				})
			}
			return results
		}
	}
	const engine = new Engine({
		db,
		scorer: mockScorer,
		maxEvaluationRetries: 3,
		backfillRetryCooldownMs: 0
	})
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity" })
	db.articles.insert({
		id: "poison_art",
		title: "Corrupted Article Payload",
		content: "Giant text...",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: Date.now() - 1000
	})
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 1)
	assert.equal(engine.failedEvaluations.get("AAPL:poison_art")?.attempts, 1)
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 2)
	let errorEventEmitted = false
	engine.addEventListener("evaluation_error", function (evt) {
		const detail = evt.detail || evt
		if (detail.article_id === "poison_art" && detail.quarantined) {
			errorEventEmitted = true
		}
	})
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 3)
	assert.equal(errorEventEmitted, true)
	assert.equal(engine.failedEvaluations.has("AAPL:poison_art"), false)
	const evalLogs = db.logs.list({ topicId: "AAPL", event: "error" })
	assert.equal(evalLogs.length, 1)
	assert.equal(evalLogs[0].article_id, "poison_art")
	assert.equal(db.logs.getIncompleteArticlesForTopic({ id: "AAPL", owner_id: "" }).length, 0)
	await engine.backfillUnevaluatedArticles(["AAPL"], { lookbackMs: 86400000 })
	assert.equal(processAttempts, 3)
	const mcp = createMcpHandler({ db, engine, adminKey: "admin-secret-key" })
	const listRes = await mcp.handleRpcMessage({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "http_api", arguments: { url: "/api/logs?topics=AAPL&event=error" } }
	}, "admin-secret-key")
	assert.equal(listRes.result.isError, false)
	assert.equal(JSON.parse(listRes.result.content[0].text).length, 1)
	engine.stop()
})

test("Watermark safety: target_topic_ids and per-topic maxArticles caps never skip unevaluated articles", async function () {
	const db = createDb(":memory:")
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity", meta: { tickers: ["AAPL"] } })
	db.topics.upsert({ id: "MSFT", owner_id: "", name: "Microsoft", extends: "equity", meta: { tickers: ["MSFT"] } })
	const now = Date.now()
	// Insert 3 shared Finnhub General articles in ascending seq order (seq 1, 2, 3), even if published_at is out of order
	db.articles.insert({
		id: "art_seq_1",
		title: "Shared News 1",
		content: "Catalyst 1",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 3000
	})
	db.articles.insert({
		id: "art_seq_2",
		title: "Shared News 2",
		content: "Catalyst 2",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 1000
	})
	db.articles.insert({
		id: "art_seq_3",
		title: "Shared News 3",
		content: "Catalyst 3",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 2000
	})
	const engine = new Engine({
		db,
		scorer: new Scorer({
			name: "MockScorer",
			evaluateArticleMultiTopic: async function (article, topicEntries) {
				const map = new Map()
				for (const entry of topicEntries) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: 0.1, confidence: 0.9, reason: "Matched" })
				}
				return map
			}
		})
	})
	engine.addWatchedTopic("AAPL")
	engine.addWatchedTopic("MSFT")
	// 1. Route art_seq_3 targeted ONLY at AAPL -> MSFT's last_routed_seq must NOT advance to 3!
	const art3 = db.articles.get("art_seq_3")
	await engine.routeArticles([{ ...art3, target_topic_ids: ["AAPL"] }])
	const msftState1 = db.topicState.get("MSFT", "")
	assert.equal(msftState1 ? msftState1.last_routed_seq : 0, 0, "Targeted article for AAPL must not advance MSFT watermark")
	// 2. backfillUnevaluatedArticles for MSFT with maxArticles: 2 must process seq 1 and seq 2 first, leaving seq 3 unevaluated
	await engine.backfillUnevaluatedArticles(["MSFT"], { maxArticles: 2, lookbackMs: 86400000 })
	const msftState2 = db.topicState.get("MSFT", "")
	assert.equal(msftState2.last_routed_seq, 2, "Capped backfill (maxArticles: 2) must advance watermark monotonically to seq 2")
	const remainingMsft = db.logs.getIncompleteArticlesForTopic({ id: "MSFT", owner_id: "" })
	assert.equal(remainingMsft.length, 1, "Seq 3 must remain eligible for the next backfill pass")
	assert.equal(remainingMsft[0].id, "art_seq_3")
	engine.stop()
	db.close()
})

test("Engine pipeline serialization: concurrent backfillTopic, ingestArticles, and runPollCycle execute sequentially without interleaving", async function () {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple Inc.", extends: "equity", meta: { tickers: ["AAPL"] } })
	const now = Date.now()
	db.articles.insert({
		id: "art_hist_1",
		title: "Apple Historical Catalyst",
		content: "Historical news",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 3600000
	})
	const executionOrder = []
	let activeScorerCalls = 0
	let maxConcurrentScorerCalls = 0
	const engine = new Engine({
		db,
		sources: [{
			name: "MockPollSource",
			sourceId: "RSS",
			allowDomainMatch: true,
			matchesUrl: RssSource.matchesUrl,
			fetchArticles: async function () {
				executionOrder.push("poll:fetch")
				return [{
					id: "art_poll_3",
					title: "Apple Poll Catalyst",
					content: "Polled news",
					source: "RSS (CNBC)",
					source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
					source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
					published_at: now - 500
				}]
			}
		}],
		scorer: new Scorer({
			name: "SlowMockScorer",
			evaluateArticleMultiTopic: async function (article, topicEntries) {
				activeScorerCalls++
				if (activeScorerCalls > maxConcurrentScorerCalls) {
					maxConcurrentScorerCalls = activeScorerCalls
				}
				executionOrder.push(`score:start:${article.id}`)
				await new Promise(function (r) { setTimeout(r, 15) })
				executionOrder.push(`score:end:${article.id}`)
				activeScorerCalls--
				const map = new Map()
				for (const entry of topicEntries) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: 0.2, confidence: 0.9, reason: `Scored ${article.id}` })
				}
				return map
			}
		})
	})
	engine.addWatchedTopic("AAPL")
	engine.running = true
	const pBackfill = engine.backfillTopic("AAPL", { fetchFeeds: false, duration: "3d" })
	const pIngest = engine.ingestArticles([{
		id: "art_live_2",
		title: "Apple Live Ingest Catalyst",
		content: "Live news",
		source: "RSS (CNBC)",
		source_template: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		source_instance: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
		published_at: now - 1000
	}])
	const pPoll = engine.runPollCycle()
	await Promise.all([pBackfill, pIngest, pPoll])
	assert.equal(maxConcurrentScorerCalls, 1, "Pipeline operations must never interleave scorer evaluations concurrently")
	assert.deepEqual(executionOrder, [
		"score:start:art_hist_1",
		"score:end:art_hist_1",
		"score:start:art_live_2",
		"score:end:art_live_2",
		"poll:fetch",
		"score:start:art_poll_3",
		"score:end:art_poll_3"
	], "backfillTopic, ingestArticles, and runPollCycle must execute strictly sequentially in queue order")
	const logs = db.logs.list({ topicId: "AAPL", event: "analyzed" })
	assert.equal(logs.length, 3, "All 3 articles must be preserved in analyzed logs without backfill wiping live ingested logs")
	engine.stop()
})

