import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
export const CONFIG_DIR = join(__dirname, "config.d")

export function loadEngineConfig (configDir = CONFIG_DIR) {
	const filePath = join(configDir, "engine.json")
	if (!existsSync(filePath)) {
		return {
			default_model: "gemini-3.1-flash-lite",
			batch_sizes: { scorer: 10 },
			poll_interval_ms: 60000,
			max_backfill_articles: 15,
			llm_drift_threshold: 0.10,
			synthesis_ttl_ms: 86400000,
			significance_thresholds: { critical: 0.25, major: 0.15, moderate: 0.08, low: 0.03 },
			scoring_concurrency: 1
		}
	}
	return JSON.parse(readFileSync(filePath, "utf-8"))
}

export function loadPromptTemplate (name, configDir = CONFIG_DIR) {
	const filePath = join(configDir, "prompts", `${name}.md`)
	if (!existsSync(filePath)) return ""
	return readFileSync(filePath, "utf-8").trim()
}

export function loadSourceConfig (name, configDir = CONFIG_DIR) {
	if (!name || typeof name !== "string" || /[\/\\]|\.\./.test(name)) return {}
	const filePath = join(configDir, "sources", `${name}.json`)
	if (!existsSync(filePath)) return {}
	return JSON.parse(readFileSync(filePath, "utf-8"))
}

export function listSourceConfigs (configDir = CONFIG_DIR) {
	const sourcesDir = join(configDir, "sources")
	if (!existsSync(sourcesDir)) return []
	const files = readdirSync(sourcesDir).filter(function (f) { return f.endsWith(".json") }).sort()
	const out = []
	for (const file of files) {
		const content = JSON.parse(readFileSync(join(sourcesDir, file), "utf-8"))
		if (content && content.id && content.name) out.push(content)
	}
	return out
}

export function resolveUserAgent (explicit = null, { envVar = "RSS_USER_AGENT", configValue = null } = {}) {
	if (explicit) return explicit
	if (process.env[envVar]) return process.env[envVar]
	if (process.env.USER_AGENT) return process.env.USER_AGENT
	if (configValue) return configValue
	const appName = process.env.APP_NAME || "Topical"
	const contactEmail = process.env.APP_CONTACT_EMAIL
	return contactEmail ? `${appName}/1.0 (${contactEmail})` : `${appName}/1.0`
}

export function getSourceConfig (sourceName, configDir = CONFIG_DIR) {
	if (!sourceName) return {}
	const normalized = String(sourceName).toLowerCase().trim()
	const rootId = normalized.split(/[:\s\(_]/)[0]
	const direct = loadSourceConfig(rootId, configDir)
	if (direct && Object.keys(direct).length > 0) return direct
	return loadSourceConfig(normalized, configDir)
}
