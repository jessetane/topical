import { GoogleGenAI } from "@google/genai"
import { parseTopicId, toQualifiedTopicId, scoreToLatent } from "./topic.js"
import { calculateNetImpact } from "./composite.js"
import { loadPromptTemplate, loadEngineConfig } from "./config.js"

const engineConfig = loadEngineConfig()

export class Synthesizer {
	constructor(options = {}) {
		const cfg = loadEngineConfig()
		const envProvider = process.env.SYNTHESIZER_PROVIDER
		const synthCfg = cfg.synthesizer || {}
		const defaultProvider = synthCfg.provider || "native"
		this.provider = (typeof options === "string" ? "gemini" : (options.provider || envProvider || defaultProvider)).toLowerCase().trim()
		const envModel = process.env.SYNTHESIZER_MODEL
		this.model = (typeof options === "object" && options.model) ? options.model : (envModel || synthCfg.model || (this.provider === "native" ? "qwen2.5-1.5b-instruct" : "gemini-3.1-flash-lite"))
		const envEndpoint = process.env.SYNTHESIZER_ENDPOINT
		this.endpoint = (typeof options === "object" && options.endpoint) ? options.endpoint : (envEndpoint || synthCfg.endpoint || "http://127.0.0.1:5347/v1/chat/completions")
		const envConcurrency = process.env.SYNTHESIZER_CONCURRENCY
		const defaultConcurrency = this.provider === "native" ? 1 : 3
		this.concurrency = (typeof options === "object" && typeof options.concurrency === "number") ? options.concurrency : (envConcurrency ? parseInt(envConcurrency, 10) : (synthCfg.concurrency || defaultConcurrency))
		this.apiKey = typeof options === "string" ? options : (options.apiKey || process.env.GEMINI_API_KEY)
		this.ai = (this.provider === "gemini" && this.apiKey) ? new GoogleGenAI({ apiKey: this.apiKey }) : null
	}

	formatUsageSummary(usageMetadata, mode = "remote") {
		const timestamp = new Date().toISOString()
		if (!usageMetadata) return `Time: ${timestamp} | Model: ${this.model} | Mode: ${mode}`
		const inTokens = usageMetadata.promptTokenCount ?? usageMetadata.prompt_tokens ?? "?"
		const outTokens = usageMetadata.candidatesTokenCount ?? usageMetadata.completion_tokens ?? "?"
		const totalTokens = usageMetadata.totalTokenCount ?? usageMetadata.total_tokens ?? "?"
		return `Time: ${timestamp} | Model: ${this.model} | Mode: ${mode} | Tokens: input=${inTokens}, output=${outTokens}, total=${totalTokens}`
	}

