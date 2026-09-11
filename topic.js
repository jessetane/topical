import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { TopicType } from "./types.js"
const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_TOPICS_DIR = join(__dirname, "config.d", "topics")

export const DEFAULT_OWNER = process.env.DEFAULT_OWNER ?? ""

export function parseTopicId(topicRef) {
	if (!topicRef) {
		throw new Error(`Invalid topic reference: ${topicRef}`)
	}
	if (typeof topicRef === "object" && topicRef.id) {
		const owner_id = topicRef.owner_id !== undefined && topicRef.owner_id !== null ? String(topicRef.owner_id).trim() : DEFAULT_OWNER
		const id = String(topicRef.id).trim()
		return {
			owner_id: owner_id,
			id: id,
			full_id: owner_id ? `${owner_id}/${id}` : id
		}
	}
	if (typeof topicRef !== "string") {
		throw new Error(`Invalid topic reference: ${topicRef}`)
	}
	const trimmed = topicRef.trim()
	const slashIndex = trimmed.indexOf("/")
	if (slashIndex === -1) {
		return {
			owner_id: DEFAULT_OWNER,
			id: trimmed,
			full_id: DEFAULT_OWNER ? `${DEFAULT_OWNER}/${trimmed}` : trimmed
		}
	}
	const owner_id = trimmed.slice(0, slashIndex).trim()
	const id = trimmed.slice(slashIndex + 1).trim()
	if (!id) {
		throw new Error(`Invalid topic ID in reference: ${topicRef}`)
	}
	return {
		owner_id: owner_id,
		id: id,
		full_id: owner_id ? `${owner_id}/${id}` : id
	}
}

export function toQualifiedTopicId(topicRef) {
	if (!topicRef) return ""
	const parsed = parseTopicId(topicRef)
	return parsed.full_id
}

export function formatTopicDisplay(topicRef) {
	if (!topicRef) return ""
	const parsed = parseTopicId(topicRef)
	return (parsed.owner_id === DEFAULT_OWNER || !parsed.owner_id) ? parsed.id : `${parsed.owner_id}/${parsed.id}`
}

export function formatTopic(t) {
	if (!t) return null
	const parseField = function(val, fallback) {
		if (val && typeof val === "object") return val
		if (typeof val === "string") {
			try { return JSON.parse(val) } catch (e) { return fallback }
		}
		return fallback
	}
	const queries = Array.isArray(t.keywords) || Array.isArray(t.tickers)
		? { keywords: t.keywords || [], tickers: t.tickers || [] }
		: parseField(t.queries_json, {})
	return {
		id: t.id,
		owner_id: t.owner_id || "",
		name: t.name || t.id,
		description: t.description || "",
		type: t.type,
		eval_mode: t.eval_mode || "sentiment",
		is_public: Boolean(t.is_public),
		keywords: Array.isArray(t.keywords) ? t.keywords : (queries.keywords || []),
		tickers: Array.isArray(t.tickers) ? t.tickers : (queries.tickers || []),
		sources: t.sources !== undefined ? t.sources : (t.sources_json !== undefined ? parseField(t.sources_json, null) : null),
		prompts: t.prompts ? parseField(t.prompts, {}) : parseField(t.prompts_json, {}),
		dependencies: t.dependencies ? parseField(t.dependencies, {}) : parseField(t.dependencies_json, {}),
		config: t.config ? parseField(t.config, {}) : parseField(t.config_json, {}),
		score: t.score !== undefined ? t.score : 0.0,
		confidence: t.confidence !== undefined ? t.confidence : 0.0,
		updated_at: t.updated_at || Date.now()
	}
}

export function validateTopicSource(src) {
	if (typeof src !== "string" || !src.trim()) {
		throw new Error(`Invalid source entry: "${src}". Each source must be a non-empty string.`)
	}
	const s = src.trim().toLowerCase()
	if (s === "finnhub" || s.startsWith("finnhub:")) return true
	if (s === "sec" || s.startsWith("sec:")) return true
	if (s === "stocktwits" || s.startsWith("stocktwits:")) return true
	if (s.startsWith("reddit:")) return true
	if (s.startsWith("rss:")) {
		const feed = s.slice(4).trim()
		if (!feed.startsWith("http://") && !feed.startsWith("https://") && !feed.includes("{")) {
			throw new Error(`Invalid RSS source: "${src}". RSS sources must target an HTTP/HTTPS URL (e.g. "rss:https://example.com/feed").`)
		}
		return true
	}
	throw new Error(`Invalid source: "${src}". All sources must explicitly specify a recognized source type (e.g. "rss:https://...", "reddit:<subreddit>", "finnhub", "sec", "stocktwits").`)
}

