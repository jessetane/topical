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

function parseJsonValue(val, fallback) {
	if (val && typeof val === "object") return Array.isArray(val) ? [...val] : { ...val }
	if (typeof val === "string") {
		try { return JSON.parse(val) } catch { return fallback }
	}
	return fallback
}

export function normalizeFlatTopicFields(t) {
	if (!t || typeof t !== "object") return t
	if (t.meta !== undefined) t.meta = parseJsonValue(t.meta, {})
	if (t.sources !== undefined) t.sources = parseJsonValue(t.sources, null)
	if (t.themes !== undefined) t.themes = parseJsonValue(t.themes, null)
	if (t.dependencies !== undefined) t.dependencies = parseJsonValue(t.dependencies, {})
	if (t.synthesis !== undefined) t.synthesis = parseJsonValue(t.synthesis, null)
	let routing = parseJsonValue(t.routing, null)
	let analysis = parseJsonValue(t.analysis, null)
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
	if (routing && Object.keys(routing).length > 0) t.routing = routing
	if (analysis && Object.keys(analysis).length > 0) {
		t.analysis = analysis
		if (analysis.match && !t.match) t.match = analysis.match
		if (analysis.score_delta && !t.score_delta) t.score_delta = analysis.score_delta
		if (analysis.score_formula && !t.score_formula) t.score_formula = analysis.score_formula
		if (analysis.extract && !t.extract) t.extract = analysis.extract
	} else if (routing && routing.match && !t.match) {
		t.match = routing.match
	}
	return t
}

export function parseDependencies(topic) {
	if (!topic || !topic.dependencies) return {}
	return parseJsonValue(topic.dependencies, {}) || {}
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
	const analysis = parseJsonValue(t.analysis, null)
	if (analysis && typeof analysis.score_delta === "string" && analysis.score_delta.trim()) return true
	if (analysis && typeof analysis.score_formula === "string" && analysis.score_formula.trim()) return true
	if (t.extends && (!analysis || analysis.score_delta !== null) && t.score_delta !== null) return true
	if ((!analysis || (!analysis.extract && !analysis.match)) && !t.extract && !t.match) return true
	return false
}

export function formatTopic(t) {
	if (!t) return null
	const norm = normalizeFlatTopicFields({ ...t })
	const out = {
		id: norm.id,
		owner_id: norm.owner_id || "",
		name: norm.name || norm.id,
		description: norm.description || "",
		is_template: Boolean(norm.is_template)
	}
	if (norm.extends !== undefined && norm.extends !== null && norm.extends !== "") out.extends = norm.extends
	if (norm.is_public !== undefined && norm.is_public !== null) out.is_public = Boolean(norm.is_public)
	if (norm.meta && typeof norm.meta === "object" && Object.keys(norm.meta).length > 0) out.meta = norm.meta
	if (Array.isArray(norm.sources) && norm.sources.length > 0) out.sources = norm.sources
	if (Array.isArray(norm.themes) && norm.themes.length > 0) out.themes = norm.themes
	if (norm.dependencies && typeof norm.dependencies === "object" && Object.keys(norm.dependencies).length > 0) out.dependencies = norm.dependencies
	if (norm.routing && typeof norm.routing === "object" && Object.keys(norm.routing).length > 0) out.routing = norm.routing
	if (norm.analysis && typeof norm.analysis === "object" && Object.keys(norm.analysis).length > 0) {
		out.analysis = norm.analysis
		if (norm.analysis.match) out.match = norm.analysis.match
		if (norm.analysis.score_delta) out.score_delta = norm.analysis.score_delta
		if (norm.analysis.score_formula) out.score_formula = norm.analysis.score_formula
		if (norm.analysis.extract) out.extract = norm.analysis.extract
	} else if (norm.routing && norm.routing.match) {
		out.match = norm.routing.match
	}
	if (norm.synthesis && typeof norm.synthesis === "object" && Object.keys(norm.synthesis).length > 0) out.synthesis = norm.synthesis
	out.created_at = norm.created_at || norm.updated_at || Date.now()
	out.updated_at = norm.updated_at || Date.now()
	if (isScoredTopic(out)) {
		if (norm.score !== undefined && norm.score !== null) out.score = norm.score
		if (norm.confidence !== undefined && norm.confidence !== null) out.confidence = norm.confidence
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
	const rawRouting = topic.routing
	const rawAnalysis = topic.analysis
	const rawSynthesis = topic.synthesis
	for (const [stage, rawVal] of [["routing", rawRouting], ["analysis", rawAnalysis], ["synthesis", rawSynthesis]]) {
		if (rawVal !== undefined && rawVal !== null) {
			const st = typeof rawVal === "string" ? parseJsonValue(rawVal, null) : rawVal
			if (typeof st !== "object" || st === null || Array.isArray(st)) {
				throw new Error(`Topic '${stage}' stage must be an object`)
			}
		}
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
			const st = topic[stage]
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
		if (!Array.isArray(resolvedSources)) {
			throw new Error("Topic sources must be an array of strings")
		}
		for (const src of resolvedSources) {
			validateTopicSource(src)
		}
	}
	let resolvedThemes = topic.themes
	if (resolvedThemes !== undefined && resolvedThemes !== null) {
		if (!Array.isArray(resolvedThemes)) {
			throw new Error("Topic themes must be an array of topic reference strings")
		}
		const selfQualified = toQualifiedTopicId({ id: topic.id, owner_id: topic.owner_id || DEFAULT_OWNER })
		for (const th of resolvedThemes) {
			if (typeof th !== "string" || !th.trim()) {
				throw new Error("Each entry in topic 'themes' must be a non-empty string")
			}
			const parsedTheme = parseTopicId(th.trim())
			if (toQualifiedTopicId(parsedTheme) === selfQualified || parsedTheme.id === topic.id.trim()) {
				throw new Error(`Topic '${topic.id}' cannot reference itself in themes`)
			}
		}
	}
	if (topic.extends) {
		const tpl = getTemplate(topic.extends, db)
		if (tpl) {
			if ((!resolvedSources || resolvedSources.length === 0) && tpl.sources) {
				resolvedSources = tpl.sources
			}
			if ((!resolvedThemes || resolvedThemes.length === 0) && tpl.themes) {
				resolvedThemes = tpl.themes
			}
		}
	}
	const isComposite = topic.dependencies && typeof topic.dependencies === "object" && Object.keys(topic.dependencies).length > 0
	const hasSources = Array.isArray(resolvedSources) && resolvedSources.length > 0
	const hasThemes = Array.isArray(resolvedThemes) && resolvedThemes.length > 0
	if (!topic.is_template && !isComposite && !hasSources && !hasThemes) {
		throw new Error(`Topic '${topic.id || ""}' must specify at least one source or theme (or extend a template that provides sources or themes)`)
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
				themes: raw.themes || null,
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
	const canonical = String(id).toLowerCase().trim()
	if (db && db.topics && typeof db.topics.get === "function") {
		const found = db.topics.get(canonical, "") || db.topics.get(String(id).trim(), "")
		if (found && found.is_template) return found
	}
	try {
		const templatePath = `config.d/topics/templates/${canonical}.json`
		if (existsSync(templatePath)) {
			return JSON.parse(readFileSync(templatePath, "utf-8"))
		}
	} catch {}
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
			templates.set(String(t.id).toLowerCase().trim(), t)
		}
	}
	if (db && db.topics && typeof db.topics.list === "function") {
		const dbTemplates = db.topics.list({ is_template: true })
		for (const t of dbTemplates) {
			templates.set(String(t.id).toLowerCase().trim(), t)
		}
	}
	return Array.from(templates.values())
}
