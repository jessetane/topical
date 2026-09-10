import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_TYPES_DIR = join(__dirname, "config.d", "types")

export const TopicType = Object.freeze({
	EQUITY: "EQUITY",
	INDEX: "INDEX",
	MACRO: "MACRO",
	COMPOSITE: "COMPOSITE",
	CUSTOM: "CUSTOM"
})

export const Significance = Object.freeze({
	CRITICAL: "CRITICAL",
	MAJOR: "MAJOR",
	MODERATE: "MODERATE",
	LOW: "LOW",
	ROLLUP: "ROLLUP"
})

export function loadTopicTypes(typesDir = DEFAULT_TYPES_DIR) {
	const prompts = {}
	const typeConfigs = {}
	const typeSources = {}
	let baseConfig = {
		eval_mode: "sentiment",
		normalize_weights: true,
		max_backfill_articles: 15,
		llm_drift_threshold: 0.10,
		synthesis_ttl_ms: 86400000
	}
	if (!existsSync(typesDir)) {
		return { prompts: prompts, config: baseConfig, typeConfigs: typeConfigs, typeSources: typeSources }
	}
	const files = readdirSync(typesDir)
	for (const file of files) {
		if (!file.endsWith(".json")) continue
		const filePath = join(typesDir, file)
		try {
			const content = JSON.parse(readFileSync(filePath, "utf-8"))
			if (content.type && content.prompts) {
				prompts[content.type] = {
					routing_rules: content.prompts.routing_rules || "",
					evaluation_rules: content.prompts.evaluation_rules || ""
				}
			}
			if (content.type) {
				const cfg = content.config || {}
				if (content.eval_mode && cfg.eval_mode === undefined) {
					cfg.eval_mode = content.eval_mode
				}
				if (Object.keys(cfg).length > 0) {
					typeConfigs[content.type] = cfg
					const { eval_mode, ...generalCfg } = cfg
					baseConfig = { ...baseConfig, ...generalCfg }
				}
			}
			if (content.type && Array.isArray(content.sources)) {
				typeSources[content.type] = content.sources
			}
		} catch (err) {
			console.error(`[loadTopicTypes] Failed to parse type file ${filePath}:`, err)
		}
	}
	return { prompts: prompts, config: baseConfig, typeConfigs: typeConfigs, typeSources: typeSources }
}

const loadedTypes = loadTopicTypes()

export const DefaultTopicConfig = Object.freeze(loadedTypes.config)
export const DefaultTypeConfigs = Object.freeze(loadedTypes.typeConfigs || {})
export const DefaultTypeSources = Object.freeze(loadedTypes.typeSources || {})
export const DefaultPrompts = Object.freeze(loadedTypes.prompts)

export function getDefaultPromptsForType(type, evalMode = "sentiment") {
	if (!type || typeof type !== "string") return null
	const normalizedType = type.toUpperCase().trim()
	const typePrompts = (DefaultPrompts && DefaultPrompts[normalizedType]) || {}
	const normalizedEvalMode = (evalMode || "sentiment").toLowerCase().trim()
	const evalRules = typePrompts.evaluation_rules || ""
	if (normalizedEvalMode === "signal") {
		return {
			type: normalizedType,
			eval_mode: "signal",
			prompts: {
				routing_rules: typePrompts.routing_rules || "",
				evaluation_rules: evalRules,
				extract: {}
			}
		}
	}
	return {
		type: normalizedType,
		eval_mode: "sentiment",
		prompts: {
			routing_rules: typePrompts.routing_rules || "",
			evaluation_rules: evalRules
		}
	}
}

export function getTypeDefinition(type, evalMode = "sentiment") {
	if (!type || typeof type !== "string") return null
	const normalizedType = type.toUpperCase().trim()
	if (!TopicType[normalizedType]) return null
	const promptInfo = getDefaultPromptsForType(normalizedType, evalMode)
	const cfg = (DefaultTypeConfigs && DefaultTypeConfigs[normalizedType]) || {}
	const sources = (DefaultTypeSources && DefaultTypeSources[normalizedType]) || []
	return {
		type: normalizedType,
		eval_mode: promptInfo.eval_mode,
		prompts: promptInfo.prompts,
		config: cfg,
		sources: sources
	}
}

export function listTypeDefinitions(evalMode = "sentiment") {
	return Object.values(TopicType).map(function(t) {
		return getTypeDefinition(t, evalMode)
	})
}
