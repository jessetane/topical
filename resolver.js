import { existsSync, readFileSync } from "node:fs"
import { parseTopicId, toQualifiedTopicId, normalizeFlatTopicFields, DEFAULT_OWNER } from "./topic.js"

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
	const caps = Array.isArray(user.capabilities) ? user.capabilities : (function() { try { return JSON.parse(user.capabilities || "[]") } catch { return [] } })()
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
				const matches = allTopics.filter(function (t) { return t.id === parsed.id })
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

export function resolveTargetUserId(rawUser, db = null) {
	if (!rawUser) return undefined
	const trimmed = String(rawUser).trim()
	if (!trimmed) return undefined
	if (db && db.users) {
		const u = (typeof db.users.getByUsername === "function" ? db.users.getByUsername(trimmed) : null) ||
			(typeof db.users.get === "function" ? db.users.get(trimmed) : null)
		if (u && u.id) return u.id
	}
	return trimmed
}

export function buildOwnerUsernameMap(db = null) {
	const map = new Map()
	if (db && db.users && typeof db.users.list === "function") {
		for (const u of db.users.list()) {
			if (u && u.id && u.username) {
				map.set(u.id, u.username)
			}
		}
	}
	return map
}

export function resolveOwnerUsername(ownerId, db = null, ownerUsernameMap = null) {
	if (!ownerId) return null
	if (ownerUsernameMap && ownerUsernameMap.has(ownerId)) {
		return ownerUsernameMap.get(ownerId)
	}
	if (db && db.users && typeof db.users.get === "function") {
		const u = db.users.get(ownerId)
		if (u && u.username) return u.username
	}
	return null
}

export function formatTopicDisplay(topicRef, db = null, ownerUsernameMap = null) {
	if (!topicRef) return ""
	const parsed = parseTopicId(topicRef)
	if (parsed.owner_id === DEFAULT_OWNER || !parsed.owner_id) {
		return parsed.id
	}
	const uname = resolveOwnerUsername(parsed.owner_id, db, ownerUsernameMap)
	if (uname) {
		return `${uname}/${parsed.id}`
	}
	return `${parsed.owner_id}/${parsed.id}`
}

