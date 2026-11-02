export async function up ({ sqlite, db }) {
	sqlite.exec("PRAGMA foreign_keys = OFF;")

	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS sources (
			id TEXT NOT NULL,
			owner_id TEXT NOT NULL DEFAULT '',
			name TEXT NOT NULL,
			description TEXT DEFAULT '',
			mode TEXT NOT NULL DEFAULT 'pull',
			url TEXT,
			parameters TEXT,
			is_public INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (owner_id, id)
		);
		CREATE INDEX IF NOT EXISTS idx_sources_owner ON sources(owner_id, is_public);
	`)

	const now = Date.now()
	const defaultSources = [
		{
			id: "sec",
			owner_id: "",
			name: "SEC EDGAR Atom Feed",
			description: "SEC EDGAR Atom Feed for 8-K filings",
			mode: "pull",
			url: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom",
			parameters: null,
			is_public: 1
		},
		{
			id: "finnhub",
			owner_id: "",
			name: "Finnhub News Stream",
			description: "Finnhub financial news stream",
			mode: "push",
			url: null,
			parameters: null,
			is_public: 1
		},
		{
			id: "stocktwits",
			owner_id: "",
			name: "StockTwits Social Stream",
			description: "StockTwits social message stream",
			mode: "push",
			url: null,
			parameters: null,
			is_public: 1
		}
	]
	const insertSrcStmt = sqlite.prepare(`
		INSERT OR IGNORE INTO sources (id, owner_id, name, description, mode, url, parameters, is_public, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`)
	for (const s of defaultSources) {
		insertSrcStmt.run(s.id, s.owner_id, s.name, s.description, s.mode, s.url, s.parameters, s.is_public, now, now)
	}

	const userCols = sqlite.prepare("PRAGMA table_info(users)").all().map(function(c) { return c.name })
	if (!userCols.includes("username")) {
		const existingUsers = sqlite.prepare("SELECT * FROM users").all()
		sqlite.exec(`
			CREATE TABLE users_new (
				id TEXT PRIMARY KEY,
				username TEXT UNIQUE NOT NULL,
				email TEXT UNIQUE NOT NULL,
				capabilities TEXT NOT NULL DEFAULT '[]',
				created TEXT NOT NULL
			);
		`)
		const seenUsernames = new Set()
		const insertUserStmt = sqlite.prepare(`
			INSERT INTO users_new (id, username, email, capabilities, created)
			VALUES (?, ?, ?, ?, ?)
		`)
		for (const u of existingUsers) {
			let base = (u.email ? u.email.split("@")[0] : "user").toLowerCase().replace(/[^a-z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "user"
			let candidate = base
			let counter = 1
			while (seenUsernames.has(candidate)) {
				counter++
				candidate = `${base}_${counter}`
			}
			seenUsernames.add(candidate)
			insertUserStmt.run(u.id, candidate, u.email, u.capabilities || "[]", u.created || new Date().toISOString())
		}
		sqlite.exec(`
			DROP TABLE users;
			ALTER TABLE users_new RENAME TO users;
			CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);
		`)
	}

	const evalCols = sqlite.prepare("PRAGMA table_info(evaluation_logs)").all().map(function(c) { return c.name })
	if (evalCols.length > 0 && (evalCols.includes("metadata_json") || !evalCols.includes("entities"))) {
		const existingEvals = sqlite.prepare("SELECT * FROM evaluation_logs").all()
		let existingShifts = []
		const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(r) { return r.name })
		if (tables.includes("shift_events")) {
			existingShifts = sqlite.prepare("SELECT * FROM shift_events").all()
		}

		sqlite.exec(`
			CREATE TABLE evaluation_logs_new (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				article_id TEXT,
				topic_id TEXT NOT NULL,
				owner_id TEXT NOT NULL DEFAULT '',
				old_score REAL,
				new_score REAL,
				score_delta REAL,
				significance TEXT,
				reason TEXT,
				entities TEXT,
				created_at INTEGER NOT NULL
			);
		`)

		const insertEvalStmt = sqlite.prepare(`
			INSERT OR IGNORE INTO evaluation_logs_new (id, article_id, topic_id, owner_id, old_score, new_score, score_delta, significance, reason, entities, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)

		for (const e of existingEvals) {
			let entities = null
			if (e.metadata_json) {
				try {
					const parsed = JSON.parse(e.metadata_json)
					if (parsed && parsed.entities) {
						entities = JSON.stringify(parsed.entities)
					}
				} catch (err) {}
			}
			insertEvalStmt.run(e.id, e.article_id, e.topic_id, e.owner_id || "", e.old_score, e.new_score, e.score_delta, e.significance || "LOW", e.reason || "", entities, e.created_at)
		}

		const insertShiftEvalStmt = sqlite.prepare(`
			INSERT INTO evaluation_logs_new (article_id, topic_id, owner_id, old_score, new_score, score_delta, significance, reason, entities, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)

		for (const s of existingShifts) {
			insertShiftEvalStmt.run(null, s.topic_id, s.owner_id || "", s.old_score, s.new_score, s.score_delta, s.significance || "LOW", s.summary || "", null, s.created_at)
		}

		sqlite.exec(`
			DROP TABLE evaluation_logs;
			ALTER TABLE evaluation_logs_new RENAME TO evaluation_logs;
			CREATE INDEX IF NOT EXISTS idx_eval_logs_topic ON evaluation_logs(owner_id, topic_id, created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_eval_logs_article ON evaluation_logs(article_id);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_logs_unique ON evaluation_logs(article_id, owner_id, topic_id) WHERE article_id IS NOT NULL;
			CREATE INDEX IF NOT EXISTS idx_eval_logs_shifts ON evaluation_logs(owner_id, topic_id, created_at DESC) WHERE score_delta != 0;
			DROP TABLE IF EXISTS shift_events;
		`)
	}

	const artCols = sqlite.prepare("PRAGMA table_info(articles)").all().map(function(c) { return c.name })
	if (artCols.includes("sources_json") || artCols.includes("raw_json")) {
		const authorColExpr = artCols.includes("author") ? "author" : "NULL"
		const sourcesColExpr = artCols.includes("sources_json") ? "COALESCE(sources_json, '[]')" : (artCols.includes("sources") ? "COALESCE(sources, '[]')" : "'[]'")
		const rawColExpr = artCols.includes("raw_json") ? "COALESCE(raw_json, '{}')" : (artCols.includes("raw") ? "COALESCE(raw, '{}')" : "'{}'")
		sqlite.exec(`
			CREATE TABLE articles_new (
				id TEXT PRIMARY KEY,
				url TEXT,
				url_hash TEXT UNIQUE,
				fingerprint TEXT,
				title TEXT,
				content TEXT,
				source TEXT,
				author TEXT,
				sources TEXT,
				published_at INTEGER,
				ingested_at INTEGER,
				raw TEXT
			);
			INSERT INTO articles_new (id, url, url_hash, fingerprint, title, content, source, author, sources, published_at, ingested_at, raw)
			SELECT id, url, url_hash, fingerprint, title, content, source,
			       ${authorColExpr},
			       ${sourcesColExpr},
			       published_at, ingested_at,
			       ${rawColExpr}
			FROM articles;
			DROP TABLE articles;
			ALTER TABLE articles_new RENAME TO articles;
			CREATE INDEX IF NOT EXISTS idx_articles_published ON articles(published_at DESC);
			CREATE INDEX IF NOT EXISTS idx_articles_url_hash ON articles(url_hash);
			CREATE INDEX IF NOT EXISTS idx_articles_fingerprint ON articles(fingerprint);
		`)
	}

	const topicCols = sqlite.prepare("PRAGMA table_info(topics)").all().map(function(c) { return c.name })
	if (topicCols.includes("prompts_json") || (!topicCols.includes("routing") && !topicCols.includes("match"))) {
		const existingTopics = sqlite.prepare("SELECT * FROM topics").all()
		sqlite.exec(`
			CREATE TABLE topics_new (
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
				processing TEXT,
				analysis TEXT,
				synthesis TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (owner_id, id)
			);
		`)

		const insertTopicStmt = sqlite.prepare(`
			INSERT INTO topics_new (id, owner_id, name, description, is_template, extends, is_public, sources, keywords, tickers, dependencies, routing, processing, analysis, synthesis, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)

		for (const t of existingTopics) {
			let prompts = {}
			try { prompts = JSON.parse(t.prompts_json || "{}") } catch (e) {}
			let cfg = {}
			try { cfg = JSON.parse(t.config_json || "{}") } catch (e) {}
			let queries = {}
			try { queries = JSON.parse(t.queries_json || "{}") } catch (e) {}
			let deps = {}
			try { deps = JSON.parse(t.dependencies_json || "{}") } catch (e) {}
			let rawSources = []
			try { rawSources = JSON.parse(t.sources_json || "[]") } catch (e) {}

			const cleanSources = Array.isArray(rawSources) ? rawSources.map(function(s) {
				return typeof s === "string" && s.startsWith("rss:") ? s.slice(4) : s
			}) : null

			let routing = null
			if (prompts.routing_rules || cfg.relevance_threshold !== undefined) {
				routing = {
					rules: prompts.routing_rules || "",
					threshold: cfg.relevance_threshold !== undefined ? cfg.relevance_threshold : 0.40,
					max_words: 150
				}
			}

			let processing = null
			if (t.eval_mode === "signal" || prompts.extract) {
				processing = {
					rules: prompts.evaluation_rules || "",
					schema: prompts.extract || {},
					max_words: 600
				}
			}

			let analysis = null
			if (t.eval_mode !== "signal" && prompts.evaluation_rules && t.type !== "COMPOSITE") {
				analysis = {
					rules: prompts.evaluation_rules,
					max_words: 600
				}
			}

			let synthesis = null
			if (t.type === "COMPOSITE" && prompts.evaluation_rules) {
				synthesis = {
					rules: prompts.evaluation_rules,
					drift_threshold: cfg.llm_drift_threshold !== undefined ? cfg.llm_drift_threshold : 0.10,
					ttl_ms: cfg.synthesis_ttl_ms || 86400000
				}
			}

			let extendsVal = null
			if (t.type === "EQUITY") {
				extendsVal = "EQUITY"
			} else if (t.type === "MACRO") {
				extendsVal = "MACRO"
			}

			insertTopicStmt.run(
				t.id,
				t.owner_id || "",
				t.name || t.id,
				t.description || "",
				0,
				extendsVal,
				t.is_public !== undefined ? t.is_public : 1,
				cleanSources ? JSON.stringify(cleanSources) : null,
				JSON.stringify(queries.keywords || []),
				JSON.stringify(queries.tickers || []),
				JSON.stringify(deps),
				routing ? JSON.stringify(routing) : null,
				processing ? JSON.stringify(processing) : null,
				analysis ? JSON.stringify(analysis) : null,
				synthesis ? JSON.stringify(synthesis) : null,
				t.updated_at || Date.now(),
				t.updated_at || Date.now()
			)
		}

		sqlite.exec(`
			DROP TABLE topics;
			ALTER TABLE topics_new RENAME TO topics;
			CREATE INDEX IF NOT EXISTS idx_topics_owner ON topics(owner_id, is_public);
			CREATE INDEX IF NOT EXISTS idx_topics_template ON topics(is_template);
		`)
	}

	const wlCols = sqlite.prepare("PRAGMA table_info(watchlists)").all().map(function(c) { return c.name })
	if (wlCols.includes("emails") || wlCols.includes("webhook_url") || !wlCols.includes("destinations")) {
		const existingWls = sqlite.prepare("SELECT * FROM watchlists").all()
		sqlite.exec(`
			CREATE TABLE watchlists_new (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				name TEXT NOT NULL,
				is_active INTEGER NOT NULL DEFAULT 1,
				topics TEXT NOT NULL DEFAULT '[]',
				triggers TEXT NOT NULL DEFAULT '{}',
				destinations TEXT NOT NULL DEFAULT '{}',
				delivery TEXT NOT NULL DEFAULT '{}',
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
			);
		`)

		const insertWlStmt = sqlite.prepare(`
			INSERT INTO watchlists_new (id, user_id, name, is_active, topics, triggers, destinations, delivery, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)

		for (const w of existingWls) {
			let rawEmails = []
			try { rawEmails = JSON.parse(w.emails || "[]") } catch (e) {}
			const webhooks = w.webhook_url ? [{ url: w.webhook_url }] : []
			const destinations = { emails: rawEmails, webhooks: webhooks }

			let rawTopics = []
			try { rawTopics = JSON.parse(w.topics || "[]") } catch (e) {}

			const triggers = {
				min_delta: w.min_delta !== null && w.min_delta !== undefined ? Number(w.min_delta) : 0,
				min_confidence: w.min_confidence !== null && w.min_confidence !== undefined ? Number(w.min_confidence) : 0,
				events: ["processed", "analyzed"]
			}

			const delivery = {
				cadence: "realtime",
				debounce_ms: w.debounce_ms || 15000
			}

			insertWlStmt.run(
				w.id,
				w.user_id,
				w.name,
				w.is_active !== undefined ? w.is_active : 1,
				JSON.stringify(rawTopics),
				JSON.stringify(triggers),
				JSON.stringify(destinations),
				JSON.stringify(delivery),
				w.created_at || Date.now(),
				w.updated_at || Date.now()
			)
		}

		sqlite.exec(`
			DROP TABLE watchlists;
			ALTER TABLE watchlists_new RENAME TO watchlists;
			CREATE INDEX IF NOT EXISTS idx_watchlists_user ON watchlists(user_id, is_active);
		`)
	}

	sqlite.exec("PRAGMA foreign_keys = ON;")
}
