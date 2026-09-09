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

export function validateTopicDefinition(topic) {
	if (!topic || typeof topic !== "object") {
		throw new Error("Topic definition must be an object")
	}
	if (!topic.id || typeof topic.id !== "string" || !topic.id.trim()) {
		throw new Error("Topic definition requires a valid string id")
	}
	const validTypes = Object.values(TopicType)
	if (!topic.type || !validTypes.includes(topic.type)) {
		throw new Error(`Invalid topic type: "${topic.type}". Expected one of: ${validTypes.join(", ")}`)
	}
	if (topic.type === TopicType.COMPOSITE) {
		if (topic.queries_json && Object.keys(typeof topic.queries_json === "string" ? JSON.parse(topic.queries_json) : topic.queries_json).length > 0) {
			throw new Error("COMPOSITE topics cannot declare direct queries_json; they aggregate constituents.")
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
			const topic = {
				id: raw.id,
				owner_id: raw.owner_id !== undefined && raw.owner_id !== null ? raw.owner_id : DEFAULT_OWNER,
				name: raw.name || raw.id,
				description: raw.description || "",
				type: raw.type,
				eval_mode: raw.eval_mode || (raw.config_json && raw.config_json.eval_mode) || "sentiment",
				is_public: raw.is_public !== undefined ? raw.is_public : 1,
				queries_json: raw.queries_json || {},
				sources_json: raw.sources_json !== undefined ? raw.sources_json : (raw.sources !== undefined ? raw.sources : null),
				prompts_json: raw.prompts_json || {},
				dependencies_json: raw.dependencies_json || {},
				config_json: raw.config_json || {}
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
