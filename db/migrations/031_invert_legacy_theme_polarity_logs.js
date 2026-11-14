import { JEV_SCORE_CRITERIA, mapJevScoreToDelta } from "../../scorers/jev.js"

const FLIPPED_THEMES = [
	"geopolitics",
	"regulation",
	"supply_chain",
	"cybersecurity",
	"climate"
]

const POLARITY_FLIP_CUTOFF_MS = Date.parse("2026-11-13T13:18:00Z")

const NEUTRAL_LEGEND = {
	"0": JEV_SCORE_CRITERIA[0],
	"1": JEV_SCORE_CRITERIA[1],
	"2": JEV_SCORE_CRITERIA[2],
	"3": JEV_SCORE_CRITERIA[3],
	"4": JEV_SCORE_CRITERIA[4]
}

function invertReasonPrefix (reason) {
	if (typeof reason !== "string" || !reason) return reason
	if (reason.startsWith("Positive catalyst for ")) return "Negative catalyst for " + reason.slice("Positive catalyst for ".length)
	if (reason.startsWith("Negative catalyst for ")) return "Positive catalyst for " + reason.slice("Negative catalyst for ".length)
	if (reason.startsWith("Moderate positive signal for ")) return "Moderate negative signal for " + reason.slice("Moderate positive signal for ".length)
	if (reason.startsWith("Moderate negative signal for ")) return "Moderate positive signal for " + reason.slice("Moderate negative signal for ".length)
	return reason
}

function invertJevPayload (jev) {
	if (!jev || typeof jev !== "object") return false
	let changed = false
	if (typeof jev.raw_score === "number" && !isNaN(jev.raw_score)) {
		jev.raw_score = Math.round((4.0 - jev.raw_score) * 10000) / 10000
		changed = true
	}
	if (typeof jev.score === "number" && !isNaN(jev.score)) {
		jev.score = Math.round((4.0 - jev.score) * 10000) / 10000
		changed = true
	} else if (jev.score && typeof jev.score === "object") {
		if (typeof jev.score.score === "number" && !isNaN(jev.score.score)) {
			jev.score.score = Math.round((4.0 - jev.score.score) * 10000) / 10000
			changed = true
		}
		if (jev.score.probabilities && typeof jev.score.probabilities === "object") {
			const p = jev.score.probabilities
			jev.score.probabilities = {
				"0": Number(p["4"] ?? p[4] ?? 0) || 0,
				"1": Number(p["3"] ?? p[3] ?? 0) || 0,
				"2": Number(p["2"] ?? p[2] ?? 0) || 0,
				"3": Number(p["1"] ?? p[1] ?? 0) || 0,
				"4": Number(p["0"] ?? p[0] ?? 0) || 0
			}
			changed = true
		}
		jev.score.legend = { ...NEUTRAL_LEGEND }
	}
	return changed
}

export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("logs")) return
	const selectStmt = sqlite.prepare(`
		SELECT id, old_score, new_score, score_delta, reason, metadata_json, created_at
		FROM logs INDEXED BY idx_logs_topic_event
		WHERE owner_id = '' AND topic_id = ? AND event = 'analyzed' AND article_id IS NOT NULL
	`)
	const updateStmt = sqlite.prepare(`
		UPDATE logs
		SET old_score = ?, new_score = ?, score_delta = ?, reason = ?, metadata_json = ?
		WHERE id = ?
	`)
	for (const topicId of FLIPPED_THEMES) {
		const rows = selectStmt.all(topicId)
		for (const row of rows) {
			let meta = null
			if (row.metadata_json) {
				try { meta = JSON.parse(row.metadata_json) } catch { meta = null }
			}
			if (meta?.polarity_aligned) continue
			const jev = meta?.jev
			const leg0 = jev?.score?.legend?.["0"] || ""
			const isPostFlip = leg0.includes("pole shift")
			if (isPostFlip) continue
			const isLegacyJev = Boolean(jev) && (leg0.includes("downward") || leg0.includes("upward") || (typeof row.created_at === "number" && row.created_at < POLARITY_FLIP_CUTOFF_MS))
			const isLegacyPreJev = !jev && typeof row.created_at === "number" && row.created_at < POLARITY_FLIP_CUTOFF_MS
			if (!isLegacyJev && !isLegacyPreJev) continue
			let nextDelta = typeof row.score_delta === "number" ? (row.score_delta === 0 ? 0 : -row.score_delta) : row.score_delta
			if (isLegacyJev) {
				invertJevPayload(jev)
				const rawSc = typeof jev.raw_score === "number" ? jev.raw_score : (typeof jev.score?.score === "number" ? jev.score.score : jev.score)
				if (typeof rawSc === "number" && !isNaN(rawSc) && row.score_delta !== 0) {
					nextDelta = mapJevScoreToDelta(rawSc)
				}
			}
			if (meta && typeof meta.effective_delta === "number" && meta.effective_delta !== 0) {
				meta.effective_delta = -meta.effective_delta
			}
			const nextOld = typeof row.old_score === "number" ? (row.old_score === 0 ? 0 : -row.old_score) : row.old_score
			const nextNew = typeof row.new_score === "number" ? (row.new_score === 0 ? 0 : -row.new_score) : row.new_score
			const nextReason = invertReasonPrefix(row.reason)
			const nextMeta = { ...(meta || {}), polarity_aligned: true }
			updateStmt.run(nextOld, nextNew, nextDelta, nextReason, JSON.stringify(nextMeta), row.id)
		}
	}
}
