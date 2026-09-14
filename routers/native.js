import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { BaseRouter } from "./base.js"
import { parseTopicId, toQualifiedTopicId } from "../topic.js"
import { loadPromptTemplate, loadEngineConfig } from "../config.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(__dirname, "..", "..")
const engineConfig = loadEngineConfig()
const MAX_CANDIDATE_TOPICS = 30

export class NativeRouter extends BaseRouter {
	constructor(options = {}) {
		super("NativeRouter")
		const cfg = options.engineConfig || engineConfig
		const envEndpoint = process.env.SENTINEL_ROUTER_ENDPOINT || process.env.SENTINEL_SCORER_ENDPOINT || process.env.SCORER_ENDPOINT
		const envModel = process.env.SENTINEL_ROUTER_MODEL || process.env.SENTINEL_SCORER_MODEL || process.env.SCORER_MODEL
		const envBatchSize = process.env.SENTINEL_ROUTER_BATCH_SIZE || process.env.ROUTER_BATCH_SIZE
		this.endpoint = options.endpoint || envEndpoint || cfg.router?.endpoint || cfg.scorer?.endpoint || "http://127.0.0.1:5347/v1/chat/completions"
		this.model = options.model || envModel || cfg.router?.model || cfg.scorer?.model || "qwen2.5-1.5b-instruct"
		this.batchSize = options.batchSize || options.chunkSize || (envBatchSize ? parseInt(envBatchSize, 10) : (cfg.router?.batch_size || cfg.batch_sizes?.router || 2))
		this.autoSpawn = options.autoSpawn !== undefined ? options.autoSpawn : (process.env.NATIVE_AUTO_SPAWN !== "false")
		this.childProcess = null
		this.cleanupHookRegistered = false
	}

	async isAvailable() {
		try {
			const healthUrl = this.endpoint.replace(/\/v1\/chat\/completions$/, "/health")
			const res = await fetch(healthUrl, { method: "GET", signal: AbortSignal.timeout(1500) })
			return res.ok
		} catch (e) {
			return false
		}
	}

	async waitForHealthy(timeoutMs = 25000) {
		const start = Date.now()
		while (Date.now() - start < timeoutMs) {
			if (await this.isAvailable()) return true
			await new Promise(function(r) { setTimeout(r, 250) })
		}
		throw new Error(`[NativeRouter] Timed out waiting for native inference server at ${this.endpoint} after ${timeoutMs}ms`)
	}

	async init() {
		if (await this.isAvailable()) {
			return
		}

		if (!this.autoSpawn) {
			console.warn(`[NativeRouter] Native inference server is not reachable at ${this.endpoint} and autoSpawn is disabled.`)
			return
		}

		const serverScript = join(PROJECT_ROOT, "sentinel", "bin", "native-server")
		if (!existsSync(serverScript)) {
			console.error(`[NativeRouter] Launcher script not found at ${serverScript}. Please run ./sentinel/bin/setup-native-model.`)
			return
		}

		console.log(`[NativeRouter] Native server not detected. Spawning supervised child process: ${serverScript}...`)
		this.childProcess = spawn(serverScript, [], {
			cwd: PROJECT_ROOT,
			stdio: ["ignore", "pipe", "pipe"],
			detached: false
		})

		if (this.childProcess.stdout) {
			this.childProcess.stdout.on("data", function(chunk) {
				const line = chunk.toString().trim()
				if (line) console.log(`[NativeRouter:stdout] ${line}`)
			})
		}

		if (this.childProcess.stderr) {
			this.childProcess.stderr.on("data", function(chunk) {
				const line = chunk.toString().trim()
				if (line && !line.includes("update_slots") && !line.includes("slot")) {
					console.error(`[NativeRouter:stderr] ${line}`)
				}
			})
		}

		this.childProcess.on("exit", function(code, signal) {
			if (code !== 0 && code !== null) {
				console.error(`[NativeRouter] Child inference server exited (code: ${code}, signal: ${signal})`)
			}
			this.childProcess = null
		}.bind(this))

		if (!this.cleanupHookRegistered) {
			this.cleanupHookRegistered = true
			const cleanup = function() {
				this.shutdown()
			}.bind(this)
			process.once("exit", cleanup)
			process.once("SIGINT", cleanup)
			process.once("SIGTERM", cleanup)
		}

		await this.waitForHealthy(25000)
		console.log(`[NativeRouter] Child native inference server initialized and healthy on ${this.endpoint}`)
	}

	shutdown() {
		if (this.childProcess) {
			console.log("[NativeRouter] Terminating child native inference server...")
			try {
				this.childProcess.kill("SIGTERM")
			} catch (e) {}
			this.childProcess = null
		}
	}

	formatUsageSummary(usage, latencyMs) {
		const timestamp = new Date().toISOString()
		if (!usage) return `Time: ${timestamp} | Model: ${this.model} | Mode: native | Latency: ${latencyMs}ms`
		const inTokens = usage.prompt_tokens ?? "?"
		const outTokens = usage.completion_tokens ?? "?"
		const totalTokens = usage.total_tokens ?? "?"
		return `Time: ${timestamp} | Model: ${this.model} | Mode: native | Tokens: input=${inTokens}, output=${outTokens}, total=${totalTokens} | Latency: ${latencyMs}ms`
	}

