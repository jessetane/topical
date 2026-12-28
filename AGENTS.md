# Agent Instructions & Architectural Invariants

Read this file before modifying prompts, scorers, templates, sources, or engine code.

## 1. Domain-Agnosticism Mandate (Non-Negotiable Invariant)

Topical is a **general-purpose, domain-agnostic intelligence engine**. It powers cultural radars, fine art and exhibition tracking, architecture/urbanism, politics and policy, climate and natural disaster resilience, science, marketing and commercial lead generation, and custom user topics alongside macroeconomics and equities.

**Do not let financial or trading bug reports leak domain-specific assumptions into the core engine.** Even when an issue, regression test, or benchmark originates from an equity, index, or macro workflow (`SPX`, `VIX`, `NVDA`, `WMT`, SEC filings, options/dealer gamma), the underlying architecture and shared defaults must solve the general signal-processing problem without financial jargon.

### Strict Boundary Rules

* **Core Engine & API Modules (`index.js`, `topic.js`, `scorer.js`, `scorers/*`, `composite.js`, `synthesizer.js`, `resolver.js`, `dedup.js`, `dag.js`, `mcp.js`, `api/*`, `sources/*`):** MUST remain 100% domain-neutral (`sources/base.js` and `sources/rss.js` are generic infrastructure; domain-specific source adapters such as `sources/sec.js` isolate protocol-specific logic behind clean source interfaces). Never hardcode stock, valuation, earnings, FX, options, or trading terminology in core scoring guidance (`JEV_MATCH_GUIDANCE`, `JEV_CREDIBILITY_GUIDANCE`, `JEV_SCORE_CRITERIA`), OpenAPI/MCP documentation, state/decay math, deduplication, or synthesis pipelines.
* **Global Prompts (`config.d/prompts/*`):** `scorer.md`, `leaf_synthesizer.md`, and `synthesizer.md` apply to every topic on the platform and MUST stay completely domain-neutral.
* **Generic Base Templates (`config.d/topics/templates/theme.json`):** `theme.json` is inherited by non-financial themes (`fine_art`, `entertainment`, `climate`, `cybersecurity`, `healthcare`, `geopolitics`, and user-defined themes) as well as macro/sector themes. Its `description`, `match`, `score`, and `synthesize` fields MUST use domain-neutral concepts (e.g. primary developments, institutional actions, official data or research releases, isolated single-entity recaps, ex-post reaction wraps) rather than stock/FX/earnings/market-structure language.
* **Where Domain-Specific Terminology Belongs:** Put domain-specific rules, rubrics, filters, and feed logic **exclusively** in the leaf topics, domain templates, or domain source adapters for that domain — e.g. `config.d/topics/templates/equity.json`, `config.d/topics/equities/*.json` (`vix.json`, `nvda.json`, etc.), `config.d/topics/composites/spx.json`, financial/macro leaf themes (`config.d/topics/themes/finance.json`, `monetary_policy.json`, `inflation.json`, `consumer.json`), and domain-specific source adapters (`sources/sec.js`, `config.d/sources/sec.json`).

## 2. Verification & Repository Conventions

* **Run the Test Suite:** Run `npm test` (`NODE_ENV=test DB_PATH=:memory: node --test --test-reporter=dot --test-concurrency=1 test/*.test.js`) before concluding any change.
* **Run Live Evals for Prompt/Scoring Changes:** Run `npm run eval` (`test/*.eval.js`, excluded from `npm test`, requires `.env` API keys) — or `node --env-file=.env --test --test-reporter=spec test/<name>.eval.js` for a single suite (`scorer`, `dedup`, `extract`, `multitopic`, `synthesizer`) — when changing prompts, rubrics, scorers, deduplication, extraction, or synthesis.
* **Preserve Non-Financial Prompt Hygiene:** Verify that changes to `scorers/*`, `config.d/prompts/*`, or `config.d/topics/templates/theme.json` do not inject financial jargon into non-financial topics (such as `fine_art` or custom scientific/cultural topics).
* **Architecture Reference:** See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the evaluation pipeline, two-stage subscription/theme index, state decay/burst math, and SQLite schema, and [`README.md`](./README.md) for topic configuration ergonomics.
