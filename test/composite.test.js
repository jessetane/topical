import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { calculateTier1Rollup, computeConcentrationScale, resolveScaledThreshold, rollupAndSynthesizeComposites, runCompositeSynthesisWaves, needsSynthesis, resolveLeafSynthesisOptions, synthesizeAndPersistLeaf, synthesizeAndPersistComposite } from "../composite.js"
import { Engine } from "../index.js"
import { Scorer } from "../scorer.js"
import { MockScorer } from "../scorers/mock.js"
import { createNotifier, defaultEventHandlers } from "../notify.js"
import { get as getTopicApi } from "../api/topics.js"

test("Engine: batch cascade rollup computes pure weighted rollup, emits a single shift log per composite per batch, and propagates across ranks", async function(t) {
	const db = createDb(":memory:")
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
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "OIL", owner_id: "", name: "Crude Oil", extends: "theme", sources: ["https://example.com/wire.xml"] })
	db.topics.upsert({ id: "GEO", owner_id: "", name: "Geopolitics", extends: "theme", sources: ["https://example.com/wire.xml"] })
	db.topics.upsert({
		id: "MACRO_ENERGY",
		owner_id: "",
		name: "Macro Energy",
		dependencies: {
			"OIL": 0.5,
			"GEO": 0.5
		}
	})
	const art = { id: "art_bf_1", title: "Global Oil & Geopolitics Shock", content: "Crisis", source: "Wire RSS", source_template: "https://example.com/wire.xml", source_instance: "https://example.com/wire.xml", published_at: Date.now() - 5000 }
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
		norm_weight: 0.5,
		score: 0.9,
		confidence: 0.9,
		contribution: 0.45,
		evaluated: true
	})
	assert.deepEqual(rollup.factor_attribution["AAPL"], {
		norm_weight: 0.5,
		score: 0.4,
		confidence: 0.8,
		contribution: 0.2,
		evaluated: true
	})
	assert.equal(rollup.score, 0.65)
	assert.equal(rollup.confidence, 0.85)
	assert.equal(rollup.coverage_ratio, 1.0)
})

test("Synthesis freshness (synthesized_at) is decoupled from score decay clock (updated_at) and triggers composite synthesis on constituent attribution shift", async function(t) {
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
	t.after(function() {
		db.close()
	})
	db.topics.upsert({ id: "NVDA", owner_id: "", name: "NVIDIA", extends: "equity", meta: { tickers: ["NVDA"] }, sources: ["https://example.com/wire.xml"] })
	db.topics.upsert({ id: "AAPL", owner_id: "", name: "Apple", extends: "equity", meta: { tickers: ["AAPL"] }, sources: ["https://example.com/wire.xml"] })
	db.topics.upsert({ id: "UNRELATED_BIO", owner_id: "", name: "Biotech", extends: "equity", meta: { tickers: ["UNRELATED_BIO"] }, sources: ["https://example.com/wire.xml"] })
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
		if (detail.type === "rollup") {
			emittedCompositeShifts.set(detail.topic_id, detail)
		}
	})
	await engine.ingestArticles([
		{ id: "art_noise", title: "Unmatched general news", source: "Wire RSS", source_template: "https://example.com/wire.xml", source_instance: "https://example.com/wire.xml", published_at: now - 4000 },
		{ id: "art_aapl_zero", title: "Apple minor mention (zero delta)", source: "Wire RSS", source_template: "https://example.com/wire.xml", source_instance: "https://example.com/wire.xml", published_at: now - 3000 },
		{ id: "art_nvda_shift", title: "NVIDIA major GPU breakthrough", source: "Wire RSS", source_template: "https://example.com/wire.xml", source_instance: "https://example.com/wire.xml", published_at: now - 2000 },
		{ id: "art_bio_shift", title: "Biotech FDA approval", source: "Wire RSS", source_template: "https://example.com/wire.xml", source_instance: "https://example.com/wire.xml", published_at: now - 1000 }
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

test("Engine: composite rollup and synthesis operate on pure absolute score differences against score_at_last_shift and score_at_last_synthesis", async function(t) {
	const db = createDb(":memory:")
	let engine = null
	t.after(function() {
		if (engine) engine.stop()
		else db.close()
	})
	db.topics.upsert({ id: "LEAF_ALPHA", owner_id: "", name: "Leaf Alpha", extends: "equity", meta: { tickers: ["LEAF_ALPHA"] } })
	db.topics.upsert({ id: "LEAF_BETA", owner_id: "", name: "Leaf Beta", extends: "equity", meta: { tickers: ["LEAF_BETA"] } })
	db.topics.upsert({
		id: "COMP_ABS",
		owner_id: "",
		name: "Absolute Score Composite",
		dependencies: { "LEAF_ALPHA": 0.5, "LEAF_BETA": 0.5 }
	})
	const now = Date.now()
	const oneHourAgo = now - 3600000
	db.topicState.upsert({
		topic_id: "LEAF_ALPHA",
		owner_id: "",
		score: 0.40,
		confidence: 0.9,
		score_at_last_synthesis: 0.40,
		synthesized_at: oneHourAgo,
		score_at_last_shift: 0.40,
		thesis: "Initial Alpha thesis",
		top_drivers: ["Driver A"],
		updated_at: now
	})
	db.topicState.upsert({
		topic_id: "LEAF_BETA",
		owner_id: "",
		score: 0.20,
		confidence: 0.9,
		score_at_last_synthesis: 0.20,
		synthesized_at: oneHourAgo,
		score_at_last_shift: 0.20,
		thesis: "Initial Beta thesis",
		top_drivers: ["Driver B"],
		updated_at: now
	})
	db.topicState.upsert({
		topic_id: "COMP_ABS",
		owner_id: "",
		score: 0.30,
		confidence: 0.9,
		score_at_last_synthesis: 0.30,
		synthesized_at: oneHourAgo,
		score_at_last_shift: 0.30,
		thesis: "Initial Composite thesis",
		top_drivers: ["Initial comp driver"],
		factor_attribution: {
			"LEAF_ALPHA": { norm_weight: 0.5, score: 0.40, confidence: 0.9, contribution: 0.20, evaluated: true },
			"LEAF_BETA": { norm_weight: 0.5, score: 0.20, confidence: 0.9, contribution: 0.10, evaluated: true }
		},
		updated_at: now
	})
	let leafSynthCalls = 0
	let compSynthCalls = 0
	let mockDelta = 0.02
	engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: false, composite_shift_threshold: 0.02, synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } },
		scorer: new Scorer({
			name: "MockAbsScorer",
			evaluateArticleMultiTopic: async function(article, entries) {
				const map = new Map()
				for (const entry of entries) {
					map.set(entry.qualifiedTopic, { match: true, score_delta: mockDelta, confidence: 0.9, reason: "Catalyst" })
				}
				return map
			}
		}, { dedup: false }),
		synthesizer: {
			synthesizeLeafTopic: async function() {
				leafSynthCalls++
				return { thesis: `Alpha thesis #${leafSynthCalls}`, top_drivers: ["Alpha catalyst"] }
			},
			synthesizeComposite: async function() {
				compSynthCalls++
				return { thesis: `Comp thesis #${compSynthCalls}`, top_drivers: ["Comp catalyst"] }
			}
		}
	})
	engine.addWatchedTopic("LEAF_ALPHA")
	engine.addWatchedTopic("LEAF_BETA")
	engine.addWatchedTopic("COMP_ABS")
	// 1. Sub-threshold rollup move: LEAF_ALPHA +0.02 (0.40 -> 0.4166), composite moves +0.0084 (0.30 -> 0.3084 < 0.02 shiftThreshold)
	const art1 = { id: "art_abs_1", title: "Step 1", published_at: now + 100, target_topic_ids: ["LEAF_ALPHA"] }
	db.articles.insert(art1)
	await engine.routeArticles([art1])
	assert.equal(db.logs.getShifts("COMP_ABS", "").length, 0, "Sub-threshold composite move (+0.0084 < 0.02) must not emit a Rollup shift yet")
	const compState1 = db.topicState.get("COMP_ABS", "", { raw: true })
	assert.equal(compState1.score, 0.3084)
	assert.equal(compState1.score_at_last_shift, 0.30, "score_at_last_shift remains anchored at 0.30 until shiftThreshold is crossed")
	assert.equal(leafSynthCalls, 0)
	assert.equal(compSynthCalls, 0)
	// 2. Second move crosses composite shiftThreshold: LEAF_ALPHA +0.06 burst-damped (+0.0562 -> 0.462), composite reaches 0.331 (|0.331 - 0.30| = 0.031 >= 0.02)
	mockDelta = 0.06
	const art2 = { id: "art_abs_2", title: "Step 2", published_at: now + 200, target_topic_ids: ["LEAF_ALPHA"] }
	db.articles.insert(art2)
	await engine.routeArticles([art2])
	const compShifts2 = db.logs.getShifts("COMP_ABS", "")
	assert.equal(compShifts2.length, 1, "Cumulative move (+0.031 >= 0.02) must emit a Rollup shift")
	assert.equal(compShifts2[0].old_score, 0.30)
	assert.equal(compShifts2[0].new_score, 0.331)
	assert.equal(compShifts2[0].score_delta, 0.031)
	const compState2 = db.topicState.get("COMP_ABS", "", { raw: true })
	assert.equal(compState2.score_at_last_shift, 0.331, "score_at_last_shift updates to 0.331 when shift is emitted")
	assert.equal(leafSynthCalls, 0, "Leaf absolute drift |0.462 - 0.40| = 0.062 < 0.10")
	assert.equal(compSynthCalls, 0, "Comp absolute drift |0.331 - 0.30| = 0.031 < 0.10")
	// 3. Third move crosses leaf & composite synthesis drift_threshold (0.10): LEAF_ALPHA +0.35 burst-damped (+0.271 -> 0.6463), composite reaches 0.4232 (|0.4232 - 0.30| = 0.1232 >= 0.10)
	mockDelta = 0.35
	const art3 = { id: "art_abs_3", title: "Step 3", published_at: now + 300, target_topic_ids: ["LEAF_ALPHA"] }
	db.articles.insert(art3)
	await engine.routeArticles([art3])
	assert.equal(leafSynthCalls, 1, "Leaf synthesis triggers when cumulative drift >= 0.10")
	assert.equal(compSynthCalls, 1, "Composite synthesis triggers when cumulative drift >= 0.10")
	const leafAfter3 = db.topicState.get("LEAF_ALPHA", "", { raw: true })
	const compAfter3 = db.topicState.get("COMP_ABS", "", { raw: true })
	assert.equal(leafAfter3.score_at_last_synthesis, leafAfter3.score)
	assert.equal(compAfter3.score_at_last_synthesis, compAfter3.score)
})

