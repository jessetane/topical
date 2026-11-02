export async function up ({ sqlite }) {
	sqlite.exec("DROP TABLE IF EXISTS source_health;")
}