export function resolveEffectiveTopic(topic, db = null, depth = 0) {
	if (!topic) return topic
	let rawObj = topic
	if (typeof topic === "string") {
		const parsed = parseTopicId(topic)
		rawObj = { id: parsed.id, owner_id: parsed.owner_id }
	}
	let cloned = normalizeFlatTopicFields({ ...rawObj })
	if (depth === 0 && cloned.id && db && db.topics && typeof db.topics.get === "function") {
		const parsedSelf = parseTopicId(cloned)
		const storedSelf = db.topics.get(parsedSelf.id, parsedSelf.owner_id)
		if (storedSelf) {
			const mergedSources = (Array.isArray(cloned.sources) && cloned.sources.length > 0) ? cloned.sources : storedSelf.sources
			const mergedThemes = (Array.isArray(cloned.themes) && cloned.themes.length > 0) ? cloned.themes : storedSelf.themes
			const mergedMeta = { ...(storedSelf.meta || {}), ...(cloned.meta || {}) }
			cloned = normalizeFlatTopicFields({
				...storedSelf,
				...cloned,
				sources: mergedSources,
				themes: mergedThemes,
				meta: mergedMeta
			})
		}
	}
	if (!cloned.extends) {
		return cloned
	}
	if (depth >= 5) {
		throw new Error(`Cyclic or excessive template inheritance detected for topic "${cloned.id}" (extends: "${cloned.extends}")`)
	}
	const parentRef = resolveTopicRef(cloned.extends, null, db)
	if (!parentRef) return cloned
	const canonicalId = String(parentRef.id).toLowerCase().trim()
	let parent = (db && db.topics && typeof db.topics.get === "function")
		? (db.topics.get(canonicalId, parentRef.owner_id) || db.topics.get(parentRef.id, parentRef.owner_id))
		: null
	if (!parent) {
		try {
			const templatePath = `config.d/topics/templates/${canonicalId}.json`
			if (existsSync(templatePath)) {
				parent = JSON.parse(readFileSync(templatePath, "utf8"))
			}
		} catch {}
	}
	if (!parent) return cloned
	const resolvedParent = resolveEffectiveTopic(parent, db, depth + 1)
	const childSources = Array.isArray(cloned.sources) && cloned.sources.length > 0 ? cloned.sources : null
	const effectiveSources = childSources || resolvedParent.sources || null
	const parentThemes = Array.isArray(resolvedParent.themes) ? resolvedParent.themes : []
	const childThemes = Array.isArray(cloned.themes) ? cloned.themes : []
	const mergedThemes = Array.from(new Set([...parentThemes, ...childThemes]))
	const effectiveThemes = mergedThemes.length > 0 ? mergedThemes : null
	const effectiveMeta = { ...(resolvedParent.meta || {}), ...(cloned.meta || {}) }
	return {
		...resolvedParent,
		...cloned,
		match: cloned.match || resolvedParent.match || null,
		score: cloned.score || resolvedParent.score || null,
		score_formula: cloned.score_formula || resolvedParent.score_formula || null,
		extract: cloned.extract || resolvedParent.extract || null,
		synthesize: cloned.synthesize || resolvedParent.synthesize || null,
		meta: effectiveMeta,
		sources: effectiveSources,
		themes: effectiveThemes,
		is_template: Boolean(cloned.is_template)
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
			const isAllowed = topicObj.is_public === 1 || topicObj.is_public === true || parsed.owner_id === DEFAULT_OWNER || (user && parsed.owner_id === user.id) || isAdmin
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

export function validateAndQualifyDependencies(dependencies, user = null, db = null, selfTopic = null) {
	if (!dependencies || typeof dependencies !== "object") return {}
	const out = {}
	const selfParsed = selfTopic ? parseTopicId(selfTopic) : null
	const selfQualified = selfParsed ? toQualifiedTopicId(selfParsed) : null
	for (const [rawRef, weight] of Object.entries(dependencies)) {
		if (typeof rawRef !== "string" || !rawRef.trim()) continue
		const parsed = resolveTopicRef(rawRef.trim(), user, db)
		if (!parsed || !parsed.id) {
			throw new Error(`Invalid dependency topic reference: ${rawRef}`)
		}
		const qualified = toQualifiedTopicId(parsed)
		if (selfQualified && qualified === selfQualified) {
			throw new Error(`Self-referential dependency detected: ${selfQualified} cannot depend on itself`)
		}
		if (db && db.topics && typeof db.topics.get === "function") {
			const topicObj = db.topics.get(parsed.id, parsed.owner_id)
			if (!topicObj) {
				throw new Error(`Dependent topic "${rawRef}" does not exist`)
			}
			const isAdmin = hasAdminCapability(user)
			const isAllowed = topicObj.is_public === 1 || topicObj.is_public === true || parsed.owner_id === DEFAULT_OWNER || (user && parsed.owner_id === user.id) || isAdmin
			if (!isAllowed) {
				throw new Error(`Forbidden: Access to private topic denied: ${rawRef}`)
			}
		}
		out[qualified] = weight
	}
	return out
}

export function validateAndQualifyThemes(themes, user = null, db = null, selfTopic = null) {
	if (!Array.isArray(themes)) return null
	const out = []
	const selfParsed = selfTopic ? parseTopicId(selfTopic) : null
	const selfQualified = selfParsed ? toQualifiedTopicId(selfParsed) : null
	for (const rawRef of themes) {
		if (typeof rawRef !== "string" || !rawRef.trim()) continue
		const parsed = resolveTopicRef(rawRef.trim(), user, db)
		if (!parsed || !parsed.id) {
			throw new Error(`Invalid theme topic reference: ${rawRef}`)
		}
		const qualified = toQualifiedTopicId(parsed)
		if (selfQualified && qualified === selfQualified) {
			throw new Error(`Self-referential theme detected: ${selfQualified} cannot subscribe to itself`)
		}
		if (db && db.topics && typeof db.topics.get === "function") {
			const topicObj = db.topics.get(parsed.id, parsed.owner_id)
			if (!topicObj) {
				throw new Error(`Theme topic "${rawRef}" does not exist`)
			}
			const isAdmin = hasAdminCapability(user)
			const isAllowed = topicObj.is_public === 1 || topicObj.is_public === true || parsed.owner_id === DEFAULT_OWNER || (user && parsed.owner_id === user.id) || isAdmin
			if (!isAllowed) {
				throw new Error(`Forbidden: Access to private topic denied: ${rawRef}`)
			}
		}
		if (!out.includes(qualified)) {
			out.push(qualified)
		}
	}
	return out
}

export async function resolveTopic(topicRef, db = null) {
	if (!topicRef) return null
	const parsed = parseTopicId(topicRef)
	if (db && db.topics) {
		const existing = db.topics.get(parsed.id, parsed.owner_id)
		if (existing) return existing
	}
	return null
}

export function resolveTopicSources(topic, db = null) {
	if (!topic) return []
	const effective = resolveEffectiveTopic(topic, db)
	const rawSources = Array.isArray(effective?.sources) ? effective.sources : []
	const resolved = []
	const ownerId = effective?.owner_id || ""
	const addSrc = function(val) {
		if (val && typeof val === "string" && !resolved.includes(val)) {
			resolved.push(val)
		}
	}
	for (const src of rawSources) {
		if (typeof src !== "string") continue
		const s = src.trim()
		if (!s) continue
		if (s.startsWith("http://") || s.startsWith("https://")) {
			addSrc(s)
			continue
		}
		let resolvedUrl = null
		if (db && db.sources && typeof db.sources.get === "function") {
			let sourceRow = db.sources.get(s, ownerId)
			if (!sourceRow && ownerId) {
				sourceRow = db.sources.get(s, "")
			}
			if (sourceRow && sourceRow.url) {
				resolvedUrl = sourceRow.url
			}
		} else {
			try {
				const diskPath = `config.d/sources/${s}.json`
				if (existsSync(diskPath)) {
					const cfg = JSON.parse(readFileSync(diskPath, "utf8"))
					if (cfg && cfg.url) {
						resolvedUrl = cfg.url
					}
				}
			} catch {}
		}
		if (resolvedUrl) {
			addSrc(resolvedUrl)
			if (!resolvedUrl.includes("{")) {
				addSrc(s)
			}
		} else {
			addSrc(s)
		}
	}
	return resolved
}

export function extractTopicTickers(topic) {
	if (!topic) return []
	if (topic.meta && Array.isArray(topic.meta.tickers)) return topic.meta.tickers
	return []
}

export function extractDomainDescriptors(urlOrDomain) {
	if (!urlOrDomain || typeof urlOrDomain !== "string") return []
	const raw = urlOrDomain.trim()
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
	const meta = (topic.meta && typeof topic.meta === "object") ? topic.meta : (typeof topic.meta === "string" ? (function() { try { return JSON.parse(topic.meta) } catch { return {} } })() : {})
	const rawTickers = extractTopicTickers(topic)
	const tickers = rawTickers.length > 0 ? rawTickers : (topic.id ? [topic.id] : [])
	const merged = { ...meta, ...topic }
	const cleanCtx = {}
	for (const [k, v] of Object.entries(merged)) {
		if (typeof v === "string" && ((v.startsWith("[") && v.endsWith("]")) || (v.startsWith("{") && v.endsWith("}")))) {
			try { cleanCtx[k] = JSON.parse(v) } catch { cleanCtx[k] = v }
		} else {
			cleanCtx[k] = v
		}
	}
	return {
		...cleanCtx,
		id: topic.id || "",
		name: topic.name || topic.id || "",
		owner_id: topic.owner_id || "",
		tickers: tickers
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
	if (!topic || !article) return false
	const effective = resolveEffectiveTopic(topic, db)
	const topicSources = resolveTopicSources(effective, db)
	if (topicSources.length === 0) return false
	const sourceInstance = article.source_instance ? String(article.source_instance).toLowerCase().trim() : null
	const sourceTemplate = article.source_template ? String(article.source_template).toLowerCase().trim() : null
	const articleUrl = article.url ? String(article.url).toLowerCase().trim() : null
	const articleSources = Array.isArray(article.sources)
		? article.sources.map(function(s) { return String(s).toLowerCase().trim() }).filter(Boolean)
		: []
	if (!sourceInstance && !sourceTemplate && !articleUrl && articleSources.length === 0) return false
	const domainDescriptors = []
	if (sourceInstance) domainDescriptors.push(...extractDomainDescriptors(sourceInstance))
	if (articleUrl) domainDescriptors.push(...extractDomainDescriptors(articleUrl))
	for (const src of topicSources) {
		if (typeof src !== "string") continue
		const s = src.toLowerCase().trim()
		if (!s) continue
		if (s.includes("{")) {
			const interpolated = interpolateTopicTemplate(src, effective)
			for (const inter of interpolated) {
				const interLower = inter.toLowerCase().trim()
				if (sourceInstance && sourceInstance === interLower) return true
				if (articleSources.includes(interLower)) return true
			}
			continue
		}
		if (sourceTemplate && sourceTemplate === s) return true
		if (sourceInstance && sourceInstance === s) return true
		if (articleSources.includes(s)) return true
		if (s.startsWith("http://") || s.startsWith("https://")) {
			try {
				const u = new URL(s)
				if (!u.search && !s.includes("{")) {
					const domains = extractDomainDescriptors(s)
					for (const d of domains) {
						const dLower = d.toLowerCase().trim()
						if (domainDescriptors.includes(dLower) || articleSources.includes(dLower)) return true
					}
				}
			} catch {}
		}
	}
	return false
}

export async function resolveSymbolMetadata(symbol, db = null) {
	let topic = await resolveTopic(symbol, db)
	if (!topic && db && db.cache) {
		const cikRow = db.cache.getCikRowByTicker(symbol)
		if (cikRow && cikRow.title) {
			const cleaned = cleanCompanyName(cikRow.title)
			topic = {
				id: symbol,
				owner_id: DEFAULT_OWNER,
				name: cleaned || symbol,
				extends: "equity",
				meta: { tickers: [symbol], cik: cikRow.cik }
			}
			if (db.topics) {
				topic = db.topics.upsert(topic)
			}
		}
	}
	if (!topic) return null
	const name = topic.name && topic.name !== topic.id ? topic.name : null
	return {
		symbol: topic.id,
		company_name: topic.name || topic.id,
		search_query: name ? `"${name}" OR "$${topic.id}"` : `"$${topic.id}"`
	}
}

export async function buildSearchQuery(symbol, db = null) {
	const meta = await resolveSymbolMetadata(symbol, db)
	return meta ? meta.search_query : `"$${symbol}"`
}

export async function formatSymbolLabel(symbol, db = null) {
	const topic = await resolveTopic(symbol, db)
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
	const tickers = extractTopicTickers(topic).map(function(t) { return t.toUpperCase() })
	if (topic.name && topic.name.trim()) {
		const name = topic.name.trim()
		const nameRegex = new RegExp(`\\b${escapeRegex(name)}\\b`, "i")
		if (nameRegex.test(text)) return true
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

export function isArticleRelevantToSymbol(article, symbol, db = null) {
	let topic = null
	if (db && db.topics) {
		topic = db.topics.get(symbol, DEFAULT_OWNER)
	}
	if (!topic) {
		topic = {
			id: symbol,
			owner_id: DEFAULT_OWNER,
			meta: { tickers: [symbol] }
		}
	}
	return isArticleRelevantToTopic(article, topic)
}

export class SubscriptionIndex {
	constructor() {
		this.byInstance = new Map()
		this.byDomain = new Map()
		this.topicsById = new Map()
		this.subscribersByTheme = new Map()
		this.activeThemes = new Set()
		this.db = null
	}

	_addMapEntry(map, key, val) {
		if (!key) return
		const k = String(key).toLowerCase().trim()
		if (!k) return
		if (!map.has(k)) map.set(k, new Set())
		map.get(k).add(val)
	}

	rebuild(leafTopics = [], db = null) {
		this.byInstance.clear()
		this.byDomain.clear()
		this.topicsById.clear()
		this.subscribersByTheme.clear()
		this.activeThemes.clear()
		this.db = db
		const concreteRssUrls = new Set()
		for (const rawTopic of (leafTopics || [])) {
			if (!rawTopic) continue
			const effective = resolveEffectiveTopic(rawTopic, db)
			if (!effective || effective.is_template) continue
			const qId = toQualifiedTopicId(effective)
			this.topicsById.set(qId, effective)
			if (effective.extends && String(effective.extends).toLowerCase().trim() === "theme") {
				this.activeThemes.add(qId)
			}
			if (Array.isArray(effective.themes)) {
				for (const themeRef of effective.themes) {
					if (typeof themeRef !== "string" || !themeRef.trim()) continue
					const themeQId = toQualifiedTopicId(themeRef.trim())
					if (!this.subscribersByTheme.has(themeQId)) {
						this.subscribersByTheme.set(themeQId, new Set())
					}
					this.subscribersByTheme.get(themeQId).add(qId)
				}
			}
			const sources = resolveTopicSources(effective, db)
			for (const src of sources) {
				if (typeof src !== "string") continue
				const s = src.trim()
				if (!s) continue
				const sLower = s.toLowerCase()
				if (s.includes("{")) {
					const interpolated = interpolateTopicTemplate(s, effective)
					for (const inter of interpolated) {
						this._addMapEntry(this.byInstance, inter, qId)
						if ((inter.startsWith("http://") || inter.startsWith("https://")) && !inter.includes("finnhub.io") && !inter.includes("stocktwits.com/api")) {
							concreteRssUrls.add(inter)
						}
					}
					continue
				}
				this._addMapEntry(this.byInstance, sLower, qId)
				if (sLower.startsWith("http://") || sLower.startsWith("https://")) {
					if (!sLower.includes("finnhub.io") && !sLower.includes("stocktwits.com/api")) {
						concreteRssUrls.add(s)
					}
					try {
						const u = new URL(s)
						if (!u.search) {
							const domains = extractDomainDescriptors(s)
							for (const d of domains) {
								this._addMapEntry(this.byDomain, d, qId)
							}
						}
					} catch {}
				}
			}
		}
		for (const themeQId of this.subscribersByTheme.keys()) {
			if (this.topicsById.has(themeQId)) {
				this.activeThemes.add(themeQId)
			}
		}
		return Array.from(concreteRssUrls)
	}

	getActiveThemeTopics() {
		const results = []
		for (const qId of this.activeThemes) {
			const topic = this.topicsById.get(qId)
			if (topic) results.push(topic)
		}
		return results
	}

	matchStage1(article) {
		if (!article || this.topicsById.size === 0) return []
		if (Array.isArray(article.target_topic_ids) && article.target_topic_ids.length > 0) {
			const matched = []
			for (const ref of article.target_topic_ids) {
				const qId = toQualifiedTopicId(ref)
				const t = this.topicsById.get(qId)
				if (t) matched.push(t)
			}
			return matched
		}
		const byId = new Map()
		for (const t of this.matchArticle(article)) {
			byId.set(toQualifiedTopicId(t), t)
		}
		for (const t of this.getActiveThemeTopics()) {
			const qId = toQualifiedTopicId(t)
			if (!byId.has(qId)) byId.set(qId, t)
		}
		return Array.from(byId.values())
	}

	matchStage2(matchedStage1TopicIds = [], evaluatedStage1TopicIds = new Set()) {
		const evalSet = evaluatedStage1TopicIds instanceof Set ? evaluatedStage1TopicIds : new Set(evaluatedStage1TopicIds || [])
		const byId = new Map()
		for (const rawId of (matchedStage1TopicIds || [])) {
			const qId = toQualifiedTopicId(rawId)
			const subscribers = this.subscribersByTheme.get(qId)
			if (!subscribers) continue
			for (const subQId of subscribers) {
				if (evalSet.has(subQId) || byId.has(subQId)) continue
				const subTopic = this.topicsById.get(subQId)
				if (subTopic) byId.set(subQId, subTopic)
			}
		}
		return Array.from(byId.values())
	}

	matchArticle(article) {
		if (!article || this.topicsById.size === 0) return []
		if (Array.isArray(article.target_topic_ids) && article.target_topic_ids.length > 0) {
			const matched = []
			for (const ref of article.target_topic_ids) {
				const qId = toQualifiedTopicId(ref)
				const t = this.topicsById.get(qId)
				if (t) matched.push(t)
			}
			return matched
		}
		const candidateIds = new Set()
		const addFromSet = function(set) {
			if (!set) return
			for (const id of set) candidateIds.add(id)
		}
		if (article.source_instance) {
			const inst = String(article.source_instance).toLowerCase().trim()
			addFromSet(this.byInstance.get(inst))
			for (const d of extractDomainDescriptors(inst)) {
				addFromSet(this.byDomain.get(d))
			}
		}
		if (article.source_template) {
			const tpl = String(article.source_template).toLowerCase().trim()
			addFromSet(this.byInstance.get(tpl))
		}
		if (article.url) {
			const u = String(article.url).toLowerCase().trim()
			addFromSet(this.byInstance.get(u))
			for (const d of extractDomainDescriptors(u)) {
				addFromSet(this.byDomain.get(d))
			}
		}
		if (Array.isArray(article.sources)) {
			for (const s of article.sources) {
				if (!s) continue
				const sLower = String(s).toLowerCase().trim()
				addFromSet(this.byInstance.get(sLower))
				addFromSet(this.byDomain.get(sLower))
			}
		}
		const results = []
		for (const qId of candidateIds) {
			const topic = this.topicsById.get(qId)
			if (topic && isArticleSourceAllowedForTopic(topic, article, this.db)) {
				results.push(topic)
			}
		}
		return results
	}
}
