# Sentinel Unified Topic & Composite Intelligence Engine

Sentinel is an autonomous, multi-tenant, dependency-aware financial intelligence and stateful narrative synthesis engine.

---

## 1. Core Architectural Pillars

* **Unified Topic Taxonomy:** Everything is modeled as a first-class Topic across four standardized base types: `EQUITY`, `MACRO`, `COMPOSITE`, and `CUSTOM`.
* **Namespacing & Multi-Tenancy:** Topics follow `[owner/]id` namespacing (e.g. shared topics are simply `NVDA` or `SPX`; tenant topics follow `alice/TECH_BASKET`). Private topics (`is_public = 0`) are restricted to their owner and cannot be referenced across tenant boundaries.
* **Edge-Native Local Vector Router:** Uses in-process quantized INT8 ONNX embeddings (`Xenova/all-MiniLM-L6-v2`) to route incoming articles against dynamic topic semantic profiles with 0 cloud LLM token cost and sub-20ms inference latency.
* **Continuous `relevance_threshold` Hierarchy:** Resolves semantic relevance matching thresholds through a 3-tier fallback chain:
  $$\text{Topic Config} \to \text{Type Config} \to \text{Engine Default}$$
* **Pure Relational Composites:** `COMPOSITE` topics are purely relational aggregators and never ingest raw news directly. Direct market context is represented by companion leaf topics (e.g. `SPX_DIRECT`).
* **Two-Tiered Hybrid Composite Engine:**
  * **Tier 1 (Instant Deterministic Math Rollup):** Recalculates numerical scores $[-1.0 \dots +1.0]$, coverage-discounted confidence $[0.0 \dots 1.0]$, and factor attribution deterministically in a single bottom-up pass with 0 LLM token cost.
  * **Tier 2 (Level-by-Level Topological Wave LLM Thesis Synthesis):** Narrative synthesis runs at the end of ingestion cycles for dirty composites partitioned by topological rank ($\text{rank} = 1 + \max(\text{rank}(v))$ for composite dependencies). Lower-rank composites commit narrative updates before higher-rank composites synthesize, guaranteeing zero stale constituent context. Triggers on initial registration (`score_at_last_synthesis IS NULL`), on score drift $\ge 0.10$, on constituent `CRITICAL`/`MAJOR` shifts, or when max staleness TTL exceeds 24h.
* **Dynamic Factor Attribution & True Baseline Mover Tracking:** Composites compute instantaneous constituent contributions ($\text{contribution}_i = w_i' S_i$) and window net impact ($\text{impact}_i = w_i' \Delta S_i(t)$, default 24h lookback) against historical shift event baselines.

---

## 2. Architecture & Data Flow

