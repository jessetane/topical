import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { RssSource } from "../sources/rss.js"
import { Engine } from "../index.js"
import { createNotifier } from "../notify.js"
import * as topicsApi from "../api/topics.js"

test("backfillTopic and backfillUnevaluatedArticles suppress notification events by default and emit when notify: true", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	const user = db.users.findOrCreateByEmail("admin@example.com")
	db.users.grantCapability(user.id, "admin")
	db.users.grantCapability(user.id, "paid")
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons Companies",
		extends: "equity",
		meta: { tickers: ["ACI"] },
		synthesize: "Synthesize ACI narrative."
	})
	db.topics.upsert({
		id: "RETAIL_COMP",
		owner_id: "",
		name: "Retail Composite",
		dependencies: { ACI: 1.0 },
		synthesize: "Synthesize Retail Composite."
	})
	db.watchlists.create({
		user_id: user.id,
		name: "Retail Alerts",
		topics: ["ACI", "RETAIL_COMP"],
		triggers: { min_delta: 0.01, min_confidence: 0.0 },
		destinations: { emails: ["alerts@example.com"], webhooks: [] },
		delivery: { cadence: "realtime", debounce_ms: 5 }
	})
	const sentEmails = []
	const engine = new Engine({
		db,
		topics: ["ACI", "RETAIL_COMP"],
		engineConfig: { lazy_synthesis: false, synthesis_delta_threshold: 0.01, shift_threshold: 0.01, composite_shift_threshold: 0.01 },
		synthesizer: {
			synthesizeLeaf: async function() {
				return { thesis: "Synthesized leaf thesis", top_drivers: ["Driver 1"], confidence: 0.9 }
			},
			synthesizeComposite: async function() {
				return { thesis: "Synthesized composite thesis", top_drivers: ["Comp Driver 1"], confidence: 0.9 }
			}
		}
	})
	const notifier = createNotifier({
		db,
		debounceMs: 5,
		sendMail: async function(mail) {
			sentEmails.push(mail)
		}
	})
	notifier.attachToEngine(engine)
	const emittedEvents = []
	engine.addEventListener("analyzed", function(e) {
		emittedEvents.push({ type: "analyzed", detail: e.detail })
	})
	engine.addEventListener("synthesized", function(e) {
		emittedEvents.push({ type: "synthesized", detail: e.detail })
	})
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			const out = []
			for (const t of candidateTopics) {
				const prev = d.topicState.get(t.id, t.owner_id || "", { raw: true })
				const oldScore = prev ? prev.score : 0
				const newScore = Number((oldScore + 0.25).toFixed(2))
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: oldScore,
					new_score: newScore,
					score_delta: 0.25,
					confidence: 0.9,
					reason: `Scored ${article.id}`,
					created_at: article.published_at || Date.now()
				})
				const stateObj = {
					topic_id: t.id,
					owner_id: t.owner_id || "",
					score: newScore,
					confidence: 0.9,
					score_at_last_synthesis: oldScore,
					thesis: "Initial thesis"
				}
				d.topicState.upsert(stateObj)
				out.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: t.id,
					state: stateObj,
					analyzed: { old_score: oldScore, new_score: newScore, score_delta: 0.25, confidence: 0.9, reason: `Scored ${article.id}` },
					isShift: true,
					score_delta: 0.25,
					match: true
				})
			}
			return out
		}
	}
	const now = Date.now()
	db.articles.insert({
		id: "art_silent_1",
		title: "Albertsons Silent Backfill Article",
		content: "Silent backfill test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 3600000
	})
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d" })
	await notifier.flush()
	assert.equal(emittedEvents.length, 0, "backfillTopic must not emit analyzed/synthesized events by default")
	assert.equal(sentEmails.length, 0, "backfillTopic must not trigger watchlist notifications by default")
	db.articles.insert({
		id: "art_silent_2",
		title: "Albertsons Silent Evaluate Article",
		content: "Silent evaluate test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 1800000
	})
	await engine.backfillUnevaluatedArticles(["ACI"], { lookbackMs: 3 * 86400000 })
	await notifier.flush()
	assert.equal(emittedEvents.length, 0, "backfillUnevaluatedArticles must not emit events by default")
	assert.equal(sentEmails.length, 0, "backfillUnevaluatedArticles must not trigger notifications by default")
	db.articles.insert({
		id: "art_notify_1",
		title: "Albertsons Notify Backfill Article",
		content: "Notify backfill test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 900000
	})
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "3d", notify: true })
	await notifier.flush()
	assert.ok(emittedEvents.some(function(e) { return e.type === "analyzed" }), "backfillTopic with notify: true must emit analyzed events")
	assert.ok(emittedEvents.some(function(e) { return e.type === "synthesized" }), "backfillTopic with notify: true must emit synthesized events")
	assert.ok(sentEmails.length > 0, "backfillTopic with notify: true must trigger watchlist email notifications")
	emittedEvents.length = 0
	sentEmails.length = 0
	db.articles.insert({
		id: "art_notify_2",
		title: "Albertsons Notify Unevaluated Article",
		content: "Notify unevaluated test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 600000
	})
	await engine.backfillUnevaluatedArticles(["ACI"], { lookbackMs: 3 * 86400000, notify: true })
	await notifier.flush()
	assert.ok(emittedEvents.some(function(e) { return e.type === "analyzed" }), "backfillUnevaluatedArticles with notify: true must emit analyzed events")
	assert.ok(emittedEvents.some(function(e) { return e.type === "synthesized" }), "backfillUnevaluatedArticles with notify: true must emit synthesized events")
	assert.ok(sentEmails.length > 0, "backfillUnevaluatedArticles with notify: true must trigger watchlist notifications")
	emittedEvents.length = 0
	sentEmails.length = 0
	db.articles.insert({
		id: "art_notify_api",
		title: "Albertsons API Backfill Notify Article",
		content: "API backfill notify test",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 300000
	})
	await topicsApi.backfill({
		db,
		engine,
		actor: db.users.get(user.id),
		topic: "ACI",
		duration: "3d",
		fetch_feeds: false,
		notify: true
	})
	await notifier.flush()
	assert.ok(emittedEvents.some(function(e) { return e.type === "analyzed" }), "topics.backfill API with notify: true must emit analyzed events")
	assert.ok(sentEmails.length > 0, "topics.backfill API with notify: true must trigger watchlist notifications")
	notifier.clear()
	engine.stop()
	db.close()
})

