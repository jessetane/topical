import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { calculateTier1Rollup, needsSynthesis, synthesizeAndPersistLeaf } from "../composite.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"

test("Engine: batch cascade rollup computes pure weighted rollup, emits a single shift log per composite per batch, and propagates across ranks", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "OIL", owner_id: "", name: "Crude Oil", extends: "theme" })
	db.topics.upsert({ id: "XOM", owner_id: "", name: "Exxon", extends: "equity", meta: { tickers: ["XOM"] } })
	db.topics.upsert({ id: "GEO", owner_id: "", name: "Geopolitics", extends: "theme" })
	db.topics.upsert({
		id: "ENERGY_COMP",
		owner_id: "",
		name: "Energy Composite",
		dependencies: {
			"OIL": 0.5,
			"XOM": 0.5
		}
	})
	db.topics.upsert({
		id: "ALL_ENERGY_COMP",
		owner_id: "",
		name: "All Energy Composite",
		dependencies: {
			"ENERGY_COMP": 0.8,
			"GEO": 0.2
		}
	})
	const t0 = 1700000000000
	const art1 = { id: "art_oil_strike", title: "Oil Supply Disruption", content: "Disruption", published_at: t0 + 1000 }
	const art2 = { id: "art_xom_earnings", title: "Exxon Earnings Beat", content: "Record profit", published_at: t0 + 2000 }
	db.articles.insert(art1)
	db.articles.insert(art2)
	db.logs.insert({ event: "analyzed", article_id: "art_oil_strike", topic_id: "OIL", owner_id: "", old_score: 0.0, new_score: 0.60, score_delta: 0.60, created_at: t0 + 1000 })
	db.logs.insert({ event: "analyzed", article_id: "art_xom_earnings", topic_id: "XOM", owner_id: "", old_score: 0.0, new_score: 0.80, score_delta: 0.80, created_at: t0 + 2000 })
	db.topicState.upsert({ topic_id: "OIL", owner_id: "", score: 0.60, confidence: 0.9, last_article_id: "art_oil_strike" })
	db.topicState.upsert({ topic_id: "XOM", owner_id: "", score: 0.80, confidence: 0.9, last_article_id: "art_xom_earnings" })
	db.topicState.upsert({ topic_id: "GEO", owner_id: "", score: 0.0, confidence: 0.8, last_article_id: null })
	const engine = new Engine({
		db,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("OIL")
	engine.watchedTopics.add("XOM")
	engine.watchedTopics.add("GEO")
	engine.watchedTopics.add("ENERGY_COMP")
	engine.watchedTopics.add("ALL_ENERGY_COMP")
	await engine.executeCascadeRollupAndSynthesis(["OIL", "XOM"], [art1, art2])
	const compState = db.topicState.get("ENERGY_COMP", "")
	assert.ok(compState)
	assert.equal(compState.score, 0.70)
	const compShifts = db.logs.getRecentForTopic("ENERGY_COMP", "", 10)
	assert.equal(compShifts.length, 1)
	assert.equal(compShifts[0].new_score, 0.70)
	assert.equal(compShifts[0].article_id, null)
	assert.deepEqual(compShifts[0].metadata_json?.trigger_article_ids, ["art_oil_strike", "art_xom_earnings"])
	const allCompState = db.topicState.get("ALL_ENERGY_COMP", "")
	assert.ok(allCompState)
	assert.equal(allCompState.score, 0.56)
	const allCompShifts = db.logs.getRecentForTopic("ALL_ENERGY_COMP", "", 10)
	assert.equal(allCompShifts.length, 1)
	assert.equal(allCompShifts[0].new_score, 0.56)
	assert.equal(allCompShifts[0].article_id, null)
	assert.deepEqual(allCompShifts[0].metadata_json?.trigger_article_ids, ["art_oil_strike", "art_xom_earnings"])
})

test("Engine: backfillUnevaluatedArticles passes candidate articles through cascade rollup", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "OIL", owner_id: "", name: "Crude Oil", extends: "theme", sources: ["finnhub_general"] })
	db.topics.upsert({ id: "GEO", owner_id: "", name: "Geopolitics", extends: "theme", sources: ["finnhub_general"] })
	db.topics.upsert({
		id: "MACRO_ENERGY",
		owner_id: "",
		name: "Macro Energy",
		dependencies: {
			"OIL": 0.5,
			"GEO": 0.5
		}
	})
	const art = { id: "art_bf_1", title: "Global Oil & Geopolitics Shock", content: "Crisis", source: "Finnhub News", source_template: "finnhub_general", source_instance: "finnhub_general", published_at: Date.now() - 5000 }
	db.articles.insert(art)
	const engine = new Engine({
		db,
		scorer: {
			concurrency: 1,
			provider: "native",
			evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
				const results = []
				for (const topic of candidateTopics) {
					const qId = topic.owner_id ? `${topic.owner_id}/${topic.id}` : topic.id
					d.logs.insert({
						event: "analyzed",
						article_id: article.id,
						topic_id: topic.id,
						owner_id: topic.owner_id || "",
						old_score: 0.0,
						new_score: 0.60,
						score_delta: 0.60,
						confidence: 0.9,
						reason: `Shift on ${qId}`,
						created_at: article.published_at
					})
					d.topicState.upsert({
						topic_id: topic.id,
						owner_id: topic.owner_id || "",
						score: 0.60,
						confidence: 0.9,
						last_article_id: article.id,
						updated_at: Date.now()
					})
					results.push({
						topicId: topic.id,
						ownerId: topic.owner_id || "",
						qualifiedId: qId,
						state: d.topicState.get(topic.id, topic.owner_id || ""),
						score_delta: 0.60,
						isShift: true,
						match: true
					})
				}
				return results
			}
		},
		synthesizer: {
			concurrency: 1,
			synthesizeComposite: async function() { return { failed: true } }
		},
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("OIL")
	engine.watchedTopics.add("GEO")
	engine.watchedTopics.add("MACRO_ENERGY")
	const leafTopics = [db.topics.get("OIL", ""), db.topics.get("GEO", "")]
	await engine.backfillUnevaluatedArticles(leafTopics, { lookbackMs: 86400000, maxArticles: 5 })
	const compState = db.topicState.get("MACRO_ENERGY", "")
	assert.ok(compState)
	assert.equal(compState.score, 0.60)
	const shifts = db.logs.getRecentForTopic("MACRO_ENERGY", "", 10)
	assert.equal(shifts.length, 1)
	assert.equal(shifts[0].new_score, 0.60)
})

