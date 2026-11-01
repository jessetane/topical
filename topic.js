import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_TOPICS_DIR = join(__dirname, "config.d", "topics")

export const DEFAULT_OWNER = process.env.DEFAULT_OWNER ?? ""

export function parseTopicId(topicRef) {
	if (!topicRef) {
		throw new Error(`Invalid topic reference: ${topicRef}`)
	}
	if (typeof topicRef === "object" && topicRef.id) {
		const owner_id = topicRef.owner_id !== undefined && topicRef.owner_id !== null ? String(topicRef.owner_id).trim() : DEFAULT_OWNER
		const id = String(topicRef.id).trim()
		return {
			owner_id: owner_id,
			id: id,
			full_id: owner_id ? `${owner_id}/${id}` : id
		}
	}
	if (typeof topicRef !== "string") {
		throw new Error(`Invalid topic reference: ${topicRef}`)
	}
	const trimmed = topicRef.trim()
	const slashIndex = trimmed.indexOf("/")
	if (slashIndex === -1) {
		return {
			owner_id: DEFAULT_OWNER,
			id: trimmed,
			full_id: DEFAULT_OWNER ? `${DEFAULT_OWNER}/${trimmed}` : trimmed
		}
	}
	const owner_id = trimmed.slice(0, slashIndex).trim()
	const id = trimmed.slice(slashIndex + 1).trim()
	if (!id) {
		throw new Error(`Invalid topic ID in reference: ${topicRef}`)
	}
	return {
		owner_id: owner_id,
		id: id,
		full_id: owner_id ? `${owner_id}/${id}` : id
	}
}

export function toQualifiedTopicId(topicRef) {
	if (!topicRef) return ""
	const parsed = parseTopicId(topicRef)
	return parsed.full_id
}

export function formatTopicDisplay(topicRef) {
	if (!topicRef) return ""
	const parsed = parseTopicId(topicRef)
	return (parsed.owner_id === DEFAULT_OWNER || !parsed.owner_id) ? parsed.id : `${parsed.owner_id}/${parsed.id}`
}

export function parseDecayDurationMs(val) {
	if (val === null || val === undefined || val === "") return null
	if (typeof val === "number") return val > 0 ? val : null
	if (typeof val !== "string") return null
	const str = val.trim().toLowerCase()
	if (!str) return null
	if (str.endsWith("ms")) {
		const ms = parseFloat(str.slice(0, -2))
		return ms > 0 ? ms : null
	}
	if (str.endsWith("s")) {
		const s = parseFloat(str.slice(0, -1))
		return s > 0 ? s * 1000 : null
	}
	if (str.endsWith("m")) {
		const m = parseFloat(str.slice(0, -1))
		return m > 0 ? m * 60000 : null
	}
	if (str.endsWith("h")) {
		const h = parseFloat(str.slice(0, -1))
		return h > 0 ? h * 3600000 : null
	}
	if (str.endsWith("d")) {
		const d = parseFloat(str.slice(0, -1))
		return d > 0 ? d * 86400000 : null
	}
	if (str.endsWith("w")) {
		const w = parseFloat(str.slice(0, -1))
		return w > 0 ? w * 7 * 86400000 : null
	}
	if (str.endsWith("y")) {
		const y = parseFloat(str.slice(0, -1))
		return y > 0 ? y * 365 * 86400000 : null
	}
	const num = parseFloat(str)
	return (!isNaN(num) && num > 0) ? num : null
}

export const MIN_HALF_LIFE_MS = 6 * 3600000
export const MAX_HALF_LIFE_MS = 14 * 86400000
export const DECAY_LOOKBACK_WINDOW_MS = 7 * 86400000
export const TARGET_ARTICLES_PER_HALF_LIFE = 10

export function computeDynamicHalfLifeMs(matchedCount) {
	const k = typeof matchedCount === "number" ? matchedCount : 0
	if (k <= 0) return MAX_HALF_LIFE_MS
	const raw = Math.round((TARGET_ARTICLES_PER_HALF_LIFE / k) * DECAY_LOOKBACK_WINDOW_MS)
	return Math.max(MIN_HALF_LIFE_MS, Math.min(MAX_HALF_LIFE_MS, raw))
}

