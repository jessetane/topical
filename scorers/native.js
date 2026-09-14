import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { join, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { BaseScorer, calculateSignificance } from "./base.js"
import { loadEngineConfig } from "../config.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(__dirname, "..", "..")
const engineConfig = loadEngineConfig()

export class NativeScorer extends BaseScorer {
	constructor(endpoint = null, model = null, options = {}) {
		super("NativeScorer")
		const cfg = options.engineConfig || engineConfig
		const envEndpoint = process.env.SENTINEL_SCORER_ENDPOINT || process.env.SCORER_ENDPOINT
		const envModel = process.env.SENTINEL_SCORER_MODEL || process.env.SCORER_MODEL
		const envConcurrency = process.env.SENTINEL_SCORER_CONCURRENCY || process.env.SCORER_CONCURRENCY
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
		const serverScript = join(PROJECT_ROOT, "sentinel", "bin", "native-server")
		if (!existsSync(serverScript)) {
			console.error(`[NativeScorer] Launcher script not found at ${serverScript}. Please run ./sentinel/bin/setup-native-model.`)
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
			console.log("[NativeScorer] Terminating child native inference server...")
			try {
				this.childProcess.kill("SIGTERM")
			} catch (e) {}
			this.childProcess = null
		}
	}

	formatUsageSummary(usage, latencyMs) {
		const timestamp = new Date().toISOString()
		if (!usage) return `Time: ${timestamp} | Model: ${this.model} | Mode: native | Latency: ${latencyMs}ms`
		const promptTokens = usage.prompt_tokens ?? "?"
		const completionTokens = usage.completion_tokens ?? "?"
		const totalTokens = usage.total_tokens ?? "?"
		const tokPerSec = latencyMs > 0 && typeof completionTokens === "number" ? ((completionTokens / latencyMs) * 1000).toFixed(1) : "?"
		return `Time: ${timestamp} | Model: ${this.model} | Mode: native | Tokens: in=${promptTokens}, out=${completionTokens}, total=${totalTokens} (${tokPerSec} tok/s) | Latency: ${latencyMs}ms`
	}

	async evaluateProcessing(topicRef, article, processingConfig = {}, context = {}) {
		if (!article) return { match: false, confidence: 0, reason: "No article provided", entities: [] }
		const ctx = { ...context, processingConfig: processingConfig }
		const { prompt, qualifiedTopic } = this.buildProcessingPrompt(topicRef, article, ctx, this.engineConfig || engineConfig)
		const payload = {
			model: this.model,
			messages: [
				{
					role: "system",
					content: "You are an expert intelligence detector and structured information extractor. Respond ONLY with valid JSON matching the requested schema."
				},
				{
					role: "user",
					content: prompt
				}
			],
			temperature: 0.1,
			max_tokens: 500,
			response_format: { type: "json_object" }
		}
		console.log(`[NativeScorer] Calling native inference server (${this.model}) for processing evaluation on ${qualifiedTopic}...`)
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
		const result = this.safeParseJson(content)
		this.validateProcessingOutput(result)
		const usageStr = this.formatUsageSummary(data.usage, latencyMs)
		console.log(`[NativeScorer] Native processing evaluation complete for ${qualifiedTopic}: match=${result.match} (confidence: ${result.confidence}) | ${usageStr}`)
		result._latencyMs = latencyMs
		result._usage = data.usage
		return result
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		if (!article) return currentThesis
		const ctx = { ...context, analysisConfig: analysisConfig }
		const { prompt, qualifiedTopic } = this.buildAnalysisPrompt(topicRef, currentThesis, article, ctx, this.engineConfig || engineConfig)
		const payload = {
			model: this.model,
			messages: [
				{
					role: "system",
					content: `You are ${process.env.APP_NAME || "SENTINEL"}, an expert quantitative intelligence engine and stateful sentiment analyst. Respond ONLY with valid JSON matching the requested schema.`
				},
				{
					role: "user",
					content: prompt
				}
			],
			temperature: 0.1,
			max_tokens: 400,
			response_format: { type: "json_object" }
		}
		console.log(`[NativeScorer] Calling native inference server (${this.model}) for analysis on ${qualifiedTopic}...`)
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
		const result = this.safeParseJson(content)
		this.validateOutput(result)
		const oldScore = currentThesis ? currentThesis.score : 0.0
		const delta = Math.round(Number(result.score_delta !== undefined ? result.score_delta : (result.score - oldScore)) * 10000) / 10000
		const computedScore = Math.max(-1.0, Math.min(1.0, Math.round((oldScore + delta) * 10000) / 10000))
		result.score_delta = delta
		result.score = computedScore
		result.significance = calculateSignificance(delta)
		const usageStr = this.formatUsageSummary(data.usage, latencyMs)
		console.log(`[NativeScorer] Native analysis complete for ${qualifiedTopic}: Delta ${delta > 0 ? "+" : ""}${delta} (New Score: ${computedScore}) [${result.significance}] | ${usageStr}`)
		result._latencyMs = latencyMs
		result._usage = data.usage
		return result
	}

	async evaluateThesis(topicRef, currentThesis, article, context = {}) {
		return this.evaluateAnalysis(topicRef, currentThesis, article, context.analysisConfig || {}, context)
	}
}