test("backfillTopic with notify: true notifies only newly matched missed articles and never re-evaluates unscored prior matches", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	const user = db.users.findOrCreateByEmail("art@example.com")
	db.users.grantCapability(user.id, "paid")
	db.topics.upsert({
		id: "ART_SHOWS",
		owner_id: user.id,
		name: "Art Shows",
		sources: ["https://hyperallergic.com/feed/"],
		match: "Match gallery shows.",
		extract: { venue: "string" }
	})
	db.topics.upsert({
		id: "ACI",
		owner_id: "",
		name: "Albertsons",
		extends: "equity",
		meta: { tickers: ["ACI"] }
	})
	const qArt = `${user.id}/ART_SHOWS`
	const evaluatedPairs = []
	const emittedArticleIds = []
	const engine = new Engine({ db, topics: [qArt, "ACI"] })
	engine.addEventListener("analyzed", function(e) {
		emittedArticleIds.push(`${e.detail.topic}:${e.detail.article?.id}`)
	})
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			const out = []
			for (const t of candidateTopics) {
				const qId = t.owner_id ? `${t.owner_id}/${t.id}` : t.id
				evaluatedPairs.push(`${qId}:${article.id}`)
				const scored = Boolean(t.score || t.extends === "equity")
				const prev = d.topicState.get(t.id, t.owner_id || "", { raw: true })
				const oldScore = scored ? (prev ? prev.score : 0) : null
				const newScore = scored ? Number((oldScore + 0.2).toFixed(2)) : null
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: oldScore,
					new_score: newScore,
					score_delta: scored ? 0.2 : null,
					confidence: 0.9,
					reason: `Matched ${article.id}`,
					entities: scored ? null : { venue: "Chelsea" },
					created_at: Date.now()
				})
				let stateObj = null
				if (scored) {
					stateObj = { topic_id: t.id, owner_id: t.owner_id || "", score: newScore, confidence: 0.9, updated_at: article.published_at }
					d.topicState.upsert(stateObj)
				}
				out.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: qId,
					state: stateObj,
					analyzed: { old_score: oldScore, new_score: newScore, score_delta: scored ? 0.2 : null, confidence: 0.9, reason: `Matched ${article.id}`, entities: scored ? null : { venue: "Chelsea" } },
					isShift: scored,
					score_delta: scored ? 0.2 : null,
					match: true
				})
			}
			return out
		}
	}
	const now = Date.now()
	db.articles.insert({
		id: "art_missed_older",
		title: "This Week in Chelsea Galleries",
		content: "Five painting shows open Thursday.",
		source: "RSS (Hyperallergic)",
		source_template: "https://hyperallergic.com/feed/",
		source_instance: "https://hyperallergic.com/feed/",
		published_at: now - 7200000
	})
	db.articles.insert({
		id: "art_already_matched",
		title: "Tribeca Solo Show Opens",
		content: "Solo exhibition in Tribeca.",
		source: "RSS (Hyperallergic)",
		source_template: "https://hyperallergic.com/feed/",
		source_instance: "https://hyperallergic.com/feed/",
		published_at: now - 3600000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_already_matched",
		topic_id: "ART_SHOWS",
		owner_id: user.id,
		confidence: 0.95,
		reason: "Already matched earlier",
		entities: { venue: "Tribeca" },
		created_at: now - 3500000
	})
	db.topicState.setLastRoutedSeq("ART_SHOWS", user.id, 999)
	await engine.backfillTopic(qArt, { fetchFeeds: false, duration: "1d", notify: true })
	assert.deepEqual(evaluatedPairs, [`${qArt}:art_missed_older`], "Unscored topic backfill must only evaluate missed unanalyzed articles without deleting/re-evaluating prior matches")
	assert.deepEqual(emittedArticleIds, [`${qArt}:art_missed_older`], "Unscored topic backfill with notify: true must only emit notifications for newly matched articles")
	evaluatedPairs.length = 0
	emittedArticleIds.length = 0
	db.articles.insert({
		id: "aci_missed_older",
		title: "ACI Earlier Filing",
		content: "Earlier filing.",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 7200000
	})
	db.articles.insert({
		id: "aci_already_matched",
		title: "ACI Later Earnings",
		content: "Later earnings.",
		source: "Yahoo Finance RSS",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=ACI&region=US&lang=en-US",
		published_at: now - 3600000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "aci_already_matched",
		topic_id: "ACI",
		owner_id: "",
		old_score: 0,
		new_score: 0.2,
		score_delta: 0.2,
		confidence: 0.9,
		reason: "Already matched ACI",
		created_at: now - 3500000
	})
	db.topicState.upsert({ topic_id: "ACI", owner_id: "", score: 0.2, confidence: 0.9, last_routed_seq: 999, updated_at: now - 3600000 })
	await engine.backfillTopic("ACI", { fetchFeeds: false, duration: "1d", notify: true })
	assert.deepEqual(evaluatedPairs, ["ACI:aci_missed_older", "ACI:aci_already_matched"], "Scored topic backfill must still replay newer matched articles chronologically for score math")
	assert.deepEqual(emittedArticleIds, ["ACI:aci_missed_older"], "Scored topic backfill with notify: true must suppress duplicate analyzed notifications for previously matched articles")
	engine.stop()
	db.close()
})