export function decayScore(score, elapsedMs, halfLifeMs) {
	if (typeof score !== "number" || isNaN(score) || score === 0) return 0.0
	if (typeof elapsedMs !== "number" || isNaN(elapsedMs) || elapsedMs <= 0) return score
	if (typeof halfLifeMs !== "number" || isNaN(halfLifeMs) || halfLifeMs <= 0) return score
	const factor = Math.pow(0.5, elapsedMs / halfLifeMs)
	const decayed = Math.round(score * factor * 10000) / 10000
	return decayed === 0 ? 0.0 : decayed
}

export function applyScoreDelta(baseScore, delta) {
	const base = typeof baseScore === "number" && !isNaN(baseScore) ? baseScore : 0.0
	const d = typeof delta === "number" && !isNaN(delta) ? delta : 0.0
	if (d === 0) return base
	let rawNew
	if (base === 0) {
		rawNew = d
	} else if (Math.sign(d) === Math.sign(base)) {
		rawNew = base + d * (1 - Math.abs(base))
	} else {
		rawNew = base + d
	}
	const clamped = Math.max(-1.0, Math.min(1.0, rawNew))
	const rounded = Math.round(clamped * 10000) / 10000
	return rounded === 0 ? 0.0 : rounded
}

export function normalizeFlatTopicFields(t) {
	if (!t || typeof t !== "object") return t
	const parseField = function(val) {
		if (val && typeof val === "object") return { ...val }
		if (typeof val === "string") {
			try { return JSON.parse(val) } catch (e) { return null }
		}
		return null
	}
	let routing = parseField(t.routing)
	let analysis = parseField(t.analysis)
	if (t.match !== undefined) {
		if (typeof t.match !== "string" && t.match !== null) {
			throw new Error("Topic 'match' must be a string")
		}
		if (t.match) {
			routing = routing || {}
			if (routing.match === undefined) routing.match = t.match
			analysis = analysis || {}
			if (analysis.match === undefined) analysis.match = t.match
		}
	}
	if (t.score_delta !== undefined) {
		if (typeof t.score_delta !== "string" && t.score_delta !== null) {
			throw new Error("Topic 'score_delta' must be a string")
		}
		analysis = analysis || {}
		if (analysis.score_delta === undefined) analysis.score_delta = t.score_delta
	}
	if (t.score_formula !== undefined) {
		if (typeof t.score_formula !== "string" && t.score_formula !== null) {
			throw new Error("Topic 'score_formula' must be a string")
		}
		analysis = analysis || {}
		if (analysis.score_formula === undefined) analysis.score_formula = t.score_formula
	}
	if (t.extract !== undefined && t.extract !== null) {
		analysis = analysis || {}
		if (analysis.extract === undefined) analysis.extract = t.extract
	}
	if (t.decay !== undefined && t.decay !== null) {
		analysis = analysis || {}
		if (analysis.decay === undefined) analysis.decay = t.decay
	}
	if (routing && Object.keys(routing).length > 0) t.routing = routing
	if (analysis && Object.keys(analysis).length > 0) t.analysis = analysis
	return t
}

export function parseDependencies(topic) {
	if (!topic || !topic.dependencies) return {}
	if (typeof topic.dependencies === "string") {
		try {
			return JSON.parse(topic.dependencies)
		} catch (e) {
			return {}
		}
	}
	return (typeof topic.dependencies === "object" && topic.dependencies !== null) ? topic.dependencies : {}
}

export function isCompositeTopic(topic) {
	if (!topic || typeof topic !== "object") return false
	return Object.keys(parseDependencies(topic)).length > 0
}

export function isScoredTopic(t) {
	if (!t || typeof t !== "object") return false
	if (t.is_template) return false
	if (t.dependencies && typeof t.dependencies === "object" && Object.keys(t.dependencies).length > 0) return true
	const tickers = t.meta && Array.isArray(t.meta.tickers) ? t.meta.tickers : null
	if (tickers && tickers.length > 0) return true
	if (typeof t.score_delta === "string" && t.score_delta.trim()) return true
	if (typeof t.score_formula === "string" && t.score_formula.trim()) return true
	const analysis = t.analysis && typeof t.analysis === "object" ? t.analysis : (typeof t.analysis === "string" ? (function() { try { return JSON.parse(t.analysis) } catch (e) { return null } })() : null)
	if (analysis && typeof analysis.score_delta === "string" && analysis.score_delta.trim()) return true
	if (analysis && typeof analysis.score_formula === "string" && analysis.score_formula.trim()) return true
	if (t.extends && (!analysis || analysis.score_delta !== null) && t.score_delta !== null) return true
	if ((!analysis || (!analysis.extract && !analysis.match)) && !t.extract && !t.match) return true
	return false
}