test("Engine: on-demand decay leaves score_at_last_shift and score_at_last_synthesis untouched and ensureTopicSynthesized refreshes composite math first", async function(t) {
	const db = createDb(":memory:")
	let engine = null
	t.after(function() {
		if (engine) engine.stop()
		else db.close()
	})
	db.topics.upsert({ id: "LEAF_DECAY_READ", owner_id: "", name: "Leaf Decay Read", extends: "equity", meta: { tickers: ["LEAF_DECAY_READ"] } })
	db.topics.upsert({
		id: "COMP_DECAY_READ",
		owner_id: "",
		name: "Comp Decay Read",
		dependencies: { "LEAF_DECAY_READ": 1.0 }
	})
	const now = Date.now()
	const sevenDaysAgo = now - 7 * 86400000
	const oneHourAgo = now - 3600000
	db.topicState.upsert({
		topic_id: "LEAF_DECAY_READ",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_synthesis: 0.80,
		synthesized_at: oneHourAgo,
		score_at_last_shift: 0.80,
		thesis: "Prior leaf thesis",
		top_drivers: ["Prior driver"],
		updated_at: sevenDaysAgo
	})
	db.topicState.upsert({
		topic_id: "COMP_DECAY_READ",
		owner_id: "",
		score: 0.80,
		confidence: 0.9,
		score_at_last_synthesis: 0.80,
		synthesized_at: oneHourAgo,
		score_at_last_shift: 0.80,
		thesis: "Prior comp thesis",
		top_drivers: ["Prior comp driver"],
		factor_attribution: {
			"LEAF_DECAY_READ": { norm_weight: 1.0, score: 0.80, confidence: 0.9, contribution: 0.80, evaluated: true }
		},
		updated_at: sevenDaysAgo
	})
	const readLeaf = db.topicState.get("LEAF_DECAY_READ", "", { now })
	assert.ok(readLeaf.score < 0.65, "Leaf score decays on read")
	assert.equal(readLeaf.score_at_last_synthesis, 0.80, "score_at_last_synthesis is a stored historical baseline and must not be mutated on read")
	assert.equal(readLeaf.score_at_last_shift, 0.80, "score_at_last_shift is a stored historical baseline and must not be mutated on read")
	const readComp = db.topicState.get("COMP_DECAY_READ", "", { now })
	assert.equal(readComp.score, readLeaf.score, "Composite score rolls up live decayed constituent score on read")
	assert.equal(readComp.score_at_last_synthesis, 0.80, "Composite score_at_last_synthesis remains 0.80 on read")
	assert.equal(readComp.score_at_last_shift, 0.80, "Composite score_at_last_shift remains 0.80 on read")
	let compSynthCalls = 0
	engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: true, synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } },
		synthesizer: {
			synthesizeComposite: async function() {
				compSynthCalls++
				return { thesis: "Synthesized after constituent decay", top_drivers: ["Decay"] }
			}
		}
	})
	const synthComp = await engine.ensureTopicSynthesized("COMP_DECAY_READ")
	assert.equal(compSynthCalls, 1, "ensureTopicSynthesized refreshes hydrateCompositeMath first and synthesizes when |decayedScore - 0.80| >= 0.10")
	assert.equal(synthComp.score_at_last_synthesis, synthComp.score)
})