test("Engine: cascade rollup does not let historical evaluations on untouched leaves clobber current scores", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_FRESH", owner_id: "", name: "Fresh Leaf", extends: "equity", meta: { tickers: ["LEAF_FRESH"] } })
	db.topics.upsert({ id: "LEAF_UNTOUCHED", owner_id: "", name: "Untouched Leaf", extends: "equity", meta: { tickers: ["LEAF_UNTOUCHED"] } })
	db.topics.upsert({
		id: "TEST_PAIR_COMP",
		owner_id: "",
		name: "Test Pair Composite",
		dependencies: {
			"LEAF_FRESH": 0.5,
			"LEAF_UNTOUCHED": 0.5
		}
	})
	db.topicState.upsert({ topic_id: "LEAF_UNTOUCHED", owner_id: "", score: 0.80, confidence: 0.9, last_article_id: "art_recent" })
	db.topicState.upsert({ topic_id: "LEAF_FRESH", owner_id: "", score: 0.40, confidence: 0.9, last_article_id: "art_fresh_1" })
	const artShared = { id: "art_shared_hist", title: "Shared Old Article", published_at: 1700000001000 }
	db.articles.insert(artShared)
	db.logs.insert({ event: "analyzed", article_id: "art_shared_hist", topic_id: "LEAF_UNTOUCHED", owner_id: "", old_score: 0.05, new_score: 0.10, score_delta: 0.05, created_at: 1700000001000 })
	db.logs.insert({ event: "analyzed", article_id: "art_shared_hist", topic_id: "LEAF_FRESH", owner_id: "", old_score: 0.20, new_score: 0.40, score_delta: 0.20, created_at: 1700000001000 })
	const engine = new Engine({
		db,
		engineConfig: { synthesizer: { drift_threshold: 0.5, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("LEAF_FRESH")
	engine.watchedTopics.add("LEAF_UNTOUCHED")
	engine.watchedTopics.add("TEST_PAIR_COMP")
	await engine.executeCascadeRollupAndSynthesis(["LEAF_FRESH"], [artShared])
	const compState = db.topicState.get("TEST_PAIR_COMP", "")
	assert.ok(compState)
	assert.equal(compState.factor_attribution["LEAF_UNTOUCHED"].score, 0.80)
	assert.equal(compState.score, 0.60)
})

test("Engine: cascade rollup broadcasts synthesized event when composite state is updated", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_X", owner_id: "", name: "Leaf X", extends: "equity", meta: { tickers: ["LEAF_X"] } })
	db.topics.upsert({
		id: "COMP_EVENT_TEST",
		owner_id: "",
		name: "Event Test Composite",
		dependencies: { "LEAF_X": 1.0 }
	})
	const art = { id: "art_event_1", title: "Event Article", published_at: 1700000001000 }
	db.articles.insert(art)
	db.logs.insert({ event: "analyzed", article_id: "art_event_1", topic_id: "LEAF_X", owner_id: "", old_score: 0.0, new_score: 0.50, score_delta: 0.50, created_at: 1700000001000 })
	db.topicState.upsert({ topic_id: "LEAF_X", owner_id: "", score: 0.50, confidence: 0.9, last_article_id: "art_event_1" })
	const engine = new Engine({
		db,
		synthesizer: {
			concurrency: 1,
			synthesizeComposite: async function(topic, thesis) {
				return {
					thesis: `Synthesized summary for ${topic.id}`,
					top_drivers: ["Constituent"]
				}
			}
		},
		engineConfig: { synthesizer: { drift_threshold: 0.1, ttl_ms: 86400000 } }
	})
	engine.watchedTopics.add("LEAF_X")
	engine.watchedTopics.add("COMP_EVENT_TEST")
	let receivedEvent = null
	engine.addEventListener("synthesized", function(event) {
		const payload = event.detail || event
		if (payload && payload.topic_id === "COMP_EVENT_TEST") {
			receivedEvent = payload
		}
	})
	await engine.executeCascadeRollupAndSynthesis(["LEAF_X"], [art])
	assert.ok(receivedEvent)
	assert.equal(receivedEvent.topic_id, "COMP_EVENT_TEST")
	assert.equal(receivedEvent.state.score, 0.50)
})

test("calculateTier1Rollup: computes pure weighted rollup and factor attribution", function() {
	const compTopic = {
		id: "TECH_INDEX",
		owner_id: "",
		dependencies: {
			"NVDA": 0.5,
			"AAPL": 0.5
		}
	}
	const constituentState = new Map([
		["NVDA", {
			topic_id: "NVDA",
			owner_id: "",
			score: 0.90,
			confidence: 0.9,
			thesis: "Strong AI GPU demand"
		}],
		["AAPL", {
			topic_id: "AAPL",
			owner_id: "",
			score: 0.40,
			confidence: 0.8,
			thesis: "Steady iPhone services"
		}]
	])
	const rollup = calculateTier1Rollup(compTopic, constituentState)
	assert.deepEqual(rollup.factor_attribution["NVDA"], {
		raw_weight: 0.5,
		norm_weight: 0.5,
		score: 0.9,
		confidence: 0.9,
		contribution: 0.45,
		thesis: "Strong AI GPU demand",
		evaluated: true
	})
	assert.deepEqual(rollup.factor_attribution["AAPL"], {
		raw_weight: 0.5,
		norm_weight: 0.5,
		score: 0.4,
		confidence: 0.8,
		contribution: 0.2,
		thesis: "Steady iPhone services",
		evaluated: true
	})
	assert.equal(rollup.score, 0.65)
	assert.equal(rollup.confidence, 0.85)
	assert.equal(rollup.coverage_ratio, 1.0)
})

test("Synthesis freshness (synthesized_at) is decoupled from score decay clock (updated_at) and triggers composite synthesis on constituent attribution shift or zero-crossing", async function(t) {
	const db = createDb(":memory:")
	let leafSynthCalls = 0
	let compSynthCalls = 0
	const engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: false, synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } },
		synthesizer: {
			synthesizeLeafTopic: async function() {
				leafSynthCalls++
				return { thesis: "Updated leaf thesis", top_drivers: ["Driver A"] }
			},
			synthesizeComposite: async function() {
				compSynthCalls++
				return { thesis: `Composite thesis #${compSynthCalls}`, top_drivers: ["Constituent shift"] }
			}
		}
	})
	t.after(function() {
		engine.db.close()
	})
	engine.db.topics.upsert({ id: "LEAF_A", owner_id: "", name: "Leaf A", extends: "equity", meta: { tickers: ["LEAF_A"] } })
	engine.db.topics.upsert({ id: "LEAF_B", owner_id: "", name: "Leaf B", extends: "equity", meta: { tickers: ["LEAF_B"] } })
	engine.db.topics.upsert({
		id: "DIV_COMP",
		owner_id: "",
		name: "Diversified Composite",
		dependencies: { "LEAF_A": 0.5, "LEAF_B": 0.5 }
	})
	const now = Date.now()
	const twoDaysAgo = now - 2 * 86400000
	const oneHourAgo = now - 3600000
	engine.db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.20,
		confidence: 0.9,
		score_at_last_synthesis: 0.18,
		synthesized_at: oneHourAgo,
		thesis: "Recent leaf thesis",
		top_drivers: ["Recent driver"],
		updated_at: twoDaysAgo
	})
	const leafRawBefore = engine.db.topicState.get("LEAF_A", "", { raw: true })
	assert.equal(needsSynthesis(leafRawBefore, { synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } }), false, "Old article updated_at must not trigger stale synthesis when synthesized_at is fresh")
	const bigShiftState = { ...leafRawBefore, score: 0.45 }
	await synthesizeAndPersistLeaf(engine.db, engine.synthesizer, { id: "LEAF_A", owner_id: "" }, bigShiftState)
	const leafRawAfter = engine.db.topicState.get("LEAF_A", "", { raw: true })
	assert.equal(leafRawAfter.updated_at, twoDaysAgo, "synthesizeAndPersistLeaf must not overwrite leaf score-decay updated_at clock")
	assert.ok(leafRawAfter.synthesized_at >= now, "synthesizeAndPersistLeaf must update synthesized_at")
	engine.db.topicState.upsert({
		topic_id: "DIV_COMP",
		owner_id: "",
		score: 0.02,
		confidence: 0.9,
		score_at_last_synthesis: 0.02,
		synthesized_at: oneHourAgo,
		score_at_last_shift: 0.02,
		thesis: "Prior neutral composite thesis",
		top_drivers: ["Flat"],
		factor_attribution: {
			"LEAF_A": { norm_weight: 0.5, score: 0.02, contribution: 0.01 },
			"LEAF_B": { norm_weight: 0.5, score: 0.02, contribution: 0.01 }
		},
		updated_at: oneHourAgo
	})
	const art1 = { id: "art_offset_1", title: "Leaf A step 1", published_at: now - 500 }
	const art2 = { id: "art_offset_2", title: "Leaf B step 1", published_at: now - 400 }
	engine.db.articles.insert(art1)
	engine.db.articles.insert(art2)
	engine.db.logs.insert({
		event: "synthesized",
		topic_id: "DIV_COMP",
		owner_id: "",
		old_score: 0.02,
		new_score: 0.02,
		score_delta: 0,
		confidence: 0.9,
		reason: "Baseline synthesis",
		metadata_json: {
			thesis: "Prior neutral composite thesis",
			top_drivers: ["Flat"],
			factor_attribution: {
				"LEAF_A": { norm_weight: 0.5, score: 0.02, contribution: 0.01 },
				"LEAF_B": { norm_weight: 0.5, score: 0.02, contribution: 0.01 }
			}
		},
		created_at: oneHourAgo
	})
	engine.db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.10,
		confidence: 0.9,
		last_article_id: "art_offset_1",
		updated_at: now - 500
	})
	engine.db.topicState.upsert({
		topic_id: "LEAF_B",
		owner_id: "",
		score: -0.04,
		confidence: 0.9,
		last_article_id: "art_offset_2",
		updated_at: now - 400
	})
	engine.db.logs.insert({ event: "analyzed", article_id: "art_offset_1", topic_id: "LEAF_A", owner_id: "", old_score: 0.02, new_score: 0.10, score_delta: 0.08, created_at: now - 500 })
	engine.db.logs.insert({ event: "analyzed", article_id: "art_offset_2", topic_id: "LEAF_B", owner_id: "", old_score: 0.02, new_score: -0.04, score_delta: -0.06, created_at: now - 400 })
	await engine.executeCascadeRollupAndSynthesis(["LEAF_A", "LEAF_B"], [art1, art2])
	assert.equal(compSynthCalls, 0, "Wave 1 attribution shift (0.04 + 0.03 = 0.07 < 0.10) should not trigger synthesis yet")
	const art3 = { id: "art_offset_3", title: "Leaf A step 2", published_at: now - 300 }
	const art4 = { id: "art_offset_4", title: "Leaf B step 2", published_at: now - 200 }
	engine.db.articles.insert(art3)
	engine.db.articles.insert(art4)
	engine.db.topicState.upsert({
		topic_id: "LEAF_A",
		owner_id: "",
		score: 0.22,
		confidence: 0.9,
		last_article_id: "art_offset_3",
		updated_at: now - 300
	})
	engine.db.topicState.upsert({
		topic_id: "LEAF_B",
		owner_id: "",
		score: -0.14,
		confidence: 0.9,
		last_article_id: "art_offset_4",
		updated_at: now - 200
	})
	engine.db.logs.insert({ event: "analyzed", article_id: "art_offset_3", topic_id: "LEAF_A", owner_id: "", old_score: 0.10, new_score: 0.22, score_delta: 0.12, created_at: now - 300 })
	engine.db.logs.insert({ event: "analyzed", article_id: "art_offset_4", topic_id: "LEAF_B", owner_id: "", old_score: -0.04, new_score: -0.14, score_delta: -0.10, created_at: now - 200 })
	await engine.executeCascadeRollupAndSynthesis(["LEAF_A", "LEAF_B"], [art3, art4])
	assert.equal(compSynthCalls, 1, "Wave 2 cumulative attribution shift from last synthesized log (0.10 + 0.08 = 0.18 >= 0.10) must trigger synthesis despite net score drift (0.04 - 0.02 = 0.02 < 0.10)")
})

