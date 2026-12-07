export const ENERGY_POLARITY_FLIP_CUTOFF_MS = Date.parse("2026-12-07T04:00:00Z")

function negateNum (val) {
	if (typeof val !== "number" || isNaN(val)) return val
	return val === 0 ? 0 : -val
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
	}
	return changed
}

function flipEnergyAttribution (attr) {
	if (!attr || typeof attr !== "object" || !attr.energy || typeof attr.energy !== "object") return false
	const normWeight = Number(attr.energy.norm_weight)
	if (!(normWeight < 0)) return false
	attr.energy = {
		...attr.energy,
		norm_weight: negateNum(normWeight),
		score: negateNum(Number(attr.energy.score || 0))
	}
	return true
}

export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("logs")) return
	const rows = sqlite.prepare(`
		SELECT id, old_score, new_score, score_delta, metadata_json, created_at
		FROM logs
		WHERE owner_id = '' AND topic_id = 'energy' AND event = 'analyzed' AND article_id IS NOT NULL
	`).all()
	const updateLogStmt = sqlite.prepare(`
		UPDATE logs
		SET old_score = ?, new_score = ?, score_delta = ?, metadata_json = ?
		WHERE id = ?
	`)
	let invertedLogs = 0
	for (const row of rows) {
		if (typeof row.created_at === "number" && row.created_at >= ENERGY_POLARITY_FLIP_CUTOFF_MS) continue
		let meta = null
		if (row.metadata_json) {
			try { meta = JSON.parse(row.metadata_json) } catch { meta = null }
		}
		if (meta?.energy_polarity_v2) continue
		const nextDelta = negateNum(row.score_delta)
		if (meta?.jev) {
			invertJevPayload(meta.jev)
		}
		if (meta && typeof meta.effective_delta === "number" && meta.effective_delta !== 0) {
			meta.effective_delta = -meta.effective_delta
		}
		const nextMeta = { ...(meta || {}), energy_polarity_v2: true }
		updateLogStmt.run(negateNum(row.old_score), negateNum(row.new_score), nextDelta, JSON.stringify(nextMeta), row.id)
		invertedLogs++
	}
	if (tables.includes("topic_state") && invertedLogs > 0) {
		const energyState = sqlite.prepare("SELECT score, score_at_last_shift FROM topic_state WHERE owner_id = '' AND topic_id = 'energy'").get()
		if (energyState) {
			sqlite.prepare(`
				UPDATE topic_state
				SET score = ?, score_at_last_shift = ?, score_at_last_synthesis = NULL, synthesized_at = NULL
				WHERE owner_id = '' AND topic_id = 'energy'
			`).run(negateNum(energyState.score), negateNum(energyState.score_at_last_shift))
		}
	}
	if (tables.includes("topic_state")) {
		const spxState = sqlite.prepare("SELECT factor_attribution FROM topic_state WHERE owner_id = '' AND topic_id = 'SPX'").get()
		if (spxState?.factor_attribution) {
			try {
				const attr = JSON.parse(spxState.factor_attribution)
				if (flipEnergyAttribution(attr)) {
					sqlite.prepare("UPDATE topic_state SET factor_attribution = ? WHERE owner_id = '' AND topic_id = 'SPX'").run(JSON.stringify(attr))
				}
			} catch {}
		}
	}
	const latestSpxRollup = sqlite.prepare(`
		SELECT id, metadata_json
		FROM logs
		WHERE owner_id = '' AND topic_id = 'SPX' AND event = 'analyzed' AND article_id IS NULL
		ORDER BY created_at DESC, id DESC
		LIMIT 1
	`).get()
	if (latestSpxRollup?.metadata_json) {
		try {
			const meta = JSON.parse(latestSpxRollup.metadata_json)
			if (flipEnergyAttribution(meta.factor_attribution)) {
				sqlite.prepare("UPDATE logs SET metadata_json = ? WHERE id = ?").run(JSON.stringify(meta), latestSpxRollup.id)
			}
		} catch {}
	}
	if (tables.includes("topics")) {
		const spxRow = sqlite.prepare("SELECT dependencies FROM topics WHERE owner_id = '' AND id = 'SPX'").get()
		if (spxRow?.dependencies) {
			try {
				const deps = JSON.parse(spxRow.dependencies)
				if (typeof deps.energy === "number" && deps.energy < 0) {
					deps.energy = -deps.energy
					sqlite.prepare("UPDATE topics SET dependencies = ? WHERE owner_id = '' AND id = 'SPX'").run(JSON.stringify(deps))
				}
			} catch {}
		}
	}
}
