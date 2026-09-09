export async function up ({ sqlite }) {
	const topicCols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (!topicCols.includes("sources_json")) {
		sqlite.exec("ALTER TABLE topics ADD COLUMN sources_json TEXT;")
	}
}
