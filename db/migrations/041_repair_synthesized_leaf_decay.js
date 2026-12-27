import { isCompositeTopic, MAX_HALF_LIFE_MS, DECAY_LOOKBACK_WINDOW_MS, applyLeafShift, computeDynamicHalfLifeMs, resolveEffectiveTopic, evaluateFormula } from "../../topic.js"
import { mapJevScoreToDelta, deriveJevConfidence } from "../../scorers/jev.js"
import { hydrateCompositeMath } from "../../composite.js"

function parseJsonObject (raw) {
	if (!raw) return null
	if (typeof raw === "object") return raw
	try { return JSON.parse(raw) } catch { return null }
}

export function up ({ sqlite, db }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (tables.includes("feeds")) {
		const feedCols = sqlite.prepare("PRAGMA table_info(feeds)").all().map(function(c) { return c.name })
		if (!feedCols.includes("watermark_at")) {
			sqlite.exec("ALTER TABLE feeds ADD COLUMN watermark_at INTEGER;")
		}
	}
	if (tables.includes("kv_store")) {
		sqlite.exec("DELETE FROM kv_store WHERE key = 'sec_ticker_cik_map';")
	}
	if (!tables.includes("topic_state") || !tables.includes("topics")) return
	let repaired = 0
	const replayedKeys = new Set()
	const hasLogs = tables.includes("logs")
	const hasArticles = tables.includes("articles")
	if (hasLogs && hasArticles) {
		const shiftedAfterSynth = sqlite.prepare(`
			SELECT DISTINCT s.owner_id, s.topic_id, t.dependencies, t.is_template, t.extends, t.score_formula
			FROM logs s
			JOIN logs a ON a.owner_id = s.owner_id AND a.topic_id = s.topic_id
			JOIN topics t ON t.owner_id = s.owner_id AND t.id = s.topic_id
			WHERE s.event = 'synthesized'
			  AND a.event = 'analyzed' AND a.article_id IS NOT NULL
			  AND a.score_delta IS NOT NULL AND a.score_delta != 0
			  AND a.created_at >= s.created_at
		`).all()
		const selectLogsStmt = sqlite.prepare(`
			SELECT l.*, art.published_at AS article_published_at
			FROM logs l
			LEFT JOIN articles art ON art.id = l.article_id
			WHERE l.owner_id = ? AND l.topic_id = ? AND l.event = 'analyzed' AND l.article_id IS NOT NULL
			ORDER BY l.created_at ASC, l.id ASC
		`)
		const updateLogStmt = sqlite.prepare("UPDATE logs SET old_score = ?, new_score = ?, score_delta = ?, confidence = ?, metadata_json = ? WHERE id = ?")
		const updateReplayedLeafStmt = sqlite.prepare(`
			UPDATE topic_state
			SET score = ?, confidence = ?, score_at_last_shift = ?, updated_at = COALESCE(?, updated_at)
			WHERE owner_id = ? AND topic_id = ?
		`)
		const now = Date.now()
		for (const topicRow of shiftedAfterSynth) {
			if (topicRow.is_template || isCompositeTopic(topicRow)) continue
			const storedTopic = db?.topics?.get ? db.topics.get(topicRow.topic_id, topicRow.owner_id) : topicRow
			const effective = storedTopic ? resolveEffectiveTopic(storedTopic, db) : topicRow
			const logRows = selectLogsStmt.all(topicRow.owner_id, topicRow.topic_id)
			if (logRows.length === 0) continue
			let score = 0.0
			let confidence = 0.0
			let scoreAtLastShift = null
			let updatedAt = null
			const replayedShifts = []
			const burstShifts = []
			for (const rawRow of logRows) {
				const metaObj = parseJsonObject(rawRow.metadata_json)
				const entitiesObj = parseJsonObject(rawRow.entities)
				const rawCommitAt = typeof rawRow.created_at === "number" && rawRow.created_at > 0 ? rawRow.created_at : now
				const rawPubAt = typeof rawRow.article_published_at === "number" && rawRow.article_published_at > 0 ? rawRow.article_published_at : rawCommitAt
				const t = Math.min(rawPubAt, rawCommitAt)
				let rawDelta = typeof rawRow.score_delta === "number" ? rawRow.score_delta : 0.0
				let nextConfidence = typeof rawRow.confidence === "number" ? rawRow.confidence : 0.8
				const jev = metaObj?.jev
				if (effective?.score_formula) {
					rawDelta = evaluateFormula(effective.score_formula, entitiesObj || {})
					if (rawDelta === null) continue
				} else if (jev && (typeof jev.raw_score === "number" || typeof jev.score?.score === "number" || typeof jev.score === "number")) {
					const scoreAns = jev.score
					const rawScore = typeof jev.raw_score === "number" ? jev.raw_score : (typeof scoreAns?.score === "number" ? scoreAns.score : scoreAns)
					rawDelta = mapJevScoreToDelta(rawScore)
					nextConfidence = deriveJevConfidence(scoreAns, jev.noul, rawDelta)
				} else if (typeof metaObj?.effective_delta === "number" && typeof metaObj?.age_factor === "number" && metaObj.age_factor > 0) {
					rawDelta = Math.round((metaObj.effective_delta / metaObj.age_factor) * 10000) / 10000
				}
				const rawAnchorAt = typeof metaObj?.anchor_at === "number" && metaObj.anchor_at > t ? metaObj.anchor_at : null
				const step = applyLeafShift({
					oldScore: score,
					oldConfidence: confidence,
					lastUpdatedMs: updatedAt,
					hasPriorState: updatedAt !== null,
					rawDelta,
					articleConfidence: nextConfidence,
					eventTimeMs: t,
					commitTimeMs: rawAnchorAt,
					resolveHalfLifeMs: function(refTime) {
						const winStart = refTime - DECAY_LOOKBACK_WINDOW_MS
						const shiftKeys = new Set()
						let lastShiftAt = null
						for (let i = replayedShifts.length - 1; i >= 0; i--) {
							const s = replayedShifts[i]
							if (s.commitAt < winStart) break
							if (s.time >= winStart && s.time <= refTime) {
								shiftKeys.add(s.key)
								if (lastShiftAt === null || s.time > lastShiftAt) lastShiftAt = s.time
							}
						}
						const silenceMs = lastShiftAt ? Math.max(0, refTime - lastShiftAt) : 0
						return computeDynamicHalfLifeMs(shiftKeys.size, silenceMs)
					},
					recentBurstShifts: burstShifts
				})
				if (step.isShift) {
					score = step.newScore
					confidence = step.newConfidence
					scoreAtLastShift = step.newScore
					updatedAt = step.anchorMs
					replayedShifts.push({ key: rawRow.article_id || `log_${rawRow.id}`, time: t, commitAt: rawCommitAt })
					burstShifts.push({ time: t, created_at: rawCommitAt, score_delta: step.appliedDelta })
				}
				let nextMetaObj = metaObj ? { ...metaObj } : null
				const hasBurstMeta = step.effectiveDelta !== 0 && step.burstFactor < 1.0
				const hasAgeMeta = rawDelta !== 0 && step.ageFactor < 1.0
				if (hasBurstMeta || hasAgeMeta) {
					nextMetaObj = { ...(nextMetaObj || {}), effective_delta: step.effectiveDelta }
					if (hasBurstMeta) nextMetaObj.burst_factor = step.burstFactor
					else delete nextMetaObj.burst_factor
					if (hasAgeMeta) nextMetaObj.age_factor = step.ageFactor
					else delete nextMetaObj.age_factor
				} else if (nextMetaObj && (nextMetaObj.burst_factor !== undefined || nextMetaObj.age_factor !== undefined || nextMetaObj.effective_delta !== undefined)) {
					delete nextMetaObj.burst_factor
					delete nextMetaObj.age_factor
					delete nextMetaObj.effective_delta
					if (Object.keys(nextMetaObj).length === 0) nextMetaObj = null
				}
				const nextMetaStr = nextMetaObj ? JSON.stringify(nextMetaObj) : null
				updateLogStmt.run(step.baseScore, step.newScore, step.appliedDelta, nextConfidence, nextMetaStr, rawRow.id)
			}
			updateReplayedLeafStmt.run(score, confidence, scoreAtLastShift, updatedAt, topicRow.owner_id, topicRow.topic_id)
			replayedKeys.add(`${topicRow.owner_id}:${topicRow.topic_id}`)
			repaired++
		}
	}
	const rows = sqlite.prepare(`
		SELECT ts.owner_id, ts.topic_id, ts.score, ts.confidence, ts.score_at_last_shift, ts.synthesized_at, ts.updated_at, t.dependencies, t.is_template
		FROM topic_state ts
		JOIN topics t ON t.owner_id = ts.owner_id AND t.id = ts.topic_id
		WHERE ts.synthesized_at IS NOT NULL
		  AND ts.score_at_last_shift IS NOT NULL
		  AND ABS(ts.score - ts.score_at_last_shift) > 0.0001
	`).all()
	const synthLogsAfterShiftStmt = hasLogs
		? sqlite.prepare("SELECT created_at FROM logs WHERE owner_id = ? AND topic_id = ? AND event = 'synthesized' AND created_at > ?")
		: null
	const updateLeafStmt = sqlite.prepare("UPDATE topic_state SET score = ?, confidence = ? WHERE owner_id = ? AND topic_id = ?")
	for (const row of rows) {
		if (row.is_template || isCompositeTopic(row)) continue
		if (replayedKeys.has(`${row.owner_id}:${row.topic_id}`)) continue
		let nextConf = Number(row.confidence || 0)
		const updatedAtNum = Number(row.updated_at || 0)
		let totalElapsed = 0
		if (synthLogsAfterShiftStmt) {
			const synthRows = synthLogsAfterShiftStmt.all(row.owner_id, row.topic_id, updatedAtNum)
			for (const sr of synthRows) {
				const d = Number(sr.created_at || 0) - updatedAtNum
				if (d > 0) totalElapsed += d
			}
		}
		if (totalElapsed <= 0) {
			totalElapsed = Math.max(0, Number(row.synthesized_at || 0) - updatedAtNum)
		}
		if (nextConf > 0 && totalElapsed > 0) {
			const factor = Math.pow(0.5, totalElapsed / MAX_HALF_LIFE_MS)
			if (factor > 0) {
				nextConf = Math.min(1.0, Math.round((nextConf / factor) * 10000) / 10000)
			}
		}
		updateLeafStmt.run(Number(row.score_at_last_shift), nextConf, row.owner_id, row.topic_id)
		repaired++
	}
	if (repaired > 0 && db && typeof db.topics?.list === "function" && typeof db.topicState?.get === "function") {
		for (const topic of db.topics.list({ is_template: false })) {
			if (!isCompositeTopic(topic)) continue
			if (db.topicState.get(topic.id, topic.owner_id, { raw: true })) {
				hydrateCompositeMath(db, topic)
			}
		}
	}
}