test("Composite regime metrics (gross_score, conflict, dispersion) and offset tug-of-war Rollup visibility", async function(t) {
	const quietComp = {
		id: "QUIET_SPX",
		owner_id: "",
		dependencies: {
			"monetary_policy": -0.25,
			"inflation": -0.25,
			"technology": 0.25,
			"NVDA": 0.25
		}
	}
	const quietRollup = calculateTier1Rollup(quietComp, new Map([
		["monetary_policy", { score: 0.0, confidence: 0.8 }],
		["inflation", { score: 0.0, confidence: 0.8 }],
		["technology", { score: 0.0, confidence: 0.8 }],
		["NVDA", { score: 0.0, confidence: 0.8 }]
	]))
	assert.equal(quietRollup.score, 0.0)
	assert.equal(quietRollup.gross_score, 0.0)
	assert.equal(quietRollup.conflict, 0.0)
	assert.equal(quietRollup.dispersion, 0.0)
	const contestedRollup = calculateTier1Rollup(quietComp, new Map([
		["monetary_policy", { score: 0.80, confidence: 0.9 }],
		["inflation", { score: 0.80, confidence: 0.9 }],
		["technology", { score: 0.80, confidence: 0.9 }],
		["NVDA", { score: 0.80, confidence: 0.9 }]
	]))
	assert.equal(contestedRollup.score, 0.0, "Equal opposing macro vs tech contributions cancel net score to 0.0")
	assert.equal(contestedRollup.gross_score, 0.80, "gross_score captures full active factor energy (0.80)")
	assert.equal(contestedRollup.conflict, 0.80, "conflict = gross_score - |score| exposes 0.80 internal tug-of-war")
	assert.equal(contestedRollup.dispersion, 0.80, "dispersion captures cross-sectional divergence of index-aligned scores (-0.8 vs +0.8)")
	const unanimousBullRollup = calculateTier1Rollup(quietComp, new Map([
		["monetary_policy", { score: -0.80, confidence: 0.9 }],
		["inflation", { score: -0.80, confidence: 0.9 }],
		["technology", { score: 0.80, confidence: 0.9 }],
		["NVDA", { score: 0.80, confidence: 0.9 }]
	]))
	assert.equal(unanimousBullRollup.score, 0.80)
	assert.equal(unanimousBullRollup.gross_score, 0.80)
	assert.equal(unanimousBullRollup.conflict, 0.0, "Aligned bullish factors have zero internal conflict")
	assert.equal(unanimousBullRollup.dispersion, 0.0, "Aligned identical magnitudes have zero cross-sectional dispersion")
	const db = createDb(":memory:")
	let engine = null
	t.after(function() {
		if (engine) engine.stop()
		else db.close()
	})
	db.topics.upsert({ id: "BULL_LEAF", owner_id: "", name: "Bull Leaf", extends: "equity", meta: { tickers: ["BULL_LEAF"] } })
	db.topics.upsert({ id: "BEAR_LEAF", owner_id: "", name: "Bear Leaf", extends: "equity", meta: { tickers: ["BEAR_LEAF"] } })
	db.topics.upsert({
		id: "TUG_COMP",
		owner_id: "",
		name: "Tug Composite",
		dependencies: { "BULL_LEAF": 0.5, "BEAR_LEAF": 0.5 }
	})
	const now = Date.now()
	db.topicState.upsert({ topic_id: "BULL_LEAF", owner_id: "", score: 0.0, confidence: 0.9, updated_at: now })
	db.topicState.upsert({ topic_id: "BEAR_LEAF", owner_id: "", score: 0.0, confidence: 0.9, updated_at: now })
	db.topicState.upsert({
		topic_id: "TUG_COMP",
		owner_id: "",
		score: 0.0,
		confidence: 0.9,
		score_at_last_shift: 0.0,
		score_at_last_synthesis: 0.0,
		synthesized_at: now,
		thesis: "Calm baseline",
		factor_attribution: {
			"BULL_LEAF": { norm_weight: 0.5, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true },
			"BEAR_LEAF": { norm_weight: 0.5, score: 0.0, confidence: 0.9, contribution: 0.0, evaluated: true }
		},
		updated_at: now
	})
	let shiftEvents = []
	engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: true, composite_shift_threshold: 0.02 },
		scorer: new Scorer({
			name: "TugScorer",
			evaluateArticleMultiTopic: async function(article, entries) {
				const map = new Map()
				for (const e of entries) {
					if (e.qualifiedTopic === "BULL_LEAF") map.set("BULL_LEAF", { match: true, score_delta: 0.50, confidence: 0.9, reason: "Mega-cap beat" })
					if (e.qualifiedTopic === "BEAR_LEAF") map.set("BEAR_LEAF", { match: true, score_delta: -0.50, confidence: 0.9, reason: "CEO shock" })
				}
				return map
			}
		}, { dedup: false })
	})
	engine.addEventListener("analyzed", function(ev) { shiftEvents.push(ev.detail || ev) })
	engine.addWatchedTopic("BULL_LEAF")
	engine.addWatchedTopic("BEAR_LEAF")
	engine.addWatchedTopic("TUG_COMP")
	const art = { id: "art_tug_1", title: "Market Tug-of-War", published_at: now + 1000, target_topic_ids: ["BULL_LEAF", "BEAR_LEAF"] }
	db.articles.insert(art)
	await engine.routeArticles([art])
	const compStateRaw = db.topicState.get("TUG_COMP", "", { raw: true })
	assert.ok(Math.abs(compStateRaw.score) < 0.01, `Net score stays near 0.00 (${compStateRaw.score})`)
	assert.ok(compStateRaw.gross_score > 0.45, `gross_score reflects active violent tug-of-war (${compStateRaw.gross_score})`)
	assert.ok(compStateRaw.conflict > 0.44, `conflict exposes internal tug-of-war (${compStateRaw.conflict})`)
	assert.ok(compStateRaw.dispersion > 0.45, `dispersion exposes cross-sectional split (${compStateRaw.dispersion})`)
	const leafState = db.topicState.get("BULL_LEAF", "", { raw: true })
	assert.equal(leafState.gross_score, undefined, "Leaf topics must not carry composite regime fields")
	const tugLogs = db.logs.list({ topicId: "TUG_COMP", ownerId: "", event: "analyzed" })
	assert.equal(tugLogs.length, 1, "Offset constituent tug-of-war exceeding rotation threshold must record a Rollup analyzed log even when |net_delta| < 0.02")
	assert.equal(tugLogs[0].reason, null)
	assert.equal(tugLogs[0].metadata_json.gross_score, compStateRaw.gross_score)
	assert.equal(tugLogs[0].metadata_json.conflict, compStateRaw.conflict)
	assert.equal(tugLogs[0].metadata_json.dispersion, compStateRaw.dispersion)
	assert.ok(tugLogs[0].metadata_json.attribution_shift > 0.45)
	const tugShifts = db.logs.getShifts("TUG_COMP", "", 20, { minDelta: 0.05 })
	assert.equal(tugShifts.length, 1, "Exact 0.0000 net-delta composite offset rotation must be returned by getShifts (/api/shifts)")
	assert.equal(tugShifts[0].score_delta, 0)
	const compBroadcast = shiftEvents.find(function(e) { return e.topic === "TUG_COMP" })
	assert.ok(compBroadcast, "Engine must broadcast analyzed Rollup event for exact-offsetting composite rotation")
	assert.equal(compBroadcast.gross_score, compStateRaw.gross_score)
	assert.equal(compBroadcast.conflict, compStateRaw.conflict)
	assert.equal(compBroadcast.dispersion, compStateRaw.dispersion)
	assert.ok(compBroadcast.attribution_shift > 0.45)
	const tugUser = db.users.findOrCreateByEmail("tug@example.com")
	db.watchlists.create({
		user_id: tugUser.id,
		name: "Tug Watch",
		topics: ["TUG_COMP"],
		destinations: { emails: ["tug@example.com"] },
		triggers: { min_delta: 0.05 },
		delivery: { cadence: "realtime", debounce_ms: 10 }
	})
	const tugMails = []
	const tugNotifier = createNotifier({
		db,
		debounceMs: 10,
		sendMail: async function(opts) { tugMails.push(opts) }
	})
	tugNotifier.handleEvent("analyzed", compBroadcast)
	await tugNotifier.flush()
	assert.equal(tugMails.length, 1, "Watchlist notifications must pass composite offset rotations exceeding 2 * min_delta even when net score_delta is 0.0000")
	const whPayload = defaultEventHandlers.analyzed.formatWebhook(compBroadcast, { topicRef: "TUG_COMP" })
	assert.equal(whPayload.gross_score, compStateRaw.gross_score)
	assert.equal(whPayload.conflict, compStateRaw.conflict)
	assert.equal(whPayload.dispersion, compStateRaw.dispersion)
	assert.equal(whPayload.attribution_shift, compBroadcast.attribution_shift)
	db.topics.upsert({ id: "COLD_ONLY_LEAF", owner_id: "", name: "Cold Leaf", extends: "theme" })
	db.topics.upsert({ id: "ZERO_COV_COMP", owner_id: "", name: "Zero Cov Composite", dependencies: { "COLD_ONLY_LEAF": 1.0 } })
	const zeroCovTopic = await getTopicApi({ db, engine, actor: { isAdmin: true }, topic: "ZERO_COV_COMP", include: "state" })
	const zeroCovState = zeroCovTopic.state
	assert.ok(zeroCovState, "GET /api/topics/:topic?include=state under lazy_synthesis must return cold runtime state rather than null")
	assert.equal(zeroCovState.score, 0.0)
	assert.equal(zeroCovState.gross_score, 0.0)
	assert.equal(zeroCovState.conflict, 0.0)
	assert.equal(zeroCovState.dispersion, 0.0)
	const artNoop = { id: "art_tug_2", title: "Tiny Sub-threshold Tick", published_at: now + 2000, target_topic_ids: ["BULL_LEAF"] }
	engine.scorer.provider.evaluateArticleMultiTopic = async function() {
		return new Map([["BULL_LEAF", { match: true, score_delta: 0.01, confidence: 0.9, reason: "Minor note" }]])
	}
	db.articles.insert(artNoop)
	await engine.routeArticles([artNoop])
	const tugLogsAfterNoop = db.logs.list({ topicId: "TUG_COMP", ownerId: "", event: "analyzed" })
	assert.equal(tugLogsAfterNoop.length, 1, "Previous Rollup attribution baseline prevents re-emitting Rollup on subsequent tiny ticks")
})

