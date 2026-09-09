import { parseTopicId, DEFAULT_OWNER } from "./topic.js"
import { TopicType, DefaultTypeSources } from "./types.js"

export function cleanCompanyName(rawName) {
	if (!rawName) return ""
	const cleaned = rawName
		.replace(/\b(INC|INCORRECT|CORP|CORPORATION|CO|COMPANY|PLC|LTD|LIMITED|LLC|CLASS [A-Z]|HLDG|HOLDINGS|HOLDING|DE|USA)\b/gi, "")
		.replace(/[\/,\.-]/g, " ")
		.replace(/\s+/g, " ")
		.trim()

	return cleaned.split(" ").map(function(word) {
		if (word.includes("&") || (word.length <= 1 && word !== "a" && word !== "A")) return word.toUpperCase()
		return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
	}).join(" ")
}

export async function resolveTopic(topicRef, store = null) {
	if (!topicRef) return null
	const parsed = parseTopicId(topicRef)
	if (store) {
		const existing = store.getTopic(parsed.id, parsed.owner_id)
		if (existing) return existing
	}

	// Auto-infer equity ticker for default namespace
	if (parsed.owner_id === DEFAULT_OWNER) {
		const cleanTicker = parsed.id.trim().toUpperCase()
		let companyName = cleanTicker

		if (store) {
			const cikRow = store.getCikRowByTicker(cleanTicker)
			if (cikRow && cikRow.title) {
				companyName = cleanCompanyName(cikRow.title) || cleanTicker
			}
		}

		if (companyName === cleanTicker && typeof fetch === "function") {
			try {
				let cachedMap = globalThis.__secTickerMapCache
				if (!cachedMap) {
					if (!globalThis.__secSourceInstance) {
						// Dynamically import to avoid top-level circular dependencies or loading overhead if unused
						const { SecSource } = await import("./sources/sec.js")
						globalThis.__secSourceInstance = new SecSource()
					}
					cachedMap = await globalThis.__secSourceInstance.getTickerMap(store)
					globalThis.__secTickerMapCache = cachedMap
				}
				if (cachedMap && cachedMap.get(cleanTicker)) {
					const entry = cachedMap.get(cleanTicker)
					if (store && (!store.getCikForTicker(cleanTicker))) {
						store.upsertCikMapping(entry.cik, cleanTicker, entry.title)
					}
					if (entry.title) companyName = cleanCompanyName(entry.title)
				}
			} catch (err) {}
		}

		const keywords = []
		if (companyName && companyName !== cleanTicker) {
			keywords.push(companyName)
		}
		keywords.push(`$${cleanTicker}`)

		const newTopic = {
			id: cleanTicker,
			owner_id: DEFAULT_OWNER,
			name: companyName || cleanTicker,
			type: TopicType.EQUITY,
			is_public: 1,
			queries_json: {
				tickers: [cleanTicker],
				keywords: keywords
			},
			sources_json: null,
			prompts_json: {},
			dependencies_json: {},
			config_json: {}
		}

		if (store) {
			store.upsertTopic(newTopic)
		}
		return newTopic
	}

	return null
}

export function resolveTopicSources(topic) {
	if (!topic) return []
	if (Array.isArray(topic.sources_json)) {
		return topic.sources_json
	}
	if (Array.isArray(topic.sources)) {
		return topic.sources
	}
	const type = topic.type || TopicType.EQUITY
	return DefaultTypeSources[type] || []
}

export async function resolveSymbolMetadata(symbol, store = null) {
	const topic = await resolveTopic(symbol, store)
	if (!topic) return null
	const queries = topic.queries_json || {}
	return {
		symbol: topic.id,
		company_name: topic.name,
		search_query: (queries.keywords && queries.keywords.length > 0) ? `"${queries.keywords[0]}" OR "$${topic.id}"` : `"$${topic.id}"`,
		keywords: queries.keywords || [topic.id]
	}
}

export async function buildSearchQuery(symbol, store = null) {
	const meta = await resolveSymbolMetadata(symbol, store)
	return meta ? meta.search_query : `"$${symbol}"`
}

export async function formatSymbolLabel(symbol, store = null) {
	const topic = await resolveTopic(symbol, store)
	if (topic && topic.name && topic.name !== topic.id) {
		return `${topic.id} (${topic.name})`
	}
	return symbol
}

function escapeRegex(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function isArticleRelevantToTopic(article, topic) {
	if (!article || (!article.title && !article.content)) return false
	if (!topic) return false

	const text = `${article.title || ""} ${article.content || ""}`
	const queries = topic.queries_json || {}
	const keywords = queries.keywords || []
	const tickers = (queries.tickers || []).map(function(t) { return t.toUpperCase() })

	for (const rawKw of keywords) {
		if (!rawKw) continue
		const kw = rawKw.trim()
		if (kw.startsWith("$")) {
			const clean = kw.slice(1).trim()
			const regex = new RegExp(`\\$${escapeRegex(clean)}\\b`, "i")
			if (regex.test(text)) return true
		} else {
			const regex = new RegExp(`\\b${escapeRegex(kw)}\\b`, "i")
			if (regex.test(text)) return true
		}
	}

	for (const ticker of tickers) {
		const cashtagRegex = new RegExp(`\\$${escapeRegex(ticker)}\\b`, "i")
		const exchangeTagRegex = new RegExp(`\\b(NYSE|NASDAQ|AMEX):\\s*${escapeRegex(ticker)}\\b`, "i")
		const parenTagRegex = new RegExp(`\\(${escapeRegex(ticker)}\\)`, "i")
		if (cashtagRegex.test(text) || exchangeTagRegex.test(text) || parenTagRegex.test(text)) {
			return true
		}
	}

	return false
}

export function isArticleRelevantToSymbol(article, symbol, store = null) {
	let topic = null
	if (store) {
		topic = store.getTopic(symbol, DEFAULT_OWNER)
	}
	if (!topic) {
		topic = {
			id: symbol,
			owner_id: DEFAULT_OWNER,
			type: TopicType.EQUITY,
			queries_json: { tickers: [symbol], keywords: [] },
			config_json: {}
		}
	}
	return isArticleRelevantToTopic(article, topic)
}
