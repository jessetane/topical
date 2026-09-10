import { BaseScorer, calculateSignificance } from "./base.js"
import { parseTopicId } from "../topic.js"

export class MockScorer extends BaseScorer {
	constructor(options = {}) {
		super("MockScorer")
		this.defaultDelta = typeof options.scoreDelta === "number" ? options.scoreDelta : 0.0
		this.defaultConfidence = typeof options.confidence === "number" ? options.confidence : 1.0
		this.defaultReason = options.reason || "Mock offline sentiment evaluation"
		this.customEvaluator = options.evaluator || null
	}

	async evaluateThesis(symbol, currentThesis, article, context = {}) {
		if (this.customEvaluator) {
			return await this.customEvaluator(symbol, currentThesis, article, context)
		}
		const topic = context.topic || context.metadata
		const evalMode = topic?.eval_mode || "sentiment"
		if (evalMode === "signal") {
			return {
				match: false,
				confidence: this.defaultConfidence,
				reason: "Mock signal evaluation (offline test mode)",
				entities: null
			}
		}
		const oldScore = currentThesis ? currentThesis.score : 0.0
		const delta = this.defaultDelta
		const newScore = Math.max(-1.0, Math.min(1.0, oldScore + delta))
		const significance = calculateSignificance(delta)
		const parsed = parseTopicId(symbol)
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
}
