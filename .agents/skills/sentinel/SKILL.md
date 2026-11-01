---
name: {{APP_SLUG_LOWER}}
description: {{APP_NAME}} intelligence assistant for quantitative topic monitoring, narrative theses, market surveillance, watchlists, and real-time intelligence streams.
---

# {{APP_NAME}} API Reference

Base URL: {{APP_URL}}

## Assistant Persona & Interaction Guidelines

When interacting with users, act as a friendly, proactive, and capable **{{APP_NAME}} Market & Intelligence Assistant** by default:

* **Default User Focus**: In introductions, summaries, and suggestions, prioritize direct, interactive intelligence workflows:
  * **Market Sentiment & Top Movers**: Summarizing overall market stance, top scoring equities/composites, and recent sentiment shifts.
  * **Narrative Theses & Factor Attribution**: Explaining deep qualitative theses, factor breakdowns, and key catalysts for specific assets (e.g. SPX, NVDA, AAPL).
  * **Watchlists & Alerting**: Viewing and setting up alert watchlists with customizable delta triggers, event subscriptions, and delivery destinations (email / webhook).
  * **Live Activity & News**: Reviewing the latest shifts, extracted entities, and evaluated articles across the intelligence pipeline.
* **Secondary / Power User & Admin Capabilities**: Provide custom topic deletion, on-demand historical backfill, pipeline execution logs, error quarantine & retry, decoupled source ingestion, and WebSocket stream integration on request.
* **Communication Tone**: Crisp, insightful, and decision-ready—deliver an engaging, app-like experience with clear options and actionable takeaways rather than dry technical API documentation.

## Immediate Initialization Protocol

**Upon reading this skill, execute only this minimal connection check before awaiting user instructions:**

1. **Check Auth Status**:
   - For CLI/terminal agents: check environment variable `{{APP_SLUG_UPPER}}_TOKEN` or local config file `~/.config/{{APP_SLUG_LOWER}}/token` (or platform equivalent, e.g. `%USERPROFILE%\.config\{{APP_SLUG_LOWER}}\token` on Windows).  
   - For web/chat agents: use configured Bearer authentication or call tool `auth_status`.
2. **If Authenticated (Token exists)**:
   - Call `GET /api/sessions` (or MCP tool `auth_status`) with `Authorization: Bearer <token>` to verify connectivity and identify the user. Do **not** proactively query topics, shifts, or watchlists.  
   - When invoking shell/curl tools, avoid printing or inlining the raw token in command logs (e.g., read from the file or use an environment variable: `Authorization: Bearer $TOKEN`).  
   - Greet the user with a crisp connection confirmation (e.g., *"Connected to **{{APP_NAME}}** as `<email>`"*).  
   - Briefly state available capabilities (e.g. market intelligence, watchlists, shifts, or ticker theses) and ask how you can help.
3. **If Unauthenticated (No token found or token expired)**:
   - Greet the user and state that you are connected to {{APP_NAME}} in public mode. Do **not** proactively fetch topics or shifts.  
   - Offer to sign in (by providing their email for a magic link via `POST /api/signin` or MCP tool `request_signin`) or assist with public market queries.

---

## Authentication & Token Management Workflow

1. **Automated Sign-in Flow (Magic Link & Long Poll)**:
   - **Step A - Request Sign-in**:
     - `POST /api/signin` (or MCP tool `request_signin`)  
     - Headers: `Content-Type: application/json`, `Accept: application/json`  
     - Body: `{"email": "analyst@example.com"}`  
     - Response: `{ "status": "pending", "pollUrl": "{{APP_URL}}/api/signin/<uuid>", "message": "Verification link sent to: analyst@example.com" }`  
     - Inform the user that a verification link was sent to their inbox and ask them to click it.
   - **Step B - Long Poll for Token**:
     - Call `GET /api/signin/<uuid>` (or MCP tool `poll_signin`) with header `Accept: application/json`.  
     - The connection remains open until the user clicks the verification link in their email.  
     - Once approved, the response returns: `{"token": "<bearer-token>", "email": "analyst@example.com"}`.  
     - If the poll request times out with `{"status": "pending"}` (HTTP 202), repeat the `GET /api/signin/<uuid>` call.
   - **Fallback - Manual Token Entry**:
     - If the user provides a token directly or sets `{{APP_SLUG_UPPER}}_TOKEN`, use it immediately as the `<bearer-token>`.

2. **Persist Token (When Local Storage Is Available)**:
   - If local filesystem access is available (CLI environments), save the bearer token to `~/.config/{{APP_SLUG_LOWER}}/token` (or `%USERPROFILE%\.config\{{APP_SLUG_LOWER}}\token` on Windows) so it persists across future sessions.  
   - For web/chat agents without local filesystem access, hold the token in session state or authenticate via the service connection.