test("backfillTopic advances last_routed_seq past capped older articles with higher rowid and preserves higher watermarks so poll cycles never trickle-evaluate skipped history", async function() {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	db.topics.upsert({
		id: "energy",
		owner_id: "",
		name: "Global Energy Markets",
		extends: "theme",
		sources: ["https://feeds.example.com/energy.xml"]
	})
	const now = Date.now()
	// Simulate RSS feed ingestion where newest articles by published_at are inserted FIRST (lower rowid/seq = 1, 2)
	// and older articles in the 3-day window are inserted LAST (higher rowid/seq = 3, 4, 5).
	db.articles.insert({
		id: "art_newest_1",
		title: "Crude oil inventories drop 5M barrels today",
		content: "EIA reports sharp draw today",
		source: "RSS",
		source_template: "https://feeds.example.com/energy.xml",
		source_instance: "https://feeds.example.com/energy.xml",
		published_at: now - 1 * 3600000
	})
	db.articles.insert({
		id: "art_newest_2",
		title: "OPEC+ extends voluntary production cuts",
		content: "Cartel maintains output ceiling",
		source: "RSS",
		source_template: "https://feeds.example.com/energy.xml",
		source_instance: "https://feeds.example.com/energy.xml",
		published_at: now - 2 * 3600000
	})
	for (let i = 1; i <= 3; i++) {
		db.articles.insert({
			id: `art_older_skipped_${i}`,
			title: `Older Energy Commentary ${i}`,
			content: `Historical commentary from 2 days ago ${i}`,
			source: "RSS",
			source_template: "https://feeds.example.com/energy.xml",
			source_instance: "https://feeds.example.com/energy.xml",
			published_at: now - (48 + i) * 3600000
		})
	}
	const evaluatedIds = []
	const engine = new Engine({ db })
	engine.scorer = {
		provider: { name: "MockScorer" },
		evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
			evaluatedIds.push(article.id)
			const out = []
			for (const t of candidateTopics) {
				d.logs.insert({
					event: "analyzed",
					article_id: article.id,
					topic_id: t.id,
					owner_id: t.owner_id || "",
					old_score: 0,
					new_score: 0.2,
					score_delta: 0.2,
					confidence: 0.9,
					reason: `Scored ${article.id}`,
					created_at: article.published_at
				})
				const stateObj = { topic_id: t.id, owner_id: t.owner_id || "", score: 0.2, confidence: 0.9, thesis: "Thesis" }
				d.topicState.upsert(stateObj)
				out.push({
					topicId: t.id,
					ownerId: t.owner_id || "",
					qualifiedId: t.id,
					state: stateObj,
					analyzed: { old_score: 0, new_score: 0.2, score_delta: 0.2, confidence: 0.9, reason: `Scored ${article.id}` },
					isShift: true,
					score_delta: 0.2,
					match: true
				})
			}
			return out
		}
	}
	// 1. Run backfillTopic with maxArticles: 2 -> selects only the 2 newest articles (seq 1 and seq 2)
	await engine.backfillTopic("energy", { fetchFeeds: false, duration: "3d", maxArticles: 2 })
	assert.deepEqual(evaluatedIds, ["art_newest_2", "art_newest_1"], "backfillTopic must only evaluate the 2 newest articles")
	const stateAfterBackfill = db.topicState.get("energy", "", { raw: true })
	assert.equal(stateAfterBackfill.last_routed_seq, 5, "last_routed_seq must advance to maxSeqAtBackfill (5) even though capped older articles had higher seqs 3..5")
	// 2. Subsequent poll cycle calling backfillUnevaluatedArticles must NOT trickle-evaluate the capped older articles (seq 3..5)!
	evaluatedIds.length = 0
	const pollRes = await engine.backfillUnevaluatedArticles(["energy"], { lookbackMs: 7 * 86400000 })
	assert.equal(pollRes.evaluated, 0, "Subsequent poll cycle must not trickle-evaluate older articles that were capped out by backfillTopic")
	assert.equal(evaluatedIds.length, 0)
	// 3. Even if topic_state had a higher pre-existing last_routed_seq (e.g. 900 from later non-matching articles),
	// a successful backfillTopic replay must NEVER rewind last_routed_seq below 900.
	db.topicState.setLastRoutedSeq("energy", "", 900)
	db.articles.insert({
		id: "art_mid_window_new",
		title: "Mid-window discovered article",
		content: "Discovered catalyst",
		source: "RSS",
		source_template: "https://feeds.example.com/energy.xml",
		source_instance: "https://feeds.example.com/energy.xml",
		published_at: now - 3 * 3600000
	})
	await engine.backfillTopic("energy", { fetchFeeds: false, duration: "3d", maxArticles: 1 })
	const stateAfterReplay = db.topicState.get("energy", "", { raw: true })
	assert.equal(stateAfterReplay.last_routed_seq, 900, "Successful backfillTopic must never rewind a higher pre-existing last_routed_seq")
	// 4. If the very first candidate article (seq = 1) fails during evaluation, last_routed_seq is rewound to 0
	db.topics.upsert({
		id: "first_fail_topic",
		owner_id: "",
		name: "First Fail Topic",
		extends: "theme",
		sources: ["https://feeds.example.com/energy.xml"]
	})
	db.topicState.setLastRoutedSeq("first_fail_topic", "", 50)
	engine.scorer.evaluateArticleAcrossTopics = async function() {
		throw new Error("Immediate LLM failure on first article")
	}
	await engine.backfillTopic("first_fail_topic", { fetchFeeds: false, duration: "3d", maxArticles: 1 })
	const stateAfterFirstFail = db.topicState.get("first_fail_topic", "", { raw: true })
	assert.equal(stateAfterFirstFail.last_routed_seq, 0, "When seq 1 fails and no prior article succeeded, last_routed_seq must rewind to 0")
	engine.stop()
	db.close()
})

