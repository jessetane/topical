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

export function toQualifiedTopicId (topicRef) {
	if (!topicRef) return ""
	const parsed = parseTopicId(topicRef)
	return parsed.full_id
}

export function parseTopicRef (id, ownerId) {
	if (!id) throw new Error("Topic ID is required")
	if (typeof id === "object") {
		return parseTopicId(id)
	}
	if (ownerId !== undefined && ownerId !== null && !String(id).includes("/")) {
		return parseTopicId(ownerId ? `${ownerId}/${id}` : String(id))
	}
	return parseTopicId(String(id))
}

export function resolveOwnerUsername (ownerId, db = null, ownerUsernameMap = null) {
	if (!ownerId) return null
	if (ownerUsernameMap instanceof Map) {
		if (ownerUsernameMap.has(ownerId)) return ownerUsernameMap.get(ownerId)
	} else if (ownerUsernameMap && typeof ownerUsernameMap === "object") {
		if (ownerUsernameMap[ownerId]) return ownerUsernameMap[ownerId]
	}
	if (db && typeof db === "object" && db.users && typeof db.users.get === "function") {
		const user = db.users.get(ownerId)
		if (user && user.username) return user.username
	}
	return null
}

export function formatTopicDisplay (topicRef, db = null, ownerUsernameMap = null) {
	if (!topicRef) return ""
	const parsed = parseTopicId(topicRef)
	if (!parsed.owner_id || parsed.owner_id === DEFAULT_OWNER) return parsed.id
	const username = resolveOwnerUsername(parsed.owner_id, db, ownerUsernameMap)
	if (username) return `${username}/${parsed.id}`
	return `${parsed.owner_id}/${parsed.id}`
}

export const FORMULA_MATH_CONTEXT = {
	Math,
	min: Math.min,
	max: Math.max,
	abs: Math.abs,
	round: Math.round,
	floor: Math.floor,
	ceil: Math.ceil,
	log: Math.log,
	sqrt: Math.sqrt,
	pow: Math.pow,
	exp: Math.exp,
	sin: Math.sin,
	cos: Math.cos,
	tan: Math.tan,
	avg: function (...args) {
		return args.length > 0 ? args.reduce(function (a, b) { return a + b }, 0) / args.length : 0
	},
	clamp: function (val, minVal, maxVal) {
		return Math.max(minVal, Math.min(maxVal, val))
	}
}

export const FORMULA_KEYWORDS = new Set([...Object.keys(FORMULA_MATH_CONTEXT), "true", "false", "null"])

export function extractFormulaVariables (formula) {
	if (!formula || typeof formula !== "string") return []
	const matches = formula.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) || []
	return Array.from(new Set(matches.filter(function (v) { return !FORMULA_KEYWORDS.has(v) })))
}

export function evaluateFormula (formula, variables = {}) {
	if (!formula || typeof formula !== "string") return 0.0
	const sanitized = formula.replace(/[a-zA-Z_][a-zA-Z0-9_]*/g, function (varName) {
		if (Object.prototype.hasOwnProperty.call(FORMULA_MATH_CONTEXT, varName)) {
			return `_ctx.${varName}`
		}
		const val = variables && variables[varName] !== undefined && variables[varName] !== null ? Number(variables[varName]) : 0.0
		return isNaN(val) ? "0.0" : String(val)
	})
	const stripped = sanitized.replace(/_ctx\.[a-zA-Z_][a-zA-Z0-9_]*/g, "0")
	if (!/^[\d\s\+\-\*\/\(\)\.\,]+$/.test(stripped)) {
		throw new Error(`Invalid score_formula syntax: "${formula}"`)
	}
	try {
		const res = Function("_ctx", `"use strict"\nreturn (${sanitized})`)(FORMULA_MATH_CONTEXT)
		const num = Number(res)
		return isNaN(num) ? 0.0 : Math.max(-1.0, Math.min(1.0, Math.round(num * 10000) / 10000))
	} catch (err) {
		throw new Error(`Failed to evaluate score_formula "${formula}": ${err.message}`)
	}
}

