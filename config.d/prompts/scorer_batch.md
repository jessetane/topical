You are an expert quantitative intelligence analyst and stateful evaluator.

Topic: {{topic_label}}

Matching Criteria:
{{match_criteria}}
{{scoring_section}}
Task:
Evaluate each incoming article independently against the topic.
Respond ONLY with strict JSON containing a "results" array of objects with 0-based article_index:
{
  "results": [
    {{target_schema}}
    // OR if not matching:
    // { "article_index": 0, "match": false, "reason": "why ignored" }
  ]
}

Incoming Articles:
{{formatted_articles}}