```mermaid
flowchart TD
    subgraph Ingestion ["1. Ingestion & Deduplication"]
        Feeds["Finnhub, SEC EDGAR, StockTwits, RSS"]
        Dedup["Dual-Layer SHA-256 Deduplication"]
        Feeds --> Dedup
    end

    subgraph DependencyTree ["2. Topic & DAG Graph"]
        Active["Active Watched Topics (e.g. SPX, alice/PORTFOLIO)"]
        DAG["DAG Resolver (Acyclicity, Rank Calculation, Leaf Union)"]
        Leaves["Active Leaf Set (Union of Leaves: NVDA, FED_RATES, SPX_DIRECT)"]
        Active --> DAG
        DAG --> Leaves
    end

    subgraph Routing ["3. Local Vector Router (0 API Cost)"]
        PrimaryRoute["Deterministic Primary Route (SEC, Finnhub Tickers)"]
        CrossCheck["Keyword Pre-Screen & Candidate Union"]
        LocalVector["Edge Vector Engine (all-MiniLM-L6-v2 ONNX)"]
        RelevanceGate{"Cosine Similarity >= relevance_threshold?"}
        Leaves --> CrossCheck
        Leaves --> LocalVector
        LocalVector --> RelevanceGate
    end

    subgraph Pipeline ["4. Three-Stage Pipeline"]
        Stage1["Stage 1: Routing (Vector / LLM Relevance Gate)"]
        Stage2["Stage 2: Analysis (Serial Article Evaluation & Entity Extraction)"]
        Stage3["Stage 3: Synthesis (Tier 1 Math Rollup & Tier 2 Narrative Synthesis)"]
        Stage1 --> Stage2
        Stage2 --> Stage3
    end

    subgraph Storage ["5. SQLite Storage (data.db in WAL mode)"]
        DB_Topics[("topics (owner_id, id)")]
        DB_TopicState[("topic_state (owner_id, topic_id)")]
        DB_Logs[("logs (unified ledger: routing, analysis, synthesis, error)")]
        DB_Articles[("articles (immutable stream)")]
    end

    subgraph Distribution ["6. Real-Time Distribution & Clients"]
        WsServer["WebSocket Server (ws.js)"]
        HttpServer["HTTP API (server.js, mcp.js)"]
        NotifyService["Notifier (notify.js: Email, Webhook, WS)"]
        CLI["Direct SQLite CLI (bin/cli)"]
    end

    Dedup --> DB_Articles
    DB_Articles --> PrimaryRoute
    DB_Articles --> CrossCheck
    CrossCheck -->|"Candidate Set"| LocalVector
    CrossCheck -->|"Zero Candidates"| Stage1
    PrimaryRoute --> Stage1
    RelevanceGate -->|"Matched Topics"| Stage1
    Stage1 --> DB_Logs
    Stage2 --> DB_TopicState
    Stage2 --> DB_Logs
    Stage3 --> DB_TopicState
    Stage3 --> DB_Logs
    DB_TopicState --> WsServer
    DB_Logs --> WsServer
    DB_TopicState --> HttpServer
    DB_Logs --> HttpServer
    DB_TopicState --> NotifyService
    DB_Logs --> NotifyService
    DB_TopicState --> CLI
    DB_Logs --> CLI
```

---

## 3. Database Schema

Operates on `var/data.db` (or custom `$DB_PATH`) in SQLite WAL mode:

* **`topics`**: Registry of unified topic definitions:
  * `(owner_id, id)` Primary Key
  * `extends`: Inherited template ID (e.g. `'EQUITY'`, `'MACRO'`)
  * `is_template`: Blueprint flag (`1` for templates, `0` for leaf/composite topics)
  * `meta`: Domain-specific metadata dictionary (e.g. `tickers`, `cik`, `sector`)
  * `keywords`: Array of search keywords
  * `dependencies`: Weighted map for composite topics (`{"NVDA": 0.4, "FED_RATES": -0.2}`)
  * `routing`: Stage 1 routing matching criteria (`match`), threshold, and max words
  * `analysis`: Stage 2 relevancy (`match`), score delta rubric (`score_delta`), entity extraction (`extract`), and math formula (`score_formula`)
  * `synthesis`: Stage 3 narrative prompt directives (`prompt`), drift thresholds, and TTL
* **`topic_state`**: Current active score state, narrative synthesis, and factor attribution:
  * `(owner_id, topic_id)` Primary Key
  * `score`: Normalized $[-1.0 \dots +1.0]$
  * `confidence`: Coverage-discounted $[0.0 \dots 1.0]$
  * `score_at_last_synthesis`: Baseline score at previous LLM narrative synthesis
  * `score_at_last_shift`: Baseline score at previous alert shift
  * `thesis_summary`: High-level qualitative narrative summary
  * `top_drivers`: Active catalysts and key movers
  * `factor_attribution`: JSON breakdown of constituent weights, scores, and contributions
* **`logs`**: Unified system-wide ledger of events:
  * `event`: `'routing'` | `'analysis'` | `'synthesis'` | `'error'`
  * `topic_id`, `owner_id`: Qualified topic target
  * `article_id`: Associated article identifier (if applicable)
  * `matched`: 0 | 1 routing decision flag
  * `old_score`, `new_score`, `score_delta`, `confidence`, `reason`
  * `entities_json`: Structured entity extraction payload
  * `metadata_json`: Provider telemetry, token usage, drift metrics, and error stack traces
