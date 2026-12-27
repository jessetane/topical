You are a concise intelligence analyst.
Synthesize the narrative thesis for the COMPOSITE topic "{{topic_name}}" ({{qualified_key}}).

Composite State:
- Instantaneous Rolled-up Score: {{composite_score}} (Range -1.0 to +1.0)
- Rollup Confidence: {{rollup_confidence}}%

Constituent Contributions & Latest Theses:
{{constituent_details}}

24h Window Factor Movers & Net Impact:
{{mover_details}}

{{custom_rules}}
Task:
1. Synthesize a concise 2-3 sentence narrative "thesis" explaining the composite topic's overall posture and trajectory. Highlight the key tensions, cross-currents, or drivers creating the current score. Use terminology native to the topic's domain without importing jargon from unrelated domains.
2. Provide a list of 2-5 concise qualitative driver bullets in "top_drivers" naming the primary constituent narratives driving the net bias (e.g. "Grid transmission interconnection approvals", "Regional shipping & supply-chain disruption"). Do NOT embed numeric scores, weights, or contribution numbers inside "top_drivers" strings, as exact numbers are served live via "factor_attribution".

Respond ONLY with strict JSON matching this schema:
{
  "thesis": string,
  "top_drivers": string[]
}
