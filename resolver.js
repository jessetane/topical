import { parseTopicId, toQualifiedTopicId, DEFAULT_OWNER } from "./topic.js"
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

export function hasAdminCapability(user) {
	if (!user) return false
	const caps = Array.isArray(user.capabilities) ? user.capabilities : (function() { try { return JSON.parse(user.capabilities || "[]") } catch(e) { return [] } })()
	return Boolean(caps && caps.includes("admin"))
}

export function resolveTopicRef(topicRef, user = null, db = null) {
	if (!topicRef) return null
	const raw = typeof topicRef === "string" ? topicRef.trim() : ""
	if (user && user.id && (raw.startsWith("~/") || raw.startsWith("~"))) {
		const id = raw.startsWith("~/") ? raw.slice(2).trim() : raw.slice(1).trim()
		if (!id) return null
		return {
			owner_id: user.id,
			id: id,
			full_id: `${user.id}/${id}`
		}
	}
	const parsed = parseTopicId(topicRef)
	if (parsed.owner_id === DEFAULT_OWNER) {
		if (db && db.topics && typeof db.topics.get === "function") {
			if (db.topics.get(parsed.id, DEFAULT_OWNER)) {
				return parsed
			}
			if (user && user.id && db.topics.get(parsed.id, user.id)) {
				return {
					...parsed,
					owner_id: user.id,
					full_id: `${user.id}/${parsed.id}`
				}
			}
			const publicTopic = db.topics.getPublic ? db.topics.getPublic(parsed.id) : null
			if (publicTopic) {
				return {
					...parsed,
					owner_id: publicTopic.owner_id,
					full_id: `${publicTopic.owner_id}/${parsed.id}`
				}
			}
			if (hasAdminCapability(user) && typeof db.topics.list === "function") {
				const allTopics = db.topics.list()
				const matches = allTopics.filter(function(t) { return t.id === parsed.id })
				if (matches.length === 1) {
					return {
						...parsed,
						owner_id: matches[0].owner_id,
						full_id: `${matches[0].owner_id}/${parsed.id}`
					}
				}
			}
		}
	}
	return parsed
}

export function validateAndQualifyWatchlistTopics(topics, user = null, db = null) {
	if (!Array.isArray(topics)) return []
	const out = []
	for (const rawItem of topics) {
		const itemRef = (typeof rawItem === "object" && rawItem !== null && rawItem.topic) ? rawItem.topic : rawItem
		if (typeof itemRef !== "string" || !itemRef.trim()) {
			throw new Error("Invalid topic in watchlist")
		}
		const parsed = resolveTopicRef(itemRef, user, db)
		if (!parsed || !parsed.id) {
			throw new Error(`Invalid topic reference: ${itemRef}`)
		}
		if (db && db.topics && typeof db.topics.get === "function") {
			const topicObj = db.topics.get(parsed.id, parsed.owner_id)
			if (!topicObj) {
				throw new Error(`Topic not found: ${itemRef}`)
			}
			const isAdmin = hasAdminCapability(user)
			const isAllowed = topicObj.is_public === 1 || parsed.owner_id === DEFAULT_OWNER || (user && parsed.owner_id === user.id) || isAdmin
			if (!isAllowed) {
				throw new Error(`Forbidden: Access to private topic denied: ${itemRef}`)
			}
		}
		const qualified = toQualifiedTopicId(parsed)
		if (typeof rawItem === "object" && rawItem !== null) {
			out.push({
				...rawItem,
				topic: qualified
			})
		} else {
			out.push(qualified)
		}
	}
	return out
}

export async function resolveTopic(topicRef, store = null) {
	if (!topicRef) return null
	const parsed = parseTopicId(topicRef)
	if (store) {
		const existing = store.getTopic(parsed.id, parsed.owner_id)
		if (existing) return existing
	}
	return null
}

export function resolveTopicSources(topic) {
	if (!topic) return []
	if (Array.isArray(topic.sources_json)) {
		return topic.sources_json
	}
	if (typeof topic.sources_json === "string") {
		try {
			const parsed = JSON.parse(topic.sources_json)
			if (Array.isArray(parsed)) return parsed
		} catch (e) {}
	}
	if (Array.isArray(topic.sources)) {
		return topic.sources
	}
	if (typeof topic.sources === "string") {
		try {
			const parsed = JSON.parse(topic.sources)
			if (Array.isArray(parsed)) return parsed
		} catch (e) {}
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
