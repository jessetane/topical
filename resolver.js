import { existsSync, readFileSync } from "node:fs"
import { parseTopicId, toQualifiedTopicId, DEFAULT_OWNER } from "./topic.js"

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

	const slashIdx = raw.indexOf("/")
	if (slashIdx !== -1) {
		const prefix = raw.slice(0, slashIdx).trim()
		const id = raw.slice(slashIdx + 1).trim()
		if (db && db.users) {
			const u = (typeof db.users.getByUsername === "function" ? db.users.getByUsername(prefix) : null) ||
			          (typeof db.users.get === "function" ? db.users.get(prefix) : null)
			if (u && u.id) {
				return {
					owner_id: u.id,
					id: id,
					full_id: `${u.id}/${id}`
				}
			}
		}
		return {
			owner_id: prefix,
			id: id,
			full_id: `${prefix}/${id}`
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

export function formatTopicDisplay(topicRef, db = null) {
	if (!topicRef) return ""
	const parsed = parseTopicId(topicRef)
	if (parsed.owner_id === DEFAULT_OWNER || !parsed.owner_id) {
		return parsed.id
	}
	if (db && db.users && typeof db.users.get === "function") {
		const u = db.users.get(parsed.owner_id)
		if (u && u.username) {
			return `${u.username}/${parsed.id}`
		}
	}
	return `${parsed.owner_id}/${parsed.id}`
}

export function resolveEffectiveTopic(topic, db = null, depth = 0) {
	if (!topic || !topic.extends) return topic
	if (depth >= 5) {
		throw new Error(`Cyclic or excessive template inheritance detected for topic "${topic.id}" (extends: "${topic.extends}")`)
	}
	const parentRef = resolveTopicRef(topic.extends, null, db)
	if (!parentRef) return topic
	let parent = (db && db.topics && typeof db.topics.get === "function") ? db.topics.get(parentRef.id, parentRef.owner_id) : null
	if (!parent) {
		try {
			const templatePath = `config.d/topics/templates/${parentRef.id.toLowerCase()}.json`
			if (existsSync(templatePath)) {
				parent = JSON.parse(readFileSync(templatePath, "utf8"))
			}
		} catch (e) {}
	}
	if (!parent) return topic
	const resolvedParent = resolveEffectiveTopic(parent, db, depth + 1)
	const stages = ["routing", "processing", "analysis", "synthesis"]
	const mergedStages = {}
	for (const stage of stages) {
		const parentStage = resolvedParent[stage] || null
		const childStage = topic[stage] || null
		if (parentStage && childStage) {
			mergedStages[stage] = { ...parentStage, ...childStage }
		} else {
			mergedStages[stage] = childStage || parentStage || null
		}
	}
	const childSources = Array.isArray(topic.sources) && topic.sources.length > 0 ? topic.sources : null
	const effectiveSources = childSources || resolvedParent.sources || null
	const childKeywords = Array.isArray(topic.keywords) && topic.keywords.length > 0 ? topic.keywords : null
	const effectiveKeywords = childKeywords || resolvedParent.keywords || []
	const effectiveTickers = Array.isArray(topic.tickers) ? topic.tickers : []

	return {
		...resolvedParent,
		...topic,
		...mergedStages,
		sources: effectiveSources,
		keywords: effectiveKeywords,
		tickers: effectiveTickers,
		is_template: Boolean(topic.is_template)
	}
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

export function resolveTopicSources(topic, db = null) {
	if (!topic) return []
	let effective = topic
	if (topic.extends && (!topic.sources || topic.sources.length === 0)) {
		effective = resolveEffectiveTopic(topic, db)
	}
	const rawSources = Array.isArray(effective?.sources) ? effective.sources : (Array.isArray(topic.sources) ? topic.sources : [])
	const resolved = []
	for (const src of rawSources) {
		if (typeof src !== "string") continue
		const s = src.trim()
		if (!s) continue
		if (s.startsWith("http://") || s.startsWith("https://")) {
			resolved.push(s)
		} else if (db && db.sources && typeof db.sources.get === "function") {
			let sourceRow = db.sources.get(s, topic.owner_id || "")
			if (!sourceRow && topic.owner_id) {
				sourceRow = db.sources.get(s, "")
			}
			if (sourceRow && sourceRow.mode === "pull" && sourceRow.url) {
				resolved.push(sourceRow.url)
			} else {
				resolved.push(s)
			}
		} else {
			resolved.push(s)
		}
	}
	return resolved
}

export function extractTopicTickers(topic) {
	if (!topic) return []
	return Array.isArray(topic.tickers) ? topic.tickers : []
}

export function extractDomainDescriptors(urlOrDomain) {
	if (!urlOrDomain || typeof urlOrDomain !== "string") return []
	let raw = urlOrDomain.trim()
	if (raw.startsWith("rss:")) raw = raw.slice(4).trim()
	let host = ""
	try {
		if (raw.startsWith("http://") || raw.startsWith("https://")) {
			const parsed = new URL(raw)
			host = parsed.hostname.toLowerCase()
		} else {
			host = raw.split("/")[0].toLowerCase()
		}
	} catch {
		host = raw.toLowerCase()
	}
	host = host.replace(/^www\./, "")
	if (!host || !host.includes(".")) return []
	const descriptors = [host]
	const parts = host.split(".")
	if (parts.length > 2) {
		const rootDomain = parts.slice(-2).join(".")
		descriptors.push(rootDomain)
	}
	return Array.from(new Set(descriptors))
}

export function getTopicTemplateContext(topic) {
	if (!topic) return {}
	return {
		...topic,
		id: topic.id || "",
		name: topic.name || "",
		owner_id: topic.owner_id || "",
		tickers: topic.tickers || [],
		keywords: topic.keywords || []
	}
}

export function interpolateTopicTemplate(templateStr, topic) {
	if (!templateStr || typeof templateStr !== "string" || !topic) return []
	if (!templateStr.includes("{")) return [templateStr]
	const ctx = getTopicTemplateContext(topic)
	const rawMatches = templateStr.match(/\{([a-zA-Z0-9_]+)\}/g) || []
	if (rawMatches.length === 0) return [templateStr]
	const uniqueVars = Array.from(new Set(rawMatches.map(function(m) { return m.slice(1, -1) })))
	let results = [templateStr]
	for (const varName of uniqueVars) {
		const val = ctx[varName]
		if (val === undefined || val === null || val === "" || (Array.isArray(val) && val.length === 0)) {
			return []
		}
		const regex = new RegExp(`\\{${varName}\\}`, "g")
		if (Array.isArray(val)) {
			const nextResults = []
			for (const r of results) {
				for (const item of val) {
					if (item !== null && item !== undefined && item !== "") {
						const encoded = encodeURIComponent(item)
						nextResults.push(r.replace(regex, function() { return encoded }))
					}
				}
			}
			results = nextResults
		} else {
			const encoded = encodeURIComponent(val)
			results = results.map(function(r) {
				return r.replace(regex, function() { return encoded })
			})
		}
	}
	return Array.from(new Set(results))
}

export function isArticleSourceAllowedForTopic(topic, article, db = null) {
	if (!topic) return false
	if (!article) return true
	const sources = Array.isArray(topic.sources) ? topic.sources : []
	if (sources.length === 0) return true
	const artSource = (article.source || "").toLowerCase().trim()
	const artUrl = (article.url || "").toLowerCase().trim()
	let artHost = ""
	try {
		if (artUrl.startsWith("http://") || artUrl.startsWith("https://")) {
			artHost = new URL(artUrl).hostname.toLowerCase().replace(/^www\./, "")
		}
	} catch (e) {}
	const artSourcesList = Array.isArray(article.sources) ? article.sources.map(function(s) { return String(s).toLowerCase().trim() }) : []
	for (const src of sources) {
		if (typeof src !== "string") continue
		const rawS = src.trim().toLowerCase()
		if (!rawS) continue
		const s = rawS.startsWith("rss:") ? rawS.slice(4).trim() : rawS
		if (artSourcesList.includes(rawS) || artSourcesList.includes(s)) {
			return true
		}
		if (s.startsWith("http://") || s.startsWith("https://")) {
			try {
				const srcHost = new URL(s).hostname.toLowerCase().replace(/^www\./, "")
				if (artHost && (artHost === srcHost || artHost.endsWith("." + srcHost) || srcHost.endsWith("." + artHost))) {
					return true
				}
				for (const item of artSourcesList) {
					const cleanItem = item.startsWith("rss:") ? item.slice(4).trim() : item
					if (cleanItem === srcHost || cleanItem.endsWith("." + srcHost) || srcHost.endsWith("." + cleanItem)) {
						return true
					}
				}
			} catch (e) {}
			if (artUrl && artUrl.startsWith(s)) {
				return true
			}
		} else {
			if (artSource === s || artSource === rawS || artSource.startsWith(s + ":") || artSource.startsWith(s + "_") || s.startsWith(artSource + ":") || s.startsWith(artSource + "_") || artSource.endsWith("/" + s)) {
				return true
			}
			if (article.is_sec_filing && (s === "sec" || rawS === "sec")) {
				return true
			}
			if (db && db.sources && typeof db.sources.get === "function") {
				const sourceRow = db.sources.get(src, topic.owner_id || "") || db.sources.get(src, "")
				if (sourceRow && sourceRow.url) {
					try {
						const srcHost = new URL(sourceRow.url).hostname.toLowerCase().replace(/^www\./, "")
						if (artHost && (artHost === srcHost || artHost.endsWith("." + srcHost) || srcHost.endsWith("." + artHost))) {
							return true
						}
					} catch (e) {}
				}
			}
		}
	}
	const isRssArt = artSource.includes("rss") || (article.id && String(article.id).startsWith("rss_"))
	if (isRssArt && artSourcesList.length === 0 && !artUrl) {
		const hasRssSource = sources.some(function(src) {
			if (typeof src !== "string") return false
			const rawS = src.trim().toLowerCase()
			return rawS.startsWith("rss:") || rawS.startsWith("http://") || rawS.startsWith("https://") || rawS === "rss"
		})
		if (hasRssSource) return true
	}
	if (!artSource || artSource === "test" || artSource === "mock" || artSource === "synthetic") {
		return true
	}
	return false
}

export async function resolveSymbolMetadata(symbol, store = null) {
	const topic = await resolveTopic(symbol, store)
	if (!topic) return null
	const keywords = topic.keywords || []
	return {
		symbol: topic.id,
		company_name: topic.name,
		search_query: (keywords.length > 0) ? `"${keywords[0]}" OR "$${topic.id}"` : `"$${topic.id}"`,
		keywords: keywords.length > 0 ? keywords : [topic.id]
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
	const keywords = Array.isArray(topic.keywords) ? topic.keywords : []
	const tickers = (Array.isArray(topic.tickers) ? topic.tickers : []).map(function(t) { return t.toUpperCase() })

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
			tickers: [symbol],
			keywords: []
		}
	}
	return isArticleRelevantToTopic(article, topic)
}