	async _executeInference(prompt, qualifiedKey) {
		if (this.provider === "mock") {
			const usageStr = this.formatUsageSummary({ promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }, "mock")
			console.log(`[Synthesizer] Narrative synthesis complete for ${qualifiedKey} (${usageStr})`)
			return {
				thesis: `Synthesized narrative for ${qualifiedKey} (mock mode).`,
				top_drivers: [`Primary driver for ${qualifiedKey}`, "Macro trend catalyst"]
			}
		}
		if (this.provider === "native") {
			const res = await fetch(this.endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: this.model,
					messages: [
						{ role: "system", content: "You are a concise intelligence analyst. Respond ONLY with valid JSON matching the requested schema." },
						{ role: "user", content: prompt }
					],
					temperature: 0.2,
					response_format: { type: "json_object" }
				})
			})
			if (!res.ok) {
				let errText = ""
				try {
					errText = await res.text()
				} catch (readErr) {
					errText = readErr.message
				}
				throw new Error(`Native inference server responded with HTTP ${res.status}: ${errText}`)
			}
			const data = await res.json()
			const content = data.choices?.[0]?.message?.content || "{}"
			const result = JSON.parse(content)
			const usageStr = this.formatUsageSummary(data.usage, "local")
			console.log(`[Synthesizer] Narrative synthesis complete for ${qualifiedKey} (${usageStr})`)
			return result
		}
		if (!this.ai) {
			if (!this.apiKey && process.env.GEMINI_API_KEY) {
				this.apiKey = process.env.GEMINI_API_KEY
				this.ai = new GoogleGenAI({ apiKey: this.apiKey })
			}
		}
		if (!this.ai) {
			throw new Error("GEMINI_API_KEY missing for Gemini synthesis")
		}
		const response = await this.ai.models.generateContent({
			model: this.model,
			contents: prompt,
			config: {
				responseMimeType: "application/json"
			}
		})
		const text = response.text
		const result = JSON.parse(text)
		const usageStr = this.formatUsageSummary(response.usageMetadata, "remote")
		console.log(`[Synthesizer] Narrative synthesis complete for ${qualifiedKey} (${usageStr})`)
		return result
	}

	async synthesizeComposite(compositeTopic, compositeThesis, baselineScoresMap = new Map(), db = null) {
		const parsed = parseTopicId(compositeTopic)
		const qualifiedKey = toQualifiedTopicId(parsed)
		const topicName = compositeTopic.name || parsed.id
		const score = compositeThesis ? compositeThesis.score : 0.0
		const confidence = compositeThesis ? compositeThesis.confidence : 0.0
		const attribution = (compositeThesis && compositeThesis.factor_attribution) ? compositeThesis.factor_attribution : {}
		const moverRows = calculateNetImpact(attribution, baselineScoresMap, { sortByMagnitude: true })
		const topMovers = moverRows.slice(0, 8)
		const moverLines = topMovers.map(function(m) {
			const tagStr = m.tag ? ` [${m.tag}]` : ""
			return `  * ${m.constituent}: weight ${(m.norm_weight * 100).toFixed(1)}%, score ${m.current_score > 0 ? "+" : ""}${m.current_score.toFixed(2)}, net impact ${m.net_impact > 0 ? "+" : ""}${m.net_impact.toFixed(3)}${tagStr}`
		})
		const constituentDetailLines = []
		const entries = Object.entries(attribution).sort(function(a, b) { return Math.abs(b[1].norm_weight || 0) - Math.abs(a[1].norm_weight || 0) })
		const topEntries = entries.slice(0, 12)
		for (const [constituentId, attr] of topEntries) {
			let depThesis = attr.thesis || ""
			if (!depThesis && db?.topicState && typeof db.topicState.get === "function") {
				const depParsed = parseTopicId(constituentId)
				const depState = db.topicState.get(depParsed.id, depParsed.owner_id)
				if (depState?.thesis) depThesis = depState.thesis
			}
			let sumStr = ""
			if (depThesis) {
				const shortSummary = depThesis.length > 100 ? depThesis.slice(0, 97) + "..." : depThesis
				sumStr = ` -> "${shortSummary}"`
			}
			constituentDetailLines.push(`  - ${constituentId} (Weight: ${(attr.norm_weight * 100).toFixed(1)}%, Score: ${attr.score > 0 ? "+" : ""}${attr.score.toFixed(2)}, Contrib: ${attr.contribution > 0 ? "+" : ""}${attr.contribution.toFixed(3)}):${sumStr}`)
		}
		if (entries.length > 12) {
			constituentDetailLines.push(`  ... and ${entries.length - 12} other smaller constituent topic(s)`)
		}
		const customPrompt = typeof compositeTopic?.synthesize === "string" ? compositeTopic.synthesize : ""
		const customRules = customPrompt ? `Custom Strategy Directives:\n${customPrompt}\n` : ""
		const template = loadPromptTemplate("synthesizer")
		const prompt = template
			? template
				.replaceAll("{{topic_name}}", topicName)
				.replaceAll("{{qualified_key}}", qualifiedKey)
				.replaceAll("{{composite_score}}", `${score > 0 ? "+" : ""}${score.toFixed(2)}`)
				.replaceAll("{{rollup_confidence}}", (confidence * 100).toFixed(0))
				.replaceAll("{{constituent_details}}", constituentDetailLines.join("\n") || "  (No constituent data)")
				.replaceAll("{{mover_details}}", moverLines.join("\n") || "  (No mover data)")
				.replaceAll("{{custom_rules}}", customRules)
			: `You are a concise intelligence analyst.\nSynthesize the narrative thesis for "${topicName}".`
		console.log(`[Synthesizer] Synthesizing narrative for composite ${qualifiedKey} using ${this.model} (${this.provider})...`)
		try {
			const result = await this._executeInference(prompt, qualifiedKey)
			return {
				thesis: result.thesis || "",
				top_drivers: Array.isArray(result.top_drivers) ? result.top_drivers : [],
				failed: false
			}
		} catch (err) {
			console.error(`[Synthesizer] Synthesis failed for ${qualifiedKey}:`, err.message)
			return {
				thesis: compositeThesis ? compositeThesis.thesis : "",
				top_drivers: compositeThesis ? compositeThesis.top_drivers : [],
				failed: true
			}
		}
	}

	async synthesizeLeafTopic(leafTopic, leafThesis, materialLogs = [], lookbackDays = 14) {
		const parsed = parseTopicId(leafTopic)
		const qualifiedKey = toQualifiedTopicId(parsed)
		const topicName = leafTopic.name || parsed.id
		const score = leafThesis ? leafThesis.score : 0.0
		const confidence = leafThesis ? leafThesis.confidence : 0.0
		const description = (leafTopic && leafTopic.description) ? leafTopic.description : ""
		const domainStr = description || "General intelligence topic"
		let eventLines = []
		if (materialLogs.length === 0) {
			eventLines.push("  (No verified shift events recorded in the lookback window)")
		} else {
			for (const log of materialLogs) {
				const ts = log.created_at ? new Date(log.created_at) : null
				const dateStr = (ts && !isNaN(ts.getTime())) ? `${ts.toISOString().slice(0, 16).replace("T", " ")}Z` : "Recent"
				const eventDelta = (log.old_score !== null && log.old_score !== undefined && log.new_score !== null && log.new_score !== undefined)
					? (scoreToLatent(Number(log.new_score)) - scoreToLatent(Number(log.old_score)))
					: Number(log.score_delta)
				const deltaStr = eventDelta > 0 ? `+${eventDelta.toFixed(2)}` : eventDelta.toFixed(2)
				const srcStr = log.article_source ? ` (${log.article_source})` : ""
				const titleStr = log.article_title || "News Event"
				const cleanContent = typeof log.article_content === "string" ? log.article_content.replace(/\s+/g, " ").trim() : ""
				const hasDistinctContent = cleanContent && cleanContent.toLowerCase() !== titleStr.toLowerCase()
				const snippetStr = hasDistinctContent ? `\n    Summary: ${cleanContent.length > 320 ? cleanContent.slice(0, 320) + "..." : cleanContent}` : ""
				const reasonStr = log.reason ? `\n    Impact: ${log.reason}` : ""
				eventLines.push(`  - [${dateStr}] (${deltaStr}) "${titleStr}"${srcStr}${snippetStr}${reasonStr}`)
			}
		}
		const customPrompt = typeof leafTopic?.synthesize === "string" ? leafTopic.synthesize : ""
		const customRules = customPrompt ? `Custom Topic Directives:\n${customPrompt}\n` : ""
		const template = loadPromptTemplate("leaf_synthesizer")
		const prompt = template
			? template
				.replaceAll("{{topic_name}}", topicName)
				.replaceAll("{{qualified_key}}", qualifiedKey)
				.replaceAll("{{current_score}}", `${score > 0 ? "+" : ""}${score.toFixed(2)}`)
				.replaceAll("{{confidence}}", (confidence * 100).toFixed(0))
				.replaceAll("{{topic_domain}}", domainStr)
				.replaceAll("{{lookback_days}}", String(lookbackDays))
				.replaceAll("{{verified_events}}", eventLines.join("\n"))
				.replaceAll("{{custom_rules}}", customRules)
			: `You are a concise intelligence analyst.\nSynthesize the narrative thesis for "${topicName}" (${qualifiedKey}).`
		console.log(`[Synthesizer] Synthesizing grounded narrative for leaf ${qualifiedKey} using ${this.model} (${this.provider})...`)
		try {
			const result = await this._executeInference(prompt, qualifiedKey)
			return {
				thesis: result.thesis || "",
				top_drivers: Array.isArray(result.top_drivers) ? result.top_drivers : [],
				failed: false
			}
		} catch (err) {
			console.error(`[Synthesizer] Leaf synthesis failed for ${qualifiedKey}:`, err.message)
			return {
				thesis: leafThesis ? leafThesis.thesis : "",
				top_drivers: leafThesis ? leafThesis.top_drivers : [],
				failed: true
			}
		}
	}
}

export function createDefaultSynthesizer(cfg = null) {
	const configObj = cfg || loadEngineConfig()
	const envProvider = process.env.SYNTHESIZER_PROVIDER
	const synthCfg = configObj.synthesizer || {}
	const provider = (envProvider || synthCfg.provider || "native").toLowerCase().trim()
	const envModel = process.env.SYNTHESIZER_MODEL
	const model = envModel || synthCfg.model || (provider === "native" ? "qwen2.5-1.5b-instruct" : (provider === "mock" ? "mock-model" : "gemini-3.1-flash-lite"))
	const envEndpoint = process.env.SYNTHESIZER_ENDPOINT
	const endpoint = envEndpoint || synthCfg.endpoint || "http://127.0.0.1:5347/v1/chat/completions"
	const envConcurrency = process.env.SYNTHESIZER_CONCURRENCY
	const defaultConcurrency = provider === "native" ? 1 : (provider === "mock" ? 1 : 3)
	const concurrency = (typeof synthCfg.concurrency === "number") ? synthCfg.concurrency : (envConcurrency ? parseInt(envConcurrency, 10) : defaultConcurrency)
	const apiKey = process.env.GEMINI_API_KEY
	return new Synthesizer({ provider, model, endpoint, apiKey, concurrency })
}
