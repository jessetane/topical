import { existsSync, readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
export const CONFIG_DIR = join(__dirname, "config.d")

export function loadEngineConfig(configDir = CONFIG_DIR) {
	const filePath = join(configDir, "engine.json")
	if (!existsSync(filePath)) {
		return {
			default_model: "gemini-3.1-flash-lite",
			batch_sizes: { router: 15, scorer: 10 },
			poll_interval_ms: 60000,
			max_backfill_articles: 15,
			llm_drift_threshold: 0.10,
			synthesis_ttl_ms: 86400000,
			significance_thresholds: { critical: 0.25, major: 0.15, moderate: 0.08, low: 0.03 },
			scoring_concurrency: 1
		}
	}
	try {
		return JSON.parse(readFileSync(filePath, "utf-8"))
	} catch (err) {
		console.error(`[loadEngineConfig] Failed to load ${filePath}:`, err)
		return {}
	}
}

export function loadPromptTemplate(name, configDir = CONFIG_DIR) {
	const filePath = join(configDir, "prompts", `${name}.md`)
	if (!existsSync(filePath)) return ""
	try {
		return readFileSync(filePath, "utf-8").trim()
	} catch (err) {
		console.error(`[loadPromptTemplate] Failed to load ${filePath}:`, err)
		return ""
	}
}

export function loadSourceConfig(name, configDir = CONFIG_DIR) {
	const filePath = join(configDir, "sources", `${name}.json`)
	if (!existsSync(filePath)) return {}
	try {
		return JSON.parse(readFileSync(filePath, "utf-8"))
	} catch (err) {
		console.error(`[loadSourceConfig] Failed to load ${filePath}:`, err)
		return {}
	}
}

export function getSourceConfig(sourceName, configDir = CONFIG_DIR) {
	if (!sourceName) return {}
	const normalized = String(sourceName).toLowerCase().trim()
	if (normalized === "sec_edgar" || normalized.startsWith("sec")) {
		return loadSourceConfig("sec", configDir)
	}
	if (normalized.includes("rss")) {
		return loadSourceConfig("rss", configDir)
	}
	if (normalized === "reddit" || normalized === "stocktwits" || normalized === "social") {
		const socialCfg = loadSourceConfig("social", configDir)
		if (socialCfg && socialCfg[normalized]) {
			return { ...socialCfg, ...socialCfg[normalized] }
		}
		return socialCfg
	}
	return loadSourceConfig(normalized, configDir)
}

export function getScorerMaxWords(article, engineConfig = loadEngineConfig(), configDir = CONFIG_DIR) {
	if (article && typeof article.max_words === "number" && article.max_words > 0) {
		return article.max_words
	}
	if (article && typeof article.max_scorer_words === "number" && article.max_scorer_words > 0) {
		return article.max_scorer_words
	}
	if (article && article.source) {
		const srcConfig = getSourceConfig(article.source, configDir)
		if (srcConfig && typeof srcConfig.max_scorer_words === "number" && srcConfig.max_scorer_words > 0) {
			return srcConfig.max_scorer_words
		}
	}
	const engineDefault = engineConfig ? (engineConfig.default_scorer_max_words ?? engineConfig.scorer?.default_max_words ?? engineConfig.scorer?.max_words) : null
	return Number(engineDefault !== undefined && engineDefault !== null ? engineDefault : 600)
}