test("Concentration-scaled composite shift & synthesis thresholds (Herfindahl sqrt(sum u_i^2)) adapt dynamically across basket breadth", async function() {
	const now = Date.now()
	const cfg = { synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } }
	assert.equal(computeConcentrationScale(null), 1.0)
	const concentratedAttr = {
		"NVDA": { norm_weight: 0.90, score: 0.2, contribution: 0.18 },
		"AMD": { norm_weight: 0.10, score: 0.0, contribution: 0.0 }
	}
	const concentratedScale = computeConcentrationScale(concentratedAttr)
	assert.ok(concentratedScale > 0.90 && concentratedScale < 0.91, `90/10 basket stays near leaf scale (${concentratedScale})`)
	const baseConcState = {
		score: 0.18,
		score_at_last_synthesis: 0.18,
		synthesized_at: now - 1000,
		thesis: "Concentrated baseline",
		factor_attribution: concentratedAttr
	}
	assert.equal(needsSynthesis(baseConcState, cfg, { score: 0.24, factorAttribution: concentratedAttr, baselineAttribution: concentratedAttr }), false, "0.06 drift < ~0.0906 scaled threshold on 90/10 concentrated basket")
	assert.equal(needsSynthesis(baseConcState, cfg, { score: 0.28, factorAttribution: concentratedAttr, baselineAttribution: concentratedAttr }), true, "0.10 drift >= ~0.0906 scaled threshold on 90/10 concentrated basket")
	const broadBaseAttr = {}
	for (let i = 0; i < 25; i++) {
		broadBaseAttr[`T_${i}`] = { norm_weight: 0.04, score: 0.0, contribution: 0.0 }
	}
	const broadScale = computeConcentrationScale(broadBaseAttr)
	assert.equal(Number(broadScale.toFixed(4)), 0.2000, "25-constituent equal-weight index scales by 1/sqrt(25) = 0.20 (drift 0.02, rotation 0.04)")
	const broadState = {
		score: 0.0,
		score_at_last_synthesis: 0.0,
		synthesized_at: now - 1000,
		thesis: "Broad index baseline",
		factor_attribution: broadBaseAttr
	}
	const subNoiseAttr = { ...broadBaseAttr, T_0: { norm_weight: 0.04, score: 0.30, contribution: 0.012 } }
	assert.equal(needsSynthesis(broadState, cfg, { score: 0.012, factorAttribution: subNoiseAttr, baselineAttribution: broadBaseAttr }), false, "Sub-threshold single constituent move (+0.012 < 0.02 drift and < 0.04 rotation) does not over-synthesize")
	const nvdaPrintAttr = {
		...broadBaseAttr,
		T_0: { norm_weight: 0.04, score: 0.55, contribution: 0.022 },
		T_1: { norm_weight: 0.04, score: 0.65, contribution: 0.026 }
	}
	assert.equal(needsSynthesis(broadState, cfg, { score: 0.048, factorAttribution: nvdaPrintAttr, baselineAttribution: broadBaseAttr }), true, "Major constituent earnings print (+0.048 >= 0.02 scaled drift and >= 0.04 rotation) immediately triggers composite re-synthesis")
	const offsetRotationAttr = {
		...broadBaseAttr,
		T_0: { norm_weight: 0.04, score: 0.60, contribution: 0.024 },
		T_1: { norm_weight: 0.04, score: -0.60, contribution: -0.024 }
	}
	assert.equal(needsSynthesis(broadState, cfg, { score: 0.0, factorAttribution: offsetRotationAttr, baselineAttribution: broadBaseAttr }), true, "Exact zero net-drift internal rotation (0.048 >= 0.04 = 2 * scaled drift) triggers composite re-synthesis")
	assert.equal(resolveScaledThreshold(cfg, concentratedAttr), 0.0906)
	assert.equal(resolveScaledThreshold(cfg, broadBaseAttr), 0.02)
	const db = createDb(":memory:")
	db.topics.upsert({ id: "PAIR_A", owner_id: "", name: "Pair A", score: "Score" })
	db.topics.upsert({ id: "PAIR_B", owner_id: "", name: "Pair B", score: "Score" })
	const pairComp = db.topics.upsert({ id: "PAIR_COMP", owner_id: "", name: "Pair Comp", dependencies: { "PAIR_A": 0.5, "PAIR_B": 0.5 } })
	db.topicState.upsert({ topic_id: "PAIR_A", owner_id: "", score: 0.06, confidence: 0.9, updated_at: now })
	db.topicState.upsert({ topic_id: "PAIR_B", owner_id: "", score: 0.0, confidence: 0.9, updated_at: now })
	const subRes = await rollupAndSynthesizeComposites({ db, rankedComposites: [{ topic: pairComp, rank: 1 }], engineConfig: cfg })
	assert.equal(subRes.shifts.length, 0, "50/50 basket (+0.03 < 0.0707 scaled threshold) must not emit Rollup shift on small wobble")
	db.topicState.upsert({ topic_id: "PAIR_A", owner_id: "", score: 0.16, confidence: 0.9, updated_at: now + 100 })
	const crossRes = await rollupAndSynthesizeComposites({ db, rankedComposites: [{ topic: pairComp, rank: 1 }], engineConfig: cfg })
	assert.equal(crossRes.shifts.length, 1, "50/50 basket (+0.08 >= 0.0707 scaled threshold) emits Rollup shift")
	db.close()
})

test("synthesizeAndPersistLeaf never double-decays leaf score or confidence on cascade or lazy synthesis", async function(t) {
	const db = createDb(":memory:")
	let leafSynthCalls = 0
	const engine = new Engine({
		db,
		engineConfig: { lazy_synthesis: false, synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } },
		synthesizer: {
			synthesizeLeafTopic: async function() {
				leafSynthCalls++
				return { thesis: `Fed hawkish thesis #${leafSynthCalls}`, top_drivers: ["Hawkish Fed speech"] }
			},
			synthesizeComposite: async function() {
				return { thesis: "Macro composite thesis", top_drivers: ["Monetary policy"] }
			}
		}
	})
	t.after(function() {
		engine.stop()
	})
	db.topics.upsert({
		id: "MACRO_INDEX",
		owner_id: "",
		name: "Macro Index",
		dependencies: { "monetary_policy": -1.0 }
	})
	engine.addWatchedTopic("monetary_policy")
	engine.addWatchedTopic("MACRO_INDEX")
	const now = Date.now()
	const eighteenHoursAgo = Math.round(now - 18.8 * 3600000)
	for (let i = 0; i < 20; i++) {
		const artId = `mp_hist_${i}`
		const ts = now - (i + 2) * 3600000
		db.articles.insert({ id: artId, title: `Fed print ${i}`, published_at: ts })
		db.logs.insert({ event: "analyzed", article_id: artId, topic_id: "monetary_policy", owner_id: "", old_score: 0.5, new_score: 0.6, score_delta: 0.1, created_at: ts })
	}
	db.topicState.upsert({
		topic_id: "monetary_policy",
		owner_id: "",
		score: 0.7040,
		confidence: 0.88,
		score_at_last_shift: 0.7040,
		score_at_last_synthesis: null,
		synthesized_at: null,
		thesis: "",
		top_drivers: [],
		updated_at: eighteenHoursAgo
	})
	const singleDecayedBefore = db.topicState.get("monetary_policy", "").score
	assert.ok(singleDecayedBefore < 0.65 && singleDecayedBefore > 0.05, `Expected noticeable 18.8h decay on active leaf, got ${singleDecayedBefore}`)
	await engine.executeCascadeRollupAndSynthesis(["monetary_policy"], [])
	assert.equal(leafSynthCalls, 1)
	const rawAfterCascade = db.topicState.get("monetary_policy", "", { raw: true })
	assert.equal(rawAfterCascade.score, 0.7040, "Raw stored leaf score must remain at un-decayed 0.7040 after synthesizeAndPersistLeaf")
	assert.equal(rawAfterCascade.confidence, 0.88, "Raw stored leaf confidence must remain untouched after synthesizeAndPersistLeaf")
	assert.equal(rawAfterCascade.updated_at, eighteenHoursAgo, "Raw updated_at must remain anchored at last shift")
	assert.equal(rawAfterCascade.thesis, "Fed hawkish thesis #1")
	const liveAfterCascade = db.topicState.get("monetary_policy", "")
	assert.ok(Math.abs(liveAfterCascade.score - singleDecayedBefore) <= 0.0005, `Subsequent read must decay ONCE (${liveAfterCascade.score} vs ${singleDecayedBefore}), never twice`)
	assert.equal(needsSynthesis(liveAfterCascade, { synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } }), false, "Freshly synthesized leaf must not immediately re-trigger synthesis")
	const compState = db.topicState.get("MACRO_INDEX", "", { raw: true })
	assert.ok(Math.abs(compState.score - (-liveAfterCascade.score)) <= 0.0005, `Composite rollup (${compState.score}) must reflect single-decayed leaf score (${-liveAfterCascade.score})`)
	db.topicState.updateSynthesis("monetary_policy", "", { thesis: "", top_drivers: [], score_at_last_synthesis: null, synthesized_at: null })
	const lazyState = await engine.ensureTopicSynthesized("monetary_policy")
	assert.equal(leafSynthCalls, 2)
	assert.equal(db.topicState.get("monetary_policy", "", { raw: true }).score, 0.7040, "Lazy ensureTopicSynthesized must also preserve raw un-decayed leaf score")
	assert.ok(Math.abs(lazyState.score - singleDecayedBefore) <= 0.0005)
})

