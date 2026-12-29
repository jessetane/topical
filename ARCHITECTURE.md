# Topical Architecture & Technical Reference

This document details the internal architecture, evaluation pipeline, database schema, and scaling mechanics of Topical. For a high-level overview and quickstart guide, see [`README.md`](./README.md).

---

## 1. Core Architectural Pillars

* **Domain-Agnostic Core & Strict Domain Isolation:** Topical is a general-purpose, domain-agnostic intelligence engine powering cultural, fine art, architecture/urbanism, politics, climate, science, marketing, and custom user topics alongside macroeconomics and equities. Core engine & API modules (`index.js`, `topic.js`, `scorer.js`, `scorers/*`, `composite.js`, `synthesizer.js`, `resolver.js`, `dedup.js`, `dag.js`, `mcp.js`, `api/*`, `sources/*`), global prompts (`config.d/prompts/*`), and generic base templates (`config.d/topics/templates/theme.json`) MUST remain 100% domain-neutral — even when fixing bugs or tuning behavior surfaced by financial/trading benchmarks. Domain-specific terminology and filtering rules belong exclusively in leaf/template configs and dedicated source adapters for that domain (`equity.json`, `sec.js`, `vix.json`, `finance.json`, `spx.json`, etc.; see [`AGENTS.md`](./AGENTS.md)).
* **Unified Topic Taxonomy & Flat Ergonomics:** Everything in Topical is modeled as a first-class Topic. Topics can be standalone, inherit from reusable blueprint templates (`is_template = 1`, e.g. `"equity"`, `"theme"`), or aggregate other topics as weighted `COMPOSITE` graphs. Topics are configured using concise top-level fields (`sources`, `themes`, `match`, `score`, `score_formula`, `extract`, `synthesize`).
* **Namespacing & Multi-Tenancy:** Topics follow `[owner/]id` namespacing (e.g. shared platform topics use bare IDs like `GRID_RELIABILITY`, `monetary_policy`, or `SPX`; user-owned topics follow `alice/NYC_GALLERIES`). Private topics (`is_public = 0`) are isolated to their owner and cannot be referenced across tenant boundaries.
* **Hybrid Pull & Streaming Ingestion (`feeds` + `AtprotoSource`/`BlueskySource`):** Persistent feed scheduling in SQLite tracks concrete `source_instance` URLs across all active scheduled topics, deduplicating shared RSS/Atom feeds and `SecSource` (`data.sec.gov/submissions`) polls on a 20s engine loop so identical endpoints tracked by multiple topics are polled once with `ETag` / `If-Modified-Since` conditional caching, `Cache-Control: max-age` floors for uncached CDN feeds, per-domain concurrency limiting (`maxPerDomain = 2`), and dynamic HTTP-driven polling caps (`max_interval_ms`: 60s on scheduled macro release feeds such as Fed/BLS/BEA/Census/EIA, 2m automatically on all `304`-capable validator-backed platform feeds and SEC EDGAR submissions, 5m on uncached platform feeds, and 15m default on user-owned feeds, with exponential HTTP error backoff up to 60m). Non-scheduled streaming adapters (`scheduled = false`, `allowDomainMatch = false`) such as `AtprotoSource` and its thin `BlueskySource` subclass (`at://`, `jetstream://`, `bsky.app/profile/...`) stay outside `db.feeds`, maintain multiplexed Jetstream WebSocket connections reconciled under `_streamLock`, persist per-endpoint cursors in `kv_store` clamped to `maxAgeMs` on every connect/reconnect, enforce public-host/no-redirect outbound guards, and still support on-demand HTTP backfill via `fetchArticles`.
* **Cached Two-Stage $O(1)$ Inverted Subscription & Theme Cross-Pollination Index (`SubscriptionIndex`):** A cached in-memory inverted index (`byInstance`, `byDomain`, `subscribersByTheme`, `activeThemes`, invalidated centrally via `invalidateSubscriptions()`) maps incoming articles in two stages: Stage 1 evaluates direct source subscribers (`matchArticle`, excluding non-domain-match streaming sources from host-level leaks) plus active theme topics (`getActiveThemeTopics`); Stage 2 cross-pollinates any matched theme topics to their subscribed downstream topics (`matchStage2`), paired with post-match in-memory IDF + recency candidate retrieval (`dedup.js`) and System-1 duplicate verification (`JevScorer.verifyDuplicateCandidates`).
* **Coalesced Reactive Pipeline & Decoupled Locks:** Initial scheduled polling runs in parallel with streaming source startup and subscription sync (`_streamLock`), incoming bursts coalesce before batch ingestion, and outbound network fetches and narrative synthesis run outside `_pipelineLock` (with synthesis serialized separately on `_synthesisLock`).
* **Single-Pass System 1 Evaluation (`Jev`) + Context-Aware Delta Scoring + Conditional System 2 Extraction (`Gemini`):**
  * **System 1 Gate & Context-Aware Rubric Scoring (`Jev`):** Evaluates each incoming article across all $K$ subscribed candidate topics in a single parallel `POST https://api.typesafe.ai/v1/systemone` request (chunked at 50 topics/call), simultaneously answering probabilistic relevance (`type: "noul"`) and 5-point catalyst rubrics (`type: "score"`).
  * **Continuous Probability-Weighted Delta Resolution:** Even though the rubric defines 5 discrete anchor points (`-1.0`, `-0.5`, `0.0`, `+0.5`, `+1.0`), `Jev` computes the expectation over its output token probability distribution (`0.00` to `4.00`), normalized to $u = (S - 2) / 2 \in [-1.0, +1.0]$ and mapped via a signed quadratic response curve ($\Delta = u \cdot |u|$) with a $|\Delta| < 0.01$ display-precision floor (`JEV_MIN_DELTA = 0.01`), while directional bucket probability mass provides `confidence`.
  * **Stateless Rubric-Driven Scoring:** Each article is evaluated statelessly on its own merits given the topic description, `Source`, `Author`, and full `Content`, where each topic's scoring rubric (`topic.score`, inherited from templates like `equity` or `theme` or defined per-topic) governs how `Source`, `Author`, and primary factual depth weight `score_delta`.
  * **System 2 Structured Extraction (`Gemini`):** Only for the small fraction of articles confirmed as matches (`noul >= threshold`) on topics that define an `extract` schema, `GeminiScorer` (`gemini-3.1-flash-lite`) extracts structured JSON entity fields (`entities`) and evaluates deterministic `score_formula` expressions.
