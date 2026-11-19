import { STANDARD_TOPICS } from "../../topic.js"

function isFinnhubEntry (s) {
	if (!s) return false
	const raw = typeof s === "string" ? s : (typeof s === "object" ? (s.url || s.source || s.id || "") : "")
	if (typeof raw !== "string") return false
	const norm = raw.trim().toLowerCase()
	return norm === "finnhub" || norm === "finnhub_general" || norm === "finnhub_company" || norm.startsWith("finnhub:") || norm.startsWith("finnhub_") || norm.includes("finnhub.io")
}

export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	const now = Date.now()
	if (tables.includes("sources")) {
		sqlite.exec("DELETE FROM sources WHERE LOWER(id) IN ('finnhub', 'finnhub_general', 'finnhub_company') OR LOWER(id) LIKE 'finnhub_%' OR LOWER(url) LIKE '%finnhub.io%';")
	}
	if (tables.includes("feeds")) {
		sqlite.exec("DELETE FROM feeds WHERE LOWER(source_id) = 'finnhub' OR LOWER(url) LIKE '%finnhub.io%';")
	}
	if (tables.includes("kv_store")) {
		sqlite.exec("DELETE FROM kv_store WHERE key LIKE 'finnhub_%';")
	}
	if (tables.includes("topics")) {
		const cols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
		if (cols.includes("sources")) {
			const rows = sqlite.prepare("SELECT id, owner_id, sources FROM topics WHERE sources IS NOT NULL").all()
			const updateStmt = sqlite.prepare("UPDATE topics SET sources = ?, updated_at = ? WHERE owner_id = ? AND id = ?")
			for (const row of rows) {
				let parsed = null
				try { parsed = JSON.parse(row.sources) } catch { parsed = null }
				if (!Array.isArray(parsed)) continue
				const filtered = parsed.filter(function(s) { return !isFinnhubEntry(s) })
				if (filtered.length !== parsed.length) {
					updateStmt.run(JSON.stringify(filtered), now, row.owner_id, row.id)
				}
			}
			const standardById = new Map()
			for (const st of STANDARD_TOPICS) {
				if (st && st.id && Array.isArray(st.sources)) {
					standardById.set(st.is_template ? String(st.id).toLowerCase().trim() : st.id, st.sources)
				}
			}
			for (const [id, stdSources] of standardById.entries()) {
				const existing = sqlite.prepare("SELECT sources FROM topics WHERE owner_id = '' AND id = ?").get(id)
				if (existing) {
					updateStmt.run(JSON.stringify(stdSources), now, "", id)
				}
			}
		}
	}
	if (tables.includes("articles")) {
		const finnhubIds = new Set(
			sqlite.prepare("SELECT id FROM articles WHERE id LIKE 'finnhub_%' OR LOWER(source) LIKE 'finnhub%'").all().map(function(r) { return r.id })
		)
		if (tables.includes("logs")) {
			sqlite.exec(`
				DELETE FROM logs
				WHERE article_id IN (
					SELECT id FROM articles WHERE id LIKE 'finnhub_%' OR LOWER(source) LIKE 'finnhub%'
				)
				OR (event = 'duplicate' AND LOWER(reason) LIKE '%finnhub%');
			`)
			const rollupRows = sqlite.prepare(`
				SELECT id, metadata_json
				FROM logs
				WHERE article_id IS NULL
				  AND metadata_json IS NOT NULL
				  AND metadata_json LIKE '%finnhub_%'
			`).all()
			const deleteLogStmt = sqlite.prepare("DELETE FROM logs WHERE id = ?")
			const updateLogMetaStmt = sqlite.prepare("UPDATE logs SET metadata_json = ? WHERE id = ?")
			for (const r of rollupRows) {
				let meta = null
				try { meta = JSON.parse(r.metadata_json) } catch { meta = null }
				if (!meta || !Array.isArray(meta.trigger_article_ids) || meta.trigger_article_ids.length === 0) continue
				const remaining = meta.trigger_article_ids.filter(function(aid) {
					return typeof aid === "string" && !aid.startsWith("finnhub_") && !finnhubIds.has(aid)
				})
				if (remaining.length === 0) {
					deleteLogStmt.run(r.id)
				} else if (remaining.length !== meta.trigger_article_ids.length) {
					meta.trigger_article_ids = remaining
					updateLogMetaStmt.run(JSON.stringify(meta), r.id)
				}
			}
		}
		sqlite.exec("DELETE FROM articles WHERE id LIKE 'finnhub_%' OR LOWER(source) LIKE 'finnhub%';")
	}
}