test("Engine: composite rollup scopes trigger_article_ids only to articles that shifted leaves in the composite dependency DAG", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA", extends: "equity", meta: { tickers: ["NVDA"] }, sources: ["finnhub_general"] })
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple", extends: "equity", meta: { tickers: ["AAPL"] }, sources: ["finnhub_general"] })
	db.topics.upsert({ id: "UNRELATED_BIO", owner_id: "", name: "Biotech", extends: "equity", meta: { tickers: ["UNRELATED_BIO"] }, sources: ["finnhub_general"] })
	db.topics.upsert({
		id: "SEMI_COMP",
		owner_id: "",
		name: "Semiconductor Composite",
		dependencies: { "NVDA": 0.6, "AAPL": 0.4 }
	})
	db.topics.upsert({
		id: "BIO_COMP",
		owner_id: "",
		name: "Biotech Composite",
		dependencies: { "UNRELATED_BIO": 1.0 }
	})
	const engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: true },
		scorer: {
			concurrency: 1,
			provider: "native",
			evaluateArticleAcrossTopics: async function(d, article, candidateTopics) {
				const results = []
				for (const topic of candidateTopics) {
					const qId = topic.owner_id ? `${topic.owner_id}/${topic.id}` : topic.id
					let delta = 0
					let match = false
					if (article.id === "art_nvda_shift" && qId === "NVDA") {
						delta = 0.40
						match = true
					} else if (article.id === "art_aapl_zero" && qId === "AAPL") {
						delta = 0.0
						match = true
					} else if (article.id === "art_bio_shift" && qId === "UNRELATED_BIO") {
						delta = 0.50
						match = true
					}
					if (!match) {
						results.push({ topicId: topic.id, ownerId: topic.owner_id || "", qualifiedId: qId, isShift: false, score_delta: 0, match: false })
						continue
					}
					const isShift = delta !== 0
					d.logs.insert({
						event: "analyzed",
						article_id: article.id,
						topic_id: topic.id,
						owner_id: topic.owner_id || "",
						old_score: 0.0,
						new_score: delta,
						score_delta: delta,
						confidence: 0.9,
						reason: `Evaluated ${article.id}`,
						created_at: article.published_at
					})
					if (isShift) {
						d.topicState.upsert({
							topic_id: topic.id,
							owner_id: topic.owner_id || "",
							score: delta,
							confidence: 0.9,
							score_at_last_shift: delta,
							last_article_id: article.id,
							updated_at: article.published_at
						})
					}
					results.push({
						topicId: topic.id,
						ownerId: topic.owner_id || "",
						qualifiedId: qId,
						state: d.topicState.get(topic.id, topic.owner_id || ""),
						score_delta: delta,
						isShift: isShift,
						match: true
					})
				}
				return results
			}
		}
	})
	engine.addWatchedTopic("SEMI_COMP")
	engine.addWatchedTopic("BIO_COMP")
	const now = Date.now()
	const emittedCompositeShifts = new Map()
	engine.addEventListener("analyzed", function(ev) {
		const detail = ev.detail || ev
		if (detail.reason === "Rollup") {
			emittedCompositeShifts.set(detail.topic_id, detail)
		}
	})
	await engine.ingestArticles([
		{ id: "art_noise", title: "Unmatched general news", source: "finnhub_general", source_template: "finnhub_general", source_instance: "finnhub_general", published_at: now - 4000 },
		{ id: "art_aapl_zero", title: "Apple minor mention (zero delta)", source: "finnhub_general", source_template: "finnhub_general", source_instance: "finnhub_general", published_at: now - 3000 },
		{ id: "art_nvda_shift", title: "NVIDIA major GPU breakthrough", source: "finnhub_general", source_template: "finnhub_general", source_instance: "finnhub_general", published_at: now - 2000 },
		{ id: "art_bio_shift", title: "Biotech FDA approval", source: "finnhub_general", source_template: "finnhub_general", source_instance: "finnhub_general", published_at: now - 1000 }
	])
	const semiShifts = db.logs.getShifts("SEMI_COMP", "")
	assert.equal(semiShifts.length, 1)
	assert.deepEqual(semiShifts[0].metadata_json?.trigger_article_ids, ["art_nvda_shift"], "SEMI_COMP must only include art_nvda_shift (excluding non-match, zero-delta, and unrelated BIO article)")
	const semiEvent = emittedCompositeShifts.get("SEMI_COMP")
	assert.ok(semiEvent)
	assert.deepEqual(semiEvent.trigger_article_ids, ["art_nvda_shift"])
	assert.equal(semiEvent.article?.id, "art_nvda_shift")
	const bioShifts = db.logs.getShifts("BIO_COMP", "")
	assert.equal(bioShifts.length, 1)
	assert.deepEqual(bioShifts[0].metadata_json?.trigger_article_ids, ["art_bio_shift"], "BIO_COMP must only include art_bio_shift")
	const bioEvent = emittedCompositeShifts.get("BIO_COMP")
	assert.ok(bioEvent)
	assert.deepEqual(bioEvent.trigger_article_ids, ["art_bio_shift"])
	assert.equal(bioEvent.article?.id, "art_bio_shift")
})

