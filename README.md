# Topical Unified Topic & Composite Intelligence Engine

Topical is an autonomous, multi-tenant, dependency-aware quantitative intelligence and stateful narrative synthesis engine designed to scale to 10,000+ topics on a single node.

---

## 1. Core Architectural Pillars

* **Unified Topic Taxonomy & Flat Ergonomics:** Everything is modeled as a first-class Topic across standardized base templates (`EQUITY`, `MACRO`) as well as relational `COMPOSITE` and standalone custom topics. Topics can be configured using concise top-level fields (`sources`, `match`, `score_delta`, `score_formula`, `decay`, `extract`, `max_words`, `synthesis`) or nested stage blocks.
* **Namespacing & Multi-Tenancy:** Topics follow `[owner/]id` namespacing (e.g. shared platform topics are `NVDA` or `SPX`; tenant topics follow `alice/TECH_BASKET`). Private topics (`is_public = 0`) are restricted to their owner and cannot be referenced across tenant boundaries.
* **Deduplicated Adaptive Feed Scheduler (`feeds`):** Persistent feed scheduling in SQLite tracks concrete `source_instance` URLs across all active topics, deduplicating shared RSS/Atom feeds so identical feeds tracked by multiple users are polled once with `ETag` / `If-Modified-Since` caching, per-domain concurrency limiting, and adaptive polling intervals (60s–3600s + exponential error backoff).
* **$O(1)$ Inverted Subscription Index (`SubscriptionIndex`):** An in-memory inverted index (`byInstance`, `byTemplate`, `byDomain`) maps incoming articles to their subscribed leaf topics in $O(1)$ time with zero SQLite queries, paired with zero-dependency token + bigram shingle semantic deduplication.
* **Single-Pass System 1 Evaluation (`Jev`) + Conditional System 2 Extraction (`Gemini`):**
  * **System 1 Gate & Rubric Scoring (`Jev`):** Evaluates each incoming article across all $K$ subscribed candidate topics in a single parallel `POST https://api.typesafe.ai/v1/systemone` request (chunked at 50 topics/call), simultaneously answering probabilistic relevance (`type: "noul"`) and 5-point catalyst score rubrics (`type: "score"`).
  * **System 2 Structured Extraction (`Gemini`):** Only for the small fraction of articles confirmed as matches (`noul >= threshold`) on topics that define an `extract` schema, `GeminiScorer` (`gemini-3.1-flash-lite`) extracts structured JSON entity fields (`entities`) and evaluates deterministic `score_formula` expressions.
* **Sparse Routing Ledger & Monotonic Cursor (`last_routed_seq`):** Only positive matches (`matched = 1`) are written to `logs`, eliminating $O(A \times T)$ negative-log write amplification while tracking per-topic evaluation progress via `articles.rowid` (`seq`) and `topic_state.last_routed_seq`.
* **Two-Tiered Hybrid Composite Engine & Lazy Narrative Synthesis:**
  * **Tier 1 (Instant Deterministic Math Rollup):** Applies exponential time-decay (`decay`) on leaf scores and recalculates composite scores $[-1.0 \dots +1.0]$, coverage-discounted confidence $[0.0 \dots 1.0]$, and factor attribution deterministically in a single bottom-up pass with 0 LLM token cost.
  * **Tier 2 (Topological Wave & On-Read Narrative Synthesis):** Synthesizes qualitative narratives (`thesis`, `top_drivers`) across topological DAG ranks when score drift exceeds `drift_threshold` or TTL expires, with support for lazy on-read synthesis (`lazy_synthesis` / `ensureTopicSynthesized`) so unwatched or unread topics consume zero synthesis tokens.

---

## 2. Architecture & Data Flow

```mermaid
flowchart TD
	subgraph Ingestion ["1. Adaptive Feed Scheduler & Deduplication"]
		FeedsTable[("feeds (next_fetch_at, etag, avg_interval_ms)")]
		Sources["RssSource (Per-Domain Throttled), Finnhub, SEC EDGAR, StockTwits"]
		Dedup["SHA-256 URL/Content + Shingle Semantic Deduplication"]
		FeedsTable --> Sources
		Sources --> Dedup
	end

	subgraph Subscription ["2. O(1) Inverted Subscription Index"]
		DAG["DAG Resolver (Active Watchlists -> Active Leaf Set)"]
		SubIndex["SubscriptionIndex (byInstance, byTemplate, byDomain)"]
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
		DB_Logs[("logs (sparse: matched=1 routing, analysis, synthesis, error)")]
	end

	subgraph Distribution ["6. Real-Time Distribution & Clients"]
		WsServer["WebSocket Server (/ws)"]
		HttpServer["REST & MCP Server (/api/*, /mcp)"]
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
	DB_TopicState --> WsServer
	DB_TopicState --> HttpServer
	DB_TopicState --> NotifyService
	DB_TopicState --> CLI
```

