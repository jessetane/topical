import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { calculateTier1Rollup, needsSynthesis, synthesizeAndPersistLeaf } from "../composite.js"
import { Engine } from "../index.js"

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

