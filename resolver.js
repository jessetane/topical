import { parseTopicId, toQualifiedTopicId, parseDependencies, resolveEffectiveTopic, extractSourceSpec, DEFAULT_OWNER, STANDARD_TOPICS } from "./topic.js"
import { loadSourceConfig } from "./config.js"
import { isSecSubmissionsSourceUrl } from "./sources/sec.js"
import { isAdmin } from "./db/users.js"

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
			if (isAdmin(user) && typeof db.topics.list === "function") {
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
			const isAllowed = topicObj.is_public === 1 || topicObj.is_public === true || parsed.owner_id === DEFAULT_OWNER || (user && parsed.owner_id === user.id) || isAdmin(user)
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

export function checkAcyclicDependencies (targetQualified, currentDeps, db = null, ownerCtx = null, path = [targetQualified]) {
	if (!currentDeps || typeof currentDeps !== "object") return
	for (const depRef of Object.keys(currentDeps)) {
		const parsedDep = (db ? resolveTopicRef(depRef, ownerCtx, db) : null) || parseTopicId(depRef)
		const depQualified = toQualifiedTopicId(parsedDep)
		if (path.includes(depQualified)) {
			throw new Error(`Cyclic dependency detected: ${[...path, depQualified].join(" -> ")}`)
		}
		if (db && db.topics && typeof db.topics.get === "function") {
			const depTopic = db.topics.get(parsedDep.id, parsedDep.owner_id) || (parsedDep.owner_id ? db.topics.get(parsedDep.id, DEFAULT_OWNER) : null)
			if (depTopic) {
				const nestedDeps = parseDependencies(depTopic)
				if (Object.keys(nestedDeps).length > 0) {
					checkAcyclicDependencies(targetQualified, nestedDeps, db, { id: depTopic.owner_id }, [...path, depQualified])
				}
			}
		}
	}
}

export function validateAndQualifyDependencies (dependencies, user = null, db = null, selfTopic = null) {
	if (!dependencies || typeof dependencies !== "object") return {}
	const out = {}
	const selfParsed = selfTopic ? parseTopicId(selfTopic) : null
	const selfQualified = selfParsed ? toQualifiedTopicId(selfParsed) : null
	const ownerCtx = selfParsed && selfParsed.owner_id !== undefined ? { id: selfParsed.owner_id, capabilities: user?.capabilities, isAdmin: user?.isAdmin } : user
	for (const [rawRef, weight] of Object.entries(dependencies)) {
		if (typeof rawRef !== "string" || !rawRef.trim()) continue
		const parsed = resolveTopicRef(rawRef.trim(), ownerCtx, db)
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
			const isAllowed = topicObj.is_public === 1 || topicObj.is_public === true || parsed.owner_id === DEFAULT_OWNER || (user && parsed.owner_id === user.id) || (selfParsed && parsed.owner_id === selfParsed.owner_id) || isAdmin(user)
			if (!isAllowed) {
				throw new Error(`Forbidden: Access to private topic denied: ${rawRef}`)
			}
		}
		out[qualified] = weight
	}
	if (selfQualified && db) {
		checkAcyclicDependencies(selfQualified, out, db, ownerCtx, [selfQualified])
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
		if (parsed.owner_id !== DEFAULT_OWNER) {
			throw new Error(`Topic "${rawRef}" is not a platform theme (must be a platform-owned topic with extends: "theme")`)
		}
		const topicObj = (db && db.topics && typeof db.topics.get === "function")
			? db.topics.get(parsed.id, DEFAULT_OWNER)
			: STANDARD_TOPICS.find(function(t) { return (!t.owner_id || t.owner_id === DEFAULT_OWNER) && t.id === parsed.id })
		if (!topicObj) {
			throw new Error(`Theme topic "${rawRef}" does not exist`)
		}
		if (String(topicObj.extends || "").toLowerCase().trim() !== "theme" || topicObj.is_template) {
			throw new Error(`Topic "${rawRef}" is not a platform theme (must be a platform-owned topic with extends: "theme")`)
		}
		if (!out.includes(qualified)) {
			out.push(qualified)
		}
	}
	return out
}