test("Engine.recompute preserves valid decayed leaf syntheses", async function(t) {
	const db = createDb(":memory:")
	const engine = new Engine({ db, engineConfig: { lazy_synthesis: true, synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } } })
	t.after(function() { engine.stop() })
	const now = Date.now()
	db.topics.upsert({ id: "SHIFT_AFTER_SYNTH", owner_id: "", name: "Shift After Synth", extends: "theme", score: "s" })
	const tShift1 = now - 20 * 3600000
	db.articles.insert({ id: "sas_art_1", title: "Catalyst 1", published_at: tShift1 })
	db.logs.insert({
		event: "analyzed",
		article_id: "sas_art_1",
		topic_id: "SHIFT_AFTER_SYNTH",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.4542,
		score_delta: 0.4542,
		confidence: 0.90,
		metadata_json: { jev: { noul: 0.90, raw_score: 3.3479, score: { score: 3.3479, confidence: 0.90 } } },
		created_at: tShift1
	})
	db.topicState.upsert({
		topic_id: "SHIFT_AFTER_SYNTH",
		owner_id: "",
		score: 0.4542,
		confidence: 0.90,
		score_at_last_shift: 0.4542,
		updated_at: tShift1
	})
	const liveSas = db.topicState.get("SHIFT_AFTER_SYNTH", "")
	db.topicState.updateSynthesis("SHIFT_AFTER_SYNTH", "", {
		thesis: "Fresh thesis",
		top_drivers: ["Catalyst 1"],
		score_at_last_synthesis: liveSas.score,
		synthesized_at: now
	})
	await engine.recompute({ topics: ["SHIFT_AFTER_SYNTH"], synthesize: false })
	const sasAfterRecompute = db.topicState.get("SHIFT_AFTER_SYNTH", "", { raw: true })
	assert.equal(sasAfterRecompute.synthesized_at, now, "Engine.recompute() must compare live decayed score against score_at_last_synthesis rather than invalidating valid decayed leaf syntheses")
})