* **`articles`**: Decoupled, immutable raw news stream with SHA-256 URL and content fingerprinting.
* **`sources`**: Decoupled information streams for push and pull ingestion.
* **`watchlists`**: 4-section monitoring configurations (`topics`, `triggers`, `destinations`, `delivery`).

---

## 4. Command-Line Interface (`bin/cli`)

### Topic Inspection & Factor Attribution Breakdown

Inspect a composite topic with live narrative, active catalysts, and constituent mover impact:

```bash
bin/cli --topic SPX --window 24h
```

Output:

```text
================================================================================
TOPIC: SPX (COMPOSITE) | Score: +0.34 (Confidence: 88%)
================================================================================
Thesis Summary:
  Broad market sentiment remains moderately bullish driven by AI semiconductor
  earnings, though rising rate expectations continue to provide headwind.

Top Narrative Catalysts:
  • NVDA Q2 Earnings Beat (+0.25 contribution)
  • Hawkish FOMC Rate Outlook (-0.11 contribution)

Constituent Factor Attribution & 24h Movers:
  Constituent         Weight    Score    Contrib    24h Shift   24h Net Impact
  ----------------------------------------------------------------------------
  NVDA                +31.3%    +0.80    +0.250     +0.15       +0.047  ▲ MOST BULLISH
  SPX_DIRECT          +25.0%    +0.20    +0.050     +0.05       +0.013
  MSFT                +25.0%    +0.40    +0.100      0.00        0.000
  FED_RATES           -18.7%    +0.60    -0.113     +0.20       -0.038  ▼ MOST BEARISH
  ----------------------------------------------------------------------------
  Composite Score:    +0.34 | Updated: 8/17/2026, 3:00:00 PM
================================================================================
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
    "AMD": 0.4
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

## 5. Real-Time Streaming & Client Integration

### WebSocket Real-Time Stream (`/ws`)

Connect to the WebSocket server to receive live shift notifications, score updates, and thesis evaluations:

```javascript
import { WebSocket } from "ws"

const ws = new WebSocket("ws://localhost:8080/ws")

ws.on("open", function () {
	// 1. Authenticate with session token or admin API key
	ws.send(JSON.stringify({ action: "auth", token: process.env.ADMIN_API_KEY }))

	// 2. Subscribe to desired topics
	ws.send(JSON.stringify({ action: "subscribe", topics: ["SPX", "NVDA"] }))
})

ws.on("message", function (data) {
	const message = JSON.parse(data.toString())
	if (message.event === "analyzed" || message.event === "synthesized") {
		console.log(`[ALERT] ${message.topic}: Delta ${message.score_delta > 0 ? "+" : ""}${message.score_delta} (Score: ${message.score})`)
		console.log(`Reason: ${message.reason || message.thesis_summary}`)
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

## 6. Environment Configuration

The engine reads configuration from `.env` or the process environment:

* `APP_NAME`: Application display name for UI, MCP prompts, and alerts (e.g. `Sentinel`).
* `APP_URL`: Base HTTP URL for the service (default `http://localhost:8080`).
* `ADMIN_API_KEY`: Master API key for administrative authentication.
* `GEMINI_API_KEY`: API key for Gemini inference when using Gemini scorer, router, or synthesizer.
* `SCORER_PROVIDER`: Sentiment scoring provider (`native`, `gemini`, or `mock`, default `native`).
* `SYNTHESIZER_PROVIDER`: Narrative thesis synthesis provider (`native`, `gemini`, or `mock`, default `native`).
* `ROUTER_PROVIDER`: Ingestion router provider (`vector`, `native`, `gemini`, or `mock`, default `vector`).
* `SCORER_ENDPOINT`: HTTP completions endpoint for native inference (default `http://127.0.0.1:5347/v1/chat/completions`).
* `FINNHUB_API_KEY`: Finnhub financial market news API key.
* `SEC_USER_AGENT`: User-Agent header for SEC EDGAR 8-K feeds (e.g. `admin@localhost`).
