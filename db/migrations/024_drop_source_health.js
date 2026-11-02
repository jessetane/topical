export async function up ({ sqlite }) {
	sqlite.exec("DROP TABLE IF EXISTS source_health;")
	const artCols = sqlite.prepare("PRAGMA table_info(articles)").all().map(function(c) { return c.name })
	if (artCols.length > 0 && !artCols.includes("author")) {
		sqlite.exec("ALTER TABLE articles ADD COLUMN author TEXT;")
	}
}
