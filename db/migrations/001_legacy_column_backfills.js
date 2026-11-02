export async function up ({ sqlite }) {
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS shift_events (
			id TEXT PRIMARY KEY,
			topic_id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			old_score REAL,
			new_score REAL,
			score_delta REAL,
			significance TEXT,
			summary TEXT,
			trigger_article_ids TEXT,
			created_at INTEGER NOT NULL
		);
	`)
	const userCols = sqlite.prepare("PRAGMA table_info(users)").all().map(function(c) { return c.name })
	if (!userCols.includes("capabilities")) {
		sqlite.exec("ALTER TABLE users ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]';")
	}

	const cikCols = sqlite.prepare("PRAGMA table_info(sec_cik_map)").all().map(function(c) { return c.name })
	if (cikCols.length > 0 && !cikCols.includes("title")) {
		sqlite.exec("ALTER TABLE sec_cik_map ADD COLUMN title TEXT;")
	}

	const topicCols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (!topicCols.includes("description")) {
		sqlite.exec("ALTER TABLE topics ADD COLUMN description TEXT;")
	}

	const thesisCols = sqlite.prepare("PRAGMA table_info(theses)").all().map(function(c) { return c.name })
	if (thesisCols.length > 0 && !thesisCols.includes("score_at_last_shift")) {
		sqlite.exec("ALTER TABLE theses ADD COLUMN score_at_last_shift REAL;")
		sqlite.exec(`
			UPDATE theses
			SET score_at_last_shift = coalesce(
				(SELECT new_score FROM shift_events WHERE shift_events.owner_id = theses.owner_id AND shift_events.topic_id = theses.topic_id ORDER BY created_at DESC LIMIT 1),
				theses.score
			)
			WHERE score_at_last_shift IS NULL;
		`)
	}

	const articleCols = sqlite.prepare("PRAGMA table_info(articles)").all().map(function(c) { return c.name })
	if (!articleCols.includes("url")) {
		sqlite.exec("ALTER TABLE articles ADD COLUMN url TEXT;")
	}
}
