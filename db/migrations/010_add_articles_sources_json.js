export async function up ({ sqlite }) {
	const articleCols = sqlite.prepare("PRAGMA table_info(articles)").all().map(function(c) { return c.name })
	if (!articleCols.includes("sources_json")) {
		sqlite.exec("ALTER TABLE articles ADD COLUMN sources_json TEXT;")
	}
}