test("Leaf synthesis triggers on opposing whipsaw shift turnover without re-firing on minor noise nibbles", async function(t) {
	const now = Date.now()
	const baseLeafState = {
		score: 0.40,
		score_at_last_synthesis: 0.40,
		synthesized_at: now - 1000,
		thesis: "Prior balanced climate outlook"
	}
	const defaultCfg = { synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } }
	assert.equal(needsSynthesis(baseLeafState, defaultCfg, { shiftTurnover: 0.09, materialShiftCount: 1 }), false, "Single sub-threshold shift does not trigger turnover synthesis")
	assert.equal(needsSynthesis(baseLeafState, defaultCfg, { shiftTurnover: 0.25, materialShiftCount: 0 }), false, "Sub-material micro-nibbles alone must not trigger turnover synthesis")
	assert.equal(needsSynthesis(baseLeafState, defaultCfg, { shiftTurnover: 0.20, materialShiftCount: 1 }), false, "Single material shift plus tiny wobbles stays below 2-material-shift requirement")
	assert.equal(needsSynthesis(baseLeafState, defaultCfg, { shiftTurnover: 0.1499, materialShiftCount: 2 }), false, "Two material shifts below 1.5x drift_threshold (0.15) do not trigger")
	assert.equal(needsSynthesis(baseLeafState, defaultCfg, { shiftTurnover: 0.16, materialShiftCount: 2 }), true, "Two material opposing shifts totaling >= 0.15 trigger re-synthesis despite zero endpoint drift")
	const higherCfg = { synthesizer: { drift_threshold: 0.20, ttl_ms: 86400000 } }
	assert.equal(needsSynthesis(baseLeafState, higherCfg, { shiftTurnover: 0.25, materialShiftCount: 2 }), false, "Higher drift_threshold scales leaf turnover bar to 1.5 * 0.20 = 0.30")
	assert.equal(needsSynthesis(baseLeafState, higherCfg, { shiftTurnover: 0.30, materialShiftCount: 2 }), true, "Reaching scaled 0.30 leaf turnover triggers synthesis")
	const db = createDb(":memory:")
	db.topics.upsert({ id: "CLIMATE_WHIPSAW", owner_id: "", name: "Regional Climate Pulse", extends: "theme", score: "Score climate developments" })
	db.articles.insert({ id: "cw_pre", title: "Pre-synth event", published_at: now - 5000 })
	db.articles.insert({ id: "cw_post_1", title: "Post-synth event 1", published_at: now - 4000 })
	db.articles.insert({ id: "cw_post_2", title: "Post-synth event 2", published_at: now - 3000 })
	const tSameMs = now - 4000
	db.logs.insert({ event: "analyzed", article_id: "cw_pre", topic_id: "CLIMATE_WHIPSAW", owner_id: "", old_score: 0.0, new_score: 0.20, score_delta: 0.20, created_at: tSameMs })
	db.logs.insert({ event: "synthesized", topic_id: "CLIMATE_WHIPSAW", owner_id: "", old_score: 0.20, new_score: 0.20, score_delta: 0, created_at: tSameMs })
	db.logs.insert({ event: "analyzed", article_id: "cw_post_1", topic_id: "CLIMATE_WHIPSAW", owner_id: "", old_score: 0.20, new_score: 0.28, score_delta: 0.08, created_at: tSameMs })
	db.logs.insert({ event: "analyzed", article_id: "cw_post_2", topic_id: "CLIMATE_WHIPSAW", owner_id: "", old_score: 0.28, new_score: 0.20, score_delta: -0.08, created_at: now - 3000 })
	const tiebreakStats = db.logs.getShiftTurnoverSinceSynthesis("CLIMATE_WHIPSAW", "", tSameMs, 0.05)
	assert.equal(tiebreakStats.turnover, 0.1699, "Same-millisecond post-synthesis shifts are included while pre-synthesis shift is excluded")
	assert.equal(tiebreakStats.materialCount, 2)
	db.topics.upsert({ id: "SATURATED_LEAF", owner_id: "", name: "Saturated Leaf", extends: "theme", score: "Score events" })
	db.articles.insert({ id: "sat_n1", title: "Compressed nibble 1", published_at: now - 3500 })
	db.articles.insert({ id: "sat_n2", title: "Compressed nibble 2", published_at: now - 3200 })
	db.articles.insert({ id: "sat_null", title: "Null endpoints", published_at: now - 3100 })
	db.articles.insert({ id: "sat_1", title: "Compressed shock 1", published_at: now - 3000 })
	db.articles.insert({ id: "sat_2", title: "Compressed shock 2", published_at: now - 2000 })
	db.logs.insert({ event: "synthesized", topic_id: "SATURATED_LEAF", owner_id: "", old_score: -0.87, new_score: -0.87, score_delta: 0, created_at: now - 4000 })
	db.logs.insert({ event: "analyzed", article_id: "sat_n1", topic_id: "SATURATED_LEAF", owner_id: "", old_score: -0.87, new_score: -0.8748, score_delta: -0.0048, created_at: now - 3500 })
	db.logs.insert({ event: "analyzed", article_id: "sat_n2", topic_id: "SATURATED_LEAF", owner_id: "", old_score: -0.8748, new_score: -0.8795, score_delta: -0.0047, created_at: now - 3200 })
	db.logs.insert({ event: "analyzed", article_id: "sat_null", topic_id: "SATURATED_LEAF", owner_id: "", old_score: null, new_score: -0.90, score_delta: -0.02, created_at: now - 3100 })
	const nibbleStats = db.logs.getShiftTurnoverSinceSynthesis("SATURATED_LEAF", "", now - 4000, 0.05)
	assert.equal(nibbleStats.materialCount, 0, "Sub-material latent nibbles and null-endpoint rows must not count as material shifts")
	assert.equal(nibbleStats.shiftCount, 2, "Rows with null old_score/new_score are excluded from turnover")
	assert.equal(needsSynthesis({ score: -0.8795, score_at_last_synthesis: -0.87, synthesized_at: now - 4000, thesis: "Prior" }, defaultCfg, { shiftTurnover: nibbleStats.turnover, materialShiftCount: nibbleStats.materialCount }), false)
	db.logs.insert({ event: "analyzed", article_id: "sat_1", topic_id: "SATURATED_LEAF", owner_id: "", old_score: -0.8795, new_score: -0.9145, score_delta: -0.035, created_at: now - 3000 })
	db.logs.insert({ event: "analyzed", article_id: "sat_2", topic_id: "SATURATED_LEAF", owner_id: "", old_score: -0.9145, new_score: -0.9395, score_delta: -0.025, created_at: now - 2000 })
	const satStats = db.logs.getShiftTurnoverSinceSynthesis("SATURATED_LEAF", "", now - 4000, 0.05)
	assert.equal(satStats.materialCount, 2, "Material latent shifts compressed below 0.05 visible delta still count as material")
	assert.ok(satStats.turnover >= 0.40, `Expected contiguous latent turnover >= 0.40, got ${satStats.turnover}`)
	assert.equal(needsSynthesis({ score: -0.9395, score_at_last_synthesis: -0.87, synthesized_at: now - 4000, thesis: "Prior" }, defaultCfg, { shiftTurnover: satStats.turnover, materialShiftCount: satStats.materialCount }), true, "Saturated leaf triggers re-synthesis despite visible drift < 0.10 and each visible delta < 0.05")
	let capturedMaterialIds = null
	db.topicState.upsert({ topic_id: "SATURATED_LEAF", owner_id: "", score: -0.9395, confidence: 0.8, score_at_last_synthesis: -0.87, synthesized_at: now - 4000, thesis: "Prior", updated_at: now - 2000 })
	await synthesizeAndPersistLeaf(db, {
		synthesizeLeafTopic: async function(_topic, _state, materialLogs) {
			capturedMaterialIds = materialLogs.map(function(m) { return m.article_id })
			return { thesis: "Updated saturated thesis", top_drivers: ["Shock 1", "Shock 2"] }
		}
	}, { id: "SATURATED_LEAF", owner_id: "" }, db.topicState.get("SATURATED_LEAF", "", { raw: true }))
	assert.deepEqual(capturedMaterialIds, ["sat_2", "sat_1"], "Leaf synthesis prompt receives compressed material shifts and excludes sub-material nibbles and null-endpoint rows")
	assert.deepEqual(db.logs.getMaterialForTopic("SATURATED_LEAF", "", 14 * 86400000, 0), [], "limit <= 0 returns empty array")
	assert.deepEqual(db.logs.getMaterialForTopic("SATURATED_LEAF", "", 14 * 86400000, 1).map(function(m) { return m.article_id }), ["sat_2"], "limit caps returned material shifts in newest-first order")
	db.topics.upsert({ id: "LEGACY_CLAMP", owner_id: "", name: "Legacy Clamp", extends: "theme", score: "Score events" })
	db.articles.insert({ id: "leg_1", title: "Legacy rail", published_at: now - 1000 })
	db.logs.insert({ event: "synthesized", topic_id: "LEGACY_CLAMP", owner_id: "", old_score: 1.0, new_score: 1.0, score_delta: 0, created_at: now - 2000 })
	db.logs.insert({ event: "analyzed", article_id: "leg_1", topic_id: "LEGACY_CLAMP", owner_id: "", old_score: 1.0, new_score: 0.99, score_delta: -0.01, created_at: now - 1000 })
	const legacyStats = db.logs.getShiftTurnoverSinceSynthesis("LEGACY_CLAMP", "", now - 2000, 0.05)
	assert.ok(Number.isFinite(legacyStats.turnover) && legacyStats.turnover > 2.0, `Expected finite clamped latent turnover > 2.0, got ${legacyStats.turnover}`)
	db.close()
	let cascadeSynthCalls = 0
	let mockDelta = 0.02
	const engine = new Engine({
		dbPath: ":memory:",
		engineConfig: {
			lazy_synthesis: false,
			synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 }
		},
		scorer: new Scorer(new MockScorer({
			evaluator: async function() {
				return { match: true, score_delta: mockDelta, confidence: 0.85, reason: "Verified shift" }
			}
		})),
		synthesizer: {
			synthesizeLeafTopic: async function() {
				cascadeSynthCalls++
				return { thesis: `Updated climate thesis #${cascadeSynthCalls}`, top_drivers: ["Divergent indicators"] }
			}
		}
	})
	t.after(function() {
		engine.stop()
	})
	engine.db.topics.upsert({ id: "GRID_RESILIENCE", owner_id: "", name: "Grid Resilience", extends: "theme", score: "Score infrastructure resilience" })
	engine.addWatchedTopic("GRID_RESILIENCE")
	const baselineTs = now - 18 * 3600000
	engine.db.topicState.upsert({
		topic_id: "GRID_RESILIENCE",
		owner_id: "",
		score: 0.0,
		confidence: 0.85,
		score_at_last_synthesis: 0.0,
		synthesized_at: baselineTs,
		thesis: "Baseline neutral outlook",
		top_drivers: ["Baseline"],
		updated_at: baselineTs
	})
	engine.db.logs.insert({
		event: "synthesized",
		topic_id: "GRID_RESILIENCE",
		owner_id: "",
		old_score: 0.0,
		new_score: 0.0,
		score_delta: 0,
		created_at: baselineTs
	})
	const scoreGridArticle = async function(id, title, delta, publishedAt) {
		mockDelta = delta
		const art = { id, title, content: title, source: "RSS", published_at: publishedAt }
		engine.db.articles.insert(art)
		return await engine.scorer.evaluateArticle(engine.db, "GRID_RESILIENCE", art)
	}
	for (let i = 0; i < 6; i++) {
		await scoreGridArticle(`grid_noise_${i}`, `Minor grid note ${i}`, i % 2 === 0 ? 0.03 : -0.03, baselineTs + (i + 1) * 3600000)
	}
	await engine.executeCascadeRollupAndSynthesis(["GRID_RESILIENCE"])
	assert.equal(cascadeSynthCalls, 0, "Cumulative minor noise wobbles (0.18 turnover, 0 material shifts) must not trigger leaf re-synthesis")
	await scoreGridArticle("grid_mat_up", "Major clean transmission expansion", 0.08, now - 6 * 3600000)
	await engine.executeCascadeRollupAndSynthesis(["GRID_RESILIENCE"])
	assert.equal(cascadeSynthCalls, 0, "Single +0.08 material move stays below 0.10 drift and 2-material-shift bar")
	await scoreGridArticle("grid_mat_down", "Severe regional substation failure", -0.085, now - 4 * 3600000)
	await engine.executeCascadeRollupAndSynthesis(["GRID_RESILIENCE"])
	assert.equal(cascadeSynthCalls, 1, "Opposing -0.085 shift triggers leaf whipsaw re-synthesis when turnover >= 0.15 across >= 2 material events")
	const postCascadeState = engine.db.topicState.get("GRID_RESILIENCE", "")
	assert.equal(postCascadeState.thesis, "Updated climate thesis #1")
	assert.equal(needsSynthesis(postCascadeState, engine.engineConfig, resolveLeafSynthesisOptions(engine.db, "GRID_RESILIENCE", postCascadeState)), false, "Post-synthesis leaf state must not immediately re-trigger")
	engine.engineConfig.lazy_synthesis = true
	const lazyRes = await engine.ensureTopicSynthesized("GRID_RESILIENCE")
	assert.equal(cascadeSynthCalls, 1, "Lazy ensureTopicSynthesized skips re-synthesis right after fresh turnover reset")
	assert.equal(lazyRes.thesis, "Updated climate thesis #1")
	await scoreGridArticle("grid_lazy_up", "Lazy positive shock", 0.08, now - 2 * 3600000)
	await scoreGridArticle("grid_lazy_down", "Lazy negative shock", -0.085, now)
	const lazyUpdated = await engine.ensureTopicSynthesized("GRID_RESILIENCE")
	assert.equal(cascadeSynthCalls, 2, "Lazy on-read ensureTopicSynthesized detects offsetting leaf whipsaw via DB shift turnover")
	assert.equal(lazyUpdated.thesis, "Updated climate thesis #2")
})

