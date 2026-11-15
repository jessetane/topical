import { initFts } from "../articles.js"

export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("articles")) return
	initFts(sqlite)
	sqlite.exec("INSERT INTO articles_fts(articles_fts) VALUES ('rebuild');")
}
