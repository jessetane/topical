# Topical Usage, Topic Schemas & API Reference

This guide covers topic configuration patterns, CLI commands, HTTP/SSE/MCP endpoints, and environment variables for `topical`. For internal evaluation math and SQLite schema details, see [`ARCHITECTURE.md`](../ARCHITECTURE.md).

## Defining Topics

Topics can be created via `bin/cli`, the REST API, or MCP using top-level JSON fields.

### Structured Entity Radar (No Scoring Needed)

Omit `score` when you want a semantic filter that turns unstructured articles into structured records:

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

### Scored Topic (Directional Trend & Narrative)

Add `score` (and optional `themes` subscriptions) to track whether conditions for a topic are improving or deteriorating over time:

```json
{
	"id": "GRID_RELIABILITY",
	"name": "Regional Power Grid Reliability",
	"sources": [
		"https://www.utilitydive.com/feeds/news/"
	],
	"themes": [
		"energy"
	],
	"match": "Reports on transmission capacity, grid interconnect queues, transformer supply, or blackout risks.",
	"score": "Score +1.0 for major new transmission approvals or capacity additions; +0.5 for moderate grid upgrades; 0 for routine commentary; -0.5 for interconnection delays; -1.0 for severe outages or capacity shortfalls.",
	"synthesize": "Summarize the current state of regional grid reliability and the primary infrastructure bottlenecks or upgrades driving it."
}
```

### Composite Topic (Multi-Factor Rollup)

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

### Streaming Sources (`mode: "stream"`)

In addition to scheduled RSS/Atom feeds, filings, and push webhooks, topics can subscribe to real-time ATProto Jetstream streams with on-demand HTTP backfill:

* **Bluesky profiles & lists:** `https://bsky.app/profile/<actor>` and `https://bsky.app/profile/<actor>/lists/<rkey>` (resolved via Bluesky's AppView, including custom domains verified by DNS TXT).
* **Generic ATProto repositories & streams:** `at://<actor>[/<collection>[/<rkey>]]` and `jetstream://<host>[/subscribe]?wantedCollections=...&wantedDids=...`. Raw `at://` handles check `/.well-known/atproto-did` unless a handle resolver is configured, so DNS-TXT-only domains should pass their `did:...` directly or use a Bluesky URL.

Streaming sources run persistently over WebSocket rather than entering the `feeds` poll scheduler, replay safely via per-endpoint cursors clamped to `maxAgeMs`, and enforce public-host checks with no HTTP redirect following (discovered PDS endpoints must use `https:`). Manual backfills (`POST /api/topics/:topic/backfill`) fetch recent repository history over HTTP; switching an already-warm topic from RSS to a streaming source does not automatically backfill prior stream history.

> **Note:** Setting `sources` on a child topic replaces the parent template's `sources` array rather than appending to it, so include any inherited entries you want to keep.

## CLI (`bin/cli`)

Start the HTTP server, `/mcp` endpoint, and background feed ingestion loop:

```sh
bin/cli --serve --port 8080
```

Create or update a topic:

```sh
bin/cli --set-topic '{
	"id": "GRID_RELIABILITY",
	"name": "Regional Power Grid Reliability",
	"sources": ["https://www.utilitydive.com/feeds/news/"],
	"themes": ["energy"],
	"match": "Reports on transmission capacity, grid interconnect queues, or blackout risks.",
	"score": "Score +1.0 for major capacity additions; -1.0 for severe outages or bottlenecks."
}'
```

Inspect topics, narratives, and templates:

```sh
bin/cli --topics
bin/cli --topic GRID_RELIABILITY --window 24h
bin/cli --templates
```

## HTTP, SSE & MCP

* **Web Dashboard:** `http://localhost:8080` for topic management, watchlists, and account/API tokens.
* **REST API (`/api/*`):** CRUD endpoints for `/api/topics` and `/api/watchlists`, read-only `/api/sources` (built-in platform shorthands), `/api/articles` (admin `POST`), `/api/shifts` (`?topics=&after_id=`), `/api/logs`, and headless Bearer token creation (`POST /api/sessions`). OpenAPI 3.0 spec is served at `/api/openapi.json`.
* **Live SSE (`/api/sse`):** Real-time shift stream via `GET /api/sse?topics=...&after_id=...` with replay and keepalives.
* **Model Context Protocol (`/mcp`):** Streamable HTTP MCP server exposing a unified `http_api` tool alongside embedded endpoint and schema instructions.

## Configuration (`.env`)

* `APP_NAME`: Display name for the instance (default: `Topical`).
* `APP_URL`: Base HTTP URL (default: `http://localhost:8080`).
* `APP_CONTACT_EMAIL`, `RSS_USER_AGENT`, `SEC_USER_AGENT`: Contact email and HTTP `User-Agent` strings used for outbound feed/SEC polling.
* `ADMIN_API_KEY`: Master API key for administrative operations.
* `TYPESAFE_API_KEY`: API key for TypeSafe AI's `Jev` System 1 evaluator (`https://api.typesafe.ai/v1/systemone`).
* `GEMINI_API_KEY`: API key for Gemini structured entity extraction (`extract`) and narrative synthesis (`Synthesizer`).
* `SCORER_PROVIDER`: Evaluation provider (`jev`, `gemini`, or `mock`, default: `jev`).
* `SYNTHESIZER_PROVIDER`: Narrative synthesis provider (`gemini` or `mock`, default: `gemini`).

See [`.env.example`](../.env.example) for the complete set of network, Mailgun, and ingestion variables.
