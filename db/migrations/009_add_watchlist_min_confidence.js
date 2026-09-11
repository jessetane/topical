export async function up ({ sqlite }) {
	const cols = sqlite.prepare("PRAGMA table_info(watchlists)").all().map(function(c) { return c.name })
	if (!cols.includes("min_confidence")) {
		sqlite.exec("ALTER TABLE watchlists ADD COLUMN min_confidence REAL;")
	}
}
