import { BaseScorer } from "./base.js"

export class MockScorer extends BaseScorer {
	constructor(options = {}) {
		super("MockScorer")
		this.defaultDelta = typeof options.scoreDelta === "number" ? options.scoreDelta : 0.0
		this.defaultConfidence = typeof options.confidence === "number" ? options.confidence : 1.0
		this.defaultReason = options.reason || "Mock evaluation"
		this.defaultSummary = options.summary || this.defaultReason
		this.defaultMatch = options.match !== undefined ? options.match : true
		this.defaultEntities = options.entities || null
		this.customEvaluator = options.evaluator || null
	}

	async evaluateAnalysis(topicRef, currentThesis, article, analysisConfig = {}, context = {}) {
		const formula = context.topic?.score_formula || analysisConfig?.score_formula || null
		if (this.customEvaluator) {
			const res = await this.customEvaluator(topicRef, currentThesis, article, context)
			this.validateAnalysisOutput(res, { scoreFormula: formula })
			return res
		}
		const oldScore = currentThesis ? currentThesis.score : 0.0
		const delta = this.defaultDelta
		const newScore = Math.max(-1.0, Math.min(1.0, oldScore + delta))
		const res = {
			match: this.defaultMatch,
			score: newScore,
			score_delta: delta,
			confidence: this.defaultConfidence,
			summary: this.defaultSummary,
			reason: this.defaultReason,
			entities: this.defaultEntities
		}
		this.validateAnalysisOutput(res, { scoreFormula: formula })
		return res
	}

	async evaluateAnalysisBatch(topicRef, currentThesis, articles, analysisConfig = {}, context = {}) {
		if (!articles || articles.length === 0) return []
		const results = []
		for (const article of articles) {
			const res = await this.evaluateAnalysis(topicRef, currentThesis, article, analysisConfig, context)
			results.push(res)
		}
		return results
	}
}
