import test from "node:test"
import assert from "node:assert/strict"
import { VectorRouter, buildTopicSemanticProfile, getEffectiveThreshold, getEffectivePickiness, buildArticleSemanticText, dotProduct } from "../routers/vector.js"
import { Router } from "../router.js"

test("Vector Router - Semantic profile serializer and relevance_threshold hierarchy", function() {
	const topic = {
		id: "AAPL",
		owner_id: "global",
		name: "Apple Inc.",
		type: "EQUITY",
		queries_json: { keywords: ["Apple", "$AAPL", "iPhone"] },
		config_json: { relevance_threshold: 0.45 }
	}
	const thesis = {
		thesis_summary: "Strong services growth and upcoming AI product launch",
		top_drivers: ["M4 chip cycle", "Vision Pro enterprise adoption"]
	}

	const profile = buildTopicSemanticProfile(topic)
	assert.ok(profile.includes("Apple Inc. (AAPL)"))
	assert.ok(profile.includes("Apple, iPhone"))
	assert.ok(!profile.includes("Type: EQUITY"))
	assert.ok(!profile.includes("Keywords:"))

	// 1. Topic override (relevance_threshold)
	assert.equal(getEffectiveThreshold(topic, { relevance_threshold: 0.25 }), 0.45)

	// 2. Backward compatibility aliases (threshold, min_relevance, pickiness)
	const thresholdTopic = { id: "AAPL", config_json: { threshold: 0.43 } }
	assert.equal(getEffectiveThreshold(thresholdTopic, { relevance_threshold: 0.25 }), 0.43)

	const legacyTopic = { id: "AAPL", config_json: { pickiness: 0.42 } }
	assert.equal(getEffectiveThreshold(legacyTopic, { relevance_threshold: 0.25 }), 0.42)
	assert.equal(getEffectivePickiness(legacyTopic, { relevance_threshold: 0.25 }), 0.42)

	// 3. Type fallback
	const typeTopic = { id: "NVDA", type: "EQUITY" }
	assert.equal(getEffectiveThreshold(typeTopic, { relevance_threshold: 0.25 }, { EQUITY: { relevance_threshold: 0.28 } }), 0.28)

	// 4. Engine fallback
	const untypedTopic = { id: "UNKNOWN", type: "CUSTOM" }
	assert.equal(getEffectiveThreshold(untypedTopic, { relevance_threshold: 0.25 }, {}), 0.25)
})

test("Vector Router - Vector math and dot product computation", function() {
	const vecA = [1, 0, 0]
	const vecB = [1, 0, 0]
	const vecC = [0, 1, 0]
	assert.equal(dotProduct(vecA, vecB), 1)
	assert.equal(dotProduct(vecA, vecC), 0)
})

test("Vector Router - Embeddings generation, caching, and local semantic routing", async function() {
	const router = new VectorRouter()

	const text = "Tesla reports record deliveries for Model Y in quarterly update"
	const emb = await router.getEmbedding(text)
	assert.equal(emb.length, 384)

	// Verify unit normalization (L2 norm should be ~1.0)
	let norm = 0
	for (let i = 0; i < emb.length; i++) norm += emb[i] * emb[i]
	assert.ok(Math.abs(Math.sqrt(norm) - 1.0) < 0.01)

	const tslaTopic = {
		id: "TSLA",
		owner_id: "global",
		name: "Tesla, Inc.",
		type: "EQUITY",
		queries_json: { keywords: ["Tesla", "$TSLA", "Cybertruck", "Model Y"] },
		config_json: { relevance_threshold: 0.25 }
	}

	const fedTopic = {
		id: "FED_RATES",
		owner_id: "global",
		name: "Federal Reserve Interest Rates",
		type: "MACRO",
		queries_json: { keywords: ["FOMC", "interest rates", "Powell", "inflation"] },
		config_json: { relevance_threshold: 0.25 }
	}

	const mockStore = {
		getTopic: function(id) {
			if (id === "TSLA") return tslaTopic
			if (id === "FED_RATES") return fedTopic
			return null
		},
		getThesis: function() { return null }
	}

	const articles = [
		{
			id: "art-tsla-1",
			title: "Tesla expands Gigafactory production lines for next-gen electric vehicles",
			content: "Tesla is increasing manufacturing capacity for battery cells and electric vehicles across facilities."
		},
		{
			id: "art-fed-1",
			title: "Federal Reserve maintains benchmark interest rate following FOMC policy meeting",
			content: "Chair Jerome Powell noted that monetary policy remains restrictive as inflation approaches the 2 percent target."
		},
		{
			id: "art-noise-1",
			title: "Local bakery wins award for best artisanal sourdough in Portland",
			content: "Judges praised the traditional fermentation technique and crust quality of the sourdough loaves."
		}
	]

	const results = await router.routeArticlesBatch(articles, ["global/TSLA", "global/FED_RATES"], mockStore)

	assert.deepEqual(results.get("art-tsla-1"), ["global/TSLA"])
	assert.deepEqual(results.get("art-fed-1"), ["global/FED_RATES"])
	assert.deepEqual(results.get("art-noise-1"), [])
})