test("backfillTopic skips force-fetching and re-evaluating warm active subscribed themes while preserving Stage-2 cross-pollination and cold-theme backfill", async function() {
	const db = createDb(":memory:")
	const user = db.users.findOrCreateByEmail("curator@example.com", { capabilities: ["paid"] })
	db.topics.upsert({
		id: "WARM_THEME",
		owner_id: "",
		name: "Warm Active Theme",
		is_public: 1,
		sources: ["https://feeds.example.com/warm-theme.xml"],
		score: "Score warm theme."
	})
	db.topics.upsert({
		id: "COLD_THEME",
		owner_id: "",
		name: "Cold Idle Theme",
		is_public: 1,
		sources: ["https://feeds.example.com/cold-theme.xml"],
		score: "Score cold theme."
	})
	db.topics.upsert({
		id: "GALLERY_RADAR",
		owner_id: user.id,
		name: "Gallery Radar",
		is_public: 0,
		sources: ["https://feeds.example.com/gallery-direct.xml"],
		themes: ["WARM_THEME", "COLD_THEME"],
		score: "Score gallery radar."
	})
	const now = Date.now()
	db.watchlists.create({ user_id: user.id, name: "Active Theme Watch", topics: ["WARM_THEME"], is_active: true })
	db.articles.insert({
		id: "art_warm_matched",
		title: "Biennale Announces Major Pavilion Expansion",
		content: "Curators unveiled twelve new commissions.",
		source: "RSS",
		source_template: "https://feeds.example.com/warm-theme.xml",
		source_instance: "https://feeds.example.com/warm-theme.xml",
		published_at: now - 3600000
	})
	db.logs.insert({
		event: "analyzed",
		article_id: "art_warm_matched",
		topic_id: "WARM_THEME",
		owner_id: "",
		old_score: 0,
		new_score: 0.4,
		score_delta: 0.4,
		confidence: 0.9,
		created_at: now - 3500000
	})
	db.topicState.upsert({ topic_id: "WARM_THEME", owner_id: "", score: 0.4, confidence: 0.9, last_routed_seq: 10, updated_at: now - 3600000 })
	const fetchedUrls = []
	const mockSource = {
		name: "MockSource",
		sourceId: "RSS",
		allowDomainMatch: true,
		matchesUrl: RssSource.matchesUrl,
		fetchArticles: async function({ specs }) {
			fetchedUrls.push(specs.map(function(s) { return s.url }))
			if (specs.some(function(s) { return s.url.includes("cold-theme.xml") })) {
				return [{
					id: "art_cold_fetched",
					title: "Museum Acquires Landmark Sculpture Collection",
					content: "Acquisition adds 40 works.",
					source: "RSS",
					source_template: "https://feeds.example.com/cold-theme.xml",
					source_instance: "https://feeds.example.com/cold-theme.xml",
					published_at: now - 1800000
				}]
			}
			return []
		}
	}
	const evaluatedPairs = []
	const engine = new Engine({ db, sources: [mockSource], synthesizer: { synthesizeLeaf: async function() { return null }, synthesizeComposite: async function() { return null } } })
	engine.scorer.provider = {
		name: "MockJev",
		evaluateArticleMultiTopic: async function(art, list) {
			const out = new Map()
			for (const item of list) {
				evaluatedPairs.push(`${item.qualifiedTopic}:${art.id}`)
				out.set(item.qualifiedTopic, { match: true, score_delta: 0.25, confidence: 0.85, metadata_json: { jev: { noul: 0.8 } } })
			}
			return out
		}
	}
	const qGallery = `${user.id}/GALLERY_RADAR`
	const bfRes = await engine.backfillTopic(qGallery, { fetchFeeds: true, duration: "24h" })
	assert.deepEqual(fetchedUrls[0].sort(), ["https://feeds.example.com/cold-theme.xml", "https://feeds.example.com/gallery-direct.xml"].sort(), "backfillTopic must skip force-fetching warm active WARM_THEME while still fetching COLD_THEME and target leaf")
	assert.equal(evaluatedPairs.some(function(p) { return p.startsWith("WARM_THEME:") }), false, "backfillTopic must not rewind or re-evaluate warm active subscribed theme")
	assert.ok(evaluatedPairs.includes(`${qGallery}:art_warm_matched`), "backfillTopic must still Stage-2 cross-pollinate existing matches from skipped warm theme")
	assert.ok(evaluatedPairs.includes("COLD_THEME:art_cold_fetched") && evaluatedPairs.includes(`${qGallery}:art_cold_fetched`), "backfillTopic must fetch and cross-pollinate cold subscribed theme")
	assert.ok(bfRes.state.score > 0)
	fetchedUrls.length = 0
	await engine.backfillTopic("WARM_THEME", { fetchFeeds: true, duration: "24h" })
	assert.deepEqual(fetchedUrls[0], ["https://feeds.example.com/warm-theme.xml"], "Direct backfillTopic on WARM_THEME itself must still fetch and backfill WARM_THEME")
	engine.stop()
	db.close()
})