export function formatTopic(t) {
	if (!t) return null
	const parseField = function(val, fallback) {
		if (val && typeof val === "object") return val
		if (typeof val === "string") {
			try { return JSON.parse(val) } catch (e) { return fallback }
		}
		return fallback
	}
	const meta = (t.meta && typeof t.meta === "object") ? t.meta : parseField(t.meta, null)
	const sources = Array.isArray(t.sources) ? t.sources : parseField(t.sources, null)
	const dependencies = t.dependencies ? parseField(t.dependencies, null) : null
	let routing = t.routing ? parseField(t.routing, null) : null
	let analysis = t.analysis ? parseField(t.analysis, null) : null
	const synthesis = t.synthesis ? parseField(t.synthesis, null) : null
	if (t.match && (!analysis || analysis.match === undefined)) {
		analysis = { ...(analysis || {}), match: t.match }
	}
	if (t.match && (!routing || routing.match === undefined)) {
		routing = { ...(routing || {}), match: t.match }
	}
	if (t.score_delta && (!analysis || analysis.score_delta === undefined)) {
		analysis = { ...(analysis || {}), score_delta: t.score_delta }
	}
	if (t.score_formula && (!analysis || analysis.score_formula === undefined)) {
		analysis = { ...(analysis || {}), score_formula: t.score_formula }
	}
	if (t.extract && (!analysis || analysis.extract === undefined)) {
		analysis = { ...(analysis || {}), extract: t.extract }
	}
	if (t.decay && (!analysis || analysis.decay === undefined)) {
		analysis = { ...(analysis || {}), decay: t.decay }
	}
	const out = {
		id: t.id,
		owner_id: t.owner_id || "",
		name: t.name || t.id,
		description: t.description || "",
		is_template: Boolean(t.is_template)
	}
	if (t.extends !== undefined && t.extends !== null && t.extends !== "") out.extends = t.extends
	if (t.is_public !== undefined && t.is_public !== null) out.is_public = Boolean(t.is_public)
	if (meta && typeof meta === "object" && Object.keys(meta).length > 0) out.meta = meta
	if (sources && sources.length > 0) out.sources = sources
	if (dependencies && typeof dependencies === "object" && Object.keys(dependencies).length > 0) out.dependencies = dependencies
	if (routing && typeof routing === "object" && Object.keys(routing).length > 0) out.routing = routing
	if (analysis && typeof analysis === "object" && Object.keys(analysis).length > 0) {
		out.analysis = analysis
		if (analysis.match) out.match = analysis.match
		if (analysis.score_delta) out.score_delta = analysis.score_delta
		if (analysis.score_formula) out.score_formula = analysis.score_formula
		if (analysis.extract) out.extract = analysis.extract
		if (analysis.decay) out.decay = analysis.decay
	} else if (routing && routing.match) {
		out.match = routing.match
	}
	if (synthesis && typeof synthesis === "object" && Object.keys(synthesis).length > 0) out.synthesis = synthesis
	out.created_at = t.created_at || t.updated_at || Date.now()
	out.updated_at = t.updated_at || Date.now()
	if (isScoredTopic(out)) {
		if (t.score !== undefined && t.score !== null) out.score = t.score
		if (t.confidence !== undefined && t.confidence !== null) out.confidence = t.confidence
	}
	return out
}

export function validateTopicSource(src) {
	if (typeof src !== "string" || !src.trim()) {
		throw new Error(`Invalid source entry: "${src}". Each source must be a non-empty string.`)
	}
	const s = src.trim()
	if (s.startsWith("http://") || s.startsWith("https://")) {
		return true
	}
	if (/^[A-Za-z0-9_./:-]+$/i.test(s)) {
		return true
	}
	throw new Error(`Invalid source: "${src}". All sources must be a valid URL (http/https) or registered source ID.`)
}