---

## 3. Database Schema

Operates on `var/data.db` (or custom `$DB_PATH`) in tuned SQLite WAL mode (`synchronous = NORMAL`, `cache_size = -64000`, `temp_store = MEMORY`):

* **`topics`**: Registry of unified topic definitions:
  * `(owner_id, id)` Primary Key
  * `extends`: Inherited template ID (e.g. `'EQUITY'`, `'MACRO'`)
  * `is_template`: Blueprint flag (`1` for templates, `0` for leaf/composite topics)
  * `sources`: Array of concrete RSS/Atom URLs, URL templates (`{tickers}`, `{keywords}`), or registered source IDs (`sec`, `finnhub_general`, `finnhub_company`, `stocktwits`)
  * `meta`: Domain-specific template parameters and metadata (e.g. `tickers`, `keywords`)
  * `dependencies`: Weighted map for composite topics (`{"NVDA": 0.4, "FED_RATES": -0.2}`)
  * `routing` / `analysis` / `synthesis`: Pipeline configuration (automatically synchronized with top-level `match`, `score_delta`, `score_formula`, `decay`, `extract`, `max_words`)
* **`topic_state`**: Current active score state, cursor, narrative synthesis, and factor attribution:
  * `(owner_id, topic_id)` Primary Key
  * `score`: Normalized $[-1.0 \dots +1.0]$
  * `confidence`: Coverage-discounted $[0.0 \dots 1.0]$
  * `last_routed_seq`: Highest `articles.rowid` (`seq`) evaluated for this topic
  * `score_at_last_synthesis`: Baseline score at previous LLM narrative synthesis
  * `score_at_last_shift`: Baseline score at previous alert shift
  * `thesis`: High-level qualitative narrative summary
  * `top_drivers`: Active catalysts and key movers
  * `factor_attribution`: JSON breakdown of constituent weights, scores, and contributions
* **`feeds`**: Persistent adaptive feed scheduler state:
  * `url` Primary Key, `source_id`, `domain`
  * `etag`, `last_modified`: HTTP conditional cache headers
  * `avg_interval_ms`, `next_fetch_at`, `last_fetched_at`: Adaptive poll scheduling state
  * `last_status`, `last_error`, `error_count`: Per-feed health and backoff telemetry
* **`logs`**: Sparse, system-wide ledger of positive matches, shifts, syntheses, and errors:
  * `event`: `'routing'` (`matched = 1` only) | `'analysis'` | `'synthesis'` | `'error'`
  * `topic_id`, `owner_id`, `article_id`
  * `old_score`, `new_score`, `score_delta`, `confidence`, `reason`
  * `entities`: Structured entity extraction payload
  * `metadata_json`: Provider telemetry, token usage, drift metrics, and error stack traces
* **`articles`**: Immutable news stream with monotonic `rowid` (`seq`), `source_instance`, `source_template`, and SHA-256 URL/content fingerprinting.
* **`sources`**: Registered push/pull source definitions.
* **`watchlists`**: 4-section monitoring configurations (`topics`, `triggers`, `destinations`, `delivery`).

---

## 4. Topic Definition Syntax

Leaf topics can be defined using concise top-level fields:

### Scored Topic (Sentiment & Price-Impact Tracking)

```json
{
	"id": "NVDA_AI_DEMAND",
	"name": "NVIDIA AI Demand & Customers",
	"sources": [
		"https://news.google.com/rss/search?q=%22NVIDIA%22+(%22GPU+demand%22+OR+%22AI+capex%22+OR+deployment)"
	],
	"match": "Articles reporting concrete developments in hyperscaler AI infrastructure demand, GPU orders, deployments, or cancellations affecting NVIDIA.",
	"score_delta": "Score +1.0 for major quantified GPU commitments or accelerating deployments; +0.5 for moderate expansion; 0 for noise; -0.5 for delays; -1.0 for major order cancellations.",
	"decay": "14d",
	"extract": {
		"customer": "string",
		"demand_event": "string",
		"amount": "string"
	},
	"synthesis": {
		"prompt": "Synthesize the current NVIDIA AI demand trajectory using quantified customer commitments first."
	}
}
```