export function resolveTopicSourceEntries(topic, db = null) {
	if (!topic) return []
	const effective = resolveEffectiveTopic(topic, db)
	const rawSources = Array.isArray(effective?.sources) ? effective.sources : []
	const byUrl = new Map()
	const ownerId = effective?.owner_id || ""
	const isPlatformTopic = !ownerId
	const addEntry = function(url, maxIntervalMs, allowPlatformInterval = false) {
		if (!url || typeof url !== "string") return
		const prev = byUrl.get(url)
		if (!prev) {
			byUrl.set(url, {
				url,
				maxIntervalMs: maxIntervalMs || null,
				isPlatform: isPlatformTopic,
				allowPlatformInterval: Boolean(allowPlatformInterval),
				ownerId
			})
			return
		}
		prev.allowPlatformInterval = prev.allowPlatformInterval || Boolean(allowPlatformInterval)
		if (maxIntervalMs) {
			prev.maxIntervalMs = prev.maxIntervalMs ? Math.min(prev.maxIntervalMs, maxIntervalMs) : maxIntervalMs
		}
	}
	for (const rawEntry of rawSources) {
		const spec = extractSourceSpec(rawEntry)
		if (!spec) continue
		const s = spec.ref
		if (s.startsWith("http://") || s.startsWith("https://")) {
			addEntry(s, spec.maxIntervalMs, isPlatformTopic)
			continue
		}
		let resolvedUrl = null
		let sourceMaxIntervalMs = null
		let fromPlatformSource = false
		if (db && db.sources && typeof db.sources.get === "function") {
			let sourceRow = db.sources.get(s, ownerId)
			if (!sourceRow && ownerId) {
				sourceRow = db.sources.get(s, "")
			}
			if (sourceRow) {
				fromPlatformSource = !sourceRow.owner_id
				if (sourceRow.url) resolvedUrl = sourceRow.url
				const p = sourceRow.parameters && typeof sourceRow.parameters === "object" ? sourceRow.parameters : null
				const rawMax = sourceRow.max_interval_ms ?? p?.max_interval_ms
				if (rawMax !== undefined && rawMax !== null && Number.isFinite(Number(rawMax)) && Number(rawMax) > 0) {
					sourceMaxIntervalMs = Math.round(Number(rawMax))
				}
			}
		} else {
			const cfg = loadSourceConfig(s)
			if (cfg && Object.keys(cfg).length > 0) {
				fromPlatformSource = !cfg.owner_id
				if (cfg.url) resolvedUrl = cfg.url
				const rawMax = cfg.max_interval_ms ?? cfg.parameters?.max_interval_ms
				if (rawMax !== undefined && rawMax !== null && Number.isFinite(Number(rawMax)) && Number(rawMax) > 0) {
					sourceMaxIntervalMs = Math.round(Number(rawMax))
				}
			}
		}
		const mergedMax = isPlatformTopic
			? ((spec.maxIntervalMs && sourceMaxIntervalMs) ? Math.min(spec.maxIntervalMs, sourceMaxIntervalMs) : (spec.maxIntervalMs || sourceMaxIntervalMs))
			: (fromPlatformSource ? sourceMaxIntervalMs : spec.maxIntervalMs)
		const allowPlatformInterval = isPlatformTopic || (fromPlatformSource && Boolean(sourceMaxIntervalMs))
		if (resolvedUrl) {
			addEntry(resolvedUrl, mergedMax, allowPlatformInterval)
			if (!resolvedUrl.includes("{")) {
				addEntry(s, mergedMax, allowPlatformInterval)
			}
		} else {
			addEntry(s, mergedMax, allowPlatformInterval)
		}
	}
	return Array.from(byUrl.values())
}

export function resolveTopicSources(topic, db = null) {
	return resolveTopicSourceEntries(topic, db).map(function(e) { return e.url })
}

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
	"co.uk", "org.uk", "gov.uk", "ac.uk", "net.uk", "me.uk", "plc.uk", "ltd.uk",
	"com.au", "net.au", "org.au", "edu.au", "gov.au",
	"co.jp", "ne.jp", "or.jp", "go.jp", "ac.jp",
	"co.nz", "org.nz", "govt.nz",
	"co.za", "org.za", "gov.za",
	"co.kr", "or.kr", "go.kr",
	"co.in", "net.in", "org.in", "gov.in",
	"co.il", "org.il", "ac.il", "gov.il",
	"com.br", "org.br", "gov.br",
	"com.cn", "net.cn", "org.cn", "gov.cn",
	"com.hk", "org.hk", "gov.hk",
	"com.sg", "org.sg", "gov.sg",
	"com.tw", "org.tw", "gov.tw",
	"com.mx", "org.mx", "gob.mx",
	"com.tr", "org.tr", "gov.tr",
	"com.ar", "gov.ar",
	"co.id", "or.id", "go.id",
	"co.th", "or.th", "go.th",
	"com.my", "gov.my",
	"com.ph", "gov.ph",
	"com.vn", "gov.vn",
	"gc.ca", "gov.ie", "europa.eu"
])

