export function init (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sec_cik_map (
			cik TEXT PRIMARY KEY,
			ticker TEXT UNIQUE,
			title TEXT,
			updated_at INTEGER
		);
	`)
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
		INSERT INTO sec_cik_map (cik, ticker, title, updated_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(cik) DO UPDATE SET ticker = excluded.ticker, title = excluded.title, updated_at = excluded.updated_at
	`).run(cik, ticker, title || "", Date.now())
}

export function upsertCikMappingsBatch (db, mappings) {
	if (!mappings || mappings.length === 0) return
	const now = Date.now()
	db.exec("BEGIN")
	try {
		const stmt = db.prepare(`
			INSERT INTO sec_cik_map (cik, ticker, title, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(cik) DO UPDATE SET ticker = excluded.ticker, title = excluded.title, updated_at = excluded.updated_at
		`)
		for (const m of mappings) {
			if (m && m.cik && m.ticker) {
				stmt.run(m.cik, m.ticker, m.title || "", now)
			}
		}
		db.exec("COMMIT")
	} catch (err) {
		db.exec("ROLLBACK")
		throw err
	}
}
