export async function up ({ sqlite }) {
	const topicCols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (!topicCols.includes("eval_mode")) {
		sqlite.exec("ALTER TABLE topics ADD COLUMN eval_mode TEXT;")
	}
}
