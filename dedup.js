import { loadEngineConfig } from "./config.js"
import { normalizeTitle, hydrateArticleRow } from "./db/articles.js"
import { mapJevScoreToDelta } from "./scorers/jev.js"

export const DEFAULT_DEDUP_LOOKBACK_MS = 864000000
export const MIN_SEMANTIC_DEDUP_DELTA = 0.02
const LOG_CREATED_GRACE_MS = 7 * 86400000

const STOP_WORDS = new Set([
	"the", "and", "for", "are", "but", "not", "was", "has", "had", "can", "may", "its", "our", "out",
	"you", "she", "him", "his", "her", "who", "how", "why", "per", "via",
	"about", "after", "ahead", "amid", "also", "been", "before", "between", "both", "could", "daily",
	"despite", "does", "down", "during", "each", "even", "following", "from", "have", "here", "into",
	"just", "more", "most", "much", "near", "news", "next", "only", "other", "over", "report", "reportedly",
	"reports", "said", "says", "should", "some", "still", "such", "than", "that", "their", "them", "then",
	"there", "these", "they", "this", "through", "today", "under", "very", "were", "what", "when", "where",
	"which", "while", "with", "would", "year", "years"
])

/**
 * Normalize a token and collapse simple regular English plurals for overlap matching.
 */
function normalizeToken(word) {
	if (word.length >= 6 && word.endsWith("ies")) return `${word.slice(0, -3)}y`
	if (word.length >= 5 && word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) {
		return word.slice(0, -1)
	}
	return word
}

/**
 * Tokenize text into a deduplicated Set of normalized content terms.
 */
function tokenizeField(text, maxWords = 0) {
	let rawText = String(text || "").trimStart()
	if (maxWords > 0) {
		rawText = rawText.slice(0, maxWords * 16)
	}
	const cleaned = rawText.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim()
	if (!cleaned) return new Set()
	const words = cleaned.split(/\s+/)
	const end = maxWords > 0 ? Math.min(words.length, maxWords) : words.length
	const tokens = new Set()
	for (let i = 0; i < end; i++) {
		const raw = words[i]
		if (raw.length < 3 || STOP_WORDS.has(raw)) continue
		const norm = normalizeToken(raw)
		if (norm.length >= 3 && !STOP_WORDS.has(norm)) {
			tokens.add(norm)
		}
	}
	return tokens
}

/**
 * Rank already-loaded prior candidate articles in memory using IDF-weighted title and lead overlap.
 */
export function rankPriorCandidates(article, prior = [], limit = 4) {
	if (!article || !Array.isArray(prior) || prior.length === 0 || limit <= 0) return []
	const qTitle = tokenizeField(normalizeTitle(article.title))
	const qBody = tokenizeField(article.content, 60)
	const queryWeights = new Map()
	for (const t of qTitle) queryWeights.set(t, 2.0)
	for (const t of qBody) {
		if (!queryWeights.has(t)) queryWeights.set(t, 1.0)
	}
	if (queryWeights.size === 0) return []
	const df = new Map()
	const matched = []
	for (let i = 0; i < prior.length; i++) {
		const cand = prior[i]
		const cTitle = tokenizeField(normalizeTitle(cand?.title))
		const cBody = tokenizeField(cand?.content, 60)
		let hasOverlap = false
		for (const term of queryWeights.keys()) {
			if (cTitle.has(term) || cBody.has(term)) {
				df.set(term, (df.get(term) || 0) + 1)
				hasOverlap = true
			}
		}
		if (hasOverlap) {
			matched.push({ article: cand, cTitle, cBody, index: i })
		}
	}
	if (matched.length === 0) return []
	const totalDocs = prior.length
	for (const entry of matched) {
		let score = 0
		for (const [term, qWeight] of queryWeights.entries()) {
			const docWeight = entry.cTitle.has(term) ? 5.0 : (entry.cBody.has(term) ? 1.0 : 0)
			if (docWeight === 0) continue
			const idf = Math.log((totalDocs + 1) / ((df.get(term) || 0) + 0.5))
			score += idf * qWeight * docWeight
		}
		entry.score = score
	}
	matched.sort(function (a, b) {
		if (b.score !== a.score) return b.score - a.score
		return a.index - b.index
	})
	return matched.slice(0, limit).map(function (m) { return m.article })
}

export function getEffectiveDedupLookback(engineCfg = loadEngineConfig()) {
	const val = engineCfg ? (engineCfg.semantic_dedup_lookback_ms ?? engineCfg.dedup_lookback_ms) : null
	return Number(val !== undefined && val !== null ? val : DEFAULT_DEDUP_LOOKBACK_MS)
}

export function isExactContentMatch(a, b) {
	const titleA = normalizeTitle(a?.title).toLowerCase()
	const titleB = normalizeTitle(b?.title).toLowerCase()
	if (!titleA || titleA.length < 15 || titleA !== titleB) return false
	const leadA = String(a?.content || "").trim().slice(0, 200).toLowerCase()
	const leadB = String(b?.content || "").trim().slice(0, 200).toLowerCase()
	return leadA === leadB
}