* **Sparse Evaluation Ledger & Monotonic Cursor (`last_routed_seq`):** Only positive matches (`event = 'analyzed'`), semantic duplicates (`event = 'duplicate'`), narrative syntheses (`event = 'synthesized'`), and quarantined failures (`event = 'error'`) are written to `logs`, eliminating $O(A \times T)$ negative-log write amplification while tracking per-topic evaluation progress via `articles.rowid` (`seq`) and `topic_state.last_routed_seq`.
* **Two-Tiered Hybrid Composite Engine & Lazy Narrative Synthesis:**
  * **Tier 1 (Instant Deterministic Math Rollup):** Applies dynamic frequency-based exponential time-decay (`computeDynamicHalfLifeMs`) on leaf scores and recalculates composite scores $[-1.0 \dots +1.0]$, coverage-discounted confidence $[0.0 \dots 1.0]$, and factor attribution deterministically in a single bottom-up pass with 0 LLM token cost.
  * **Tier 2 (Topological Wave & On-Read Narrative Synthesis):** Synthesizes qualitative narratives (`thesis`, `top_drivers`) across topological DAG ranks when score drift exceeds `drift_threshold` or TTL expires, with support for lazy on-read synthesis (`lazy_synthesis` / `ensureTopicSynthesized`) so unread topics consume zero synthesis tokens.

---

## 2. System Data Flow

