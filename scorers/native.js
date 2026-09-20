import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { BaseScorer } from "./base.js"
import { loadEngineConfig } from "../config.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(__dirname, "..")
const engineConfig = loadEngineConfig()

export class NativeScorer extends BaseScorer {
	constructor(endpoint = null, model = null, options = {}) {
		super("NativeScorer")
		const cfg = options.engineConfig || engineConfig
		const envEndpoint = process.env.SCORER_ENDPOINT
		const envModel = process.env.SCORER_MODEL
		const envConcurrency = process.env.SCORER_CONCURRENCY
		this.endpoint = endpoint || envEndpoint || cfg.scorer?.endpoint || "http://127.0.0.1:5347/v1/chat/completions"
		this.model = model || envModel || cfg.scorer?.model || "qwen2.5-1.5b-instruct"
		this.concurrency = (typeof options.concurrency === "number") ? options.concurrency : (envConcurrency ? parseInt(envConcurrency, 10) : (cfg.scorer?.concurrency || 1))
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

	async waitForHealthy(timeoutMs = 20000) {
		const start = Date.now()
		while (Date.now() - start < timeoutMs) {
			if (await this.isAvailable()) return true
			await new Promise(function(r) { setTimeout(r, 250) })
		}
		throw new Error(`[NativeScorer] Timed out waiting for native inference server at ${this.endpoint} after ${timeoutMs}ms`)
	}

	async init() {
		if (await this.isAvailable()) {
			console.log(`[NativeScorer] Connected to running native inference server at ${this.endpoint}`)
			return
		}
		if (!this.autoSpawn) {
			console.warn(`[NativeScorer] Native inference server is not reachable at ${this.endpoint} and autoSpawn is disabled.`)
			return
		}
		const serverScript = join(PROJECT_ROOT, "bin", "native-server")
		if (!existsSync(serverScript)) {
			console.error(`[NativeScorer] Launcher script not found at ${serverScript}. Please run ./bin/setup-native-model.`)
			return
		}
		console.log(`[NativeScorer] Native server not detected. Spawning supervised child process: ${serverScript}...`)
		this.childProcess = spawn(serverScript, [], {
			cwd: PROJECT_ROOT,
			stdio: ["ignore", "pipe", "pipe"],
			detached: false
		})
		if (this.childProcess.stdout) {
			this.childProcess.stdout.on("data", function(chunk) {
				const line = chunk.toString().trim()
				if (line) console.log(`[NativeScorer:stdout] ${line}`)
			})
		}
		if (this.childProcess.stderr) {
			this.childProcess.stderr.on("data", function(chunk) {
				const line = chunk.toString().trim()
				if (line && !line.includes("update_slots") && !line.includes("slot")) {
					console.error(`[NativeScorer:stderr] ${line}`)
				}
			})
		}
		this.childProcess.on("exit", function(code, signal) {
			if (code !== 0 && code !== null) {
				console.error(`[NativeScorer] Child inference server exited (code: ${code}, signal: ${signal})`)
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
		console.log(`[NativeScorer] Child native inference server initialized and healthy on ${this.endpoint}`)
	}

	shutdown() {
		if (this.childProcess) {
			try {
				this.childProcess.kill("SIGTERM")
				setTimeout(function() {
					if (this.childProcess) {
						try { this.childProcess.kill("SIGKILL") } catch (e) {}
					}
				}.bind(this), 2000)
			} catch (e) {}
			this.childProcess = null
		}
	}

	formatUsageSummary(usage, latencyMs = null) {
		if (!usage) return latencyMs ? `${latencyMs}ms` : ""
		const promptTokens = usage.prompt_tokens || 0
		const completionTokens = usage.completion_tokens || 0
		const totalTokens = usage.total_tokens || (promptTokens + completionTokens)
		const parts = [`${totalTokens} tokens (${promptTokens} in / ${completionTokens} out)`]
		if (latencyMs) parts.push(`${latencyMs}ms`)
		return parts.join(" | ")
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		if (!article) return currentThesis
		const batch = await this.evaluateAnalysisBatch(topicRef, currentThesis, [article], analysisConfig, context)
		return (batch && batch.length > 0) ? batch[0] : null
	}

	async evaluateAnalysisBatch(topicRef, currentThesis, articles, analysisConfig = {}, context = {}) {
		if (!articles || articles.length === 0) return []
		const ctx = { ...context, analysisConfig: analysisConfig }
		const { prompt, qualifiedTopic, scoreFormula } = this.buildAnalysisPrompt(topicRef, currentThesis, articles, ctx, this.engineConfig || engineConfig)
		const payload = {
			model: this.model,
			messages: [
				{
					role: "system",
					content: "You are an expert quantitative intelligence engine and stateful analyst. Respond ONLY with valid JSON matching the requested schema."
				},
				{
					role: "user",
					content: prompt
				}
			],
			temperature: 0.1,
			max_tokens: 1000,
			response_format: { type: "json_object" }
		}
		console.log(`[NativeScorer] Calling native inference server (${this.model}) for analysis on ${qualifiedTopic} (${articles.length} article(s))...`)
		const startTime = Date.now()
		let res
		try {
			res = await fetch(this.endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload)
			})
		} catch (err) {
			const causeMsg = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : ""
			throw new Error(`[NativeScorer] Failed to connect to native server at ${this.endpoint}: ${err.message}${causeMsg}`)
		}
		if (!res.ok) {
			const errText = await res.text()
			let detailedMsg = errText
			try {
				const parsedErr = JSON.parse(errText)
				if (parsedErr.error && parsedErr.error.message) {
					detailedMsg = parsedErr.error.message
				} else if (parsedErr.message) {
					detailedMsg = parsedErr.message
				}
			} catch (e) {}
			throw new Error(`[NativeScorer] Server error HTTP ${res.status}: ${detailedMsg}`)
		}
		const data = await res.json()
		const latencyMs = Date.now() - startTime
		const content = data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : ""
		const parsedJson = this.safeParseJson(content)
		const rawResults = Array.isArray(parsedJson.results) ? parsedJson.results : (Array.isArray(parsedJson) ? parsedJson : [parsedJson])
		const usageStr = this.formatUsageSummary(data.usage, latencyMs)

		const results = []
		for (let i = 0; i < articles.length; i++) {
			const matchedObj = rawResults.find(function(r) { return r && (r.article_index === i || r.index === i) }) || rawResults[i] || { match: false, reason: "No result returned for article index" }
			const cloned = { ...matchedObj }
			this.validateAnalysisOutput(cloned, { scoreFormula: scoreFormula })
			cloned._latencyMs = latencyMs
			cloned._usage = data.usage
			results.push(cloned)
		}

		console.log(`[NativeScorer] Native analysis complete for ${qualifiedTopic} (${articles.length} article(s)) | ${usageStr}`)
		return results
	}
}