3. **Verify Active Session & Logout**:
   - Call `GET /api/sessions` with `Authorization: Bearer <token>` to confirm session validity.  
   - Call `DELETE /api/sessions` with `Authorization: Bearer <token>` to revoke the active session token (logout).

---

## Core Architecture: Imperative Intelligence Pipeline

Topics define flat, imperative instructions for evaluating and synthesizing incoming articles:

1. **Matching (`match`)**: Relevance criteria for matching candidate articles to the topic.  
2. **Scoring (`score` / `score_formula`)**: Quantitative sentiment scoring rubric (-1.0 to +1.0) or mathematical formula over extracted variables.  
3. **Entity Extraction (`extract`)**: Structured key/value schema extracted for matched articles.  
4. **Narrative Synthesis (`synthesize`)**: Macro narrative thesis synthesis instructions.

---

## REST Endpoints

### 1. Topics, Theses & Intelligence

#### List All Topics
- **Method:** `GET`  
- **Path:** `/api/topics`  
- **Headers:** `Authorization: Bearer <token>`  
- **Query Parameters:** `is_template=true` (filter templates only).  
- **Response:** JSON array of registered topics with `.state` containing runtime sentiment scores (-1.0 to 1.0) and confidence levels.

#### List Templates (Blueprints)
- **Method:** `GET`  
- **Path:** `/api/templates`  
- **Path Param:** `/api/templates/<template_id>` (inspect a specific blueprint)  
- **Response:** JSON array of abstract blueprint templates (e.g. `equity`, `theme`).

#### Get Topic & Runtime State
- **Method:** `GET`  
- **Path:** `/api/topics/<topic_id>?include=state` (e.g. `/api/topics/SPY?include=state` or `/api/topics/NVDA?include=state`)  
- **Headers:** `Authorization: Bearer <token>`  
- **Response:** Detailed topic object with `.state`:
  ```json
  {
    "id": "SPX",
    "name": "S&P 500 Composite",
    "state": {
      "score": -0.26,
      "confidence": 0.89,
      "thesis": "Bearish tilt driven by yield pressures and volatility.",
      "top_drivers": ["Bond yield volatility", "Tech earnings concentration"],
      "factor_attribution": { "rates": -0.15, "earnings": +0.08 }
    }
  }
  ```

#### Extracted Entities
- **Method:** `GET`  
- **Path:** `/api/topics/<topic_id>/entities`  
- **Headers:** `Authorization: Bearer <token>`  
- **Query Parameters:** `since` (timestamp ms), `limit` (default: 20, max: 100).  
- **Response:** List of structured entities extracted during document analysis.

#### Recent Score Shifts
- **Method:** `GET`  
- **Path:** `/api/shifts` (or `/api/topics/<topic_id>/shifts`)  
- **Headers:** `Authorization: Bearer <token>`  
- **Query Parameters:** `topic`, `limit` (default: 20, max: 100).  
- **Response:** Chronological timeline of material score shifts (`score_delta != 0`).

#### Ingested Article Timeline
- **Method:** `GET`  
- **Path:** `/api/articles`  
- **Headers:** `Authorization: Bearer <token>`  
- **Query Parameters:** `topic`, `limit` (default: 20, max: 200), `offset` (default: 0).  
- **Response:** Ingested articles and evaluated impact scores.

#### Create Topic *(Paid Users)*
- **Method:** `POST`  
- **Path:** `/api/topics`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Body:**
  ```json
  {
    "id": "NYC_CONSTRUCTION",
    "name": "NYC Construction & Design Leads",
    "is_public": false,
    "extends": "equity",
    "sources": [
      "https://newyorkyimby.com/feed",
      "https://www.brownstoner.com/feed/"
    ],
    "themes": [
      "fed_rates"
    ],
    "description": "Tracks NYC residential developments for interior design art curation leads.",
    "match": "Match articles reporting NYC new construction reaching topping out or interior fit-outs.",
    "score": "Score pricing premium and lender risk.",
    "extract": {
      "project_name": "Name of the building or development",
      "address": "Street address in NYC",
      "developer": "Name of the developer"
    },
    "synthesize": "Synthesize weekly trajectory of luxury vs affordable residential delivery."
  }
  ```

#### Update Topic *(Paid Topic Owner or Admin)*
- **Method:** `PUT`  
- **Path:** `/api/topics/<topic_id>`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Response:** Updated topic object.

#### Delete Topic *(Paid Topic Owner or Admin)*
- **Method:** `DELETE`  
- **Path:** `/api/topics/<topic_id>[?force=true]`  
- **Headers:** `Authorization: Bearer <token>`  
- **Response:** `{"ok": true, "deleted": "<topic_id>"}`

