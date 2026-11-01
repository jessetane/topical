# Topical

Topical turns messy, continuous information streams—RSS feeds, news wires, regulatory filings, and webhooks—into structured, stateful topics you can query, combine, and alert on.

Instead of reading raw feeds or writing one-off scrapers, you define **Topics** in plain JSON: what sources to watch, what counts as relevant, what structured fields to extract, or how new events should shift a running score and narrative summary.

---

## What Can You Build With It?

Because everything in Topical is just a topic configuration, the same engine supports very different workflows:

* **Local Event & Cultural Radars:** Watch neighborhood blogs, museum calendars, and arts publications to extract upcoming gallery openings, venue addresses, and dates into a clean table.
* **Commercial Lead Generation:** Monitor urban planning feeds and permit wires for new construction filings, extracting project names, developers, architects, and project stages.
* **Supply Chain & Infrastructure Monitoring:** Track logistics feeds, port updates, and energy grid bulletins for disruptions, maintaining an evolving directional health score (`-1.0` to `+1.0`) and active thesis.
* **Brand, Policy & Regulatory Tracking:** Follow agency dispatches, legislative trackers, and press releases to get notified only when material policy shifts or product incidents occur.
* **Multi-Factor Composite Indices:** Combine any number of leaf topics into weighted parent topics (for example, rolling up `SOLAR_PROJECTS`, `GRID_PERMITTING`, and `BATTERY_COSTS` into a single `CLEAN_ENERGY_OUTLOOK` index) with automatic factor attribution.

---

## How It Works

1. **Ingest:** Topical polls RSS/Atom feeds on an adaptive schedule (or accepts push webhooks) and deduplicates stories by URL, content hash, and text similarity.
2. **Match & Evaluate:** Each new article is evaluated in two stages against direct source subscribers and active theme topics (cross-pollinating matched themes to subscribed downstream topics):
   * **Filter (`match`):** Checks whether the article actually meets the topic's relevance criteria.
   * **Score (`score_delta` / `score_formula`):** *(Optional)* Scores net-new developments from `-1.0` to `+1.0`. Scores naturally decay toward neutral over a dynamic half-life (`6h` to `14d`) scaled to the topic's matched article velocity.
   * **Extract (`extract`):** *(Optional)* Pulls structured JSON fields (names, dates, locations, amounts) out of matching articles.
3. **Synthesize & Roll Up:** When a topic's score shifts materially, Topical updates its human-readable narrative (`thesis` and `top_drivers`) and immediately recalculates any parent **Composite Topics** that depend on it.
4. **Deliver:** Query state anytime via the Web UI, REST API, CLI, or Model Context Protocol (MCP), or subscribe via **Watchlists** for real-time WebSocket events, email digests, and signed webhooks.

> For a deep dive into the single-pass `Jev` System 1 + `Gemini` System 2 pipeline, SQLite WAL schema, $O(1)$ subscription index, and composite math, see **[`ARCHITECTURE.md`](./ARCHITECTURE.md)**.

---

## Defining Topics

Topics can be created via the CLI, REST API, or MCP tools using simple top-level fields.

### Example 1: Structured Entity Radar (No Scoring Needed)

Omit `score_delta` when you just want a semantic filter that turns unstructured articles into structured records:

```json
{
	"id": "NYC_ART_OPENINGS",
	"name": "NYC Gallery & Exhibition Openings",
	"sources": [
		"https://www.artforum.com/feed/",
		"https://hyperallergic.com/feed/"
	],
	"match": "Announcements or reviews of specific upcoming or newly opened art gallery exhibitions in New York City.",
	"extract": {
		"exhibition_title": "Title of the show or exhibition",
		"artist": "Featured artist(s)",
		"gallery_name": "Name of the gallery or museum",
		"neighborhood": "NYC neighborhood or borough",
		"opening_date": "Opening or run dates if mentioned"
	}
}
```

### Example 2: Scored Topic (Directional Trend & Narrative)

Add `score_delta` (and optional `themes` subscriptions) when you want to track whether conditions for a topic are improving or deteriorating over time:

