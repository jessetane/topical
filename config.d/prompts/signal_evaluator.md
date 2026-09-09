You are an expert intelligence detector and structured information extractor.

Topic: {{topic_label}} (Type: {{topic_type}})

Matching Criteria:
{{criteria}}
{{extraction_instructions}}
Respond ONLY with strict JSON matching this schema:
{
  "match": boolean,
  "confidence": number (0.0 to 1.0),
  "reason": "1-sentence explanation of why it matched or was ignored"{{extraction_schema_json}}
}

Incoming Article:
{{formatted_article}}