export function validateTopicDefinition(topic, db = null) {
	if (!topic || typeof topic !== "object") {
		throw new Error("Topic definition must be an object")
	}
	if (!topic.id || typeof topic.id !== "string" || !topic.id.trim()) {
		throw new Error("Topic definition requires a valid string id")
	}
	if (!/^[A-Za-z0-9_.-]+$/.test(topic.id.trim())) {
		throw new Error(`Invalid topic ID: "${topic.id}". Topic IDs may only contain alphanumeric characters, underscores, hyphens, and periods.`)
	}
	normalizeFlatTopicFields(topic)
	if (topic.extends !== undefined && topic.extends !== null) {
		if (typeof topic.extends !== "string" || !topic.extends.trim()) {
			throw new Error("Topic 'extends' must be a non-empty string")
		}
		validateTemplateRequirements(topic, db)
	}
	if (topic.dependencies && typeof topic.dependencies === "object" && Object.keys(topic.dependencies).length > 0) {
		const hasTickers = topic.meta && Array.isArray(topic.meta.tickers) && topic.meta.tickers.length > 0
		if (hasTickers) {
			throw new Error("Composite topics cannot declare direct tickers; they aggregate constituents.")
		}
	}
	const stages = ["routing", "analysis", "synthesis"]
	for (const stage of stages) {
		if (topic[stage] !== undefined && topic[stage] !== null) {
			const st = typeof topic[stage] === "string" ? (function() { try { return JSON.parse(topic[stage]) } catch (e) { return null } })() : topic[stage]
			if (typeof st !== "object" || st === null) {
				throw new Error(`Topic '${stage}' stage must be an object`)
			}
			if (st.match !== undefined && typeof st.match !== "string") {
				throw new Error(`Topic '${stage}.match' must be a string`)
			}
			if (stage === "analysis") {
				if (st.score_delta !== undefined && typeof st.score_delta !== "string") {
					throw new Error("Topic 'analysis.score_delta' must be a string")
				}
				if (st.score_formula !== undefined && typeof st.score_formula !== "string") {
					throw new Error("Topic 'analysis.score_formula' must be a string")
				}
				if (st.score_formula && typeof st.score_formula === "string" && st.extract) {
					const formulaVars = (st.score_formula.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) || []).filter(function(t) {
						return !new Set(["min", "max", "abs", "round", "floor", "ceil", "log", "sqrt", "pow", "exp", "sin", "cos", "tan", "true", "false", "null"]).has(t.toLowerCase())
					})
					const extractedFields = new Set()
					if (Array.isArray(st.extract)) {
						for (const item of st.extract) {
							if (typeof item === "string") extractedFields.add(item)
							else if (item && typeof item === "object" && item.name) extractedFields.add(item.name)
						}
					} else if (typeof st.extract === "object") {
						const props = st.extract.properties || st.extract
						for (const key of Object.keys(props)) {
							extractedFields.add(key)
						}
					}
					for (const v of formulaVars) {
						if (extractedFields.size > 0 && !extractedFields.has(v)) {
							throw new Error(`Topic analysis.score_formula references variable "${v}" which is not defined in analysis.extract`)
						}
					}
				}
				if (st.decay !== undefined && st.decay !== null) {
					if (typeof st.decay !== "string" && typeof st.decay !== "number") {
						throw new Error("Topic 'analysis.decay' must be a duration string (e.g. '14d', '24h') or milliseconds number")
					}
					if (parseDecayDurationMs(st.decay) === null) {
						throw new Error(`Topic 'analysis.decay' value "${st.decay}" is not a valid positive duration`)
					}
				}
			}
			if (stage === "synthesis") {
				if (st.prompt !== undefined && typeof st.prompt !== "string") {
					throw new Error("Topic 'synthesis.prompt' must be a string")
				}
				if (!topic.is_template && !isScoredTopic(topic)) {
					throw new Error("Cannot configure synthesis on an unscored topic (synthesis requires score_delta, score_formula, dependencies, or a scored template archetype)")
				}
			}
		}
	}
	let resolvedSources = topic.sources
	if (resolvedSources !== undefined && resolvedSources !== null) {
		if (typeof resolvedSources === "string") {
			try { resolvedSources = JSON.parse(resolvedSources) } catch (e) {
				throw new Error("Topic sources must be valid JSON array")
			}
		}
		if (!Array.isArray(resolvedSources)) {
			throw new Error("Topic sources must be an array of strings")
		}
		for (const src of resolvedSources) {
			validateTopicSource(src)
		}
	}
	if ((!resolvedSources || resolvedSources.length === 0) && topic.extends) {
		const tpl = getTemplate(topic.extends, db)
		if (tpl && tpl.sources) {
			resolvedSources = tpl.sources
		}
	}
	const isComposite = topic.dependencies && typeof topic.dependencies === "object" && Object.keys(topic.dependencies).length > 0
	if (!topic.is_template && !isComposite && (!resolvedSources || resolvedSources.length === 0)) {
		throw new Error(`Topic '${topic.id || ""}' must specify at least one source (or extend a template that provides sources)`)
	}
	return true
}