```mermaid
flowchart TD
	subgraph Ingestion ["1. Adaptive Feed Scheduler & Deduplication"]
		FeedsTable[("feeds (next_fetch_at, etag, avg_interval_ms, max_interval_ms)")]
		Sources["SecSource (data.sec.gov), RssSource (Per-Domain Throttled), AtprotoSource/BlueskySource (Jetstream WS), Push Webhooks"]
		Dedup["SHA-256 URL & Normalized Title/Lead Fingerprint Deduplication"]
		FeedsTable --> Sources
		Sources --> Dedup
	end

	subgraph Subscription ["2. Two-Stage O(1) Subscription & Theme Index"]
		DAG["DAG Resolver (Active Watchlists + Themes -> Active Leaf Set)"]
		SubIndex["SubscriptionIndex (byInstance, byDomain, subscribersByTheme)"]
		DAG --> SubIndex
	end

	subgraph Evaluation ["3. System 1 + System 2 Evaluation"]
		JevEval["Jev System 1 (1 Article : K Topics via /v1/systemone)"]
		Gate{"noul >= threshold?"}
		CursorAdv["Advance topic_state.last_routed_seq (0 Log Writes)"]
		GeminiExt["Conditional Gemini System 2 (Structured extract & score_formula)"]
		JevEval --> Gate
		Gate -->|"No"| CursorAdv
		Gate -->|"Yes"| GeminiExt
	end

	subgraph Rollup ["4. Math Rollup & Narrative Synthesis"]
		DecayMath["Leaf Time-Decay & Tier 1 Deterministic Composite Rollup"]
		LazySynth["Tier 2 Topological Wave / Lazy On-Read Synthesis"]
		DecayMath --> LazySynth
	end

	subgraph Storage ["5. SQLite Storage (var/data.db in Tuned WAL Mode)"]
		DB_Articles[("articles (rowid AS seq, source_instance, source_template)")]
		DB_Topics[("topics (owner_id, id)")]
		DB_TopicState[("topic_state (score, confidence, last_routed_seq)")]
		DB_Logs[("logs (sparse: analyzed, duplicate, synthesized, error)")]
	end

	subgraph Distribution ["6. Real-Time Distribution & Clients"]
		HttpServer["REST, SSE (/api/sse) & MCP Server (/api/*, /mcp)"]
		NotifyService["Notifier (Email & HMAC Webhooks)"]
		CLI["CLI (bin/cli)"]
	end

	Dedup --> DB_Articles
	DB_Articles --> SubIndex
	SubIndex -->|"K Candidate Topics"| JevEval
	GeminiExt --> DecayMath
	GeminiExt --> DB_Logs
	DecayMath --> DB_TopicState
	LazySynth --> DB_TopicState
	LazySynth --> DB_Logs
	DB_TopicState --> HttpServer
	DB_TopicState --> NotifyService
	DB_TopicState --> CLI
```

---

## 3. SQLite Storage & Schema (`var/data.db`)

Topical uses Node's built-in `node:sqlite` (`DatabaseSync`) configured in tuned Write-Ahead Logging (WAL) mode:

```sql
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -64000;
PRAGMA temp_store = MEMORY;
PRAGMA foreign_keys = ON;
```

### Tables

* **`topics`**: Registry of unified topic definitions:
  * `(owner_id, id)` Primary Key
  * `extends`: Inherited template ID (e.g. `'equity'`, `'theme'`)
  * `is_template`: Blueprint flag (`1` for templates, `0` for active leaf/composite topics)
  * `sources`: JSON array of concrete RSS/Atom URLs, streaming URIs (`at://`, `jetstream://`, `https://bsky.app/profile/<actor>[/lists/<rkey>]`), parameterized URL templates (`{tickers}`, `{keywords}`), registered source IDs, or `{ "url": "...", "max_interval_ms": 60000 }` descriptors (child `sources` replace parent template `sources`)
  * `themes`: JSON array of subscribed platform theme topic references (`owner_id = ''`, `extends = 'theme'`, e.g. `["energy", "geopolitics"]`) for Stage 2 cross-pollination routing
  * `meta`: JSON object of template parameters and metadata
  * `dependencies`: JSON weighted map for composite topics (`{"monetary_policy": -0.10, "inflation": -0.08, "VIX": -0.08}`)
  * `match` / `score` / `score_formula` / `extract` / `synthesize`: Top-level evaluation, extraction, and synthesis configuration columns