test("reloadWatchlists batches newly activated cold leaves over 24h once (notify: false) without routeArticles clobbering on busy multi-topic servers", async function() {
	const db = createDb(":memory:")
	const user = db.users.findOrCreateByEmail("reader@example.com", { capabilities: ["paid"] })
	const liveFeedUrl = "https://civic.example.org/live-civic.xml"
	const coldFeedA = "https://architecture.example.net/daily.xml"
	const coldFeedB = "https://transit.example.com/policy.xml"
	db.topics.upsert({
		id: "LIVE_CIVIC",
		owner_id: "",
		name: "Live Civic Feed",
		is_public: 1,
		sources: [{ url: liveFeedUrl, max_interval_ms: 120000 }],
		score: "Score civic developments."
	})
	db.topics.upsert({
		id: "URBAN_DESIGN",
		owner_id: user.id,
		name: "Urban Design",
		is_public: 0,
		sources: [{ url: coldFeedA, max_interval_ms: 120000 }],
		score: "Score urban design developments."
	})
	db.topics.upsert({
		id: "TRANSIT_POLICY",
		owner_id: user.id,
		name: "Transit Policy",
		is_public: 0,
		sources: [{ url: coldFeedB, max_interval_ms: 120000 }],
		score: "Score transit policy developments."
	})
	const qDesign = `${user.id}/URBAN_DESIGN`
	const qTransit = `${user.id}/TRANSIT_POLICY`
	db.topics.upsert({
		id: "CITY_INDEX",
		owner_id: user.id,
		name: "City Composite Index",
		is_public: 0,
		dependencies: { [qDesign]: 0.5, [qTransit]: 0.5 }
	})
	const qIndex = `${user.id}/CITY_INDEX`
	const now = Date.now()
	db.topicState.upsert({ topic_id: "LIVE_CIVIC", owner_id: "", score: 0.1, confidence: 0.8, last_routed_seq: 1, updated_at: now - 600000 })
	db.watchlists.create({ user_id: user.id, name: "Existing Live Watch", topics: ["LIVE_CIVIC"], is_active: true })
	const oneMinAgoIso = new Date(now - 60000).toUTCString()
	const eightHoursAgoIso = new Date(now - 8 * 3600000).toUTCString()
	const thirtySixHoursAgoIso = new Date(now - 36 * 3600000).toUTCString()
	const originalFetch = globalThis.fetch
	let coldFetchCount = 0
	globalThis.fetch = async function(url) {
		const u = String(url)
		if (u === liveFeedUrl) {
			return {
				status: 200,
				ok: true,
				headers: { get: function() { return null } },
				text: async function() {
					return `<rss version="2.0"><channel><title>Live Civic</title>
						<item><title>Fresh Municipal Budget Vote Minutes Ago</title><link>https://example.com/civic-1m</link><description>Fresh civic item</description><pubDate>${oneMinAgoIso}</pubDate></item>
					</channel></rss>`
				}
			}
		}
		coldFetchCount++
		const slug = u === coldFeedA ? "design" : "transit"
		return {
			status: 200,
			ok: true,
			headers: { get: function() { return null } },
			text: async function() {
				return `<rss version="2.0"><channel><title>${slug}</title>
					<item><title>City Council Approves Waterfront ${slug} Corridor</title><link>https://example.com/${slug}-8h</link><description>Eight-hour-old ${slug} approval</description><pubDate>${eightHoursAgoIso}</pubDate></item>
					<item><title>Older Hearing Recap ${slug} Two Days Ago</title><link>https://example.com/${slug}-36h</link><description>Thirty-six-hour-old ${slug} item</description><pubDate>${thirtySixHoursAgoIso}</pubDate></item>
				</channel></rss>`
			}
		}
	}
	try {
		const coldAnalyzedEvents = []
		const engine = new Engine({
			db,
			sources: [new RssSource()],
			synthesizer: { synthesizeLeaf: async function() { return null }, synthesizeComposite: async function() { return null } }
		})
		engine.addEventListener("analyzed", function(e) {
			if (e.detail.topic !== "LIVE_CIVIC") coldAnalyzedEvents.push(e.detail)
		})
		engine.scorer.provider = {
			name: "MockJev",
			evaluateArticleMultiTopic: async function(art, list) {
				const out = new Map()
				for (const item of list) {
					out.set(item.qualifiedTopic, { match: true, score_delta: 0.35, confidence: 0.9 })
				}
				return out
			}
		}
		engine.running = true
		const pollPromise = engine.runPollCycle()
		const wl = db.watchlists.create({ user_id: user.id, name: "Design + Composite Radar", topics: [qDesign, qIndex], is_active: true })
		await engine.reloadWatchlists()
		await pollPromise
		await engine._enqueuePipeline(function() {})
		const designState = db.topicState.get("URBAN_DESIGN", user.id)
		const transitState = db.topicState.get("TRANSIT_POLICY", user.id)
		const indexState = db.topicState.get("CITY_INDEX", user.id)
		assert.ok(designState && designState.score > 0, "Cold leaf listed before its composite must still warm over 24h despite concurrent live routeArticles()")
		assert.ok(transitState && transitState.score > 0, "Remaining cold constituent leaf of newly watched composite must also warm over 24h")
		assert.ok(indexState && indexState.score > 0, "Newly watched composite must automatically roll up from warmed constituent leaves")
		const designLogs = db.logs.list({ topicId: "URBAN_DESIGN", ownerId: user.id, event: "analyzed", includeArticle: true })
		assert.equal(designLogs.length, 1, "24h auto-warm must ingest 8h-old item and exclude 36h-old item")
		assert.equal(coldAnalyzedEvents.length, 0, "Initial 24h auto-warm and composite rollup must run silently with notify: false")
		const fetchesAfterWarm = coldFetchCount
		db.watchlists.update(wl.id, { is_active: false })
		await engine.reloadWatchlists()
		db.watchlists.update(wl.id, { is_active: true })
		await engine.reloadWatchlists()
		await engine._enqueuePipeline(function() {})
		assert.equal(coldFetchCount, fetchesAfterWarm, "Re-enabling watchlist on already-warmed leaves must not re-trigger backfill")
		engine.stop()
	} finally {
		globalThis.fetch = originalFetch
	}
})