### Entity Radar / Lead-Gen Topic (Unscored Extraction)

Omit `score_delta` to run a pure semantic filter + structured table extractor:

```json
{
	"id": "NYC_RE_PROJECTS",
	"name": "New Real Estate Projects NYC",
	"sources": [
		"https://newyorkyimby.com/feed/",
		"https://www.brownstoner.com/feed/"
	],
	"match": "Reports on specific real estate developments or major renovations in Manhattan, Queens, or Brooklyn with active project milestones.",
	"extract": {
		"project_name": "Building or project name",
		"address": "Street address, neighborhood, and NYC borough",
		"developer": "Developer, sponsor, or owner",
		"architect": "Architecture firm",
		"current_stage": "Permit filing | Groundbreaking | Topping out | Nearing completion"
	}
}
```

---

## 5. Command-Line Interface (`bin/cli`)

### Topic Inspection & Factor Attribution Breakdown

Inspect a composite topic with live narrative, active catalysts, and constituent mover impact:

```bash
bin/cli --topic SPX --window 24h
```

### Listing Registered Topics

```bash
bin/cli --topics
```

### Running All-in-One Daemon & Server

```bash
bin/cli --serve --port 8080
```

### Running Background Ingestion Daemon Only

```bash
bin/cli --daemon --topics SPX,NVDA,FED_RATES
```

### Registering / Updating Topics

```bash
bin/cli --set-topic '{
	"id": "AI_CHIPS",
	"name": "Semiconductor AI Basket",
	"dependencies": {
		"NVDA": 0.6,
		"AVGO": 0.4
	}
}'
```

### Viewing Built-in Templates & Stages

```bash
bin/cli --templates
```

### Recomposing Composite Historical Timeline

Reconstruct a composite topic's scores, shift events, narrative thesis, and multi-topic damping across its dependency subtree from raw article history:

```bash
bin/cli --recompose SPX [--min-delta 0.02] [--json]
```

---

## 6. Real-Time Streaming & Client Integration

### WebSocket Real-Time Stream (`/ws`)

Connect to the WebSocket server to receive live shift notifications, score updates, and thesis evaluations:

```javascript
import { WebSocket } from "ws"

const ws = new WebSocket("ws://localhost:8080/ws")

ws.on("open", function () {
	ws.send(JSON.stringify({ action: "auth", token: process.env.ADMIN_API_KEY }))
	ws.send(JSON.stringify({ action: "subscribe", topics: ["SPX", "NVDA"] }))
})

ws.on("message", function (data) {
	const message = JSON.parse(data.toString())
	if (message.event === "analyzed" || message.event === "synthesized") {
		console.log(`[ALERT] ${message.topic}: Delta ${message.score_delta > 0 ? "+" : ""}${message.score_delta} (Score: ${message.score})`)
		console.log(`Reason: ${message.reason || message.thesis}`)
	}
})
```

### Direct SQLite Access (`Store`)

For local services with direct filesystem access, query the database with zero network overhead:

```javascript
import { Store } from "./store.js"

const store = new Store()
const state = store.topicState.get("SPX", "")

console.log(`SPX Score: ${state.score} (Confidence: ${state.confidence})`)
console.log("Attribution:", state.factor_attribution)
```

---

## 7. Environment Configuration

The engine reads configuration from `.env` or the process environment:

* `APP_NAME`: Application display name for UI, MCP prompts, and alerts (e.g. `Topical`).
* `APP_URL`: Base HTTP URL for the service (default `http://localhost:8080`).
* `ADMIN_API_KEY`: Master API key for administrative authentication.
* `TYPESAFE_API_KEY`: API key for TypeSafe AI's `Jev` System 1 model (`https://api.typesafe.ai/v1/systemone`).
* `TYPESAFE_MODEL`: Jev model identifier (default `jev-latest`).
* `GEMINI_API_KEY`: API key for Gemini System 2 structured entity extraction (`extract`) and narrative synthesis (`Synthesizer`).
* `ROUTER_PROVIDER`: Ingestion router provider (`jev`, `gemini`, or `mock`, default `jev`).
* `SCORER_PROVIDER`: Article evaluation provider (`jev`, `gemini`, or `mock`, default `jev`).
* `SYNTHESIZER_PROVIDER`: Narrative thesis synthesis provider (`gemini` or `mock`, default `gemini`).
* `FINNHUB_API_KEY`: Finnhub financial market news API key.
* `SEC_USER_AGENT`: User-Agent header for SEC EDGAR 8-K feeds (e.g. `TopicalBot admin@localhost`).
