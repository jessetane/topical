import { loadEngineConfig } from "./config.js"
import { normalizeTitle, hydrateArticleRow } from "./db/articles.js"
import { mapJevScoreToDelta } from "./scorers/jev.js"

export const DEFAULT_DEDUP_LOOKBACK_MS = 86400000
export const MIN_SEMANTIC_DEDUP_DELTA = 0.02
const LOG_CREATED_GRACE_MS = 7 * 86400000

const FTS_STOP_WORDS = new Set([
	"about", "after", "ahead", "amid", "also", "been", "before", "between", "both", "could", "daily",
	"despite", "does", "down", "during", "each", "even", "following", "from", "have", "here", "into",
	"just", "more", "most", "much", "near", "news", "next", "only", "other", "over", "report", "reportedly",
	"reports", "said", "says", "should", "some", "still", "such", "than", "that", "their", "them", "then",
	"there", "these", "they", "this", "through", "today", "under", "very", "were", "what", "when", "where",
	"which", "while", "with", "would", "year", "years"
])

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

export function buildCandidateFtsQuery(article, maxTerms = 20) {
	if (!article) return ""
	const leadWords = String(article.content || "").trim().split(/\s+/).slice(0, 40).join(" ")
	const raw = `${normalizeTitle(article.title)} ${leadWords}`
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
	const seen = new Set()
	const terms = []
	for (const word of raw.split(/\s+/)) {
		if (word.length < 3 || FTS_STOP_WORDS.has(word) || seen.has(word)) continue
		seen.add(word)
		terms.push(`"${word}"`)
		if (terms.length >= maxTerms) break
	}
	return terms.join(" OR ")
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
		SELECT a.rowid AS seq, a.*, l.score_delta AS prior_score_delta, l.metadata_json AS prior_metadata_json
		FROM logs l
		JOIN articles a ON a.id = l.article_id
		WHERE l.owner_id = ?
		  AND l.topic_id = ?
		  AND l.event = 'analyzed'
		  AND l.created_at >= ?
		  AND (? IS NULL OR a.id != ?)
		  AND COALESCE(a.published_at, l.created_at) >= ?
		  AND COALESCE(a.published_at, l.created_at) <= ?
		ORDER BY l.created_at DESC, l.id DESC
		LIMIT 200
	`).all(parsedTopic.owner_id || "", parsedTopic.id, minLogCreated, excludeId, excludeId, minPub, maxPub)
	if (rows.length === 0) return []
	const byId = new Map()
	const prior = []
	const seenIds = new Set()
	for (const row of rows) {
		if (!row?.id || seenIds.has(row.id)) continue
		seenIds.add(row.id)
		const priorDelta = row.prior_score_delta
		const priorMeta = row.prior_metadata_json
		delete row.prior_score_delta
		delete row.prior_metadata_json
		const hydrated = hydrateArticleRow(row)
		if (isExactContentMatch(article, hydrated)) {
			return [hydrated]
		}
		if (exactOnly) continue
		if (minAbsDelta > 0 && resolvePriorImpactMagnitude(priorDelta, priorMeta) < minAbsDelta) continue
		byId.set(hydrated.id, hydrated)
		prior.push(hydrated)
	}
	if (exactOnly || prior.length === 0) return []
	if (prior.length <= maxCandidates) return prior
	const selected = []
	const selectedIds = new Set()
	const ftsQuery = buildCandidateFtsQuery(article)
	const ftsLimit = Math.max(1, maxCandidates - 1)
	if (ftsQuery) {
		const placeholders = prior.map(function () { return "?" }).join(", ")
		const ftsRows = db.sqlite.prepare(`
			SELECT a.id
			FROM articles_fts
			JOIN articles a ON a.rowid = articles_fts.rowid
			WHERE articles_fts MATCH ?
			  AND a.id IN (${placeholders})
			ORDER BY bm25(articles_fts, 5.0, 1.0, 0.0) ASC
			LIMIT ?
		`).all(ftsQuery, ...prior.map(function (p) { return p.id }), ftsLimit)
		for (const r of ftsRows) {
			const hit = byId.get(r.id)
			if (hit && !selectedIds.has(hit.id)) {
				selectedIds.add(hit.id)
				selected.push(hit)
			}
		}
	}
	for (const p of prior) {
		if (selected.length >= maxCandidates) break
		if (!selectedIds.has(p.id)) {
			selectedIds.add(p.id)
			selected.push(p)
			break
		}
	}
	return selected
}