test("Engine: passive half-life clock decay across untouched constituents does not trigger fake Rollup shifts", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "LEAF_DECAYING", owner_id: "", name: "Decaying Leaf", extends: "equity", meta: { tickers: ["LEAF_DECAYING"] } })
	db.topics.upsert({ id: "LEAF_ACTIVE", owner_id: "", name: "Active Leaf", extends: "equity", meta: { tickers: ["LEAF_ACTIVE"] } })
	db.topics.upsert({
		id: "DECAY_COMP",
		owner_id: "",
		name: "Decay Test Composite",
		dependencies: { "LEAF_DECAYING": 0.9, "LEAF_ACTIVE": 0.1 }
	})
	db.topics.upsert({
		id: "PARENT_DECAY_COMP",
		owner_id: "",
		name: "Parent Decay Test Composite",
		dependencies: { "DECAY_COMP": 1.0 }
	})
	const now = Date.now()
	const sevenDaysAgo = now - 7 * 86400000
	db.topicState.upsert({
		topic_id: "LEAF_DECAYING",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		updated_at: sevenDaysAgo
	})
	db.topicState.upsert({
		topic_id: "LEAF_ACTIVE",
		owner_id: "",
		score: 0.0,
		confidence: 0.9,
		score_at_last_shift: 0.0,
		updated_at: sevenDaysAgo
	})
	db.topicState.upsert({
		topic_id: "DECAY_COMP",
		owner_id: "",
		score: 0.72,
		confidence: 0.9,
		score_at_last_shift: 0.72,
		factor_attribution: {
			"LEAF_DECAYING": { norm_weight: 0.9, score: 0.80, confidence: 0.9, contribution: 0.72, evaluated: true },
			"LEAF_ACTIVE": { norm_weight: 0.1, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true }
		},
		updated_at: sevenDaysAgo
	})
	db.topicState.upsert({
		topic_id: "PARENT_DECAY_COMP",
		owner_id: "",
		score: 0.72,
		confidence: 0.9,
		score_at_last_shift: 0.72,
		factor_attribution: {
			"DECAY_COMP": { norm_weight: 1.0, score: 0.72, confidence: 0.9, contribution: 0.72, evaluated: true }
		},
		updated_at: sevenDaysAgo
	})
	const decayedLeaf = db.topicState.get("LEAF_DECAYING", "")
	assert.ok(decayedLeaf.score < 0.65, `Expected LEAF_DECAYING to have passively decayed significantly from 0.80, got ${decayedLeaf.score}`)
	const artTiny = { id: "art_tiny_move", title: "Tiny move on active leaf", published_at: now }
	db.articles.insert(artTiny)
	db.logs.insert({
		event: "analyzed",
		article_id: "art_tiny_move",
		topic_id: "LEAF_ACTIVE",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.05,
		score_delta: 0.05,
		confidence: 0.9,
		created_at: now
	})
	db.topicState.upsert({
		topic_id: "LEAF_ACTIVE",
		owner_id: "",
		score: 0.05,
		confidence: 0.9,
		score_at_last_shift: 0.05,
		last_article_id: "art_tiny_move",
		updated_at: now
	})
	const engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: true }
	})
	engine.watchedTopics.add("PARENT_DECAY_COMP")
	await engine.executeCascadeRollupAndSynthesis(["LEAF_ACTIVE"], [artTiny])
	const compShifts = db.logs.getShifts("DECAY_COMP", "")
	assert.equal(compShifts.length, 0, "A +0.005 news move (0.1 * 0.05) must NOT trigger a fake Rollup shift due to passive clock decay on LEAF_DECAYING")
	const parentShifts = db.logs.getShifts("PARENT_DECAY_COMP", "")
	assert.equal(parentShifts.length, 0, "Rank 2 parent composite must NOT trigger a fake Rollup shift due to passive clock decay on Rank 1 child composite")
	const artBig = { id: "art_big_move", title: "Big move on active leaf", published_at: now + 1000 }
	db.articles.insert(artBig)
	db.logs.insert({
		event: "analyzed",
		article_id: "art_big_move",
		topic_id: "LEAF_ACTIVE",
		owner_id: "",
		old_score: 0.05,
		new_score: 0.35,
		score_delta: 0.30,
		confidence: 0.9,
		created_at: now + 1000
	})
	db.topicState.upsert({
		topic_id: "LEAF_ACTIVE",
		owner_id: "",
		score: 0.35,
		confidence: 0.9,
		score_at_last_shift: 0.35,
		last_article_id: "art_big_move",
		updated_at: now + 1000
	})
	await engine.executeCascadeRollupAndSynthesis(["LEAF_ACTIVE"], [artBig])
	const compShiftsAfter = db.logs.getShifts("DECAY_COMP", "")
	assert.equal(compShiftsAfter.length, 1, "Cumulative +0.035 news move (0.1 * 0.35 >= 0.02) must emit a genuine Rollup shift")
	assert.equal(compShiftsAfter[0].score_delta, 0.035, "Shift delta must reflect only the true news-driven move (+0.035), not passive decay")
	const parentShiftsAfter = db.logs.getShifts("PARENT_DECAY_COMP", "")
	assert.equal(parentShiftsAfter.length, 1, "Rank 2 parent composite must emit a genuine Rollup shift once cumulative news move crosses threshold")
	assert.equal(parentShiftsAfter[0].score_delta, 0.035, "Rank 2 parent shift delta must reflect only the true news-driven move (+0.035)")
})

