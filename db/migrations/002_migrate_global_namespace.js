export async function up ({ sqlite }) {
	sqlite.exec(`
		DELETE FROM topics 
		WHERE owner_id = 'global' 
		  AND EXISTS (SELECT 1 FROM topics t2 WHERE t2.owner_id = '' AND t2.id = topics.id);
		UPDATE topics SET owner_id = '' WHERE owner_id = 'global';

		DELETE FROM theses 
		WHERE owner_id = 'global' 
		  AND EXISTS (SELECT 1 FROM theses t2 WHERE t2.owner_id = '' AND t2.topic_id = theses.topic_id);
		UPDATE theses SET owner_id = '' WHERE owner_id = 'global';

		UPDATE shift_events SET owner_id = '' WHERE owner_id = 'global';
		UPDATE evaluation_logs SET owner_id = '' WHERE owner_id = 'global';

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