test("Engine: failed theme holds back only its subscribers, caught-up topics skip incomplete query, and poll respects max_backfill_articles", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({ id: "WATER_THEME", owner_id: "", name: "Water Policy", extends: "theme", match: "Match water policy", score: "Score water policy" })
	db.topics.upsert({ id: "CITY_INFRA", owner_id: "", name: "City Infra", themes: ["WATER_THEME"], match: "Match infra", score: "Score infra" })
	db.topics.upsert({ id: "MUSEUM_ARTS", owner_id: "", name: "Museum Arts", sources: ["rss://example.com/arts"], match: "Match arts", score: "Score arts" })
	const art = db.articles.insert({
		id: "art_water_1",
		title: "Regional water council approves pipeline upgrades",
		content: "Council voted on municipal reservoir standards.",
		published_at: now - 1000
	})
	const insertedArt = { ...art, seq: 1 }
	let failTheme = true
	const engine = new Engine({
		db,
		sources: [],
		topics: ["WATER_THEME", "CITY_INFRA", "MUSEUM_ARTS"],
		backfillRetryCooldownMs: 0,
		synthesizer: { synthesizeLeaf: async function() { return null }, synthesizeComposite: async function() { return null } }
	})
	engine.scorer.provider = {
		name: "MockJev",
		evaluateArticleMultiTopic: async function(article, list) {
			const out = new Map()
			for (const item of list) {
				if (item.qualifiedTopic === "WATER_THEME" && failTheme) {
					throw new Error("Simulated transient theme error")
				}
				out.set(item.qualifiedTopic, { match: true, score_delta: 0.25, confidence: 0.9 })
			}
			return out
		}
	}
	await engine.routeArticles([insertedArt])
	const themeStateAfterFail = db.topicState.get("WATER_THEME", "", { raw: true })
	const subStateAfterFail = db.topicState.get("CITY_INFRA", "", { raw: true })
	const unrelatedStateAfterFail = db.topicState.get("MUSEUM_ARTS", "", { raw: true })
	assert.equal(Number(themeStateAfterFail?.last_routed_seq || 0), 0, "Failed theme must hold back last_routed_seq")
	assert.equal(Number(subStateAfterFail?.last_routed_seq || 0), 0, "Subscriber of failed theme must hold back last_routed_seq")
	assert.equal(Number(unrelatedStateAfterFail?.last_routed_seq || 0), 1, "Unrelated topic must advance last_routed_seq when another theme fails")
	failTheme = false
	await engine.backfillUnevaluatedArticles()
	assert.equal(Number(db.topicState.get("WATER_THEME", "", { raw: true })?.last_routed_seq || 0), 1)
	assert.equal(Number(db.topicState.get("CITY_INFRA", "", { raw: true })?.last_routed_seq || 0), 1)
	assert.equal(Number(db.topicState.get("MUSEUM_ARTS", "", { raw: true })?.last_routed_seq || 0), 1)
	let incompleteQueries = 0
	const origGetIncomplete = db.logs.getIncompleteArticlesForTopic.bind(db.logs)
	db.logs.getIncompleteArticlesForTopic = function(topic, opts) {
		incompleteQueries++
		return origGetIncomplete(topic, opts)
	}
	await engine.backfillUnevaluatedArticles()
	assert.equal(incompleteQueries, 0, "Caught-up topics (last_routed_seq >= maxSeq) must skip getIncompleteArticlesForTopic")
	const art2 = db.articles.insert({
		id: "art_water_2",
		title: "Reservoir expansion enters phase two",
		content: "Municipal engineers confirmed schedule.",
		published_at: now
	})
	let capturedMaxArticles = null
	db.logs.getIncompleteArticlesForTopic = function(topic, opts) {
		capturedMaxArticles = opts?.maxArticles
		return origGetIncomplete(topic, opts)
	}
	engine.running = true
	await engine.runPollCycle()
	assert.equal(capturedMaxArticles, engine.engineConfig.max_backfill_articles, "Scheduled poll backfill must use max_backfill_articles")
	db.logs.getIncompleteArticlesForTopic = origGetIncomplete
	db.topicState.setLastRoutedSeq("WATER_THEME", "", 0)
	db.sqlite.prepare("DELETE FROM logs WHERE article_id = ? AND topic_id = ?").run("art_water_1", "WATER_THEME")
	db.topics.upsert({ id: "LAGGING_SRC", owner_id: "", name: "Lagging Src", sources: ["rss://example.com/lag"], match: "Match lag", score: "Score lag" })
	db.topicState.setLastRoutedSeq("CITY_INFRA", "", 2)
	failTheme = true
	await engine.backfillUnevaluatedArticles(["WATER_THEME", "CITY_INFRA", "LAGGING_SRC"])
	assert.equal(Number(db.topicState.get("CITY_INFRA", "", { raw: true })?.last_routed_seq || 0), 2, "Caught-up subscriber must keep its watermark when another topic backfills a failing theme")
	engine.stop()
	db.close()
})

