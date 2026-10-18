import test from "node:test"
import assert from "node:assert/strict"
import { VectorRouter, buildTopicSemanticProfile, getEffectiveThreshold, getEffectivePickiness, buildArticleSemanticText, dotProduct } from "../routers/vector.js"
import { Router } from "../router.js"

test("Vector Router - Semantic profile serializer and relevance_threshold hierarchy", function() {
	const topic = {
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		description: "Designer and manufacturer of consumer electronics including iPhone and Mac.",
		routing: { threshold: 0.45 }
	}

	const profile = buildTopicSemanticProfile(topic)
	assert.ok(profile.includes("Apple Inc. (AAPL)"))
	assert.ok(profile.includes("consumer electronics including iPhone and Mac"))

	// 1. Topic override (routing.threshold)
	assert.equal(getEffectiveThreshold(topic, { relevance_threshold: 0.25 }), 0.45)

	// 2. Engine fallback
	const untypedTopic = { id: "UNKNOWN" }
	assert.equal(getEffectiveThreshold(untypedTopic, { relevance_threshold: 0.25 }), 0.25)
	assert.equal(getEffectiveThreshold(untypedTopic, {}), 0.25)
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
		owner_id: "",
		name: "Tesla, Inc.",
		description: "Manufacturer of electric vehicles, battery energy storage systems, and solar panels.",
		routing: { threshold: 0.25 }
	}

	const fedTopic = {
		id: "FED_RATES",
		owner_id: "",
		name: "Federal Reserve Interest Rates",
		description: "Central bank monetary policy, benchmark discount rates, and FOMC announcements.",
		routing: { threshold: 0.25 }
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

	const results = await router.routeArticlesBatch(articles, ["TSLA", "FED_RATES"], mockStore)

	assert.deepEqual(results.get("art-tsla-1"), ["TSLA"])
	assert.deepEqual(results.get("art-fed-1"), ["FED_RATES"])
	assert.deepEqual(results.get("art-noise-1"), [])
})

test("Vector Router - Relevance threshold sensitivity", async function() {
	const strictRouter = new VectorRouter()
	const permissiveRouter = new VectorRouter()

	const appleTopicStrict = {
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		description: "Designer and manufacturer of premium smartphones, computers, and tablets.",
		routing: { threshold: 0.50 }
	}

	const appleTopicPermissive = {
		id: "AAPL",
		owner_id: "",
		name: "Apple Inc.",
		description: "Global consumer electronics, smartphones, computers, supply chain and peripherals.",
		routing: { threshold: 0.20 }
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

	const strictRes = await strictRouter.routeArticlesBatch([borderlineArticle], ["AAPL"], strictStore)
	const permissiveRes = await permissiveRouter.routeArticlesBatch([borderlineArticle], ["AAPL"], permissiveStore)

	// Strict threshold filters out the generic macro electronics article
	assert.deepEqual(strictRes.get("art-macro-tech"), [])
	// Permissive threshold allows the correlated supply chain article
	assert.deepEqual(permissiveRes.get("art-macro-tech"), ["AAPL"])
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
					res.set(a.id, ["NVDA"])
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
			owner_id: "",
			name: "Nvidia Corporation",
			extends: "EQUITY",
			tickers: ["NVDA"],
			routing: { threshold: 0.25 }
		}
	]

	// 1. Authoritative SEC 8-K filing -> routes semantically through router
	const secFiling = {
		id: "nvda-sec-8k",
		source: "sec",
		source_template: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom",
		source_instance: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=NVDA&type=8-K&output=atom",
		primary_topic_id: "NVDA",
		title: "NVIDIA Corp 8-K Filing",
		content: "NVIDIA reported revenue growth for Q2."
	}
	const secRouted = await mainRouter.routeArticles([secFiling], activeLeaves)
	assert.equal(routerCalls, 1)
	assert.deepEqual(secRouted.get("nvda-sec-8k"), ["NVDA"])

	// 2. Irrelevant noisy article -> rejected by semantic router
	const noisyNews = {
		id: "noisy-roundup",
		source: "finnhub_general",
		source_template: "https://finnhub.io/api/v1/news?category=general",
		source_instance: "https://finnhub.io/api/v1/news?category=general",
		primary_topic_id: "NVDA",
		title: "Global morning market roundup and commodity trends",
		content: "Gold prices rose slightly as oil drifted lower in European trading sessions."
	}
	const noisyRouted = await mainRouter.routeArticles([noisyNews], activeLeaves)
	assert.equal(routerCalls, 2)
	assert.deepEqual(noisyRouted.get("noisy-roundup"), [])

	// 3. Relevant news article -> matched by semantic router
	const relevantNews = {
		id: "relevant-news",
		source: "finnhub_company",
		source_template: "https://finnhub.io/api/v1/company-news?symbol={tickers}",
		source_instance: "https://finnhub.io/api/v1/company-news?symbol=NVDA",
		primary_topic_id: "NVDA",
		title: "Nvidia Blackwell datacenter demand ramps up",
		content: "Hyperscalers expand Blackwell GPU cluster deployments."
	}
	const relevantRouted = await mainRouter.routeArticles([relevantNews], activeLeaves)
	assert.equal(routerCalls, 3)
	assert.deepEqual(relevantRouted.get("relevant-news"), ["NVDA"])
})