	async routeArticlesBatch(articles, candidateTopicRefs, store = null) {
		if (!articles || articles.length === 0 || !candidateTopicRefs || candidateTopicRefs.length === 0) return new Map()

		await this.init()

		const qualifiedTopics = candidateTopicRefs.map(toQualifiedTopicId)
		const topicDetails = []

		for (const qRef of qualifiedTopics) {
			const parsed = parseTopicId(qRef)
			const topic = (store && typeof store.getTopic === "function") ? store.getTopic(parsed.id, parsed.owner_id) : (store instanceof Map ? store.get(qRef) : null)
			const thesis = (store && typeof store.getThesis === "function") ? store.getThesis(parsed.id, parsed.owner_id) : null
			const label = topic && topic.name ? `${qRef} (${topic.name})` : qRef
			const description = topic && topic.description ? topic.description.trim() : ""
			const routingRules = (topic && topic.routing && topic.routing.rules) ? topic.routing.rules : ""
			let drivers = []
			if (thesis && thesis.top_drivers) {
				drivers = Array.isArray(thesis.top_drivers) ? thesis.top_drivers : (typeof thesis.top_drivers === "string" ? JSON.parse(thesis.top_drivers) : [])
			}
			const catalystsStr = drivers.length > 0 ? drivers.join("; ") : ""
			topicDetails.push({ ref: qRef, label: label, description: description, routingRules: routingRules, catalysts: catalystsStr })
		}

		const resultMap = new Map()
		for (const art of articles) {
			resultMap.set(BaseRouter.articleId(art), [])
		}

		const chunkSize = this.batchSize || 2
		for (let t = 0; t < topicDetails.length; t += MAX_CANDIDATE_TOPICS) {
			const topicChunk = topicDetails.slice(t, t + MAX_CANDIDATE_TOPICS)
			const topicChunkRefs = topicChunk.map(function(item) { return item.ref })

			for (let a = 0; a < articles.length; a += chunkSize) {
				const articleChunk = articles.slice(a, a + chunkSize)
				const chunkResults = await this._routeChunk(articleChunk, topicChunkRefs, topicChunk)
				for (const [key, value] of chunkResults) {
					const existing = resultMap.get(key) || []
					const combined = Array.from(new Set([...existing, ...value]))
					resultMap.set(key, combined)
				}
			}
		}

		for (const art of articles) {
			const id = BaseRouter.articleId(art)
			this.logArticleRoute(art, resultMap.get(id) || [])
		}

		return resultMap
	}

	async _routeChunk(articles, qualifiedTopics, topicDetails = []) {
		const resultMap = new Map()
		const formattedArticles = articles.map(function(art, idx) {
			const snippet = (art.content || "").split(/\s+/).slice(0, 150).join(" ")
			return `[ARTICLE ${idx}] Title: ${art.title || "Untitled"}\nSource: ${art.source || "Unknown"}\nSnippet: ${snippet}`
		}).join("\n\n")

		const topicListStr = topicDetails.map(function(t) {
			const parts = [`- Topic "${t.ref}": ${t.label}`]
			if (t.description) parts.push(`Description: ${t.description}`)
			if (t.catalysts) parts.push(`Active Catalysts: ${t.catalysts}`)
			if (t.routingRules) parts.push(`Guidance: ${t.routingRules}`)
			return parts.join(" | ")
		}).join("\n")

		const template = loadPromptTemplate("router")
		const prompt = template
			? template.replace("{{topic_list}}", topicListStr).replace("{{formatted_articles}}", formattedArticles)
			: `You are ${(process.env.APP_NAME || "Sentinel")}'s high-precision financial intelligence news router.\nActive Topics:\n${topicListStr}\n\nNews Articles:\n${formattedArticles}`

		this.logBatchStart(articles.length, qualifiedTopics.length, this.model)

		const payload = {
			model: this.model,
			messages: [
				{
					role: "user",
					content: prompt
				}
			],
			temperature: 0.1,
			max_tokens: 1000,
			response_format: { type: "json_object" }
		}

		const startTime = Date.now()
		try {
			const res = await fetch(this.endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload)
			})

			if (!res.ok) {
				const errText = await res.text()
				throw new Error(`HTTP ${res.status}: ${errText}`)
			}

			const data = await res.json()
			const latencyMs = Date.now() - startTime
			let content = data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : "{}"
			content = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim()
			let result
			try {
				result = JSON.parse(content)
			} catch (parseErr) {
				const jsonMatch = content.match(/(\{[\s\S]*\}|\[[\s\S]*\])/)
				if (jsonMatch) {
					result = JSON.parse(jsonMatch[1])
				} else {
					throw parseErr
				}
			}
			const usageStr = this.formatUsageSummary(data.usage, latencyMs)
			this.logBatchComplete(articles.length, usageStr)

			const items = Array.isArray(result) ? result : (Array.isArray(result.results) ? result.results : [])
			for (const item of items) {
				const idx = item.article_index
				if (typeof idx !== "number" || idx < 0 || idx >= articles.length) continue
				const art = articles[idx]
				const rawTopics = Array.isArray(item.impacted_topics) ? item.impacted_topics : []
				const valid = rawTopics.map(function(t) {
					try { return toQualifiedTopicId(t) } catch (e) { return null }
				}).filter(function(t) {
					return t && qualifiedTopics.includes(t)
				})
				resultMap.set(BaseRouter.articleId(art), valid)
			}

			for (const art of articles) {
				const id = BaseRouter.articleId(art)
				if (!resultMap.has(id)) {
					resultMap.set(id, [])
				}
			}
			return resultMap
		} catch (err) {
			console.error("[NativeRouter] Batch routing error:", err.message)
			for (const art of articles) {
				resultMap.set(BaseRouter.articleId(art), [])
			}
			return resultMap
		}
	}
}
