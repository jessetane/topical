export async function up ({ sqlite, db }) {
	const cols = sqlite.prepare("PRAGMA table_info(topic_state)").all().map(function(c) { return c.name })
	if (cols.includes("thesis_summary") && !cols.includes("thesis")) {
		sqlite.exec("ALTER TABLE topic_state RENAME COLUMN thesis_summary TO thesis;")
	}
}

export async function down ({ sqlite, db }) {
	const cols = sqlite.prepare("PRAGMA table_info(topic_state)").all().map(function(c) { return c.name })
	if (cols.includes("thesis") && !cols.includes("thesis_summary")) {
		sqlite.exec("ALTER TABLE topic_state RENAME COLUMN thesis TO thesis_summary;")
	}
}