* **`topic_state`**: Current runtime state, cursor, narrative synthesis, and factor attribution:
  * `(owner_id, topic_id)` Primary Key
  * `score`: Normalized $[-1.0 \dots +1.0]$
  * `confidence`: Coverage-discounted $[0.0 \dots 1.0]$
  * `last_routed_seq`: Highest `articles.rowid` (`seq`) evaluated for this topic
  * `score_at_last_synthesis`: Baseline score at previous LLM narrative synthesis
  * `score_at_last_shift`: Baseline score at previous alert shift
  * `thesis`: High-level qualitative narrative summary
  * `top_drivers`: JSON array of active catalysts and key movers
  * `factor_attribution`: JSON breakdown of constituent weights, scores, and contributions
* **`feeds`**: Persistent adaptive feed scheduler state:
  * `url` Primary Key, `source_id`, `domain`
  * `etag`, `last_modified`: HTTP conditional cache headers
  * `avg_interval_ms`, `max_interval_ms`, `next_fetch_at`, `last_fetched_at`, `watermark_at`: Adaptive poll scheduling and cold-start watermark state (`max_interval_ms` defaults to 15m on user-owned feeds, 5m on uncached platform feeds, 2m automatically on validator-backed platform feeds, and 60s–120s when overridden per source)
  * `last_status`, `last_error`, `error_count`: Per-feed health and exponential backoff telemetry
* **`logs`**: Sparse ledger of positive matches, semantic duplicates, shifts, syntheses, and errors:
  * `event`: `'analyzed'` | `'duplicate'` | `'synthesized'` | `'error'`
  * `topic_id`, `owner_id`, `article_id`
  * `old_score`, `new_score` (exposed as canonical `score` on `/api/shifts` & `/api/logs`), `score_delta`, `confidence`, `reason`
  * `entities`: JSON object of structured entity fields extracted during Stage 2
  * `metadata_json`: Provider telemetry, latency, drift metrics, and error stack traces
* **`articles`**: Immutable document stream with monotonic `rowid` (`seq`), `source_instance`, `source_template`, and SHA-256 URL/content fingerprinting.
* **`sources`**: Registered `pull`/`push`/`stream` source definitions.
* **`kv_store`**: Small persistent metadata store (including `atproto_jetstream_cursor:<endpoint>` replay cursors).
* **`watchlists`**: Monitoring configurations (`topics`, `triggers`, `destinations`, `delivery`, and per-watchlist `topic_state` mapping `{ [qualifiedTopic]: { score, at } }` for stateful notification baselines and 7-day staggered decay check-ins).

---

## 4. State Accumulation, Time Decay & Composite Math

### Leaf Score Accumulation, Dynamic Frequency Decay & Asymptotic Rail Compression

Each scored leaf topic maintains a bounded state score $S \in (-1.0, +1.0)$ (quantized to $\pm 0.9999$ at 4 decimal places).

1. **Dynamic Frequency Half-Life ($H$):** $H$ adapts automatically to the topic's non-zero shift frequency $k$ (`score_delta != 0`) over the lookback window $W = 7\text{d}$ ($N = 10$ target shifts per half-life), exponentially damped by the silence duration $\Delta t_{\text{silence}}$ since the most recent shift ($H_{\text{silence}} = 24\text{h}$) and clamped to $[6\text{h}, 14\text{d}]$:
   $$k_{\text{eff}} = k \times 0.5^{\Delta t_{\text{silence}} / 24\text{h}}, \quad H = \text{clamp}\left(\frac{N}{k_{\text{eff}}} \cdot W,\; 6\text{h},\; 14\text{d}\right)$$