test("Composite rollups strip passive constituent time-decay from score_delta and attribution_shift while preserving real news and rotations", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	const eighteenHoursAgo = now - 18 * 3600000
	db.topics.upsert({ id: "PORT_FLOW", owner_id: "", name: "Port Flow", score: "Score port throughput" })
	db.topics.upsert({ id: "WATER_SUPPLY", owner_id: "", name: "Water Supply", score: "Score reservoir levels" })
	db.topics.upsert({ id: "TRANSIT_LOAD", owner_id: "", name: "Transit Load", score: "Score transit capacity" })
	db.topics.upsert({ id: "GRID_OUTPUT", owner_id: "", name: "Grid Output", score: "Score generation output" })
	const comp = db.topics.upsert({
		id: "REGIONAL_INDEX",
		owner_id: "",
		name: "Regional Infrastructure Index",
		dependencies: {
			"PORT_FLOW": 0.25,
			"WATER_SUPPLY": 0.25,
			"TRANSIT_LOAD": 0.25,
			"GRID_OUTPUT": 0.25
		}
	})
	for (const id of ["PORT_FLOW", "WATER_SUPPLY", "TRANSIT_LOAD", "GRID_OUTPUT"]) {
		for (let i = 0; i < 40; i++) {
			db.logs.insert({
				event: "analyzed",
				article_id: `${id}_hist_${i}`,
				topic_id: id,
				owner_id: "",
				old_score: 0.0,
				new_score: 0.1,
				score_delta: 0.1,
				confidence: 0.8,
				created_at: eighteenHoursAgo - (i + 1) * 1800000
			})
		}
	}
	db.topicState.upsert({ topic_id: "PORT_FLOW", owner_id: "", score: -0.65, confidence: 0.9, updated_at: eighteenHoursAgo })
	db.topicState.upsert({ topic_id: "WATER_SUPPLY", owner_id: "", score: -0.95, confidence: 0.9, updated_at: eighteenHoursAgo })
	db.topicState.upsert({ topic_id: "TRANSIT_LOAD", owner_id: "", score: 0.25, confidence: 0.9, updated_at: eighteenHoursAgo })
	db.topicState.upsert({ topic_id: "GRID_OUTPUT", owner_id: "", score: 0.20, confidence: 0.9, updated_at: eighteenHoursAgo })
	const baseAttrAtT0 = {
		"PORT_FLOW": { norm_weight: 0.25, score: -0.65, confidence: 0.9, contribution: -0.1625, evaluated: true },
		"WATER_SUPPLY": { norm_weight: 0.25, score: -0.95, confidence: 0.9, contribution: -0.2375, evaluated: true },
		"TRANSIT_LOAD": { norm_weight: 0.25, score: 0.25, confidence: 0.9, contribution: 0.0625, evaluated: true },
		"GRID_OUTPUT": { norm_weight: 0.25, score: 0.20, confidence: 0.9, contribution: 0.05, evaluated: true }
	}
	db.topicState.upsert({
		topic_id: "REGIONAL_INDEX",
		owner_id: "",
		score: -0.2875,
		confidence: 0.9,
		score_at_last_shift: -0.2875,
		factor_attribution: baseAttrAtT0,
		updated_at: eighteenHoursAgo
	})
	db.logs.insert({
		event: "analyzed",
		article_id: null,
		topic_id: "REGIONAL_INDEX",
		owner_id: "",
		old_score: -0.2875,
		new_score: -0.2875,
		score_delta: 0.0,
		confidence: 0.9,
		metadata_json: {
			gross_score: 0.5125,
			conflict: 0.225,
			dispersion: 0.50,
			attribution_shift: 0.0,
			factor_attribution: baseAttrAtT0
		},
		created_at: eighteenHoursAgo
	})
	const cfg = { synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } }
	const portDecayedBefore = db.topicState.get("PORT_FLOW", "", { now }).score
	assert.ok(Math.abs(portDecayedBefore) < 0.58, `Expected noticeable 18h decay on PORT_FLOW (${portDecayedBefore})`)
	db.topicState.upsert({ topic_id: "PORT_FLOW", owner_id: "", score: Number((portDecayedBefore - 0.02).toFixed(4)), confidence: 0.9, updated_at: now })
	const tinyRes = await rollupAndSynthesizeComposites({
		db,
		rankedComposites: [{ topic: comp, rank: 1 }],
		articles: [{ id: "art_tiny_neg", title: "Minor port delay", published_at: now }],
		engineConfig: cfg
	})
	assert.equal(tinyRes.shifts.length, 0, "Passive 18h decay across untouched constituents must not trip rotation/net threshold or emit an inverted positive rollup on a tiny -0.02 leaf tick")
	db.topicState.upsert({ topic_id: "PORT_FLOW", owner_id: "", score: Number((portDecayedBefore - 0.30).toFixed(4)), confidence: 0.9, updated_at: now + 100 })
	const realNegRes = await rollupAndSynthesizeComposites({
		db,
		rankedComposites: [{ topic: comp, rank: 1 }],
		articles: [{ id: "art_real_neg", title: "Major port shutdown", published_at: now + 100 }],
		engineConfig: cfg
	})
	assert.equal(realNegRes.shifts.length, 1, "Real -0.30 leaf drop (-0.075 composite impact >= 0.05 scaled threshold) must emit a rollup")
	const negShift = realNegRes.shifts[0]
	assert.ok(negShift.score_delta < -0.06 && negShift.score_delta > -0.09, `score_delta (${negShift.score_delta}) must reflect pure -0.075 news impact, not passive decay of untouched constituents`)
	assert.equal(Number((negShift.old_score + negShift.score_delta).toFixed(4)), negShift.new_score, "Accounting identity old_score + score_delta === new_score must hold exactly")
	assert.ok(Math.abs(negShift.attribution_shift - Math.abs(negShift.score_delta)) <= 0.001, `attribution_shift (${negShift.attribution_shift}) must exclude untouched decayed constituents`)
	const waterLive = db.topicState.get("WATER_SUPPLY", "").score
	const transitLive = db.topicState.get("TRANSIT_LOAD", "").score
	db.topicState.upsert({ topic_id: "WATER_SUPPLY", owner_id: "", score: Number((waterLive + 0.35).toFixed(4)), confidence: 0.9, updated_at: Date.now() + 200 })
	db.topicState.upsert({ topic_id: "TRANSIT_LOAD", owner_id: "", score: Number((transitLive - 0.35).toFixed(4)), confidence: 0.9, updated_at: Date.now() + 200 })
	const rotRes = await rollupAndSynthesizeComposites({
		db,
		rankedComposites: [{ topic: comp, rank: 1 }],
		articles: [{ id: "art_rot", title: "Offsetting regional shift", published_at: Date.now() + 200 }],
		engineConfig: cfg
	})
	assert.equal(rotRes.shifts.length, 1, "Real offsetting news rotation (+0.0875 vs -0.0875 = 0.175 >= 0.10 rotation threshold) must still emit a rollup")
	assert.ok(Math.abs(rotRes.shifts[0].score_delta) <= 0.002, `Offsetting news rotation must have ~0 net score_delta (got ${rotRes.shifts[0].score_delta})`)
	assert.ok(rotRes.shifts[0].attribution_shift >= 0.17, `Offsetting news rotation attribution_shift must capture real rotation (got ${rotRes.shifts[0].attribution_shift})`)
	db.close()
})

