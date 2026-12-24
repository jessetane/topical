import test from "node:test"
import assert from "node:assert/strict"
import { createDb } from "../db/index.js"
import { SubscriptionIndex } from "../resolver.js"

test("SubscriptionIndex: O(1) inverted lookup across instance, domain, and two-stage theme cross-pollination", function() {
	const db = createDb(":memory:")
	const t1 = db.topics.upsert({
		id: "AAPL",
		owner_id: "",
		name: "Apple",
		extends: "equity",
		meta: { tickers: ["AAPL"] }
	})
	const t2 = db.topics.upsert({
		id: "AMZN",
		owner_id: "",
		name: "Amazon",
		extends: "equity",
		meta: { tickers: ["AMZN"] },
		themes: ["logistics"]
	})
	const t3 = db.topics.upsert({
		id: "FDX",
		owner_id: "",
		name: "FedEx",
		extends: "equity",
		meta: { tickers: ["FDX"] },
		themes: ["logistics"]
	})
	const t4 = db.topics.upsert({
		id: "logistics",
		owner_id: "",
		name: "Global Logistics & Freight",
		extends: "theme",
		meta: { keywords: ["freight", "parcel delivery"] }
	})
	const t4b = db.topics.upsert({
		id: "healthcare",
		owner_id: "",
		name: "Healthcare & Biopharma",
		extends: "theme",
		meta: { keywords: ["biotech"] }
	})
	const t4c = db.topics.upsert({
		id: "LLY",
		owner_id: "",
		name: "Eli Lilly",
		extends: "equity",
		meta: { tickers: ["LLY"] },
		themes: ["healthcare"]
	})
	const t5 = db.topics.upsert({
		id: "SEMI_NEWS",
		owner_id: "",
		name: "Semiconductor News",
		sources: ["https://semianalysis.com/feed"],
		match: "Semiconductor supply chain news",
		score: "Score chip supply"
	})
	const idx = new SubscriptionIndex()
	const urls = idx.rebuild([t1, t2, t3, t4, t4b, t4c, t5], db)
	assert.ok(urls.includes("https://feeds.finance.yahoo.com/rss/2.0/headline?s=AAPL&region=US&lang=en-US"))
	assert.ok(urls.includes("https://semianalysis.com/feed"))
	// 1. Templated source matches ONLY its interpolated source_instance (no cross-equity byTemplate broadcast!)
	const amznArt = {
		id: "art_amzn_yh",
		title: "Amazon expands same-day parcel delivery fleet",
		source_instance: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AMZN&region=US&lang=en-US",
		source_template: "https://feeds.finance.yahoo.com/rss/2.0/headline?s={tickers}&region=US&lang=en-US",
		sources: ["feeds.finance.yahoo.com"]
	}
	const directAmzn = idx.matchArticle(amznArt)
	assert.deepEqual(directAmzn.map(function(t) { return t.id }), ["AMZN"], "Templated AMZN RSS post must only direct-match AMZN, not AAPL or FDX")
	// 2. Stage 1 includes direct subscriber (AMZN) + AMZN's subscribed active theme (logistics), NOT unrelated active theme (healthcare) or AAPL/FDX/SEMI_NEWS
	const stage1 = idx.matchStage1(amznArt)
	assert.deepEqual(stage1.map(function(t) { return t.id }).sort(), ["AMZN", "logistics"].sort())
	// 3. Stage 2 routes to FDX when logistics matches in Stage 1
	const stage2 = idx.matchStage2(["logistics"], ["AMZN", "logistics"])
	assert.deepEqual(stage2.map(function(t) { return t.id }), ["FDX"])
	// 4. Static domain feed matches SEMI_NEWS only in direct match
	const semiArt = {
		id: "art_semi",
		title: "TSMC CoWoS capacity expansion",
		url: "https://semianalysis.com/2026/10/cowos-expansion",
		source_instance: "https://semianalysis.com/feed"
	}
	const matchedSemi = idx.matchArticle(semiArt)
	assert.equal(matchedSemi.length, 1)
	assert.equal(matchedSemi[0].id, "SEMI_NEWS")
	db.close()
})