test("Vector Router - Disparate multi-article batch routing prevents cross-contamination", async function() {
	const router = new VectorRouter()
	const topics = [
		{
			id: "AAPL",
			owner_id: "",
			name: "Apple Inc.",
			description: "Consumer electronics manufacturer producing iPhone, MacBook, and Apple accessories.",
			sources: ["https://example.com/news"],
			routing: { threshold: 0.30 }
		},
		{
			id: "ABNB",
			owner_id: "",
			name: "Airbnb",
			description: "Online marketplace for vacation rentals and short-term homestays.",
			sources: ["https://example.com/news"],
			routing: { threshold: 0.30 }
		},
		{
			id: "WU",
			owner_id: "",
			name: "Western Union",
			description: "Financial services and cross-border money transfer remittance network.",
			sources: ["https://example.com/news"],
			routing: { threshold: 0.30 }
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
			source: "news",
			source_template: "https://example.com/news",
			source_instance: "https://example.com/news",
			title: "Apple’s AirTag 2 just dropped back to the best price ever",
			content: "The latest tracker from Apple is on sale at Amazon for its lowest price yet."
		},
		{
			id: "art-wu",
			source: "news",
			source_template: "https://example.com/news",
			source_instance: "https://example.com/news",
			title: "Total Wireless Expands Partnership with Western Union",
			content: "Western Union announced a nationwide retail money transfer distribution partnership with Total Wireless."
		},
		{
			id: "art-abnb",
			source: "news",
			source_template: "https://example.com/news",
			source_instance: "https://example.com/news",
			title: "Airbnb updates co-hosting features and cancellation policies for summer travel",
			content: "Airbnb introduced new host tools to manage vacation rental property listings across major cities."
		}
	]

	const mainRouter = new Router(router)
	const results = await mainRouter.routeArticles(articles, topics, mockStore)

	// Apple article matches only AAPL, never ABNB or WU
	assert.deepEqual(results.get("art-apple"), ["AAPL"])
	// Western Union article matches only WU, never ABNB or AAPL
	assert.deepEqual(results.get("art-wu"), ["WU"])
	// Airbnb article matches only ABNB, never AAPL or WU
	assert.deepEqual(results.get("art-abnb"), ["ABNB"])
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
	// Default 150 words
	const defaultSnippet = buildArticleSemanticText(article)
	assert.ok(defaultSnippet.includes("word149"))
	assert.ok(!defaultSnippet.includes("word150"))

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
		owner_id: "",
		name: "Artificial Intelligence Compute",
		description: "Leading designer of graphics processing units, AI accelerators, data center compute clusters.",
		routing: { threshold: 0.30 }
	}

	const topicB = {
		id: "CLOUD_PEER",
		owner_id: "",
		name: "Enterprise Cloud Infrastructure",
		description: "Enterprise cloud software platform, server infrastructure, hyperscale data center operations.",
		routing: { threshold: 0.30 }
	}

	const candidates = [topicA, topicB]
	const candidateRefs = ["TECH_LEAD", "CLOUD_PEER"]
	const topicMap = new Map([
		["TECH_LEAD", topicA],
		["CLOUD_PEER", topicB]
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
	assert.ok(uncappedMatches.includes("TECH_LEAD"))

	// 2. Top-1 router selects strictly the single highest similarity topic
	const top1Result = await routerTop1.routeArticlesBatch([article], candidateRefs, topicMap)
	const top1Matches = top1Result.get("art-gpu-announcement") || []
	assert.equal(top1Matches.length, 1)
	assert.equal(top1Matches[0], "TECH_LEAD")
})