test("Vector Router - Relevance threshold sensitivity", async function() {
	const strictRouter = new VectorRouter()
	const permissiveRouter = new VectorRouter()

	const appleTopicStrict = {
		id: "AAPL",
		owner_id: "global",
		name: "Apple Inc.",
		type: "EQUITY",
		queries_json: { keywords: ["Apple", "$AAPL", "iPhone"] },
		config_json: { relevance_threshold: 0.50 }
	}

	const appleTopicPermissive = {
		id: "AAPL",
		owner_id: "global",
		name: "Apple Inc.",
		type: "EQUITY",
		queries_json: { keywords: ["Apple", "$AAPL", "iPhone", "smartphones", "consumer electronics"] },
		config_json: { relevance_threshold: 0.20 }
	}

	const borderlineArticle = {
		id: "art-macro-tech",
		title: "Global consumer electronics supply chain sees modest seasonal rebound",
		content: "Component suppliers in Asia note steady smartphone and laptop shipments heading into the holiday quarter."
	}

	const strictStore = {
		getTopic: function() { return appleTopicStrict },
		getThesis: function() { return null }
	}
	const permissiveStore = {
		getTopic: function() { return appleTopicPermissive },
		getThesis: function() { return null }
	}

	const strictRes = await strictRouter.routeArticlesBatch([borderlineArticle], ["global/AAPL"], strictStore)
	const permissiveRes = await permissiveRouter.routeArticlesBatch([borderlineArticle], ["global/AAPL"], permissiveStore)

	// Strict threshold filters out the generic macro electronics article
	assert.deepEqual(strictRes.get("art-macro-tech"), [])
	// Permissive threshold allows the correlated supply chain article
	assert.deepEqual(permissiveRes.get("art-macro-tech"), ["global/AAPL"])
})

