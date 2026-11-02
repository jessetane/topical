import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

function parseJsonObject (val) {
	if (!val) return null
	if (typeof val === "object") return val
	if (typeof val === "string") {
		try {
			const parsed = JSON.parse(val)
			return (parsed && typeof parsed === "object") ? parsed : null
		} catch {
			return null
		}
	}
	return null
}

function mapLegacyEvents (events) {
	if (!Array.isArray(events)) return null
	const mapped = []
	for (const ev of events) {
		if (typeof ev !== "string") continue
		const clean = ev.trim()
		let canonical = null
		if (clean === "routing" || clean === "routed" || clean === "analysis" || clean === "analyzed") {
			canonical = "analyzed"
		} else if (clean === "synthesis" || clean === "synthesized") {
			canonical = "synthesized"
		}
		if (canonical && !mapped.includes(canonical)) {
			mapped.push(canonical)
		}
	}
	return mapped
}

export async function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function (t) { return t.name })
	if (tables.includes("topics")) {
		const rows = sqlite.prepare("SELECT * FROM topics").all()
		sqlite.exec("BEGIN;")
		try {
			sqlite.exec(`
				CREATE TABLE topics_new (
					id TEXT NOT NULL,
					owner_id TEXT NOT NULL DEFAULT '',
					name TEXT,
					description TEXT,
					is_template INTEGER NOT NULL DEFAULT 0,
					extends TEXT,
					is_public INTEGER NOT NULL DEFAULT 0,
					sources TEXT,
					themes TEXT,
					meta TEXT,
					dependencies TEXT,
					match TEXT,
					score TEXT,
					score_formula TEXT,
					extract TEXT,
					synthesize TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					PRIMARY KEY (owner_id, id)
				);
			`)
			const insertStmt = sqlite.prepare(`
				INSERT INTO topics_new (id, owner_id, name, description, is_template, extends, is_public, sources, themes, meta, dependencies, match, score, score_formula, extract, synthesize, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
			for (const row of rows) {
				const routing = parseJsonObject(row.routing)
				const analysis = parseJsonObject(row.analysis)
				const synthesisObj = parseJsonObject(row.synthesis)
				const routingMatch = routing && typeof routing.match === "string" && routing.match.trim() ? routing.match.trim() : null
				const analysisMatch = analysis && typeof analysis.match === "string" && analysis.match.trim() ? analysis.match.trim() : null
				let match = null
				if (routingMatch || analysisMatch) {
					if (routingMatch && analysisMatch) {
						if (!row.extends || routingMatch.length >= analysisMatch.length) {
							match = routingMatch
						} else {
							match = analysisMatch
						}
					} else {
						match = routingMatch || analysisMatch || null
					}
				} else if (row.match && typeof row.match === "string" && row.match.trim()) {
					match = row.match.trim()
				}
				let score = null
				if (row.score_delta && typeof row.score_delta === "string" && row.score_delta.trim()) {
					score = row.score_delta.trim()
				} else if (analysis) {
					if (typeof analysis.score === "string" && analysis.score.trim()) {
						score = analysis.score.trim()
					} else if (typeof analysis.score_delta === "string" && analysis.score_delta.trim()) {
						score = analysis.score_delta.trim()
					}
				}
				if (!score && row.score && typeof row.score === "string" && row.score.trim()) {
					score = row.score.trim()
				}
				let scoreFormula = null
				if (analysis && typeof analysis.score_formula === "string" && analysis.score_formula.trim()) {
					scoreFormula = analysis.score_formula.trim()
				} else if (row.score_formula && typeof row.score_formula === "string" && row.score_formula.trim()) {
					scoreFormula = row.score_formula.trim()
				}
				let extractStr = null
				if (analysis && analysis.extract !== undefined && analysis.extract !== null) {
					extractStr = typeof analysis.extract === "string" ? analysis.extract : JSON.stringify(analysis.extract)
				} else if (row.extract !== undefined && row.extract !== null) {
					extractStr = typeof row.extract === "string" ? row.extract : JSON.stringify(row.extract)
				}
				let synthesize = null
				if (synthesisObj && typeof synthesisObj.prompt === "string" && synthesisObj.prompt.trim()) {
					synthesize = synthesisObj.prompt.trim()
				} else if (typeof row.synthesis === "string" && row.synthesis.trim() && !row.synthesis.trim().startsWith("{")) {
					synthesize = row.synthesis.trim()
				} else if (row.synthesize && typeof row.synthesize === "string" && row.synthesize.trim()) {
					synthesize = row.synthesize.trim()
				}
				let metaStr = row.meta || "{}"
				if ((!row.meta || row.meta === "{}") && row.tickers) {
					try {
						const tickers = JSON.parse(row.tickers)
						if (Array.isArray(tickers) && tickers.length > 0) {
							metaStr = JSON.stringify({ tickers })
						}
					} catch {}
				}
				insertStmt.run(
					row.id,
					row.owner_id || "",
					row.name || row.id,
					row.description || "",
					row.is_template ? 1 : 0,
					row.extends || null,
					row.is_public !== undefined ? (row.is_public ? 1 : 0) : 1,
					row.sources || null,
					row.themes || null,
					metaStr,
					row.dependencies || "{}",
					match,
					score,
					scoreFormula,
					extractStr,
					synthesize,
					row.created_at || Date.now(),
					row.updated_at || Date.now()
				)
			}
			sqlite.exec(`
				DROP TABLE topics;
				ALTER TABLE topics_new RENAME TO topics;
				CREATE INDEX IF NOT EXISTS idx_topics_owner ON topics(owner_id, is_public);
				CREATE INDEX IF NOT EXISTS idx_topics_template ON topics(is_template);
			`)
			const templatesDir = "config.d/topics/templates"
			if (existsSync(templatesDir)) {
				const files = readdirSync(templatesDir).filter(function (f) { return f.endsWith(".json") })
				const upsertTpl = sqlite.prepare(`
					INSERT INTO topics (id, owner_id, name, description, is_template, extends, is_public, sources, themes, meta, dependencies, match, score, score_formula, extract, synthesize, created_at, updated_at)
					VALUES (?, '', ?, ?, 1, NULL, 1, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(owner_id, id) DO UPDATE SET
						name = excluded.name,
						description = excluded.description,
						is_template = 1,
						is_public = 1,
						sources = excluded.sources,
						themes = excluded.themes,
						meta = excluded.meta,
						match = excluded.match,
						score = excluded.score,
						score_formula = excluded.score_formula,
						extract = excluded.extract,
						synthesize = excluded.synthesize,
						updated_at = excluded.updated_at
				`)
				const now = Date.now()
				for (const file of files) {
					const content = JSON.parse(readFileSync(join(templatesDir, file), "utf8"))
					if (!content || !content.id) continue
					upsertTpl.run(
						String(content.id).toLowerCase().trim(),
						content.name || content.id,
						content.description || "",
						content.sources ? JSON.stringify(content.sources) : null,
						content.themes ? JSON.stringify(content.themes) : null,
						content.meta ? JSON.stringify(content.meta) : "{}",
						content.match || null,
						content.score || null,
						content.score_formula || null,
						content.extract ? JSON.stringify(content.extract) : null,
						content.synthesize || null,
						now,
						now
					)
				}
			}
			sqlite.exec("COMMIT;")
		} catch (err) {
			sqlite.exec("ROLLBACK;")
			throw err
		}
	}
	if (tables.includes("logs")) {
		const logCols = sqlite.prepare("PRAGMA table_info(logs)").all().map(function (c) { return c.name })
		const hasMatchedCol = logCols.includes("matched")
		sqlite.exec("BEGIN;")
		try {
			if (hasMatchedCol) {
				sqlite.exec("DELETE FROM logs WHERE matched = 0;")
			}
			sqlite.exec(`
				DELETE FROM logs
				WHERE event = 'routing'
				  AND article_id IS NOT NULL
				  AND EXISTS (
					SELECT 1 FROM logs l2
					WHERE l2.article_id = logs.article_id
					  AND l2.owner_id = logs.owner_id
					  AND l2.topic_id = logs.topic_id
					  AND l2.event IN ('analysis', 'analyzed')
				  );
			`)
			sqlite.exec("UPDATE logs SET event = 'analyzed' WHERE event IN ('routing', 'routed', 'analysis');")
			sqlite.exec("UPDATE logs SET event = 'synthesized' WHERE event = 'synthesis';")
			sqlite.exec(`
				DELETE FROM logs
				WHERE event IN ('analyzed', 'duplicate')
				  AND article_id IS NOT NULL
				  AND id NOT IN (
					SELECT MAX(id) FROM logs
					WHERE event IN ('analyzed', 'duplicate') AND article_id IS NOT NULL
					GROUP BY article_id, owner_id, topic_id
				  );
			`)
			sqlite.exec(`
				CREATE TABLE logs_new (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					event TEXT NOT NULL,
					topic_id TEXT NOT NULL,
					owner_id TEXT NOT NULL DEFAULT '',
					article_id TEXT,
					old_score REAL,
					new_score REAL,
					score_delta REAL,
					confidence REAL,
					reason TEXT,
					entities TEXT,
					metadata_json TEXT,
					created_at INTEGER NOT NULL
				);
				INSERT INTO logs_new (id, event, topic_id, owner_id, article_id, old_score, new_score, score_delta, confidence, reason, entities, metadata_json, created_at)
				SELECT id, event, topic_id, owner_id, article_id, old_score, new_score, score_delta, confidence, reason, entities, metadata_json, created_at
				FROM logs;
				DROP TABLE logs;
				ALTER TABLE logs_new RENAME TO logs;
				CREATE INDEX IF NOT EXISTS idx_logs_topic_event ON logs(owner_id, topic_id, event, created_at DESC);
				CREATE INDEX IF NOT EXISTS idx_logs_article ON logs(article_id);
				CREATE INDEX IF NOT EXISTS idx_logs_created_at ON logs(created_at DESC);
				CREATE UNIQUE INDEX IF NOT EXISTS idx_logs_unique_analyzed ON logs(article_id, owner_id, topic_id) WHERE event IN ('analyzed', 'duplicate') AND article_id IS NOT NULL;
			`)
			sqlite.exec("COMMIT;")
		} catch (err) {
			sqlite.exec("ROLLBACK;")
			throw err
		}
	}
	if (tables.includes("watchlists")) {
		const rows = sqlite.prepare("SELECT id, topics, triggers FROM watchlists").all()
		const updateWl = sqlite.prepare("UPDATE watchlists SET topics = ?, triggers = ? WHERE id = ?")
		for (const row of rows) {
			let changed = false
			let triggersObj = {}
			try { triggersObj = JSON.parse(row.triggers || "{}") } catch { triggersObj = {} }
			if (triggersObj && Array.isArray(triggersObj.events)) {
				const nextEvents = mapLegacyEvents(triggersObj.events)
				if (JSON.stringify(nextEvents) !== JSON.stringify(triggersObj.events)) {
					triggersObj.events = nextEvents
					changed = true
				}
			}
			let topicsArr = []
			try { topicsArr = JSON.parse(row.topics || "[]") } catch { topicsArr = [] }
			if (Array.isArray(topicsArr)) {
				for (const item of topicsArr) {
					if (item && typeof item === "object") {
						if (item.triggers && Array.isArray(item.triggers.events)) {
							const nextItemEvents = mapLegacyEvents(item.triggers.events)
							if (JSON.stringify(nextItemEvents) !== JSON.stringify(item.triggers.events)) {
								item.triggers.events = nextItemEvents
								changed = true
							}
						}
						if (Array.isArray(item.events)) {
							const nextEvents = mapLegacyEvents(item.events)
							if (JSON.stringify(nextEvents) !== JSON.stringify(item.events)) {
								item.events = nextEvents
								changed = true
							}
						}
					}
				}
			}
			if (changed) {
				updateWl.run(JSON.stringify(topicsArr), JSON.stringify(triggersObj), row.id)
			}
		}
	}
}