export const MIN_HALF_LIFE_MS = 6 * 3600000
export const MAX_HALF_LIFE_MS = 14 * 86400000
export const DECAY_LOOKBACK_WINDOW_MS = 7 * 86400000
export const TARGET_ARTICLES_PER_HALF_LIFE = 10
export const SILENCE_HALF_LIFE_MS = 24 * 3600000

export function computeDynamicHalfLifeMs(matchedCount, silenceMs = 0) {
	const k = typeof matchedCount === "number" ? matchedCount : 0
	if (k <= 0) return MAX_HALF_LIFE_MS
	const validSilenceMs = (typeof silenceMs === "number" && !isNaN(silenceMs) && silenceMs > 0) ? silenceMs : 0
	const effectiveK = validSilenceMs > 0 ? k * Math.pow(0.5, validSilenceMs / SILENCE_HALF_LIFE_MS) : k
	if (effectiveK <= 0) return MAX_HALF_LIFE_MS
	const raw = Math.round((TARGET_ARTICLES_PER_HALF_LIFE / effectiveK) * DECAY_LOOKBACK_WINDOW_MS)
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

export function decayLeafState(score, confidence, elapsedMs, halfLifeMs) {
	const decayedScore = decayScore(score, elapsedMs, halfLifeMs)
	const validConf = typeof confidence === "number" && !isNaN(confidence) ? Math.max(0.0, Math.min(1.0, confidence)) : 0.0
	const decayedConf = decayedScore === 0 ? 0.0 : decayScore(validConf, elapsedMs, MAX_HALF_LIFE_MS)
	return { score: decayedScore, confidence: decayedConf }
}

export const MAX_SCORE_MAG = 0.9999
export const BURST_HALF_LIFE_MS = 15 * 60000
export const BURST_LOOKBACK_MS = 4 * BURST_HALF_LIFE_MS
export const BURST_SHIFT_SCALE = 0.25

export function computeBurstDampedDelta(rawDelta, eventTimeMs, recentShifts = []) {
	const d = typeof rawDelta === "number" && !isNaN(rawDelta) ? rawDelta : 0.0
	if (d === 0 || !Array.isArray(recentShifts) || recentShifts.length === 0) {
		return { effectiveDelta: d, burstLoad: 0.0, factor: 1.0 }
	}
	const refMs = typeof eventTimeMs === "number" && !isNaN(eventTimeMs) ? eventTimeMs : Date.now()
	let load = 0.0
	for (let i = recentShifts.length - 1; i >= 0; i--) {
		const s = recentShifts[i]
		if (!s) continue
		const st = typeof s.time === "number" ? s.time : s.created_at
		if (typeof st !== "number" || isNaN(st)) continue
		const dist = Math.abs(refMs - st)
		if (dist > BURST_LOOKBACK_MS) continue
		const mag = Math.abs(typeof s.score_delta === "number" ? s.score_delta : (typeof s.effective_delta === "number" ? s.effective_delta : 0))
		if (mag <= 0) continue
		load += (mag / BURST_SHIFT_SCALE) * Math.pow(0.5, dist / BURST_HALF_LIFE_MS)
	}
	if (load <= 0) {
		return { effectiveDelta: d, burstLoad: 0.0, factor: 1.0 }
	}
	const factor = 1 / (1 + load)
	const effectiveDelta = Math.round(d * factor * 10000) / 10000
	return {
		effectiveDelta: effectiveDelta === 0 ? 0.0 : effectiveDelta,
		burstLoad: Math.round(load * 10000) / 10000,
		factor: Math.round(factor * 10000) / 10000
	}
}

export function scoreToLatent(score) {
	if (typeof score !== "number" || isNaN(score) || score === 0) return 0.0
	const clamped = Math.max(-MAX_SCORE_MAG, Math.min(MAX_SCORE_MAG, score))
	return Math.atanh(clamped)
}

export function applyScoreDelta(baseScore, delta) {
	const base = typeof baseScore === "number" && !isNaN(baseScore) ? baseScore : 0.0
	const d = typeof delta === "number" && !isNaN(delta) ? delta : 0.0
	if (d === 0) return base
	const zNew = scoreToLatent(base) + d
	const clamped = Math.max(-MAX_SCORE_MAG, Math.min(MAX_SCORE_MAG, Math.tanh(zNew)))
	const rounded = Math.round(clamped * 10000) / 10000
	return rounded === 0 ? 0.0 : rounded
}

export function applyConfidenceUpdate(baseScore, oldConfidence, rawDelta, newConfidence) {
	const baseZ = scoreToLatent(baseScore)
	const baseW = Math.abs(baseZ)
	const d = typeof rawDelta === "number" && !isNaN(rawDelta) ? rawDelta : 0.0
	const deltaW = Math.abs(d)
	const nextC = typeof newConfidence === "number" && !isNaN(newConfidence) ? Math.max(0.0, Math.min(1.0, newConfidence)) : 0.0
	const prevC = typeof oldConfidence === "number" && !isNaN(oldConfidence) && oldConfidence > 0 ? Math.max(0.0, Math.min(1.0, oldConfidence)) : 0.0
	if (deltaW === 0) return Math.round(prevC * 10000) / 10000
	if (baseW === 0) return Math.round(nextC * 10000) / 10000
	if ((baseZ > 0 && d > 0) || (baseZ < 0 && d < 0)) {
		return Math.round(Math.max(prevC, nextC) * 10000) / 10000
	}
	const newZ = baseZ + d
	if (applyScoreDelta(baseScore, d) === 0) return 0.0
	if ((baseZ > 0 && newZ < 0) || (baseZ < 0 && newZ > 0)) {
		return Math.round(Math.min(1.0, (Math.abs(newZ) / deltaW)) * nextC * 10000) / 10000
	}
	const erosion = Math.min(1.0, (deltaW / baseW) * nextC)
	return Math.round((prevC * (1 - erosion)) * 10000) / 10000
}

/**
 * Compute residual raw delta when a higher-detail/signal duplicate upgrades an earlier matched item,
 * preventing double-counting in the same direction while allowing opposing reversals.
 */
export function applyUpgradeDeltaAdjustment(rawDelta, oldRawDelta = 0) {
	const d = Number(rawDelta) || 0
	const old = Number(oldRawDelta) || 0
	if (old === 0 || d === 0) return d
	if (Math.sign(d) === Math.sign(old)) {
		return Math.sign(d) * Math.max(0, Math.round((Math.abs(d) - Math.abs(old)) * 10000) / 10000)
	}
	return Math.max(-1.0, Math.min(1.0, Math.round((d - old) * 10000) / 10000))
}

export function applyLeafShift(options = {}) {
	const {
		oldScore = 0.0,
		oldConfidence = 0.0,
		lastUpdatedMs = null,
		hasPriorState = false,
		rawDelta = 0.0,
		articleConfidence = 0.8,
		eventTimeMs = Date.now(),
		commitTimeMs = null,
		resolveHalfLifeMs = null,
		recentBurstShifts = []
	} = options
	const validEventTime = typeof eventTimeMs === "number" && !isNaN(eventTimeMs) && eventTimeMs > 0 ? eventTimeMs : Date.now()
	const validCommitTime = typeof commitTimeMs === "number" && !isNaN(commitTimeMs) && commitTimeMs > 0
		? Math.max(commitTimeMs, validEventTime)
		: validEventTime
	const validLastUpdated = hasPriorState && typeof lastUpdatedMs === "number" && !isNaN(lastUpdatedMs) && lastUpdatedMs > 0
		? lastUpdatedMs
		: validEventTime
	const anchorMs = hasPriorState
		? Math.max(validLastUpdated, validEventTime, validCommitTime)
		: Math.max(validEventTime, validCommitTime)
	let baseScore = typeof oldScore === "number" && !isNaN(oldScore) ? oldScore : 0.0
	let baseConfidence = typeof oldConfidence === "number" && !isNaN(oldConfidence) ? oldConfidence : 0.0
	const forwardElapsedMs = Math.max(0, anchorMs - validLastUpdated)
	const lateElapsedMs = Math.max(0, anchorMs - validEventTime)
	let cachedHalfLifeMs = null
	const getHalfLife = function() {
		if (cachedHalfLifeMs !== null) return cachedHalfLifeMs
		const h = typeof resolveHalfLifeMs === "function" ? resolveHalfLifeMs(anchorMs) : computeDynamicHalfLifeMs(0)
		cachedHalfLifeMs = typeof h === "number" && !isNaN(h) && h > 0 ? h : computeDynamicHalfLifeMs(0)
		return cachedHalfLifeMs
	}
	if (baseScore !== 0 && forwardElapsedMs > 0) {
		const decayed = decayLeafState(baseScore, baseConfidence, forwardElapsedMs, getHalfLife())
		baseScore = decayed.score
		baseConfidence = decayed.confidence
	}
	const d = typeof rawDelta === "number" && !isNaN(rawDelta) ? rawDelta : 0.0
	const dampRes = d !== 0
		? computeBurstDampedDelta(d, validEventTime, recentBurstShifts)
		: { effectiveDelta: 0.0, factor: 1.0 }
	let effectiveDelta = dampRes.effectiveDelta
	const burstFactor = dampRes.factor
	let ageFactor = 1.0
	if (effectiveDelta !== 0 && lateElapsedMs > 0) {
		const hl = getHalfLife()
		ageFactor = Math.round(Math.pow(0.5, lateElapsedMs / hl) * 10000) / 10000
		effectiveDelta = decayScore(effectiveDelta, lateElapsedMs, hl)
	}
	const newScore = applyScoreDelta(baseScore, effectiveDelta)
	const appliedDelta = Math.round((newScore - baseScore) * 10000) / 10000
	const isShift = appliedDelta !== 0
	const newConfidence = isShift
		? applyConfidenceUpdate(baseScore, baseConfidence, effectiveDelta, articleConfidence)
		: baseConfidence
	return {
		baseScore,
		baseConfidence,
		newScore,
		newConfidence,
		effectiveDelta,
		appliedDelta,
		burstFactor,
		ageFactor,
		anchorMs,
		isShift
	}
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
	if (t.extract !== undefined) t.extract = parseJsonValue(t.extract, null)
	return t
}

function qualifyTildeRef(rawRef, ownerId) {
	if (typeof rawRef !== "string") return rawRef
	const trimmed = rawRef.trim()
	if (!trimmed.startsWith("~")) return trimmed
	const bare = trimmed.startsWith("~/") ? trimmed.slice(2).trim() : trimmed.slice(1).trim()
	if (!bare) return trimmed
	return ownerId ? `${ownerId}/${bare}` : bare
}

export function parseDependencies(topic) {
	if (!topic || !topic.dependencies) return {}
	const raw = parseJsonValue(topic.dependencies, {}) || {}
	const ownerId = topic.owner_id !== undefined && topic.owner_id !== null ? String(topic.owner_id).trim() : DEFAULT_OWNER
	const out = {}
	for (const [depRef, weight] of Object.entries(raw)) {
		out[qualifyTildeRef(depRef, ownerId)] = weight
	}
	return out
}

export function isCompositeTopic(topic) {
	if (!topic || typeof topic !== "object") return false
	return Object.keys(parseDependencies(topic)).length > 0
}

export function isScoredTopic(t, db = null) {
	if (!t || typeof t !== "object") return false
	if (t.is_template || t.isTemplate) return false
	const effective = resolveEffectiveTopic(t, db)
	if (!effective) return false
	if (typeof effective.score === "string" && effective.score.trim().length > 0) return true
	if (typeof effective.score_formula === "string" && effective.score_formula.trim().length > 0) return true
	if (isCompositeTopic(effective)) return true
	return false
}

export function formatTopic(t, db = null) {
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
	if (norm.match !== undefined && norm.match !== null && norm.match !== "") out.match = norm.match
	if (norm.score !== undefined && norm.score !== null && norm.score !== "") out.score = norm.score
	if (norm.score_formula !== undefined && norm.score_formula !== null && norm.score_formula !== "") out.score_formula = norm.score_formula
	if (norm.extract !== undefined && norm.extract !== null) out.extract = norm.extract
	if (norm.synthesize !== undefined && norm.synthesize !== null && norm.synthesize !== "") out.synthesize = norm.synthesize
	out.created_at = norm.created_at || norm.updated_at || Date.now()
	out.updated_at = norm.updated_at || Date.now()
	if (norm.state && typeof norm.state === "object" && isScoredTopic(out, db)) {
		out.state = norm.state
	}
	return out
}

export function extractSourceSpec(entry) {
	if (typeof entry === "string") {
		const ref = entry.trim()
		return ref ? { ref, maxIntervalMs: null } : null
	}
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null
	const rawRef = entry.url !== undefined ? entry.url : (entry.source !== undefined ? entry.source : entry.id)
	if (typeof rawRef !== "string" || !rawRef.trim()) return null
	let maxIntervalMs = null
	if (entry.max_interval_ms !== undefined && entry.max_interval_ms !== null) {
		const num = Number(entry.max_interval_ms)
		if (Number.isFinite(num) && num > 0) maxIntervalMs = Math.round(num)
	}
	return { ref: rawRef.trim(), maxIntervalMs }
}

export function validateTopicSource(src) {
	if (src && typeof src === "object" && !Array.isArray(src)) {
		const spec = extractSourceSpec(src)
		if (!spec) {
			throw new Error(`Invalid source object: ${JSON.stringify(src)}. Expected non-empty string 'url' or 'source'.`)
		}
		if (src.max_interval_ms !== undefined && src.max_interval_ms !== null) {
			const num = Number(src.max_interval_ms)
			if (!Number.isFinite(num) || num <= 0) {
				throw new Error(`Invalid source 'max_interval_ms' on "${spec.ref}": must be a positive number of milliseconds.`)
			}
		}
		return validateTopicSource(spec.ref)
	}
	if (typeof src !== "string" || !src.trim()) {
		throw new Error(`Invalid source entry: "${src}". Each source must be a non-empty string or { url, max_interval_ms } object.`)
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
	if (topic.match !== undefined && topic.match !== null && typeof topic.match !== "string") {
		throw new Error("Topic 'match' must be a string")
	}
	if (topic.score !== undefined && topic.score !== null && typeof topic.score !== "string") {
		throw new Error("Topic 'score' must be a string")
	}
	if (topic.score_formula !== undefined && topic.score_formula !== null && typeof topic.score_formula !== "string") {
		throw new Error("Topic 'score_formula' must be a string")
	}
	if (topic.score_formula && typeof topic.score_formula === "string" && topic.extract) {
		const formulaVars = extractFormulaVariables(topic.score_formula)
		const extractedFields = new Set()
		if (Array.isArray(topic.extract)) {
			for (const item of topic.extract) {
				if (typeof item === "string") extractedFields.add(item)
				else if (item && typeof item === "object" && item.name) extractedFields.add(item.name)
			}
		} else if (typeof topic.extract === "object") {
			const props = topic.extract.properties || topic.extract
			for (const key of Object.keys(props)) {
				extractedFields.add(key)
			}
		}
		for (const v of formulaVars) {
			if (extractedFields.size > 0 && !extractedFields.has(v)) {
				throw new Error(`Topic score_formula references variable "${v}" which is not defined in extract`)
			}
		}
	}
	if (topic.synthesize !== undefined && topic.synthesize !== null) {
		if (typeof topic.synthesize !== "string") {
			throw new Error("Topic 'synthesize' must be a string")
		}
		if (!topic.is_template && !isScoredTopic(topic, db)) {
			throw new Error("Cannot configure synthesize on an unscored topic (synthesize requires score, score_formula, dependencies, or a scored template archetype)")
		}
	}
	let resolvedSources = topic.sources
	if (resolvedSources !== undefined && resolvedSources !== null) {
		if (!Array.isArray(resolvedSources)) {
			throw new Error("Topic sources must be an array of strings or source descriptor objects")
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
		const effective = resolveEffectiveTopic(topic, db)
		if (effective) {
			if ((!resolvedSources || resolvedSources.length === 0) && effective.sources) {
				resolvedSources = effective.sources
			}
			if ((!resolvedThemes || resolvedThemes.length === 0) && effective.themes) {
				resolvedThemes = effective.themes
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
				match: raw.match || null,
				score: raw.score || null,
				score_formula: raw.score_formula || null,
				extract: raw.extract || null,
				synthesize: raw.synthesize || null,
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

const BUILTIN_TEMPLATE_CACHE = new Map()

export function getTemplate(id, db = null) {
	if (!id) return null
	const parsed = parseTopicId(id)
	let ownerId = parsed.owner_id
	if (ownerId && db && db.users) {
		const u = (typeof db.users.getByUsername === "function" ? db.users.getByUsername(ownerId) : null) ||
			(typeof db.users.get === "function" ? db.users.get(ownerId) : null)
		if (u && u.id) ownerId = u.id
	}
	const canonical = String(parsed.id).toLowerCase().trim()
	if (db && db.topics && typeof db.topics.get === "function") {
		if (ownerId) {
			const owned = db.topics.get(canonical, ownerId) || db.topics.get(parsed.id, ownerId)
			if (owned) return owned
		}
		const shared = db.topics.get(canonical, "") || db.topics.get(parsed.id, "")
		if (shared) return shared
	}
	if (!ownerId && BUILTIN_TEMPLATE_CACHE.has(canonical)) {
		return { ...BUILTIN_TEMPLATE_CACHE.get(canonical) }
	}
	const templatePath = join(DEFAULT_TOPICS_DIR, "templates", `${canonical}.json`)
	if (existsSync(templatePath)) {
		const parsedJson = JSON.parse(readFileSync(templatePath, "utf-8"))
		if (!ownerId) {
			BUILTIN_TEMPLATE_CACHE.set(canonical, parsedJson)
		}
		return { ...parsedJson }
	}
	return null
}

export function resolveEffectiveTopic(topic, db = null, depth = 0) {
	if (!topic) return topic
	if (typeof topic === "object" && topic._effective && depth === 0) {
		return topic
	}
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
		Object.defineProperty(cloned, "_effective", { value: true, enumerable: false })
		return cloned
	}
	if (depth >= 5) {
		throw new Error(`Cyclic or excessive template inheritance detected for topic "${cloned.id}" (extends: "${cloned.extends}")`)
	}
	const parent = getTemplate(cloned.extends, db)
	if (!parent) {
		Object.defineProperty(cloned, "_effective", { value: true, enumerable: false })
		return cloned
	}
	const resolvedParent = resolveEffectiveTopic(parent, db, depth + 1)
	const childSources = Array.isArray(cloned.sources) && cloned.sources.length > 0 ? cloned.sources : null
	const effectiveSources = childSources || resolvedParent.sources || null
	const parentThemes = Array.isArray(resolvedParent.themes) ? resolvedParent.themes : []
	const childThemes = Array.isArray(cloned.themes) ? cloned.themes : []
	const mergedThemes = Array.from(new Set([...parentThemes, ...childThemes]))
	const effectiveThemes = mergedThemes.length > 0 ? mergedThemes : null
	const effectiveMeta = { ...(resolvedParent.meta || {}), ...(cloned.meta || {}) }
	const resolved = {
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
	Object.defineProperty(resolved, "_effective", { value: true, enumerable: false })
	return resolved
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
