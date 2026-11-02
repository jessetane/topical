export async function up ({ sqlite, db }) {
	sqlite.exec("PRAGMA foreign_keys = OFF;")
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS topic_state (
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			score REAL NOT NULL DEFAULT 0.0,
			confidence REAL NOT NULL DEFAULT 0.0,
			score_at_last_synthesis REAL,
			score_at_last_shift REAL,
			thesis_summary TEXT,
			top_drivers TEXT,
			factor_attribution TEXT,
			last_article_id TEXT,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, topic_id)
		);
	`)
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (tables.includes("theses")) {
		const cols = sqlite.prepare("PRAGMA table_info(topic_state)").all().map(function(c) { return c.name })
		const targetCol = cols.includes("thesis") ? "thesis" : "thesis_summary"
		sqlite.exec(`
			INSERT OR REPLACE INTO topic_state (
				topic_id, owner_id, score, confidence, score_at_last_synthesis, score_at_last_shift,
				${targetCol}, top_drivers, factor_attribution, last_article_id, updated_at
			)
			SELECT topic_id, owner_id, score, confidence, score_at_last_synthesis, score_at_last_shift,
			       thesis_summary, top_drivers, factor_attribution, last_article_id, updated_at
			FROM theses;
			DROP TABLE theses;
		`)
	}
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			event TEXT NOT NULL,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			article_id TEXT,
			matched INTEGER,
			old_score REAL,
			new_score REAL,
			score_delta REAL,
			confidence REAL,
			reason TEXT,
			entities TEXT,
			metadata_json TEXT,
			created_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_logs_topic_event ON logs(owner_id, topic_id, event, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_logs_article ON logs(article_id);
		CREATE INDEX IF NOT EXISTS idx_logs_created_at ON logs(created_at DESC);
	`)
	if (tables.includes("routing_logs")) {
		const logCols = sqlite.prepare("PRAGMA table_info(logs)").all().map(function(c) { return c.name })
		if (!logCols.includes("matched")) {
			sqlite.exec("ALTER TABLE logs ADD COLUMN matched INTEGER;")
		}
		sqlite.exec(`
			INSERT INTO logs (event, topic_id, owner_id, article_id, matched, metadata_json, created_at)
			SELECT 'routing', topic_id, owner_id, article_id, matched, meta_json, created_at
			FROM routing_logs;
			DROP TABLE routing_logs;
		`)
	}
	if (tables.includes("evaluation_logs")) {
		const rows = sqlite.prepare("SELECT * FROM evaluation_logs").all()
		const insertLog = sqlite.prepare(`
			INSERT INTO logs (event, topic_id, owner_id, article_id, old_score, new_score, score_delta, reason, entities, metadata_json, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
		for (const r of rows) {
			const event = r.significance === "ERROR" ? "error" : "analysis"
			insertLog.run(
				event,
				r.topic_id,
				r.owner_id || "",
				r.article_id || null,
				r.old_score !== undefined ? r.old_score : null,
				r.new_score !== undefined ? r.new_score : null,
				r.score_delta !== undefined ? r.score_delta : null,
				r.reason || null,
				r.entities || null,
				r.metadata_json || null,
				r.created_at || Date.now()
			)
		}
		sqlite.exec("DROP TABLE evaluation_logs;")
	}
	if (tables.includes("shift_events")) {
		sqlite.exec("DROP TABLE shift_events;")
	}
	sqlite.exec("PRAGMA foreign_keys = ON;")
}