export function validateTopicDefinition(topic) {
	if (!topic || typeof topic !== "object") {
		throw new Error("Topic definition must be an object")
	}
	if (!topic.id || typeof topic.id !== "string" || !topic.id.trim()) {
		throw new Error("Topic definition requires a valid string id")
	}
	if (!/^[A-Za-z0-9_.-]+$/.test(topic.id.trim())) {
		throw new Error(`Invalid topic ID: "${topic.id}". Topic IDs may only contain alphanumeric characters, underscores, hyphens, and periods.`)
	}
	if (typeof topic.type === "string") {
		const upper = topic.type.trim().toUpperCase()
		if (Object.values(TopicType).includes(upper)) {
			topic.type = upper
		}
	}
	const validTypes = Object.values(TopicType)
	if (!topic.type || !validTypes.includes(topic.type)) {
		throw new Error(`Invalid topic type: "${topic.type}". Expected one of: ${validTypes.join(", ")}`)
	}
	if (typeof topic.eval_mode === "string") {
		topic.eval_mode = topic.eval_mode.trim().toLowerCase()
	}
	if (topic.eval_mode && !["sentiment", "signal"].includes(topic.eval_mode)) {
		throw new Error(`Invalid eval_mode: "${topic.eval_mode}". Expected "sentiment" or "signal"`)
	}
	const cfg = topic.config || (typeof topic.config_json === "object" ? topic.config_json : (function() { try { return JSON.parse(topic.config_json) } catch (e) { return null } })())
	if (cfg && cfg.eval_mode !== undefined) {
		throw new Error("eval_mode must be declared at the topic top-level, not nested in config")
	}
	const rawSources = topic.sources !== undefined ? topic.sources : topic.sources_json
	if (rawSources !== undefined && rawSources !== null) {
		let sourcesList = rawSources
		if (typeof sourcesList === "string") {
			try { sourcesList = JSON.parse(sourcesList) } catch (e) {
				throw new Error("Topic sources_json must be valid JSON array")
			}
		}
		if (!Array.isArray(sourcesList)) {
			throw new Error("Topic sources must be an array of strings")
		}
		for (const src of sourcesList) {
			validateTopicSource(src)
		}
	}
	if (topic.type === TopicType.COMPOSITE) {
		const queries = typeof topic.queries_json === "string" ? (function() { try { return JSON.parse(topic.queries_json) } catch (e) { return {} } })() : (topic.queries_json || {})
		const hasDirectKeywords = (Array.isArray(queries.keywords) && queries.keywords.length > 0) || (Array.isArray(topic.keywords) && topic.keywords.length > 0)
		const hasDirectTickers = (Array.isArray(queries.tickers) && queries.tickers.length > 0) || (Array.isArray(topic.tickers) && topic.tickers.length > 0)
		if (hasDirectKeywords || hasDirectTickers) {
			throw new Error("COMPOSITE topics cannot declare direct keywords or tickers; they aggregate constituents.")
		}
	}
	return true
}

function scanJsonFiles(dir) {
	const results = []
	if (!existsSync(dir)) return results
	const entries = readdirSync(dir, { withFileTypes: true })
	for (const entry of entries) {
		const fullPath = join(dir, entry.name)
		if (entry.isDirectory()) {
			results.push(...scanJsonFiles(fullPath))
		} else if (entry.isFile() && entry.name.endsWith(".json")) {
			results.push(fullPath)
		}
	}
	return results
}

export function loadTopicsFromDir(topicsDir = DEFAULT_TOPICS_DIR) {
	const topics = []
	const filePaths = scanJsonFiles(topicsDir)
	for (const filePath of filePaths) {
		try {
			const raw = JSON.parse(readFileSync(filePath, "utf-8"))
			if (!raw.id || !raw.type) continue
			const queries = raw.queries || raw.queries_json || (raw.tickers || raw.keywords ? { tickers: raw.tickers || [], keywords: raw.keywords || [] } : {})
			const topic = {
				id: raw.id,
				owner_id: raw.owner_id !== undefined && raw.owner_id !== null ? raw.owner_id : DEFAULT_OWNER,
				name: raw.name || raw.id,
				description: raw.description || "",
				type: raw.type,
				eval_mode: raw.eval_mode || (raw.config && raw.config.eval_mode) || (raw.config_json && raw.config_json.eval_mode) || "sentiment",
				is_public: raw.is_public !== undefined ? raw.is_public : 1,
				queries_json: queries,
				sources_json: raw.sources !== undefined ? raw.sources : (raw.sources_json !== undefined ? raw.sources_json : null),
				prompts_json: raw.prompts || raw.prompts_json || {},
				dependencies_json: raw.dependencies || raw.dependencies_json || {},
				config_json: raw.config || raw.config_json || {}
			}
			validateTopicDefinition(topic)
			topics.push(topic)
		} catch (err) {
			console.error(`[loadTopicsFromDir] Failed to load topic file ${filePath}:`, err)
		}
	}
	return topics
}

export const STANDARD_TOPICS = loadTopicsFromDir()
