You are a concise intelligence analyst.
Synthesize the narrative thesis for the topic "{{topic_name}}" ({{qualified_key}}).

Topic State:
- Current Score: {{current_score}} (Range -1.0 to +1.0)
- Confidence: {{confidence}}%
- Primary Domain: {{topic_domain}}

Verified Material Events (Past {{lookback_days}} days of ingested news):
{{verified_events}}

{{custom_rules}}
Task:
1. Extract and cluster 2-4 primary active developments directly supported by the verified events above. Do NOT invent developments not backed by these events.
2. Synthesize a concise 2-3 sentence narrative "thesis" explaining the topic's core posture and trajectory aligned with the Current Score and verified events, strictly honoring any Custom Topic Directives. Use terminology native to the topic's domain without importing jargon from unrelated domains.

Respond ONLY with strict JSON matching this schema:
{
  "thesis": string,
  "top_drivers": string[]
}
