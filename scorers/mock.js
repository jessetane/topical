import { BaseScorer, calculateSignificance } from "./base.js"
import { parseTopicId } from "../topic.js"

export class MockScorer extends BaseScorer {
	constructor(options = {}) {
		super("MockScorer")
		this.defaultDelta = typeof options.scoreDelta === "number" ? options.scoreDelta : 0.0
		this.defaultConfidence = typeof options.confidence === "number" ? options.confidence : 1.0
		this.defaultReason = options.reason || "Mock offline sentiment evaluation"
		this.defaultMatch = options.match !== undefined ? options.match : true
		this.defaultEntities = Array.isArray(options.entities) ? options.entities : []
		this.customEvaluator = options.evaluator || null
		this.customProcessingEvaluator = options.processingEvaluator || null
	}

	async evaluateProcessing(topicRef, article, processingConfig = {}, context = {}) {
		if (this.customProcessingEvaluator) {
			const res = await this.customProcessingEvaluator(topicRef, article, processingConfig, context)
			this.validateProcessingOutput(res)
			return res
		}
		const res = {
			match: this.defaultMatch,
			confidence: this.defaultConfidence,
			reason: this.defaultReason || "Mock processing evaluation",
			entities: this.defaultEntities
		}
		this.validateProcessingOutput(res)
		return res
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		if (this.customEvaluator) {
			return await this.customEvaluator(topicRef, currentThesis, article, context)
		}
		const oldScore = currentThesis ? currentThesis.score : 0.0
		const delta = this.defaultDelta
		const newScore = Math.max(-1.0, Math.min(1.0, oldScore + delta))
		const significance = calculateSignificance(delta)
		const parsed = parseTopicId(topicRef)
		const topic = context.topic || context.metadata
		const symName = topic?.name || parsed.id
		return {
			score: newScore,
			score_delta: delta,
			confidence: this.defaultConfidence,
			significance: significance,
			reason: this.defaultReason,
			thesis_summary: currentThesis?.thesis_summary || `Grounded narrative for ${symName}`,
			top_drivers: currentThesis?.top_drivers || ["Offline mock catalyst"]
		}
	}

	async evaluateThesis(symbol, currentThesis, article, context = {}) {
		return this.evaluateAnalysis(symbol, currentThesis, article, context.analysisConfig || {}, context)
	}
}
