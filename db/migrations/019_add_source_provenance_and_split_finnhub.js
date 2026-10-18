export async function up ({ sqlite, db }) {
	const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(function(t) { return t.name })
	if (!tables.includes("articles")) return

	const articleCols = sqlite.prepare("PRAGMA table_info(articles)").all().map(function(c) { return c.name })
	if (!articleCols.includes("source_instance")) {
		sqlite.exec("ALTER TABLE articles ADD COLUMN source_instance TEXT;")
	}
	if (!articleCols.includes("source_template")) {
		sqlite.exec("ALTER TABLE articles ADD COLUMN source_template TEXT;")
	}

	if (tables.includes("sources")) {
		const now = Date.now()
		const updateOrInsert = sqlite.prepare(`
			INSERT INTO sources (id, owner_id, name, description, mode, url, parameters, is_public, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(owner_id, id) DO UPDATE SET
				name = excluded.name,
				description = excluded.description,
				mode = excluded.mode,
				url = excluded.url,
				updated_at = excluded.updated_at
		`)

		updateOrInsert.run(
			"finnhub_general",
			"",
			"Finnhub General News",
			"Finnhub global market news firehose stream",
			"push",
			"https://finnhub.io/api/v1/news?category=general",
			null,
			1,
			now,
			now
		)

		updateOrInsert.run(
			"finnhub_company",
			"",
			"Finnhub Company News",
			"Finnhub ticker-specific company news stream",
			"push",
			"https://finnhub.io/api/v1/company-news?symbol={tickers}",
			null,
			1,
			now,
			now
		)

		updateOrInsert.run(
			"stocktwits",
			"",
			"StockTwits Social Stream",
			"StockTwits social message stream",
			"push",
			"https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json",
			null,
			1,
			now,
			now
		)

		updateOrInsert.run(
			"sec",
			"",
			"SEC EDGAR Atom Feed",
			"SEC EDGAR Atom Feed for 8-K filings",
			"pull",
			"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom",
			null,
			1,
			now,
			now
		)

		sqlite.prepare("DELETE FROM sources WHERE id = 'finnhub' AND owner_id = ''").run()
	}

	if (tables.includes("topics")) {
		const rows = sqlite.prepare("SELECT id, owner_id, sources FROM topics WHERE sources IS NOT NULL").all()
		const updateTopic = sqlite.prepare("UPDATE topics SET sources = ? WHERE id = ? AND owner_id = ?")
		for (const row of rows) {
			try {
				const sources = JSON.parse(row.sources)
				if (Array.isArray(sources) && sources.includes("finnhub")) {
					const nextSources = []
					for (const s of sources) {
						if (s === "finnhub") {
							if (!nextSources.includes("finnhub_general")) nextSources.push("finnhub_general")
							if (!nextSources.includes("finnhub_company")) nextSources.push("finnhub_company")
						} else {
							if (!nextSources.includes(s)) nextSources.push(s)
						}
					}
					updateTopic.run(JSON.stringify(nextSources), row.id, row.owner_id)
				}
			} catch (e) {}
		}
	}

	sqlite.exec(`
		UPDATE articles
		SET source_instance = 'https://finnhub.io/api/v1/news?category=general',
			source_template = 'https://finnhub.io/api/v1/news?category=general'
		WHERE source_instance IS NULL AND id LIKE 'finnhub_%' AND id NOT LIKE 'finnhub_company_%';

		UPDATE articles
		SET source_template = 'https://finnhub.io/api/v1/company-news?symbol={tickers}',
			source_instance = COALESCE(source_instance, 'https://finnhub.io/api/v1/company-news?symbol={tickers}')
		WHERE source_template IS NULL AND id LIKE 'finnhub_company_%';

		UPDATE articles
		SET source_template = 'https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json',
			source_instance = COALESCE(source_instance, 'https://api.stocktwits.com/api/2/streams/symbol/{tickers}.json')
		WHERE source_template IS NULL AND (id LIKE 'stocktwits_%' OR LOWER(source) = 'stocktwits');

		UPDATE articles
		SET source_template = 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={tickers}&type=8-K&output=atom',
			source_instance = COALESCE(source_instance, url)
		WHERE source_template IS NULL AND LOWER(source) LIKE 'sec%';
	`)
}
