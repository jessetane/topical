export async function up ({ sqlite, db }) {
	sqlite.exec("PRAGMA foreign_keys = OFF;")
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (tables.includes("topics")) {
		const topicCols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
		if (topicCols.includes("processing")) {
			const rows = sqlite.prepare("SELECT * FROM topics").all()
			sqlite.exec(`
				CREATE TABLE topics_v3 (
					id TEXT NOT NULL,
					owner_id TEXT NOT NULL DEFAULT '',
					name TEXT,
					description TEXT,
					is_template INTEGER NOT NULL DEFAULT 0,
					extends TEXT,
					is_public INTEGER NOT NULL DEFAULT 0,
					sources TEXT,
					keywords TEXT,
					tickers TEXT,
					dependencies TEXT,
					routing TEXT,
					analysis TEXT,
					synthesis TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					PRIMARY KEY (owner_id, id)
				);
			`)
			const insertTopic = sqlite.prepare(`
				INSERT INTO topics_v3 (id, owner_id, name, description, is_template, extends, is_public, sources, keywords, tickers, dependencies, routing, analysis, synthesis, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
			for (const r of rows) {
				let routingObj = null
				if (r.routing) {
					try { routingObj = typeof r.routing === "string" ? JSON.parse(r.routing) : r.routing } catch (e) {}
				}
				if (routingObj) {
					if (routingObj.rules && !routingObj.match) {
						routingObj.match = routingObj.rules
						delete routingObj.rules
					}
				}

				let analysisObj = null
				if (r.analysis) {
					try { analysisObj = typeof r.analysis === "string" ? JSON.parse(r.analysis) : r.analysis } catch (e) {}
				}
				let procObj = null
				if (r.processing) {
					try { procObj = typeof r.processing === "string" ? JSON.parse(r.processing) : r.processing } catch (e) {}
				}
				if (procObj) {
					if (!analysisObj) analysisObj = {}
					if (procObj.extract && !analysisObj.extract) analysisObj.extract = procObj.extract
					if (procObj.schema && !analysisObj.extract) analysisObj.extract = procObj.schema
					if (procObj.max_words && !analysisObj.max_words) analysisObj.max_words = procObj.max_words
					if (procObj.scoring !== undefined && analysisObj.scoring === undefined) analysisObj.scoring = procObj.scoring
					if (procObj.score_formula && !analysisObj.score_formula) analysisObj.score_formula = procObj.score_formula
					if (procObj.rules && !analysisObj.score_delta && !analysisObj.match) {
						if (procObj.scoring === false) {
							analysisObj.match = procObj.rules
						} else {
							analysisObj.score_delta = procObj.rules
						}
					}
				}
				if (analysisObj) {
					if (analysisObj.rules) {
						if (!analysisObj.score_delta && analysisObj.scoring !== false) {
							analysisObj.score_delta = analysisObj.rules
						} else if (!analysisObj.match) {
							analysisObj.match = analysisObj.rules
						}
						delete analysisObj.rules
					}
				}

				let synthesisObj = null
				if (r.synthesis) {
					try { synthesisObj = typeof r.synthesis === "string" ? JSON.parse(r.synthesis) : r.synthesis } catch (e) {}
				}
				if (synthesisObj) {
					if (synthesisObj.rules && !synthesisObj.prompt) {
						synthesisObj.prompt = synthesisObj.rules
						delete synthesisObj.rules
					}
				}

				const routingStr = routingObj ? JSON.stringify(routingObj) : null
				const analysisStr = analysisObj ? JSON.stringify(analysisObj) : null
				const synthesisStr = synthesisObj ? JSON.stringify(synthesisObj) : null
				insertTopic.run(
					r.id,
					r.owner_id || "",
					r.name,
					r.description,
					r.is_template !== undefined ? r.is_template : 0,
					r.extends || null,
					r.is_public !== undefined ? r.is_public : 0,
					r.sources || null,
					r.keywords || "[]",
					r.tickers || "[]",
					r.dependencies || "{}",
					routingStr,
					analysisStr,
					synthesisStr,
					r.created_at || Date.now(),
					r.updated_at || Date.now()
				)
			}
			sqlite.exec(`
				DROP TABLE topics;
				ALTER TABLE topics_v3 RENAME TO topics;
				CREATE INDEX IF NOT EXISTS idx_topics_owner ON topics(owner_id, is_public);
				CREATE INDEX IF NOT EXISTS idx_topics_template ON topics(is_template);
			`)
		}
	}
	sqlite.exec("PRAGMA foreign_keys = ON;")
}
