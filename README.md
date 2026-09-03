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
        Feeds["Finnhub, SEC EDGAR, Reddit, StockTwits, RSS"]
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

    subgraph Pipeline ["4. Three-Stage Evaluation Pipeline"]
        Stage1["Stage 1: Batch Leaf Scoring (Intra-topic Serial, Inter-topic Concurrent)"]
        Stage2["Stage 2: Single Bottom-Up Tier 1 Math Rollup (Transaction)"]
        Stage3["Stage 3: Level-by-Level Tier 2 Wave Synthesis (Wave 1 -> Wave 2 -> ...)"]
        Stage1 --> Stage2
        Stage2 --> Stage3
    end

    subgraph Storage ["5. SQLite Storage (data.db in WAL mode)"]
        DB_Topics[("topics (owner_id, id)")]
        DB_Theses[("theses (owner_id, topic_id)")]
        DB_Logs[("evaluation_logs & shift_events")]
        DB_Articles[("articles (immutable stream)")]
    end

    subgraph Broadcast ["6. IPC Unix RPC & Clients"]
        SocketServer["Unix Socket Server (sentinel.sock)"]
        CLI["CLI Tool (bin/sentinel)"]
        Bridge["Client Bridge (intelligence/sentinel.js)"]
        Notify["Notification Service (bin/notify)"]
    end

    Dedup --> DB_Articles
    DB_Articles --> PrimaryRoute
    DB_Articles --> CrossCheck
    CrossCheck -->|"Candidate Set"| LocalVector
    CrossCheck -->|"Zero Candidates"| Stage1
    PrimaryRoute --> Stage1
    RelevanceGate -->|"Matched Topics"| Stage1
    Stage1 --> DB_Theses
    Stage1 --> DB_Logs
    Stage2 --> DB_Theses
    Stage2 --> DB_Logs
    Stage3 --> DB_Theses
    Stage3 --> DB_Logs
    DB_Theses --> SocketServer
    DB_Logs --> SocketServer
    SocketServer --> CLI
    SocketServer --> Bridge
    SocketServer --> Notify
```

---

## 3. Database Schema

Operates on `var/data.db` (or custom `$DB_PATH`) in SQLite WAL mode:

* **`topics`**: Registry of unified topic definitions:
  * `(owner_id, id)` Primary Key
  * `type`: `'EQUITY' | 'MACRO' | 'COMPOSITE' | 'CUSTOM'`
  * `queries_json`: Generic query definitions for leaves (`{"tickers": [...], "keywords": [...]}`)
  * `dependencies_json`: Weighted map for composites (`{"NVDA": 0.4, "FED_RATES": -0.2}`)
  * `prompts_json`: Topic-level routing and scoring prompt overrides
  * `config_json`: Metadata (e.g. `relevance_threshold`, `normalize_weights`, `llm_drift_threshold`, `synthesis_ttl_ms`)
* **`theses`**: Current score state, narrative synthesis, and factor attribution:
  * `(owner_id, topic_id)` Primary Key
  * `score`: Normalized $[-1.0 \dots +1.0]$
  * `confidence`: Coverage-discounted $[0.0 \dots 1.0]$
  * `score_at_last_synthesis`: Baseline score at previous LLM narrative synthesis
  * `thesis_summary`: High-level narrative summary
  * `top_drivers`: Active catalysts and key movers
  * `factor_attribution`: JSON breakdown of constituent weights, scores, and contributions
* **`shift_events`**: Immutable ledger of score shifts and significance thresholds (`CRITICAL`, `MAJOR`, `MODERATE`, `LOW`, `ROLLUP`).
* **`evaluation_logs`**: Detailed log mapping articles to scored topics with delta and rationale.
* **`articles`**: Decoupled, immutable raw news stream with SHA-256 URL and content fingerprinting.

---

## 4. Command-Line Interface (`bin/sentinel`)

### Topic Inspection & Factor Attribution Breakdown

Inspect a composite topic with live narrative, active catalysts, and constituent mover impact:

```bash
bin/sentinel --topic SPX --window 24h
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
bin/sentinel --topics
```

### Running the Background Daemon

```bash
bin/sentinel --daemon --topic SPX,NVDA,FED_RATES
```

### Registering / Updating Topics

```bash
bin/sentinel --set-topic '{
  "id": "AI_CHIPS",
  "name": "Semiconductor AI Basket",
  "type": "COMPOSITE",
  "dependencies_json": {
    "NVDA": 0.6,
    "AMD": 0.4
  }
}'
```

### Viewing Built-in Types & Default Prompts

```bash
bin/sentinel --types
```

### Recomposing Composite Historical Timeline

Reconstruct a composite topic's scores, shift events, narrative thesis, and multi-topic damping across its dependency subtree from raw article history:

```bash
bin/sentinel --recompose SPX [--min-delta 0.02] [--json]
```

---

## 5. Programmatic Client API (`intelligence/sentinel.js`)

Connect to Sentinel from any strategy or Node.js service:

```javascript
import { SentinelBridge } from "./intelligence/sentinel.js"

const bridge = new SentinelBridge()

// 1. Direct zero-latency SQLite query
const thesis = bridge.getLatestThesis("SPX")
console.log(`SPX Score: ${thesis.score} (Confidence: ${thesis.confidence})`)
console.log(`Attribution:`, thesis.factor_attribution)

// 2. Real-time Unix socket event listener
bridge.connectSocket()

bridge.on("connect", async function() {
	console.log("Connected to Sentinel RPC socket")
	const res = await bridge.watchTopics(["SPX", "NVDA"])
	console.log("Active Watched Topics:", res.watched)
})

bridge.on("shift_event", function(shift) {
	console.log(`[ALERT] ${shift.topic_id} shifted: ${shift.old_score} -> ${shift.new_score} (${shift.significance})`)
	console.log(`Summary: ${shift.summary}`)
})
```

## 6. Environment Configuration

Sentinel reads configuration from `.env` or the process environment:

* `GEMINI_API_KEY`: API key for Gemini inference when using Gemini scorer or synthesizer.
* `SENTINEL_SCORER_PROVIDER`: Sentiment scoring provider (`native` or `gemini`, default `native`).
* `SENTINEL_SYNTHESIZER_PROVIDER`: Narrative thesis synthesis provider (`native` or `gemini`, default `native`).
* `SENTINEL_SCORER_ENDPOINT`: HTTP completions endpoint for native inference (default `http://127.0.0.1:5347/v1/chat/completions`).
* `FINNHUB_API_KEY`: Finnhub financial market news API key.
* `SEC_USER_AGENT`: User-Agent header for SEC EDGAR 8-K feeds (e.g. `SentinelBot admin@example.com`).
