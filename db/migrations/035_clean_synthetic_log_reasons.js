export function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'logs'").all()
	if (!tables.length) return
	sqlite.exec(`
		UPDATE logs
		SET reason = NULL
		WHERE event = 'analyzed'
		  AND reason IS NOT NULL
		  AND (
		      reason = 'Rollup'
		   OR reason LIKE 'Positive catalyst for %: %'
		   OR reason LIKE 'Moderate positive signal for %: %'
		   OR reason LIKE 'Negative catalyst for %: %'
		   OR reason LIKE 'Moderate negative signal for %: %'
		   OR reason LIKE 'Evaluated for %: %'
		  );
	`)
}