2. **Exponential Decay (`decayScore`) & Out-of-Order Age Attenuation (`applyLeafShift`):** On read (`db.topicState.get` / `db.topicState.list`) and before applying a new article at canonical event time $t = \min(t_{\text{pub}}, t_{\text{commit}})$ against previous state anchor $t_{\text{prev}}$ ($t_{\text{anchor}} = \max(t_{\text{prev}}, t)$), forward elapsed time $t_{\text{anchor}} - t_{\text{prev}}$ decays prior state linearly in bounded score space so one half-life $H$ of silence halves $|S|$, while out-of-order late arrivals ($t < t_{\text{anchor}}$) attenuate incoming $\Delta_{\text{eff}}$ over $t_{\text{anchor}} - t$ (`age_factor`) without rewinding `updated_at`:
   $$S_{\text{base}} = S_{\text{prev}} \times 0.5^{(t_{\text{anchor}} - t_{\text{prev}}) / H}, \quad \Delta_{\text{eff}} \leftarrow \Delta_{\text{eff}} \times 0.5^{(t_{\text{anchor}} - t) / H}$$
3. **Refractory Burst Dampening (`computeBurstDampedDelta`):** To prevent multi-outlet coverage of the same scheduled macro print or breaking announcement from whipsawing leaf state when distinct headlines fall below lexical deduplication similarity, each incoming raw delta $\Delta_{\text{raw}}$ at canonical article event time $t = \min(t_{\text{pub}}, t_{\text{commit}})$ on a leaf topic is scaled against decaying applied shift energy $B(t)$ accumulated over already-committed shifts within $|t - t_k| \le 4\tau$ ($\tau = 15\text{m}$, $S_0 = 0.25$):
   $$B(t) = \sum_{k} \frac{|\Delta_{\text{applied}, k}|}{S_0} \cdot 0.5^{|t - t_k|/\tau}, \quad m(t) = \frac{1}{1 + B(t)}, \quad \Delta_{\text{eff}} = m(t) \cdot \Delta_{\text{raw}}$$
   Accumulating $|\Delta_{\text{applied}, k}|$ (`logs.score_delta`) creates negative feedback ($O(\sqrt{N})$ saturation): the first breaking release lands at full strength ($m = 1.0$), subsequent spin articles in the 15–30m burst window are damped without crushing sustained directional consensus, and quiet recovery restores full sensitivity once the burst subsides.
4. **Asymptotic Latent Accumulation (`applyScoreDelta`) & Asymmetric Conviction (`applyConfidenceUpdate`):** Reinforcing and opposing effective deltas $\Delta = \Delta_{\text{eff}}$ accumulate symmetrically in unbounded $\text{atanh}$ latent space ($z_{\text{base}} = \text{atanh}(\text{clamp}(S_{\text{base}}, -0.9999, +0.9999))$) and project back via $\tanh$, preserving smooth marginal headroom near $\pm 1.0$ and exact $+\Delta / -\Delta$ reversibility without discarding excess conviction at hard rails. State `confidence` decays slowly over `MAX_HALF_LIFE_MS` ($14\text{d}$, zeroing when $S_{\text{decayed}} = 0$), preserves or lifts conviction on same-sign reinforcement ($\max(C_{\text{base}}, C_{\text{article}})$), erodes multiplicatively in latent space on opposing shifts ($C_{\text{base}} \cdot (1 - \min(1, \frac{|\Delta|}{|z_{\text{base}}|} \cdot C_{\text{article}}))$, zeroing when $S_{\text{new}} = 0$), and scales by post-crossing latent residual $\frac{|z_{\text{base}} + \Delta|}{|\Delta|} \cdot C_{\text{article}}$ on zero-crossing reversals:
   $$S_{\text{new}} = \text{clamp}(\tanh(\text{atanh}(S_{\text{base}}) + \Delta), -0.9999, +0.9999)$$