test("Synthesis drift: excludes passive clock decay for both leaf and composite topics while triggering on cumulative active drift", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	let engine = null
	t.after(function() {
		if (engine) engine.stop()
		else db.close()
	})
	db.topics.upsert({ id: "LEAF_SYNTH_DECAY", owner_id: "", name: "Leaf Synth Decay", extends: "equity", meta: { tickers: ["LEAF_SYNTH_DECAY"] } })
	db.topics.upsert({ id: "LEAF_SYNTH_ACTIVE", owner_id: "", name: "Leaf Synth Active", extends: "equity", meta: { tickers: ["LEAF_SYNTH_ACTIVE"] } })
	db.topics.upsert({
		id: "COMP_SYNTH_DECAY",
		owner_id: "",
		name: "Comp Synth Decay",
		dependencies: { "LEAF_SYNTH_DECAY": 0.9, "LEAF_SYNTH_ACTIVE": 0.1 }
	})
	const now = Date.now()
	const sevenDaysAgo = now - 7 * 86400000
	const twoHoursAgo = now - 2 * 3600000
	db.topicState.upsert({
		topic_id: "LEAF_SYNTH_DECAY",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_synthesis: 0.80,
		synthesized_at: twoHoursAgo,
		score_at_last_shift: 0.80,
		thesis: "Prior leaf thesis",
		top_drivers: ["Prior driver"],
		updated_at: sevenDaysAgo
	})
	db.topicState.upsert({
		topic_id: "LEAF_SYNTH_ACTIVE",
		owner_id: "",
		score: 0.0,
		confidence: 0.9,
		score_at_last_synthesis: 0.0,
		synthesized_at: twoHoursAgo,
		score_at_last_shift: 0.0,
		thesis: "Prior active thesis",
		top_drivers: ["Flat"],
		updated_at: sevenDaysAgo
	})
	db.topicState.upsert({
		topic_id: "COMP_SYNTH_DECAY",
		owner_id: "",
		score: 0.72,
		confidence: 0.9,
		score_at_last_synthesis: 0.72,
		synthesized_at: twoHoursAgo,
		score_at_last_shift: 0.72,
		thesis: "Prior composite thesis",
		top_drivers: ["Prior comp driver"],
		factor_attribution: {
			"LEAF_SYNTH_DECAY": { norm_weight: 0.9, score: 0.80, confidence: 0.9, contribution: 0.72, evaluated: true },
			"LEAF_SYNTH_ACTIVE": { norm_weight: 0.1, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true }
		},
		updated_at: sevenDaysAgo
	})
	db.logs.insert({
		event: "synthesized",
		topic_id: "COMP_SYNTH_DECAY",
		owner_id: "",
		old_score: 0.72,
		new_score: 0.72,
		score_delta: 0,
		confidence: 0.9,
		reason: "Baseline synthesis",
		metadata_json: {
			thesis: "Prior composite thesis",
			top_drivers: ["Prior comp driver"],
			factor_attribution: {
				"LEAF_SYNTH_DECAY": { norm_weight: 0.9, score: 0.80, confidence: 0.9, contribution: 0.72, evaluated: true },
				"LEAF_SYNTH_ACTIVE": { norm_weight: 0.1, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true }
			}
		},
		created_at: twoHoursAgo
	})
	let leafSynthCalls = 0
	let compSynthCalls = 0
	let mockDelta = 0.05
	engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: false, synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } },
		scorer: new Scorer({
			name: "MockSynthDecayScorer",
			evaluateArticleMultiTopic: async function(article, entries) {
				const map = new Map()
				for (const entry of entries) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: mockDelta, confidence: 0.9, reason: "Catalyst" })
				}
				return map
			}
		}, null),
		synthesizer: {
			synthesizeLeafTopic: async function() {
				leafSynthCalls++
				return { thesis: `New leaf thesis #${leafSynthCalls}`, top_drivers: ["Active catalyst"] }
			},
			synthesizeComposite: async function() {
				compSynthCalls++
				return { thesis: `New comp thesis #${compSynthCalls}`, top_drivers: ["Active constituent catalyst"] }
			}
		}
	})
	engine.addWatchedTopic("LEAF_SYNTH_DECAY")
	engine.addWatchedTopic("LEAF_SYNTH_ACTIVE")
	engine.addWatchedTopic("COMP_SYNTH_DECAY")
	// 1. On-demand read of decayed state before any new articles: passive decay alone must NOT trigger ensureTopicSynthesized
	const readLeafBefore = await engine.ensureTopicSynthesized("LEAF_SYNTH_DECAY")
	assert.ok(readLeafBefore.score < 0.65, "Leaf score should reflect passive half-life decay on read")
	assert.equal(readLeafBefore.score, readLeafBefore.score_at_last_synthesis, "score_at_last_synthesis on read must decay in lockstep when active drift is 0")
	assert.equal(leafSynthCalls, 0, "ensureTopicSynthesized on leaf must not trigger from passive decay alone")
	const readCompBefore = await engine.ensureTopicSynthesized("COMP_SYNTH_DECAY")
	assert.ok(readCompBefore.score < 0.60, "Composite score should reflect passive constituent decay on read")
	assert.equal(compSynthCalls, 0, "ensureTopicSynthesized on composite must not trigger from passive decay alone")
	// 2. Small +0.05 article on LEAF_SYNTH_DECAY after 7d decay -> active drift is +0.05 (< 0.10), must NOT synthesize leaf or composite
	const art1 = { id: "art_sd_1", title: "Minor update", published_at: now - 1000 }
	db.articles.insert(art1)
	await engine.scorer.evaluateArticle(db, "LEAF_SYNTH_DECAY", art1)
	await engine.executeCascadeRollupAndSynthesis(["LEAF_SYNTH_DECAY"], [art1])
	assert.equal(leafSynthCalls, 0, "A +0.05 active move after passive decay must NOT trigger leaf synthesis (< 0.10 threshold)")
	assert.equal(compSynthCalls, 0, "A +0.045 active composite move (0.9 * 0.05) after passive decay must NOT trigger composite synthesis (< 0.10 threshold)")
	const leafMid = db.topicState.get("LEAF_SYNTH_DECAY", "", { raw: true })
	assert.equal(Math.round((leafMid.score - leafMid.score_at_last_synthesis) * 10000) / 10000, 0.05, "Leaf active synthesis drift must be preserved at +0.05")
	// 3. Second +0.07 article on LEAF_SYNTH_DECAY -> cumulative active leaf drift is +0.12 (>= 0.10), composite active drift is 0.9 * 0.12 = +0.108 (>= 0.10) -> both synthesize!
	mockDelta = 0.07
	const art2 = { id: "art_sd_2", title: "Follow-up catalyst", published_at: now }
	db.articles.insert(art2)
	await engine.scorer.evaluateArticle(db, "LEAF_SYNTH_DECAY", art2)
	await engine.executeCascadeRollupAndSynthesis(["LEAF_SYNTH_DECAY"], [art2])
	assert.equal(leafSynthCalls, 1, "Cumulative +0.12 active leaf drift must trigger leaf synthesis")
	assert.equal(compSynthCalls, 1, "Cumulative +0.108 active composite drift must trigger composite synthesis")
	// 4. Single-batch large catalyst (+0.12) after 7d decay via routeArticles: leaf synthesizes in-batch AND composite still rolls up (+0.108) and synthesizes!
	db.topicState.upsert({
		topic_id: "LEAF_SYNTH_DECAY",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_synthesis: 0.80,
		synthesized_at: twoHoursAgo,
		score_at_last_shift: 0.80,
		thesis: "Reset leaf thesis",
		top_drivers: ["Prior driver"],
		updated_at: sevenDaysAgo
	})
	db.topicState.upsert({
		topic_id: "COMP_SYNTH_DECAY",
		owner_id: "",
		score: 0.72,
		confidence: 0.9,
		score_at_last_synthesis: 0.72,
		synthesized_at: twoHoursAgo,
		score_at_last_shift: 0.72,
		thesis: "Reset composite thesis",
		top_drivers: ["Prior comp driver"],
		factor_attribution: {
			"LEAF_SYNTH_DECAY": { norm_weight: 0.9, score: 0.80, confidence: 0.9, contribution: 0.72, evaluated: true },
			"LEAF_SYNTH_ACTIVE": { norm_weight: 0.1, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true }
		},
		updated_at: sevenDaysAgo
	})
	db.logs.insert({
		event: "synthesized",
		topic_id: "COMP_SYNTH_DECAY",
		owner_id: "",
		old_score: 0.72,
		new_score: 0.72,
		score_delta: 0,
		confidence: 0.9,
		reason: "Reset baseline synthesis",
		metadata_json: {
			thesis: "Reset composite thesis",
			top_drivers: ["Prior comp driver"],
			factor_attribution: {
				"LEAF_SYNTH_DECAY": { norm_weight: 0.9, score: 0.80, confidence: 0.9, contribution: 0.72, evaluated: true },
				"LEAF_SYNTH_ACTIVE": { norm_weight: 0.1, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true }
			}
		},
		created_at: twoHoursAgo + 10
	})
	mockDelta = 0.12
	const art3 = { id: "art_sd_3", title: "Major single-batch catalyst", published_at: now + 1000, target_topic_ids: ["LEAF_SYNTH_DECAY"] }
	db.articles.insert(art3)
	await engine.routeArticles([art3])
	assert.equal(leafSynthCalls, 2, "Single-batch +0.12 catalyst after 7d decay must synthesize leaf")
	assert.equal(compSynthCalls, 2, "Single-batch +0.12 leaf catalyst after 7d decay must also synthesize composite (not masked by in-batch leaf synthesis)")
	const compShiftsAfterArt3 = db.logs.getShifts("COMP_SYNTH_DECAY", "", 5)
	assert.equal(compShiftsAfterArt3[0].score_delta, 0.108, "Composite rollup shift delta must equal exact active weighted impact (+0.108)")
	// 5. Lazy synthesis mode: non-synthesizing rollup after 7d decay persists decay-adjusted synthesis attribution so later ensureTopicSynthesized does not falsely trigger
	engine.engineConfig.lazy_synthesis = true
	db.topicState.upsert({
		topic_id: "LEAF_SYNTH_DECAY",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_synthesis: 0.80,
		synthesized_at: twoHoursAgo,
		score_at_last_shift: 0.80,
		thesis: "Lazy leaf thesis",
		top_drivers: ["Prior driver"],
		updated_at: sevenDaysAgo
	})
	db.topicState.upsert({
		topic_id: "COMP_SYNTH_DECAY",
		owner_id: "",
		score: 0.72,
		confidence: 0.9,
		score_at_last_synthesis: 0.72,
		synthesized_at: twoHoursAgo,
		score_at_last_shift: 0.72,
		thesis: "Lazy composite thesis",
		top_drivers: ["Prior comp driver"],
		factor_attribution: {
			"LEAF_SYNTH_DECAY": { norm_weight: 0.9, score: 0.80, confidence: 0.9, contribution: 0.72, evaluated: true },
			"LEAF_SYNTH_ACTIVE": { norm_weight: 0.1, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true }
		},
		updated_at: sevenDaysAgo
	})
	db.logs.insert({
		event: "synthesized",
		topic_id: "COMP_SYNTH_DECAY",
		owner_id: "",
		old_score: 0.72,
		new_score: 0.72,
		score_delta: 0,
		confidence: 0.9,
		reason: "Lazy baseline synthesis",
		metadata_json: {
			thesis: "Lazy composite thesis",
			top_drivers: ["Prior comp driver"],
			factor_attribution: {
				"LEAF_SYNTH_DECAY": { norm_weight: 0.9, score: 0.80, confidence: 0.9, contribution: 0.72, evaluated: true },
				"LEAF_SYNTH_ACTIVE": { norm_weight: 0.1, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true }
			}
		},
		created_at: now + 1500
	})
	mockDelta = 0.03
	const art4 = { id: "art_sd_4", title: "Small lazy-mode catalyst", published_at: now + 2000, target_topic_ids: ["LEAF_SYNTH_DECAY"] }
	db.articles.insert(art4)
	await engine.routeArticles([art4])
	await engine.ensureTopicSynthesized("COMP_SYNTH_DECAY")
	assert.equal(compSynthCalls, 2, "ensureTopicSynthesized after a small (+0.027) rollup following 7d passive decay must NOT falsely synthesize")
})

