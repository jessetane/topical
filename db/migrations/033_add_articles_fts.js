import { initFts } from "../articles.js"

export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("articles")) return
	sqlite.exec("CREATE INDEX IF NOT EXISTS idx_articles_source_lower_pub ON articles(LOWER(source), published_at DESC, id DESC);")
	initFts(sqlite)
}
