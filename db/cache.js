export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sec_cik_map (
			ticker TEXT PRIMARY KEY,
			cik TEXT,
			title TEXT,
			updated_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS idx_sec_cik_map_cik ON sec_cik_map (cik);
	`)
	try {
		const tableInfo = db.prepare("PRAGMA table_info(sec_cik_map)").all()
		const tickerCol = tableInfo.find(function(c) { return c.name === "ticker" })
		if (tickerCol && tickerCol.pk !== 1) {
			db.exec(`
				CREATE TABLE sec_cik_map_new (
					ticker TEXT PRIMARY KEY,
					cik TEXT,
					title TEXT,
					updated_at INTEGER
				);
				INSERT OR REPLACE INTO sec_cik_map_new (ticker, cik, title, updated_at)
				SELECT ticker, cik, title, updated_at FROM sec_cik_map WHERE ticker IS NOT NULL AND ticker != '';
				DROP TABLE sec_cik_map;
				ALTER TABLE sec_cik_map_new RENAME TO sec_cik_map;
				CREATE INDEX IF NOT EXISTS idx_sec_cik_map_cik ON sec_cik_map (cik);
			`)
		}
	} catch (err) {}
}

export function createCache (db) {
	init(db)
	return {
		getCikForTicker: function(ticker) { return getCikForTicker(db, ticker) },
		getCikRowByTicker: function(ticker) { return getCikRowByTicker(db, ticker) },
		getTickerForCik: function(cik) { return getTickerForCik(db, cik) },
		upsertCikMapping: function(cik, ticker, title) { return upsertCikMapping(db, cik, ticker, title) },
		upsertCikMappingsBatch: function(mappings) { return upsertCikMappingsBatch(db, mappings) }
	}
}

export function getCikForTicker (db, ticker) {
	const row = db.prepare("SELECT cik FROM sec_cik_map WHERE ticker = ?").get(ticker)
	return row ? row.cik : null
}

export function getCikRowByTicker (db, ticker) {
	return db.prepare("SELECT cik, ticker, title FROM sec_cik_map WHERE ticker = ?").get(ticker)
}

export function getTickerForCik (db, cik) {
	const row = db.prepare("SELECT ticker FROM sec_cik_map WHERE cik = ?").get(cik)
	return row ? row.ticker : null
}

export function upsertCikMapping (db, cik, ticker, title = "") {
	db.prepare(`
		INSERT INTO sec_cik_map (ticker, cik, title, updated_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(ticker) DO UPDATE SET cik = excluded.cik, title = excluded.title, updated_at = excluded.updated_at
	`).run(ticker, cik, title || "", Date.now())
}

export function upsertCikMappingsBatch (db, mappings) {
	if (!mappings || mappings.length === 0) return
	const now = Date.now()
	db.exec("BEGIN")
	try {
		const stmt = db.prepare(`
			INSERT INTO sec_cik_map (ticker, cik, title, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(ticker) DO UPDATE SET cik = excluded.cik, title = excluded.title, updated_at = excluded.updated_at
		`)
		for (const m of mappings) {
			if (m && m.cik && m.ticker) {
				stmt.run(m.ticker, m.cik, m.title || "", now)
			}
		}
		db.exec("COMMIT")
	} catch (err) {
		db.exec("ROLLBACK")
		throw err
	}
}
