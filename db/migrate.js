import { readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as m001 from "./migrations/001_legacy_column_backfills.js"
import * as m002 from "./migrations/002_migrate_global_namespace.js"
import * as m003 from "./migrations/003_reconcile_numeric_owners.js"
import * as m004 from "./migrations/004_strip_leading_slash_topics.js"
import * as m005 from "./migrations/005_add_topic_sources_json.js"
import * as m006 from "./migrations/006_add_eval_logs_metadata_json.js"
import * as m007 from "./migrations/007_add_topic_eval_mode.js"
import * as m008 from "./migrations/008_clean_synthetic_topics_and_qualify_watchlists.js"
import * as m009 from "./migrations/009_add_watchlist_min_confidence.js"
import * as m010 from "./migrations/010_add_articles_sources_json.js"
import * as m011 from "./migrations/011_require_rss_prefix_on_topic_sources.js"
import * as m012 from "./migrations/012_add_source_health.js"
import * as m013 from "./migrations/013_clean_architecture_refactor.js"
import * as m014 from "./migrations/014_unify_logs_and_topic_state.js"
import * as m015 from "./migrations/015_migrate_topics_to_3_stage.js"
import * as m016 from "./migrations/016_clean_legacy_signal_scoring_rules.js"
import * as m017 from "./migrations/017_rename_thesis_summary_to_thesis.js"
import * as m018 from "./migrations/018_clean_non_scored_topic_evaluations.js"
import * as m019 from "./migrations/019_add_source_provenance_and_split_finnhub.js"
import * as m020 from "./migrations/020_scale_architecture_and_jev.js"
import * as m021 from "./migrations/021_upgrade_auth_and_sessions.js"
import * as m022 from "./migrations/022_themes_and_lowercase_templates.js"
import * as m023 from "./migrations/023_flatten_topics_and_unify_logs.js"
import * as m024 from "./migrations/024_drop_source_health.js"
import * as m025 from "./migrations/025_add_synthesized_at.js"
import * as m026 from "./migrations/026_platform_theme_taxonomy.js"
import * as m027 from "./migrations/027_add_watchlist_topic_state.js"
import * as m028 from "./migrations/028_remove_stocktwits.js"
import * as m029 from "./migrations/029_fix_log_causality_timestamps.js"
import * as m030 from "./migrations/030_primary_source_polling.js"
import * as m031 from "./migrations/031_invert_legacy_theme_polarity_logs.js"
import * as m032 from "./migrations/032_backfill_rollup_regime_metrics.js"
import * as m033 from "./migrations/033_add_articles_fts.js"
import * as m034 from "./migrations/034_strip_jev_rubric_legends.js"
import * as m035 from "./migrations/035_clean_synthetic_log_reasons.js"
import * as m036 from "./migrations/036_strip_watchlist_trigger_events.js"
import * as m037 from "./migrations/037_remove_finnhub.js"
import * as m038 from "./migrations/038_tier_platform_feed_intervals.js"
import * as m039 from "./migrations/039_sec_submissions_api.js"
import * as m040 from "./migrations/040_remove_primary_flag.js"
import * as m041 from "./migrations/041_repair_synthesized_leaf_decay.js"
import * as m042 from "./migrations/042_invert_energy_polarity.js"
import * as m043 from "./migrations/043_add_logs_article_topic_event_index.js"
import * as m044 from "./migrations/044_drop_sources_table.js"
import * as m045 from "./migrations/045_rebuild_logs_topic_event_index.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_MIGRATIONS_DIR = join(__dirname, "migrations")

const BUILTIN_MIGRATIONS = [
	["001_legacy_column_backfills.js", m001],
	["002_migrate_global_namespace.js", m002],
	["003_reconcile_numeric_owners.js", m003],
	["004_strip_leading_slash_topics.js", m004],
	["005_add_topic_sources_json.js", m005],
	["006_add_eval_logs_metadata_json.js", m006],
	["007_add_topic_eval_mode.js", m007],
	["008_clean_synthetic_topics_and_qualify_watchlists.js", m008],
	["009_add_watchlist_min_confidence.js", m009],
	["010_add_articles_sources_json.js", m010],
	["011_require_rss_prefix_on_topic_sources.js", m011],
	["012_add_source_health.js", m012],
	["013_clean_architecture_refactor.js", m013],
	["014_unify_logs_and_topic_state.js", m014],
	["015_migrate_topics_to_3_stage.js", m015],
	["016_clean_legacy_signal_scoring_rules.js", m016],
	["017_rename_thesis_summary_to_thesis.js", m017],
	["018_clean_non_scored_topic_evaluations.js", m018],
	["019_add_source_provenance_and_split_finnhub.js", m019],
	["020_scale_architecture_and_jev.js", m020],
	["021_upgrade_auth_and_sessions.js", m021],
	["022_themes_and_lowercase_templates.js", m022],
	["023_flatten_topics_and_unify_logs.js", m023],
	["024_drop_source_health.js", m024],
	["025_add_synthesized_at.js", m025],
	["026_platform_theme_taxonomy.js", m026],
	["027_add_watchlist_topic_state.js", m027],
	["028_remove_stocktwits.js", m028],
	["029_fix_log_causality_timestamps.js", m029],
	["030_primary_source_polling.js", m030],
	["031_invert_legacy_theme_polarity_logs.js", m031],
	["032_backfill_rollup_regime_metrics.js", m032],
	["033_add_articles_fts.js", m033],
	["034_strip_jev_rubric_legends.js", m034],
	["035_clean_synthetic_log_reasons.js", m035],
	["036_strip_watchlist_trigger_events.js", m036],
	["037_remove_finnhub.js", m037],
	["038_tier_platform_feed_intervals.js", m038],
	["039_sec_submissions_api.js", m039],
	["040_remove_primary_flag.js", m040],
	["041_repair_synthesized_leaf_decay.js", m041],
	["042_invert_energy_polarity.js", m042],
	["043_add_logs_article_topic_event_index.js", m043],
	["044_drop_sources_table.js", m044],
	["045_rebuild_logs_topic_event_index.js", m045]
]
const BUILTIN_MAP = new Map(BUILTIN_MIGRATIONS)

export function runMigrations (options = {}) {
	const sqlite = options.sqlite
	const db = options.db
	const migrationsDir = options.migrationsDir || DEFAULT_MIGRATIONS_DIR
	if (!sqlite) {
		throw new Error("sqlite instance is required for migrations")
	}
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS migrations (
			id TEXT PRIMARY KEY,
			applied_at TEXT NOT NULL
		);
	`)
	const appliedRows = sqlite.prepare("SELECT id FROM migrations").all()
	const appliedSet = new Set(appliedRows.map(function(r) { return r.id }))
	let migrationFiles
	if (migrationsDir === DEFAULT_MIGRATIONS_DIR) {
		migrationFiles = BUILTIN_MIGRATIONS.map(function(entry) { return entry[0] })
	} else {
		try {
			migrationFiles = readdirSync(migrationsDir).filter(function(f) { return f.endsWith(".js") }).sort()
		} catch (err) {
			if (err.code === "ENOENT") return
			throw err
		}
	}
	for (const file of migrationFiles) {
		if (appliedSet.has(file)) continue
		console.log(`[db:migrate] applying migration: ${file}`)
		const migration = BUILTIN_MAP.get(file)
		if (migration && typeof migration.up === "function") {
			migration.up({ sqlite, db })
		}
		const appliedAt = new Date().toISOString()
		sqlite.prepare("INSERT OR IGNORE INTO migrations (id, applied_at) VALUES (?, ?)").run(file, appliedAt)
		console.log(`[db:migrate] completed migration: ${file}`)
	}
}
