export function up ({ sqlite }) {
	sqlite.exec("DROP TABLE IF EXISTS sources;")
}