test("Engine: composite rollup anchors preBatchScoreByLeaf and earliestBatchLog fallback at wall-clock Date.now() when historical published_at articles are evaluated", async function(t) {
	const db = createDb(":memory:")
	db.topics.seedStandardTopics()
	let engine = null
	t.after(function() {
		if (engine) engine.stop()
		else db.close()
	})
	db.topics.upsert({ id: "LEAF_HIST_ART", owner_id: "", name: "Leaf Hist Art", extends: "equity", meta: { tickers: ["LEAF_HIST_ART"] } })
	db.topics.upsert({
		id: "COMP_HIST_ART",
		owner_id: "",
		name: "Comp Hist Art",
		dependencies: { "LEAF_HIST_ART": 1.0 }
	})
	const now = Date.now()
	const fiveDaysAgo = now - 5 * 86400000
	const twoDaysAgo = now - 2 * 86400000
	// Seed LEAF_HIST_ART and COMP_HIST_ART at 0.80 5 days ago
	db.topicState.upsert({
		topic_id: "LEAF_HIST_ART",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		updated_at: fiveDaysAgo
	})
	db.topicState.upsert({
		topic_id: "COMP_HIST_ART",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		factor_attribution: {
			"LEAF_HIST_ART": { norm_weight: 1.0, score: 0.80, confidence: 0.9, contribution: 0.80, evaluated: true }
		},
		updated_at: fiveDaysAgo
	})
	// Now ingest an article whose published_at is 2 days ago (in the past relative to wall-clock now) with a tiny +0.01 delta (< 0.02 shiftThreshold)
	let mockDelta = 0.01
	engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: true },
		scorer: new Scorer({
			name: "MockHistArtScorer",
			evaluateArticleMultiTopic: async function(article, entries) {
				const map = new Map()
				for (const entry of entries) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: mockDelta, confidence: 0.9, reason: "Tiny historical article" })
				}
				return map
			}
		}, null)
	})
	engine.addWatchedTopic("LEAF_HIST_ART")
	engine.addWatchedTopic("COMP_HIST_ART")
	const art1 = { id: "art_hist_2d", title: "2d old article with +0.01 delta", published_at: twoDaysAgo, target_topic_ids: ["LEAF_HIST_ART"] }
	db.articles.insert(art1)
	await engine.routeArticles([art1])
	const compShifts1 = db.logs.getShifts("COMP_HIST_ART", "")
	assert.equal(compShifts1.length, 0, "A +0.01 move on a 2-day-old article must NOT trigger a fake negative Rollup shift from 2 days of post-article passive decay")
	// Also verify fallback path (when executeCascadeRollupAndSynthesis is called without preBatchScoreByLeaf)
	db.topicState.upsert({
		topic_id: "LEAF_HIST_ART",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		updated_at: fiveDaysAgo
	})
	db.topicState.upsert({
		topic_id: "COMP_HIST_ART",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		factor_attribution: {
			"LEAF_HIST_ART": { norm_weight: 1.0, score: 0.80, confidence: 0.9, contribution: 0.80, evaluated: true }
		},
		updated_at: fiveDaysAgo
	})
	const art2 = { id: "art_hist_2d_fallback", title: "2d old article fallback path", published_at: twoDaysAgo }
	db.articles.insert(art2)
	await engine.scorer.evaluateArticle(db, "LEAF_HIST_ART", art2)
	await engine.executeCascadeRollupAndSynthesis(["LEAF_HIST_ART"], [art2])
	const compShifts2 = db.logs.getShifts("COMP_HIST_ART", "")
	assert.equal(compShifts2.length, 0, "Fallback earliestBatchLog path must also decay old_score to Date.now() and not emit a fake Rollup shift")
	// Scenario 3 ([F1]): Dynamic half-life step-down (k=5 -> k=6) during batch must not emit a fake negative Rollup shift
	const sixDaysAgo = now - 6 * 86400000
	const threeDaysAgo = now - 3 * 86400000
	db.topicState.upsert({
		topic_id: "LEAF_HIST_ART",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		updated_at: sixDaysAgo
	})
	db.topicState.upsert({
		topic_id: "COMP_HIST_ART",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		factor_attribution: {
			"LEAF_HIST_ART": { norm_weight: 1.0, score: 0.80, confidence: 0.9, contribution: 0.80, evaluated: true }
		},
		updated_at: sixDaysAgo
	})
	// Seed logs so that total matched articles in the 7d window before art3 is k=5 (2 already inserted above + 3 more = 5)
	for (let i = 1; i <= 3; i++) {
		db.logs.insert({
			event: "analyzed",
			article_id: `art_hl_seed_${i}`,
			topic_id: "LEAF_HIST_ART",
			owner_id: "",
			old_score: 0.80,
			new_score: 0.80,
			score_delta: 0.0,
			confidence: 0.9,
			reason: "Seed",
			created_at: now - (4 * 86400000) + i * 1000
		})
	}
	mockDelta = -0.005
	const art3 = { id: "art_hl_step", title: "3d old article crossing k=5->6 half-life boundary", published_at: threeDaysAgo, target_topic_ids: ["LEAF_HIST_ART"] }
	db.articles.insert(art3)
	await engine.routeArticles([art3])
	const compShifts3 = db.logs.getShifts("COMP_HIST_ART", "")
	assert.equal(compShifts3.length, 0, "Dynamic half-life step-down (k=5->6) on a -0.005 move must NOT emit a fake negative Rollup shift")
	// Scenario 4 ([F2]): Out-of-order older article (published_at < leaf.updated_at) via fallback path must not double-decay old_score
	const oneHourAgo = now - 3600000
	db.topicState.upsert({
		topic_id: "LEAF_HIST_ART",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		updated_at: oneHourAgo
	})
	db.topicState.upsert({
		topic_id: "COMP_HIST_ART",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_shift: 0.80,
		factor_attribution: {
			"LEAF_HIST_ART": { norm_weight: 1.0, score: 0.80, confidence: 0.9, contribution: 0.80, evaluated: true }
		},
		updated_at: oneHourAgo
	})
	mockDelta = 0.005
	const art4 = { id: "art_ooo_fallback", title: "Out of order 2d old article when leaf updated 1h ago", published_at: twoDaysAgo }
	db.articles.insert(art4)
	await engine.scorer.evaluateArticle(db, "LEAF_HIST_ART", art4)
	await engine.executeCascadeRollupAndSynthesis(["LEAF_HIST_ART"], [art4])
	const compShifts4 = db.logs.getShifts("COMP_HIST_ART", "")
	assert.equal(compShifts4.length, 0, "Out-of-order older article in fallback path must anchor decay at leaf updated_at (1h ago) and not emit a fake positive Rollup shift")
})