5. **Pure Absolute Baseline Thresholds & Concentration-Scaled Composite Triggers:** `score_at_last_shift` and `score_at_last_synthesis` store the exact historical scores at the time of the last shift and last narrative synthesis. Both composite `Rollup` shifts and narrative synthesis derive their threshold from a single mechanism — scaling the base `drift_threshold` ($\theta_0 = 0.10$) by Herfindahl weight concentration $s = \sqrt{\sum_i u_i^2}$ ($s = 1.0$ on leaves; $s \approx 0.20$ on a 36-constituent index like `SPX`, yielding $\theta \approx 0.02$), triggering when $|S - S_{\text{baseline}}| \ge \theta_0 \cdot s$, constituent L1 attribution turnover $\sum_i |c_{i,\text{new}} - c_{i,\text{prev}}| \ge 2 \theta_0 \cdot s$ (composites), or cumulative leaf L1 shift turnover in latent space $\sum |\text{atanh}(S_{\text{new}}) - \text{atanh}(S_{\text{old}})| \ge 1.5 \theta_0$ across $\ge 2$ material leaf shifts ($|\Delta z| \ge 0.05$, matching the `getMaterialForTopic` synthesis evidence filter) since the last synthesis (capturing both offsetting whipsaws and saturated-leaf escalations even when visible net drift stays below $\theta_0$), plus `ttl_ms` staleness for synthesis.
6. **Stateful Watchlist Baselines & 7-Day Decay Check-in:** Each watchlist tracks `topic_state[topic] = { score, at }` (seeded on watchlist creation / topic addition after rolling up composites, and updated whenever an alert dispatches). Notification `min_delta` thresholds evaluate the net score change since the watchlist's last notified score (`new_score - topic_state[topic].score`), and `checkStaleTopics` dispatches a 7-day (`WATCHLIST_MAX_SILENCE_MS`) passive time-decay check-in when an inactive topic decays by at least `min_delta` (or `0.05`).
7. **Outbound Live SSE Streaming (`GET /api/sse`) & Headless Bearer Auth (`POST /api/sessions`):** Unattended outbound daemons authenticate via named non-expiring `Bearer` API tokens (`top_...`, stored in `sessions` with distinct `id` vs `token` so `GET /api/sessions` never leaks secrets) and subscribe to `GET /api/sse?topics=...&after_id=...`. On connect, the server attaches an `Engine` `"analyzed"` listener prior to reading SQLite, replays any missed `logs` shifts (`id > after_id` / `Last-Event-ID`, `ORDER BY id ASC`) as `event: shift` first, and then streams live leaf and composite `Rollup` `event: shift` frames (`id: <log.id>`) immediately on commit alongside empty `: keepalive` comments.

### Deterministic Composite Rollup (Tier 1)

Composite topics define weighted dependencies $w_i \in [-1.0, +1.0]$ over child topics (which may themselves be leaf topics or nested composites), normalizing weights $u_i = w_i / \sum_j |w_j|$:

* **Normalized Weighted Score:**
  $$S_{\text{comp}} = \sum_{i \in \text{active}} u_i \cdot S_i$$
* **Gross Factor Energy, Internal Conflict & Cross-Sectional Dispersion:**
  $$G_{\text{comp}} = \sum_{i \in \text{active}} |u_i \cdot S_i|, \quad K_{\text{comp}} = G_{\text{comp}} - |S_{\text{comp}}|, \quad D_{\text{comp}} = \sqrt{\sum_{i \in \text{active}} |u_i| \left(\text{sgn}(u_i) S_i - S_{\text{comp}}\right)^2}$$
* **Coverage-Discounted Confidence:**
  $$C_{\text{comp}} = \left(\frac{\sum_{i \in \text{active}} |w_i| \cdot C_i}{\sum_{i \in \text{active}} |w_i|}\right) \times \left(\frac{\sum_{i \in \text{active}} |w_i|}{\sum_{j \in \text{all}} |w_j|}\right)$$

---

## 5. Direct SQLite Access (`createDb`)

Local Node.js services with filesystem access can query the database bundle directly with zero network overhead:

```javascript
import { createDb } from "./db/index.js"

const db = createDb()
await db.runMigrations()
const state = db.topicState.get("CLEAN_ENERGY", "")

console.log(`Score: ${state.score} (Confidence: ${state.confidence})`)
console.log("Drivers:", state.top_drivers)
console.log("Attribution:", state.factor_attribution)
```