```json
{
	"id": "GRID_RELIABILITY",
	"name": "Regional Power Grid Reliability",
	"sources": [
		"https://www.utilitydive.com/feeds/news/"
	],
	"themes": [
		"oil_energy"
	],
	"match": "Reports on transmission capacity, grid interconnect queues, transformer supply, or blackout risks.",
	"score_delta": "Score +1.0 for major new transmission approvals or capacity additions; +0.5 for moderate grid upgrades; 0 for routine commentary; -0.5 for interconnection delays; -1.0 for severe outages or capacity shortfalls.",
	"synthesis": {
		"prompt": "Summarize the current state of regional grid reliability and the primary infrastructure bottlenecks or upgrades driving it."
	}
}
```

### Example 3: Composite Topic (Multi-Factor Rollup)

Combine existing topics using weighted `dependencies` to track a broader theme without re-ingesting feeds:

```json
{
	"id": "INFRASTRUCTURE_HEALTH",
	"name": "Infrastructure & Logistics Index",
	"dependencies": {
		"GRID_RELIABILITY": 0.5,
		"PORT_CONGESTION": -0.3,
		"FREIGHT_CAPACITY": 0.2
	}
}
```

---

## Quickstart & CLI (`bin/cli`)

### 1. Start the Server & Background Daemon

```bash
bin/cli --serve --port 8080
```

This starts the HTTP server, WebSocket stream (`/ws`), MCP endpoint (`/mcp`), and background feed ingestion loop.

### 2. Create or Update a Topic

```bash
bin/cli --set-topic '{
	"id": "GRID_RELIABILITY",
	"name": "Regional Power Grid Reliability",
	"sources": ["https://www.utilitydive.com/feeds/news/"],
	"themes": ["oil_energy"],
	"match": "Reports on transmission capacity, grid interconnect queues, or blackout risks.",
	"score_delta": "Score +1.0 for major capacity additions; -1.0 for severe outages or bottlenecks."
}'
```

### 3. Inspect Topics, Narratives & Extracted Entities

```bash
# List all registered topics and current scores
bin/cli --topics

# Inspect a specific topic's narrative thesis, active drivers, and recent shifts
bin/cli --topic GRID_RELIABILITY --window 24h

# View built-in blueprint templates
bin/cli --templates
```

---

## Interfaces & Integrations

* **Web Dashboard & Assistant Guide:** Visit `http://localhost:8080` (or `/llms.txt` for AI agents) for interactive documentation and live status.
* **REST API (`/api/*`):** Full CRUD for `/api/topics`, `/api/watchlists`, `/api/sources`, `/api/articles`, `/api/shifts`, and `/api/logs`.
* **Model Context Protocol (`/mcp`):** Streamable HTTP MCP server exposing 34 tools (`list_topics`, `get_topic_state`, `create_topic`, `get_entities`, `get_shifts`, `create_watchlist`, etc.) so AI assistants can create and query topics directly.
* **Real-Time WebSocket (`/ws`):** Subscribe to live `routed`, `analyzed`, and `synthesized` events as articles are processed.

```javascript
import { WebSocket } from "ws"

const ws = new WebSocket("ws://localhost:8080/ws")

ws.on("open", function () {
	ws.send(JSON.stringify({ action: "auth", token: process.env.ADMIN_API_KEY }))
	ws.send(JSON.stringify({ action: "subscribe", topics: ["GRID_RELIABILITY"] }))
})

ws.on("message", function (data) {
	const msg = JSON.parse(data.toString())
	if (msg.event === "analyzed" || msg.event === "synthesized") {
		console.log(`[${msg.topic}] Score: ${msg.score} (${msg.reason || msg.thesis})`)
	}
})
```

---

## Configuration (`.env`)

* `APP_NAME`: Display name for the instance (default: `Topical`).
* `APP_URL`: Base HTTP URL (default: `http://localhost:8080`).
* `ADMIN_API_KEY`: Master API key for administrative operations.
* `TYPESAFE_API_KEY`: API key for TypeSafe AI's `Jev` System 1 evaluator (`https://api.typesafe.ai/v1/systemone`).
* `GEMINI_API_KEY`: API key for Gemini structured entity extraction (`extract`) and narrative synthesis (`Synthesizer`).
* `SCORER_PROVIDER`: Evaluation provider (`jev`, `gemini`, or `mock`, default: `jev`).
* `SYNTHESIZER_PROVIDER`: Narrative synthesis provider (`gemini` or `mock`, default: `gemini`).