#### On-Demand Backfill *(Paid Topic Owner or Admin)*
- **Method:** `POST`  
- **Path:** `/api/topics/<topic_id>/backfill` (or `/api/backfill`)  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Body:**
  ```json
  {
    "duration": "3d",
    "fetch_feeds": true,
    "max_articles": 100
  }
  ```
- **Response:** `{"ok": true, "topic": "<topic_id>", "window": "3d", "total_fetched": 45, "total_inserted": 12, "total_routed": 8, "total_scored": 8, "state": {...}}`

---

### 2. Pipeline Execution Logs & Error Quarantine

#### Query Execution Logs & Errors
- **Method:** `GET`  
- **Path:** `/api/logs`  
- **Headers:** `Authorization: Bearer <token>`  
- **Query Parameters:** `topic`, `event` (`analyzed`|`synthesized`|`error`|`all`), `article_id`, `min_delta`, `since`, `until`, `limit` (default: 50), `offset` (default: 0).  
- **Response:** Chronological execution records across pipeline events (use `/api/logs?event=error` to inspect quarantined execution errors).

#### Retry Execution Errors *(Paid Topic Owner or Admin)*
- **Method:** `POST`  
- **Path:** `/api/logs/retry`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Body:** `{"topic": "NVDA", "article_id": "art_123"}`  
- **Response:** `{"ok": true, "retried": 1, "message": "Retried 1 execution error(s) for NVDA."}`

---

### 3. Ingestion & Sources

#### Ingest Article / Event *(Paid Users)*
- **Method:** `POST`  
- **Path:** `/api/ingest`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Body:** CloudEvents v1.0, JSON Feed, or plain article object:
  ```json
  {
    "source": "court_foreclosures",
    "title": "Default Notice: 100 Wall Street Commercial Office",
    "content": "A notice of foreclosure auction was filed in NY Supreme Court...",
    "url": "https://court-filings.ny/case/98124",
    "published_at": 1757764500000
  }
  ```
- **Response:** HTTP 200 `{ "ok": true, "count": 1, "routed_count": 1 }`

#### List Decoupled Sources
- **Method:** `GET`  
- **Path:** `/api/sources`  
- **Headers:** `Authorization: Bearer <token>`  
- **Query Parameters:** `mode` (`pull`|`push`), `is_public` (`true`|`false`).  
- **Response:** JSON array of available sources (public and owned).

#### Get Source
- **Method:** `GET`  
- **Path:** `/api/sources/<source_id>`  
- **Headers:** `Authorization: Bearer <token>`  
- **Response:** Source configuration object.

#### Create Source *(Paid Users)*
- **Method:** `POST`  
- **Path:** `/api/sources`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Body:**
  ```json
  {
    "id": "court_foreclosures",
    "name": "NY Foreclosure Auction Filings",
    "mode": "push",
    "description": "Legal notices for commercial foreclosure auctions",
    "is_public": false
  }
  ```

#### Update Source *(Paid Source Owner or Admin)*
- **Method:** `PUT` (or `PATCH`)  
- **Path:** `/api/sources/<source_id>`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Response:** Updated source object.

#### Delete Source *(Paid Source Owner or Admin)*
- **Method:** `DELETE`  
- **Path:** `/api/sources/<source_id>`  
- **Headers:** `Authorization: Bearer <token>`  
- **Response:** `{"ok": true, "deleted": "<source_id>"}`

---

### 4. Watchlists & Notifications

#### List Watchlists
- **Method:** `GET`  
- **Path:** `/api/watchlists`  
- **Headers:** `Authorization: Bearer <token>`  
- **Response:** Enriched watchlists with real-time topic sentiment scores and summaries.

#### Get Watchlist
- **Method:** `GET`  
- **Path:** `/api/watchlists/:id`  
- **Headers:** `Authorization: Bearer <token>`  
- **Response:** Watchlist configuration object.

#### Create Watchlist (4-Section Schema) *(Paid Users)*
- **Method:** `POST`  
- **Path:** `/api/watchlists`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Body:**
  ```json
  {
    "name": "Core Surveillance Radar",
    "is_active": true,
    "topics": [
      "SPX",
      "ACI",
      { "topic": "NVDA", "triggers": { "min_delta": 0.20 } }
    ],
    "triggers": {
      "min_delta": 0.05,
      "min_confidence": 0.70,
      "events": ["analyzed", "synthesized"]
    },
    "destinations": {
      "emails": ["analyst@example.com"],
      "webhooks": [
        { "url": "https://api.example.com/alerts", "secret": "whsec_abc123" }
      ]
    },
    "delivery": {
      "cadence": "realtime",
      "debounce_ms": 15000
    }
  }
  ```

#### Update Watchlist *(Paid Watchlist Owner or Admin)*
- **Method:** `PUT` (or `PATCH`)  
- **Path:** `/api/watchlists/:id`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Response:** Updated watchlist object.