function scanJsonFiles(dir) {
	const results = []
	if (!existsSync(dir)) return results
	const entries = readdirSync(dir, { withFileTypes: true })
	for (const entry of entries) {
		const fullPath = join(dir, entry.name)
		if (entry.isDirectory()) {
			results.push(...scanJsonFiles(fullPath))
		} else if (entry.isFile() && entry.name.endsWith(".json")) {
			results.push(fullPath)
		}
	}
	return results
}

export function loadTopicsFromDir(topicsDir = DEFAULT_TOPICS_DIR) {
	const topics = []
	const filePaths = scanJsonFiles(topicsDir)
	for (const filePath of filePaths) {
		try {
			const raw = JSON.parse(readFileSync(filePath, "utf-8"))
			const meta = (raw.meta && typeof raw.meta === "object") ? raw.meta : {}
			const topic = {
				id: raw.id,
				owner_id: raw.owner_id !== undefined && raw.owner_id !== null ? raw.owner_id : DEFAULT_OWNER,
				name: raw.name || raw.id,
				description: raw.description || "",
				is_template: Boolean(raw.is_template),
				extends: raw.extends || null,
				is_public: raw.is_public !== undefined ? (raw.is_public ? 1 : 0) : 1,
				sources: raw.sources || null,
				meta: meta,
				dependencies: raw.dependencies || {},
				routing: raw.routing || null,
				analysis: raw.analysis || null,
				synthesis: raw.synthesis || null,
				created_at: raw.created_at || Date.now(),
				updated_at: raw.updated_at || Date.now()
			}
			validateTopicDefinition(topic)
			topics.push(topic)
		} catch (err) {
			console.error(`[loadTopicsFromDir] Failed to load topic file ${filePath}:`, err)
		}
	}
	return topics
}

export function getTemplate(id, db = null) {
	if (!id) return null
	const upper = String(id).toUpperCase().trim()
	if (db && db.topics && typeof db.topics.get === "function") {
		const found = db.topics.get(upper, "") || db.topics.get(id, "")
		if (found && found.is_template) return found
	}
	try {
		const templatePath = `config.d/topics/templates/${id.toLowerCase()}.json`
		if (existsSync(templatePath)) {
			return JSON.parse(readFileSync(templatePath, "utf-8"))
		}
	} catch (e) {}
	return null
}

export function validateTemplateRequirements(topicDef, db = null) {
	if (!topicDef || !topicDef.extends) return true
	const template = getTemplate(topicDef.extends, db)
	if (!template) {
		throw new Error(`Invalid template reference: "${topicDef.extends}"`)
	}
	if (template.meta && typeof template.meta === "object" && Object.keys(template.meta).length > 0) {
		const missingKeys = []
		const topicMeta = (topicDef.meta && typeof topicDef.meta === "object") ? topicDef.meta : {}
		for (const key of Object.keys(template.meta)) {
			const val = topicMeta[key]
			if (val === undefined || val === null || val === "") {
				missingKeys.push(key)
			} else if (Array.isArray(val) && val.length === 0) {
				missingKeys.push(key)
			}
		}
		if (missingKeys.length > 0) {
			throw new Error(`Topic '${topicDef.id || ""}' extends template '${topicDef.extends}' which expects meta parameters: ${JSON.stringify(template.meta)}. Please provide required meta in 'meta' or omit 'extends' to define a custom standalone topic.`)
		}
	}
	return true
}

export const STANDARD_TOPICS = loadTopicsFromDir()

export function listTemplates(db = null) {
	const templates = new Map()
	for (const t of STANDARD_TOPICS) {
		if (t.is_template) {
			templates.set(t.id.toUpperCase(), t)
		}
	}
	if (db && db.topics && typeof db.topics.list === "function") {
		const dbTemplates = db.topics.list({ is_template: true })
		for (const t of dbTemplates) {
			templates.set(t.id.toUpperCase(), t)
		}
	}
	return Array.from(templates.values())
}

