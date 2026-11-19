import { extractSecSymbolFromUrl } from "../../sources/sec.js"

function rewriteSecUrl (rawUrl) {
	if (!rawUrl || typeof rawUrl !== "string") return rawUrl
	const trimmed = rawUrl.trim()
	if (!trimmed.toLowerCase().includes("sec.gov/cgi-bin/browse-edgar")) return rawUrl
	const sym = extractSecSymbolFromUrl(trimmed)
	if (!sym) return rawUrl
	return `https://data.sec.gov/submissions/CIK${sym}.json`
}

export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	const now = Date.now()
	if (tables.includes("sources")) {
		sqlite.prepare(`
			UPDATE sources
			SET name = 'SEC EDGAR Submissions',
				description = 'SEC EDGAR corporate filings via data.sec.gov submissions API',
				url = 'https://data.sec.gov/submissions/CIK{tickers}.json',
				updated_at = ?
			WHERE owner_id = '' AND id = 'sec'
		`).run(now)
	}
	if (tables.includes("feeds")) {
		sqlite.exec("DELETE FROM feeds WHERE LOWER(url) LIKE '%sec.gov/cgi-bin/browse-edgar%';")
	}
	if (tables.includes("articles")) {
		const artRows = sqlite.prepare("SELECT id, source_instance, source_template, sources FROM articles WHERE source_instance LIKE '%sec.gov/cgi-bin/browse-edgar%' OR source_template LIKE '%sec.gov/cgi-bin/browse-edgar%'").all()
		const updateArtStmt = sqlite.prepare("UPDATE articles SET source_instance = ?, source_template = ?, sources = ? WHERE id = ?")
		for (const row of artRows) {
			const nextInst = rewriteSecUrl(row.source_instance)
			const nextTpl = rewriteSecUrl(row.source_template)
			let nextSources = row.sources
			if (row.sources) {
				try {
					const arr = JSON.parse(row.sources)
					if (Array.isArray(arr)) {
						const merged = new Set(arr)
						if (nextInst) merged.add(nextInst.toLowerCase())
						if (nextTpl) merged.add(nextTpl.toLowerCase())
						nextSources = JSON.stringify(Array.from(merged))
					}
				} catch {}
			}
			updateArtStmt.run(nextInst, nextTpl, nextSources, row.id)
		}
	}
	if (tables.includes("topics")) {
		const cols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
		if (cols.includes("sources")) {
			sqlite.prepare("UPDATE topics SET sources = NULL, updated_at = ? WHERE owner_id = '' AND id = 'SNDK'").run(now)
			const rows = sqlite.prepare("SELECT id, owner_id, sources FROM topics WHERE sources IS NOT NULL").all()
			const updateStmt = sqlite.prepare("UPDATE topics SET sources = ?, updated_at = ? WHERE owner_id = ? AND id = ?")
			for (const row of rows) {
				let parsed = null
				try { parsed = JSON.parse(row.sources) } catch { parsed = null }
				if (!Array.isArray(parsed)) continue
				let changed = false
				const updated = parsed.map(function(entry) {
					if (typeof entry === "string") {
						const next = rewriteSecUrl(entry)
						if (next !== entry) changed = true
						return next
					}
					if (entry && typeof entry === "object" && typeof entry.url === "string") {
						const next = rewriteSecUrl(entry.url)
						if (next !== entry.url) {
							changed = true
							return { ...entry, url: next }
						}
					}
					return entry
				})
				if (changed) {
					updateStmt.run(JSON.stringify(updated), now, row.owner_id, row.id)
				}
			}
		}
	}
}