function resolvePriorImpactMagnitude(scoreDelta, metadataJson) {
	let mag = Math.abs(Number(scoreDelta ?? 0)) || 0
	if (!metadataJson) return mag
	let meta = metadataJson
	if (typeof metadataJson === "string") {
		try { meta = JSON.parse(metadataJson) } catch { return mag }
	}
	if (!meta || typeof meta !== "object") return mag
	if (typeof meta.effective_delta === "number" && !isNaN(meta.effective_delta)) {
		mag = Math.max(mag, Math.abs(meta.effective_delta))
	}
	const rawScore = meta.jev?.raw_score ?? meta.jev?.score?.score
	if (typeof rawScore === "number" && !isNaN(rawScore)) {
		mag = Math.max(mag, Math.abs(mapJevScoreToDelta(rawScore)))
	}
	return mag
}

function hydrateCandidateRows(db, ids) {
	if (ids.length === 0) return []
	const placeholders = ids.map(function () { return "?" }).join(", ")
	const fullRows = db.sqlite.prepare(`
		SELECT rowid AS seq, id, url, url_hash, fingerprint, title, content, source, author, sources, source_instance, source_template, published_at, ingested_at
		FROM articles
		WHERE id IN (${placeholders})
	`).all(...ids)
	const byId = new Map()
	for (const row of fullRows) {
		const hydrated = hydrateArticleRow(row)
		if (hydrated?.id) byId.set(hydrated.id, hydrated)
	}
	return ids.map(function (id) { return byId.get(id) }).filter(Boolean)
}

export function findDuplicateCandidates(db, parsedTopic, article, options = {}) {
	if (!db?.sqlite || !parsedTopic?.id || !article) return []
	const lookbackMs = typeof options.lookbackMs === "number"
		? options.lookbackMs
		: getEffectiveDedupLookback(options.engineConfig)
	const maxCandidates = typeof options.maxCandidates === "number" && options.maxCandidates > 0
		? options.maxCandidates
		: 5
	const minAbsDelta = typeof options.minAbsDelta === "number" && options.minAbsDelta > 0
		? options.minAbsDelta
		: 0
	const exactOnly = Boolean(options.exactOnly)
	const rawTs = article.published_at || article.ingested_at || article.created_at
	const parsedTs = rawTs ? (typeof rawTs === "number" ? rawTs : new Date(rawTs).getTime()) : Date.now()
	const targetTime = (!isNaN(parsedTs) && parsedTs > 0) ? parsedTs : Date.now()
	const minPub = targetTime - lookbackMs
	const maxPub = targetTime + lookbackMs
	const minLogCreated = minPub - LOG_CREATED_GRACE_MS
	const excludeId = article.id || null
	const rows = db.sqlite.prepare(`
		SELECT a.id, a.title, SUBSTR(a.content, 1, 1024) AS content, l.score_delta AS prior_score_delta,
		       CASE WHEN ? > 0 AND ABS(COALESCE(l.score_delta, 0)) < ? THEN l.metadata_json ELSE NULL END AS prior_metadata_json
		FROM logs l INDEXED BY idx_logs_topic_event
		JOIN articles a ON a.id = l.article_id
		WHERE l.owner_id = ?
		  AND l.topic_id = ?
		  AND l.event = 'analyzed'
		  AND l.created_at >= ?
		  AND (? IS NULL OR a.id != ?)
		  AND COALESCE(a.published_at, l.created_at) >= ?
		  AND COALESCE(a.published_at, l.created_at) <= ?
		ORDER BY l.created_at DESC, l.id DESC
		LIMIT 1000
	`).all(minAbsDelta, minAbsDelta, parsedTopic.owner_id || "", parsedTopic.id, minLogCreated, excludeId, excludeId, minPub, maxPub)
	if (rows.length === 0) return []
	const prior = []
	const seenIds = new Set()
	for (const row of rows) {
		if (!row?.id || seenIds.has(row.id)) continue
		seenIds.add(row.id)
		if (isExactContentMatch(article, row)) {
			return hydrateCandidateRows(db, [row.id])
		}
		if (exactOnly) continue
		if (minAbsDelta > 0 && resolvePriorImpactMagnitude(row.prior_score_delta, row.prior_metadata_json) < minAbsDelta) continue
		prior.push(row)
	}
	if (exactOnly || prior.length === 0) return []
	if (prior.length <= maxCandidates) {
		return hydrateCandidateRows(db, prior.map(function (p) { return p.id }))
	}
	const lexicalLimit = Math.max(1, maxCandidates - 1)
	const selected = rankPriorCandidates(article, prior, lexicalLimit)
	const selectedIds = new Set(selected.map(function (p) { return p.id }))
	for (const p of prior) {
		if (selected.length >= maxCandidates) break
		if (!selectedIds.has(p.id)) {
			selectedIds.add(p.id)
			selected.push(p)
			break
		}
	}
	return hydrateCandidateRows(db, selected.map(function (p) { return p.id }))
}