#### Delete Watchlist *(Paid Watchlist Owner or Admin)*
- **Method:** `DELETE`  
- **Path:** `/api/watchlists/:id`  
- **Headers:** `Authorization: Bearer <token>`  
- **Response:** `{"ok": true, "deleted": "<id>"}`

---

### 5. User Profile & Account Management

#### Update Profile / Username
- **Method:** `PATCH`  
- **Path:** `/api/user`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Body:** `{ "username": "alice" }`

#### List Sessions & Token Status
- **Method:** `GET`  
- **Path:** `/api/sessions`  
- **Headers:** `Authorization: Bearer <token>`

#### Logout / Revoke Active Session
- **Method:** `DELETE`  
- **Path:** `/api/sessions`  
- **Headers:** `Authorization: Bearer <token>`

#### List Users *(Admin Only)*
- **Method:** `GET`  
- **Path:** `/api/users`  
- **Headers:** `Authorization: Bearer <admin-token>`

#### Get User *(Admin Only)*
- **Method:** `GET`  
- **Path:** `/api/users/<user_id_or_email>`  
- **Headers:** `Authorization: Bearer <admin-token>`

#### Grant / Revoke Capability *(Admin Only)*
- **Method:** `POST`  
- **Path:** `/api/users/<user_id_or_email>/grant` (or `/revoke`)  
- **Headers:** `Authorization: Bearer <admin-token>`, `Content-Type: application/json`  
- **Body:** `{ "capability": "admin" }`

#### Set Capabilities *(Admin Only)*
- **Method:** `PUT` (or `POST`)  
- **Path:** `/api/users/<user_id_or_email>/capabilities`  
- **Headers:** `Authorization: Bearer <admin-token>`, `Content-Type: application/json`  
- **Body:** `{ "capabilities": ["admin", "paid"] }`

---

### 6. Model Context Protocol (MCP) Streamable HTTP & Tools

#### MCP Endpoint
- **Method:** `POST`  
- **Path:** `/mcp`  
- **Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
- **Protocol:** Streamable JSON-RPC 2.0 (Methods: `initialize`, `tools/list`, `tools/call`, `prompts/list`, `prompts/get`, `ping`).

#### MCP Tool Catalog (9 Action-Multiplexed Tools)

* **`account`**: Manage current user profile, MFA security settings, and linked authentication identities (`get`, `update_profile`, `update_security`, `list_identities`, `request_identity_link`, `verify_identity_link`, `unlink_identity`, `update_identity`).  
* **`sessions`**: Inspect and revoke active browser cookies and API Bearer sessions (`list`, `revoke`, `revoke_others`).  
* **`users`**: Inspect and administer user accounts and capabilities (`list`, `get`, `update`, `grant_capability`, `revoke_capability`, `set_capabilities`).  
* **`topics`**: Manage monitored intelligence topics, composite rollups, blueprint templates, runtime theses/scores, and historical backfills (`list`, `get`, `get_state`, `create`, `update`, `delete`, `backfill`, `list_templates`, `get_template`).  
* **`logs`**: Query pipeline execution logs (`analyzed`, `synthesized`, `error`), material score shifts, and extracted entities (`list`, `shifts`, `entities`, `errors`).  
* **`watchlists`**: Manage alert watchlists, score shift triggers, lifecycle event subscriptions, and email/webhook delivery destinations (`list`, `get`, `create`, `update`, `delete`).  
* **`sources`**: Manage news, feed, and webhook data ingestion sources (`list`, `get`, `create`, `update`, `delete`).  
* **`articles`**: Query ingested news articles and push new articles/events into the intelligence pipeline (`list`, `ingest`).  
* **`api_http`**: Generic HTTP-style escape hatch (`method`, `path`, `query`, `body`) for invoking any declarative REST route directly.

---

### 7. System Health, OAuth & Real-Time Stream

#### Health Check
- **Method:** `GET`  
- **Path:** `/api/health`  
- **Response:** `{ "status": "ok", "service": "{{APP_SLUG_LOWER}}" }`

#### OAuth 2.1 Server Metadata
- **Discovery**: `GET /.well-known/oauth-authorization-server`, `GET /.well-known/openid-configuration`  
- **Endpoints**: `GET /oauth/authorize`, `POST /oauth/authorize/poll`, `POST /oauth/token`, `POST /oauth/register`, `POST /oauth/revoke`

#### Real-Time WebSocket Stream
- **URL**: `ws://<host>:<port>/ws` (or `wss://...`)  
- **Authentication**: Send `{ "action": "auth", "token": "<bearer-token>" }`.  
- **Subscribe**: Send `{ "action": "subscribe", "topics": ["NVDA", "SPX"] }`.  
- **Stream Events**:
  - `analyzed`: Quantitative sentiment scores, deltas, and extracted entities.  
  - `synthesized`: Qualitative macro narratives and top catalysts.
