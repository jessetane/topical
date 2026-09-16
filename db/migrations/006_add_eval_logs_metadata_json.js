export async function up ({ sqlite }) {
	const evalCols = sqlite.prepare("PRAGMA table_info(evaluation_logs)").all().map(function(c) { return c.name })
	if (evalCols.length > 0 && !evalCols.includes("metadata_json")) {
		sqlite.exec("ALTER TABLE evaluation_logs ADD COLUMN metadata_json TEXT;")
	}
}
