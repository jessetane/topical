export async function up ({ sqlite }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(r) { return r.name })
	if (tables.includes("topics")) {
		sqlite.exec(`
			DELETE FROM topics 
			WHERE owner_id = 'global' 
			  AND EXISTS (SELECT 1 FROM topics t2 WHERE t2.owner_id = '' AND t2.id = topics.id);
			UPDATE topics SET owner_id = '' WHERE owner_id = 'global';
		`)
	}
	if (tables.includes("theses")) {
		sqlite.exec(`
			DELETE FROM theses 
			WHERE owner_id = 'global' 
			  AND EXISTS (SELECT 1 FROM theses t2 WHERE t2.owner_id = '' AND t2.topic_id = theses.topic_id);
			UPDATE theses SET owner_id = '' WHERE owner_id = 'global';
		`)
	}
	if (tables.includes("shift_events")) {
		sqlite.exec("UPDATE shift_events SET owner_id = '' WHERE owner_id = 'global';")
	}
	if (tables.includes("evaluation_logs")) {
		sqlite.exec("UPDATE evaluation_logs SET owner_id = '' WHERE owner_id = 'global';")
	}
	if (tables.includes("routing_logs")) {
		sqlite.exec(`
			DELETE FROM routing_logs 
			WHERE owner_id = 'global' 
			  AND EXISTS (
				SELECT 1 FROM routing_logs r2 
				WHERE r2.owner_id = '' 
				  AND r2.topic_id = routing_logs.topic_id 
				  AND r2.article_id = routing_logs.article_id
			  );
			UPDATE routing_logs SET owner_id = '' WHERE owner_id = 'global';
		`)
	}
}