test("synthesizeAndPersistComposite preserves concurrent live score and attribution updates", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({ id: "LEAF_A", owner_id: "", name: "Leaf A", score: "Score leaf A" })
	const compTopic = { id: "COMP_RACE", owner_id: "", name: "Race Composite", dependencies: { LEAF_A: 1.0 } }
	db.topics.upsert(compTopic)
	db.topicState.upsert({
		topic_id: "COMP_RACE",
		owner_id: "",
		score: 0.40,
		confidence: 0.80,
		factor_attribution: { LEAF_A: { norm_weight: 1.0, score: 0.40, confidence: 0.80, contribution: 0.40, evaluated: true } },
		updated_at: now
	})
	const snapshot = db.topicState.get("COMP_RACE", "", { raw: true })
	const synth = {
		synthesizeComposite: async function() {
			db.topicState.upsert({
				topic_id: "COMP_RACE",
				owner_id: "",
				score: 0.82,
				confidence: 0.95,
				factor_attribution: { LEAF_A: { norm_weight: 1.0, score: 0.82, confidence: 0.95, contribution: 0.82, evaluated: true } },
				updated_at: now + 500
			})
			return { thesis: "Snapshot thesis for 0.40", top_drivers: ["Initial catalyst"] }
		}
	}
	await synthesizeAndPersistComposite(db, synth, compTopic, snapshot, now - 3600000)
	const after = db.topicState.get("COMP_RACE", "", { raw: true })
	assert.equal(after.score, 0.82, "In-flight synthesis must not overwrite newer live score")
	assert.equal(after.confidence, 0.95, "In-flight synthesis must not overwrite newer live confidence")
	assert.equal(after.factor_attribution.LEAF_A.score, 0.82, "In-flight synthesis must not overwrite newer factor_attribution")
	assert.equal(after.thesis, "Snapshot thesis for 0.40")
	assert.equal(after.score_at_last_synthesis, 0.40, "score_at_last_synthesis must record the score that was actually synthesized")
	assert.ok(after.synthesized_at >= now)
	db.close()
})

test("synthesizeAndPersist skips log and returns null when topic_state row is deleted in flight", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({ id: "LEAF_DEL", owner_id: "", name: "Leaf Delete", synthesize: "Summarize leaf" })
	db.topicState.upsert({ topic_id: "LEAF_DEL", owner_id: "", score: 0.35, confidence: 0.8, updated_at: now })
	const leafSnapshot = db.topicState.get("LEAF_DEL", "", { raw: true })
	const leafSynth = {
		synthesizeLeafTopic: async function() {
			db.topicState.delete("LEAF_DEL", "")
			return { thesis: "Deleted leaf thesis", top_drivers: ["Removed"] }
		}
	}
	const leafRes = await synthesizeAndPersistLeaf(db, leafSynth, { id: "LEAF_DEL", owner_id: "" }, leafSnapshot)
	assert.equal(leafRes, null)
	assert.equal(db.logs.list({ topicId: "LEAF_DEL", event: "synthesized" }).length, 0)
	db.topics.upsert({ id: "COMP_DEL", owner_id: "", name: "Composite Delete", dependencies: { LEAF_DEL: 1.0 } })
	db.topicState.upsert({ topic_id: "COMP_DEL", owner_id: "", score: 0.45, confidence: 0.85, updated_at: now })
	const compSnapshot = db.topicState.get("COMP_DEL", "", { raw: true })
	const compSynth = {
		synthesizeComposite: async function() {
			db.topicState.delete("COMP_DEL", "")
			return { thesis: "Deleted composite thesis", top_drivers: ["Removed"] }
		}
	}
	const compRes = await synthesizeAndPersistComposite(db, compSynth, { id: "COMP_DEL", owner_id: "" }, compSnapshot, now - 3600000)
	assert.equal(compRes, null)
	assert.equal(db.logs.list({ topicId: "COMP_DEL", event: "synthesized" }).length, 0)
	db.close()
})

test("runCompositeSynthesisWaves re-reads live state, skips stale queued waves, and emits live state", async function() {
	const db = createDb(":memory:")
	const now = Date.now()
	db.topics.upsert({ id: "LEAF_W", owner_id: "", name: "Leaf Wave", score: "Score leaf" })
	const compTopic = { id: "COMP_W", owner_id: "", name: "Wave Composite", dependencies: { LEAF_W: 1.0 } }
	db.topics.upsert(compTopic)
	db.topicState.upsert({
		topic_id: "COMP_W",
		owner_id: "",
		score: 0.40,
		confidence: 0.80,
		factor_attribution: { LEAF_W: { norm_weight: 1.0, score: 0.40, confidence: 0.80, contribution: 0.40, evaluated: true } },
		updated_at: now
	})
	const staleSnapshot = db.topicState.get("COMP_W", "", { raw: true })
	const synthScores = []
	const emittedStates = []
	const cfg = { synthesizer: { drift_threshold: 0.10, ttl_ms: 86400000 } }
	const synth = {
		concurrency: 1,
		synthesizeComposite: async function(_topic, state) {
			synthScores.push(state.score)
			if (synthScores.length === 1) {
				db.topicState.upsert({
					topic_id: "COMP_W",
					owner_id: "",
					score: 0.52,
					confidence: 0.90,
					factor_attribution: { LEAF_W: { norm_weight: 1.0, score: 0.52, confidence: 0.90, contribution: 0.52, evaluated: true } },
					updated_at: now + 200
				})
			}
			return { thesis: `Thesis for ${state.score}`, top_drivers: ["Wave catalyst"] }
		}
	}
	await runCompositeSynthesisWaves({
		db,
		synthesizer: synth,
		dirtyComposites: [
			{ topic: compTopic, state: staleSnapshot, rank: 1 },
			{ topic: compTopic, state: { ...staleSnapshot, score: 0.44 }, rank: 1 },
			{ topic: compTopic, state: { ...staleSnapshot, score: 0.48 }, rank: 1 }
		],
		baselineCutoffMs: now - 3600000,
		engineConfig: cfg,
		onSynthesized: function(_topic, state) {
			emittedStates.push(state)
		}
	})
	assert.deepEqual(synthScores, [0.40, 0.52], "Queued waves must synthesize live state and skip redundant runs")
	assert.equal(emittedStates.length, 2)
	assert.equal(emittedStates[0].score, 0.52, "First synthesized event must broadcast live DB score instead of stale snapshot")
	assert.equal(emittedStates[1].score, 0.52)
	assert.equal(emittedStates[1].score_at_last_synthesis, 0.52)
	db.close()
})
