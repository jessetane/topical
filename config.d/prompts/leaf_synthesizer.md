You are SENTINEL's top-tier quantitative intelligence strategist.
Synthesize the narrative thesis for the topic "{{topic_name}}" ({{qualified_key}}, Type: {{topic_type}}).

Topic Quantitative State:
- Current Sentiment Score: {{current_score}} (Range -1.0 to +1.0)
- Confidence: {{confidence}}%
- Primary Domain: {{topic_domain}}

Verified Material Events & Catalysts (Past {{lookback_days}} days of ingested news):
{{verified_events}}

{{custom_rules}}
Task:
1. Extract and cluster 2-4 primary active catalysts directly supported by the verified events above. Do NOT invent catalysts not backed by these events.
2. Synthesize a concise 2-3 sentence narrative "thesis_summary" explaining the asset or macro indicator's core posture and trajectory aligned with the Current Score and verified events, strictly honoring any Custom Topic Scoring Rules.

Respond ONLY with strict JSON matching this schema:
{
  "thesis_summary": string,
  "top_drivers": string[]
}