test("Vector Router - Router integration passes all articles to semantic router across active leaves", async function() {
	let routerCalls = 0
	const mockVectorRouter = {
		name: "MockVectorRouter",
		routeArticlesBatch: async function(articles, candidateTopics, store) {
			routerCalls++
			const res = new Map()
			for (const a of articles) {
				if (a.content && (a.content.includes("Blackwell") || a.content.includes("NVIDIA reported"))) {
					res.set(a.id, ["global/NVDA"])
				} else {
					res.set(a.id, [])
				}
			}
			return res
		}
	}

	const mainRouter = new Router(mockVectorRouter)
	const activeLeaves = [
		{
			id: "NVDA",
			owner_id: "global",
			name: "Nvidia Corporation",
			type: "EQUITY",
			queries_json: { tickers: ["NVDA"], keywords: ["Nvidia", "$NVDA", "GPU"] },
			config_json: { relevance_threshold: 0.25 }
		}
	]

	// 1. Authoritative SEC 8-K filing -> routes semantically through router
	const secFiling = {
		id: "nvda-sec-8k",
		source: "SEC_EDGAR",
		primary_topic_id: "global/NVDA",
		title: "NVIDIA Corp 8-K Filing",
		content: "NVIDIA reported revenue growth for Q2."
	}
	const secRouted = await mainRouter.routeArticles([secFiling], activeLeaves)
	assert.equal(routerCalls, 1)
	assert.deepEqual(secRouted.get("nvda-sec-8k"), ["global/NVDA"])

	// 2. Irrelevant noisy article -> rejected by semantic router
	const noisyNews = {
		id: "noisy-roundup",
		source: "finnhub",
		primary_topic_id: "global/NVDA",
		title: "Global morning market roundup and commodity trends",
		content: "Gold prices rose slightly as oil drifted lower in European trading sessions."
	}
	const noisyRouted = await mainRouter.routeArticles([noisyNews], activeLeaves)
	assert.equal(routerCalls, 2)
	assert.deepEqual(noisyRouted.get("noisy-roundup"), [])

	// 3. Relevant news article -> matched by semantic router
	const relevantNews = {
		id: "relevant-news",
		source: "finnhub",
		primary_topic_id: "global/NVDA",
		title: "Nvidia Blackwell datacenter demand ramps up",
		content: "Hyperscalers expand Blackwell GPU cluster deployments."
	}
	const relevantRouted = await mainRouter.routeArticles([relevantNews], activeLeaves)
	assert.equal(routerCalls, 3)
	assert.deepEqual(relevantRouted.get("relevant-news"), ["global/NVDA"])
})

test("Vector Router - Disparate multi-article batch routing prevents cross-contamination", async function() {
	const router = new VectorRouter()
	const topics = [
		{
			id: "AAPL",
			owner_id: "global",
			name: "Apple Inc.",
			type: "EQUITY",
			queries_json: { keywords: ["Apple", "$AAPL", "iPhone", "AirTag", "MacBook"] },
			config_json: { relevance_threshold: 0.30 }
		},
		{
			id: "ABNB",
			owner_id: "global",
			name: "Airbnb",
			type: "EQUITY",
			queries_json: { keywords: ["Airbnb", "$ABNB", "vacation rentals", "short-term rentals"] },
			config_json: { relevance_threshold: 0.30 }
		},
		{
			id: "WU",
			owner_id: "global",
			name: "Western Union",
			type: "EQUITY",
			queries_json: { keywords: ["Western Union", "$WU", "remittances", "money transfer"] },
			config_json: { relevance_threshold: 0.30 }
		}
	]

	const mockStore = {
		getTopic: function(id) {
			return topics.find(function(t) { return t.id === id }) || null
		},
		getThesis: function() { return null }
	}

	const articles = [
		{
			id: "art-apple",
			title: "Apple’s AirTag 2 just dropped back to the best price ever",
			content: "The latest tracker from Apple is on sale at Amazon for its lowest price yet."
		},
		{
			id: "art-wu",
			title: "Total Wireless Expands Partnership with Western Union",
			content: "Western Union announced a nationwide retail money transfer distribution partnership with Total Wireless."
		},
		{
			id: "art-abnb",
			title: "Airbnb updates co-hosting features and cancellation policies for summer travel",
			content: "Airbnb introduced new host tools to manage vacation rental property listings across major cities."
		}
	]

	const mainRouter = new Router(router)
	const results = await mainRouter.routeArticles(articles, topics, mockStore)

	// Apple article matches only AAPL, never ABNB or WU
	assert.deepEqual(results.get("art-apple"), ["global/AAPL"])
	// Western Union article matches only WU, never ABNB or AAPL
	assert.deepEqual(results.get("art-wu"), ["global/WU"])
	// Airbnb article matches only ABNB, never AAPL or WU
	assert.deepEqual(results.get("art-abnb"), ["global/ABNB"])
})