export function extractDomainDescriptors(urlOrDomain) {
	if (!urlOrDomain || typeof urlOrDomain !== "string") return []
	const raw = urlOrDomain.trim()
	let host = ""
	try {
		if (raw.startsWith("http://") || raw.startsWith("https://")) {
			const parsed = new URL(raw)
			host = parsed.hostname.toLowerCase()
		} else {
			host = raw.split("/")[0].split(":")[0].toLowerCase()
		}
	} catch {
		host = raw.toLowerCase()
	}
	host = host.replace(/^www\./, "").replace(/\.$/, "")
	if (!host || !host.includes(".") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return []
	const parts = host.split(".").filter(Boolean)
	if (parts.length < 2) return []
	const suffix2 = parts.slice(-2).join(".")
	if (MULTI_LABEL_PUBLIC_SUFFIXES.has(suffix2)) {
		if (parts.length <= 2) return []
		const descriptors = [host]
		if (parts.length > 3) {
			descriptors.push(parts.slice(-3).join("."))
		}
		return Array.from(new Set(descriptors))
	}
	const descriptors = [host]
	if (parts.length > 2) {
		descriptors.push(suffix2)
	}
	return Array.from(new Set(descriptors))
}

export function getTopicTemplateContext(topic) {
	if (!topic) return {}
	const meta = (topic.meta && typeof topic.meta === "object") ? topic.meta : (typeof topic.meta === "string" ? (function() { try { return JSON.parse(topic.meta) } catch { return {} } })() : {})
	const merged = { ...meta, ...topic }
	const cleanCtx = {}
	for (const [k, v] of Object.entries(merged)) {
		let parsedVal = v
		if (typeof v === "string" && ((v.startsWith("[") && v.endsWith("]")) || (v.startsWith("{") && v.endsWith("}")))) {
			try { parsedVal = JSON.parse(v) } catch { parsedVal = v }
		}
		cleanCtx[k] = parsedVal
		if (Array.isArray(parsedVal) && parsedVal.length > 0 && k.endsWith("s") && k.length > 1) {
			const singularKey = k.slice(0, -1)
			if (cleanCtx[singularKey] === undefined) {
				cleanCtx[singularKey] = parsedVal[0]
			}
		} else if (!Array.isArray(parsedVal) && parsedVal !== undefined && parsedVal !== null && parsedVal !== "" && typeof parsedVal !== "object") {
			const pluralKey = `${k}s`
			if (cleanCtx[pluralKey] === undefined) {
				cleanCtx[pluralKey] = [String(parsedVal)]
			}
		}
	}
	return {
		...cleanCtx,
		id: topic.id ? [String(topic.id)] : [],
		name: topic.name || topic.id || "",
		owner_id: topic.owner_id || ""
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
				if (!u.search && !s.includes("{") && !isSecSubmissionsSourceUrl(s)) {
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

export class SubscriptionIndex {
	constructor() {
		this.byInstance = new Map()
		this.byDomain = new Map()
		this.topicsById = new Map()
		this.themesBySubscriber = new Map()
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
		this.themesBySubscriber.clear()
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
			if (Array.isArray(effective.themes)) {
				const ownerCtx = { id: effective.owner_id }
				for (const themeRef of effective.themes) {
					if (typeof themeRef !== "string" || !themeRef.trim()) continue
					const resolvedTheme = (db ? resolveTopicRef(themeRef.trim(), ownerCtx, db) : null) || parseTopicId(themeRef.trim())
					const themeQId = toQualifiedTopicId(resolvedTheme)
					if (!this.subscribersByTheme.has(themeQId)) {
						this.subscribersByTheme.set(themeQId, new Set())
					}
					this.subscribersByTheme.get(themeQId).add(qId)
					if (!this.themesBySubscriber.has(qId)) {
						this.themesBySubscriber.set(qId, new Set())
					}
					this.themesBySubscriber.get(qId).add(themeQId)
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
						if (inter.startsWith("http://") || inter.startsWith("https://")) {
							concreteRssUrls.add(inter)
						}
					}
					continue
				}
				this._addMapEntry(this.byInstance, sLower, qId)
				if (sLower.startsWith("http://") || sLower.startsWith("https://")) {
					concreteRssUrls.add(s)
					try {
						const u = new URL(s)
						if (!u.search && !isSecSubmissionsSourceUrl(s)) {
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
			const themeTopic = this.topicsById.get(themeQId)
			if (themeTopic && (!themeTopic.owner_id || themeTopic.owner_id === DEFAULT_OWNER) && String(themeTopic.extends || "").toLowerCase().trim() === "theme" && !themeTopic.is_template) {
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
		const directMatches = this.matchArticle(article)
		for (const t of directMatches) {
			const qId = toQualifiedTopicId(t)
			byId.set(qId, t)
			const subThemes = this.themesBySubscriber.get(qId)
			if (subThemes) {
				for (const themeQId of subThemes) {
					if (this.activeThemes.has(themeQId) && !byId.has(themeQId)) {
						const themeTopic = this.topicsById.get(themeQId)
						if (themeTopic) byId.set(themeQId, themeTopic)
					}
				}
			}
		}
		if (directMatches.length === 0) {
			const hasExplicitOrigin = Boolean(
				(article.source_instance && String(article.source_instance).trim()) ||
				(article.source_template && String(article.source_template).trim())
			)
			if (!hasExplicitOrigin) {
				for (const t of this.getActiveThemeTopics()) {
					const qId = toQualifiedTopicId(t)
					if (!byId.has(qId)) byId.set(qId, t)
				}
			}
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