test("Engine: backfill holds last_routed_seq below cooldown-skipped articles when later articles succeed", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({ id: "URBAN_TRANSIT", owner_id: "", name: "Urban Transit", sources: ["rss://example.com/transit"], match: "Match transit", score: "Score transit" })
	db.articles.insert({ id: "art_cd_1", title: "Line one delayed", content: "Signal fault.", source_instance: "rss://example.com/transit", sources: ["rss://example.com/transit"], published_at: now - 2000 })
	let failFirst = true
	const engine = new Engine({
		db,
		sources: [],
		topics: ["URBAN_TRANSIT"],
		backfillRetryCooldownMs: 60000,
		synthesizer: { synthesizeLeaf: async function() { return null }, synthesizeComposite: async function() { return null } }
	})
	engine.scorer.provider = {
		name: "MockJev",
		evaluateArticleMultiTopic: async function(article) {
			if (article.id === "art_cd_1" && failFirst) throw new Error("Transient fail")
			return new Map([["URBAN_TRANSIT", { match: true, score_delta: 0.2, confidence: 0.8 }]])
		}
	}
	await engine.backfillUnevaluatedArticles(["URBAN_TRANSIT"])
	assert.equal(Number(db.topicState.get("URBAN_TRANSIT", "", { raw: true })?.last_routed_seq || 0), 0)
	db.articles.insert({ id: "art_cd_2", title: "New tram cars arrive", content: "Fleet delivery.", source_instance: "rss://example.com/transit", sources: ["rss://example.com/transit"], published_at: now - 1000 })
	await engine.backfillUnevaluatedArticles(["URBAN_TRANSIT"])
	assert.equal(Number(db.topicState.get("URBAN_TRANSIT", "", { raw: true })?.last_routed_seq || 0), 0, "Watermark must stay below seq 1 while art_cd_1 is in retry cooldown")
	failFirst = false
	engine.failedEvaluations.get("URBAN_TRANSIT:art_cd_1").lastAttemptAt = now - 120000
	await engine.backfillUnevaluatedArticles(["URBAN_TRANSIT"])
	assert.equal(Number(db.topicState.get("URBAN_TRANSIT", "", { raw: true })?.last_routed_seq || 0), 1, "Watermark advances once cooled-down article succeeds")
	assert.equal(db.logs.list({ topicId: "URBAN_TRANSIT", event: "analyzed" }).length, 2, "Both articles must have analyzed logs without permanently skipping cooled-down seq 1")
	engine.stop()
	db.close()
})