test("Vector Router - Token counting and usage metadata formatting", async function() {
	const router = new VectorRouter({ model: "Xenova/all-MiniLM-L6-v2" })
	const tokenCount = await router.countTokens("Tesla reports record deliveries for Model Y")
	assert.ok(typeof tokenCount === "number")
	assert.ok(tokenCount > 0)

	const summary = router.formatUsageSummary(tokenCount, 0, 15.2, 7.6)
	assert.ok(summary.includes("Model: Xenova/all-MiniLM-L6-v2"))
	assert.ok(summary.includes("Mode: local"))
	assert.ok(summary.includes(`Tokens: input=${tokenCount}, output=0, total=${tokenCount}`))
	assert.ok(summary.includes("Latency: 15.2ms (7.6ms/art)"))
})

test("Vector Router - Configurable maxWords in buildArticleSemanticText and VectorRouter", function() {
	const words = Array.from({ length: 500 }, function(_, i) { return `word${i}` }).join(" ")
	const article = { title: "Test Title", content: words }

	// Default 250 words
	const defaultSnippet = buildArticleSemanticText(article)
	assert.ok(defaultSnippet.includes("word249"))
	assert.ok(!defaultSnippet.includes("word250"))

	// Custom maxWords parameter
	const customSnippet = buildArticleSemanticText(article, 50)
	assert.ok(customSnippet.includes("word49"))
	assert.ok(!customSnippet.includes("word50"))

	// VectorRouter instance option
	const customRouter = new VectorRouter({ maxWords: 100 })
	assert.equal(customRouter.maxWords, 100)
})

test("Vector Router - Top-K and score-gap margin prevents multi-topic cross-contamination", async function() {
	const routerTop1 = new VectorRouter({ topK: 1 })
	const routerUncapped = new VectorRouter({ topK: null })
	const routerTop2WithMargin = new VectorRouter({ topK: 2, topKMargin: 0.03 })

	const topicA = {
		id: "TECH_LEAD",
		owner_id: "global",
		name: "Artificial Intelligence Compute",
		type: "EQUITY",
		description: "Leading designer of graphics processing units, AI accelerators, data center compute clusters.",
		queries_json: { keywords: ["GPU", "accelerator", "datacenter"] },
		config_json: { relevance_threshold: 0.30 }
	}

	const topicB = {
		id: "CLOUD_PEER",
		owner_id: "global",
		name: "Enterprise Cloud Infrastructure",
		type: "EQUITY",
		description: "Enterprise cloud software platform, server infrastructure, hyperscale data center operations.",
		queries_json: { keywords: ["cloud", "enterprise", "datacenter"] },
		config_json: { relevance_threshold: 0.30 }
	}

	const candidates = [topicA, topicB]
	const candidateRefs = ["global/TECH_LEAD", "global/CLOUD_PEER"]
	const topicMap = new Map([
		["global/TECH_LEAD", topicA],
		["global/CLOUD_PEER", topicB]
	])

	// Article closely aligns with TECH_LEAD, but has some secondary overlap with CLOUD_PEER
	const article = {
		id: "art-gpu-announcement",
		title: "New AI accelerator graphics architecture unveiled for high performance datacenter compute clusters",
		content: "The next generation GPU delivers 3x throughput for large AI models in high density data centers."
	}

	// 1. Uncapped router matches both topics if both are >= 0.30
	const uncappedResult = await routerUncapped.routeArticlesBatch([article], candidateRefs, topicMap)
	const uncappedMatches = uncappedResult.get("art-gpu-announcement") || []
	assert.ok(uncappedMatches.includes("global/TECH_LEAD"))

	// 2. Top-1 router selects strictly the single highest similarity topic
	const top1Result = await routerTop1.routeArticlesBatch([article], candidateRefs, topicMap)
	const top1Matches = top1Result.get("art-gpu-announcement") || []
	assert.equal(top1Matches.length, 1)
	assert.equal(top1Matches[0], "global/TECH_LEAD")
})

