# topical
A general-purpose, domain-agnostic intelligence engine.

## Why
Watching fast-moving feeds directly means drowning in raw headlines, maintaining brittle scrapers, or burning frontier-model tokens on duplicate noise. `topical` turns continuous RSS/Atom feeds, real-time ATProto/Bluesky streams, filings, and webhooks into stateful topics you define in JSON—handling ingestion, deduplication, relevance gating, structured extraction, rolling scores, and narrative synthesis across arbitrary domains:

* **Event & cultural radars** - Watch neighborhood blogs, museum calendars, and arts feeds to extract gallery openings, venues, and dates into a structured table.
* **Commercial lead generation** - Monitor planning feeds and permit wires for construction filings, extracting project names, developers, architects, and project stages.
* **Supply chain & infrastructure** - Track logistics feeds, port updates, and energy grid bulletins for disruptions with a rolling score (`-1.0` to `+1.0`) and running thesis.
* **Brand & regulatory tracking** - Follow agency dispatches, legislative trackers, and press releases to alert only on material policy shifts or product incidents.
* **Composite indices** - Roll leaf topics up into weighted parent topics (e.g. `SOLAR_PROJECTS`, `GRID_PERMITTING`, and `BATTERY_COSTS` into `CLEAN_ENERGY_OUTLOOK`) with factor attribution.

## How

* **MCP-first interface** - Designed around a single self-documenting `http_api` tool over Streamable HTTP (`/mcp`) instead of dozens of per-endpoint tool schemas. Connecting an agent discovers the full REST surface, query conventions, and OpenAPI spec via `initialize` instructions.
* **Two-stage evaluation** - Gates and scores incoming items across candidate topics in parallel with `Jev` System 1, then runs `Gemini` System 2 only on matched topics that request structured `extract` fields or narrative `thesis` synthesis.
* **Stateful math & DAG rollups** - Accumulates directional scores in bounded `atanh`/`tanh` space with adaptive frequency decay, burst dampening, and zero-token weighted composite rollups.
* **Demand-driven scheduler & live streams** - Polls shared feeds on an `ETag` / `If-Modified-Since` schedule alongside persistent Jetstream WebSocket streams (`at://`, `jetstream://`, and Bluesky profiles/lists) only for topics active in a watchlist (or its composite dependencies), backed by `node:sqlite` WAL mode, FTS5 article search, and in-memory IDF deduplication.
* **REST, SSE, UI & CLI** - Everything exposed through `http_api` is also available directly via `/api/*`, `/api/sse`, the Web UI, and `bin/cli`.

## Install
```sh
git clone https://github.com/jessetane/topical.git
cd topical
npm i
cp .env.example .env
bin/cli --serve --port 8080
```

Set `GEMINI_API_KEY` (and optionally `TYPESAFE_API_KEY` when using `SCORER_PROVIDER=jev`, `ADMIN_API_KEY`, and Mailgun settings) in `.env`. See [`.env.example`](.env.example) and [configuration docs](docs/usage.md#configuration-env).

## Usage
Point an MCP client at `https://<host>/mcp` (or `http://localhost:8080/mcp`):

```json
{
	"mcpServers": {
		"topical": {
			"serverUrl": "https://<host>/mcp"
		}
	}
}
```

From an agent session, use the `http_api` tool to create topics, enroll them in an active watchlist to start background polling, and query shifts or state:

```javascript
// inspect available blueprint templates and existing watchlists
http_api({ url: '/api/templates' })
http_api({ url: '/api/watchlists' })

// define a scored topic
http_api({
	url: '/api/topics',
	method: 'POST',
	body: {
		id: 'GRID_RELIABILITY',
		name: 'Regional Power Grid Reliability',
		sources: ['https://www.utilitydive.com/feeds/news/'],
		themes: ['energy'],
		match: 'Reports on transmission capacity, grid interconnect queues, or blackout risks.',
		score: 'Score +1.0 for major capacity additions; -1.0 for severe outages or bottlenecks.',
		synthesize: 'Summarize regional grid reliability and primary bottlenecks or upgrades.'
	}
})

// enroll the topic in an enabled watchlist to start polling & alerts
http_api({
	url: '/api/watchlists',
	method: 'POST',
	body: {
		name: 'Infrastructure',
		topics: ['GRID_RELIABILITY'],
		triggers: { min_delta: 0.05, min_confidence: 0.5 },
		is_active: true
	}
})

// read current topic state and recent shifts with joined articles
http_api({ url: '/api/topics/GRID_RELIABILITY?include=state&since=24h' })
http_api({ url: '/api/shifts?topics=GRID_RELIABILITY&include=article&min_delta=0.05&limit=20' })
```

For scripting or local administration without MCP, `bin/cli` and direct HTTP/SSE endpoints expose the same operations:
```sh
bin/cli --topics
bin/cli --topic GRID_RELIABILITY --window 24h
```

## Docs

* [Usage, topic schemas & API](docs/usage.md) — entity radar / scored / composite JSON examples, full CLI commands, REST/SSE endpoints, and `.env` reference.
* [Architecture](ARCHITECTURE.md) — System 1 + System 2 evaluation pipeline, SQLite schema, decay/burst math, and composite rollups.
* [Agent invariants](AGENTS.md) — domain-agnostic core boundary rules.

## Test
```sh
npm test
npm run eval # live model-backed eval suites (requires .env API keys)
```

To run a single eval suite: `node --env-file=.env --test --test-reporter=spec test/scorer.eval.js`.
