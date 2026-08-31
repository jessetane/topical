---
name: {{APP_SLUG_LOWER}}
description: {{APP_NAME}} agent interface for quantitative topic monitoring, narrative theses, brand surveillance, watchlists, and real-time sentiment streams.
---

# {{APP_NAME}} API Skill

Base URL: {{APP_URL}}

## Authentication & Token Management

Before calling authenticated endpoints:

1. **Check for Existing Token**:
   - Check environment variable `{{APP_SLUG_UPPER}}_TOKEN` or local file `~/.config/{{APP_SLUG_LOWER}}/token` if available.  
   - If a token is found or provided directly by the user, pass it as `Authorization: Bearer <token>` or `X-API-Key: <token>`.

2. **Automated Sign-in Flow (Magic Link & Long Poll)**:
   - **Step A - Request Sign-in**:  
     - `POST /api/signin`  
     - Headers: `Content-Type: application/json`, `Accept: application/json`  
     - Body: `{"email": "analyst@example.com"}`  
     - Response: `{ "status": "pending", "pollUrl": "/api/signin/<uuid>", "message": "Verification link sent to: analyst@example.com" }`  
     - Ask the user to click the verification link sent to their email.

   - **Step B - Long Poll for Token**:  
     - Call `GET /api/signin/<uuid>` with header `Accept: application/json`.  
     - The connection holds until the user clicks the link.  
     - Once approved, the response returns: `{"token": "<bearer-token>", "email": "analyst@example.com"}`.  
     - If the poll request times out with `{"status": "pending"}` (HTTP 202), repeat the `GET /api/signin/<uuid>` call.

3. **Persist Token**:
   - Save the token to `~/.config/{{APP_SLUG_LOWER}}/token` for future agent turns.

4. **Verify Session**:
   - Call `GET /api/sessions` with `Authorization: Bearer <token>` to verify active credentials.

## REST Endpoints

### Watchlists & Notifications

- **List User Watchlists**:  
  - `GET /api/watchlists`  
  - Headers: `Authorization: Bearer <token>`  
  - Response: JSON array of watchlists with current topic score summaries.

- **Create Watchlist**:  
  - `POST /api/watchlists`  
  - Headers: `Authorization: Bearer <token>`, `Content-Type: application/json`  
  - Body:
    ```json
    {
      "name": "Core Portfolio",
      "topics": ["SPX", "ACI", { "topic": "NVDA", "min_delta": 0.20 }],
      "emails": ["analyst@example.com"],
      "channels": ["email", "websocket"],
      "webhook_url": "https://api.example.com/alerts",
      "min_delta": 0.05,
      "debounce_ms": 15000
    }
    ```

- **Update Watchlist**:  
  - `PUT /api/watchlists/<id>`  
  - Headers: `Authorization: Bearer <token>`, `Content-Type: application/json`

- **Delete Watchlist**:  
  - `DELETE /api/watchlists/<id>`  
  - Headers: `Authorization: Bearer <token>`

### Topics & Theses

- **List All Topics**:  
  - `GET /api/topics`  
  - Response: JSON array of registered topics, scores, and confidence levels.

- **Get Topic Thesis & Factor Attribution**:  
  - `GET /api/topic/<topic_id>` (e.g. `/api/topic/SPY` or `/api/topic/global/NVDA`)  
  - Response: Full thesis narrative, top catalysts, factor attribution breakdown, and latest delta update.

- **Recent Shift Events**:  
  - `GET /api/shifts?topic=<optional_topic>&limit=20`  
  - Response: Chronological timeline of material score shift events.

- **Article Timeline**:  
  - `GET /api/articles?topic=<optional_topic>&limit=20`  
  - Response: Ingested articles and evaluated impact scores.

### Session Management

- **List Active Sessions**:  
  - `GET /api/sessions`  
  - Headers: `Authorization: Bearer <token>`

- **Revoke Session**:  
  - `DELETE /api/sessions` (revokes current session) or `DELETE /api/sessions/<token>`

## Real-Time WebSocket Stream

Connect via WebSocket to receive live shift notifications and score changes:

- **URL**: `ws://<host>:<port>/ws` (or `wss://...`)  
- **Authentication**: Send `{ "action": "auth", "token": "<bearer-token>" }` on connection.  
- **Subscribe to Topics**: Send `{ "action": "subscribe", "topics": ["global/NVDA", "global/SPY"] }`.  
- **Live Event Frame**:
  ```json
  {
    "event": "shift",
    "topic": "global/NVDA",
    "old_score": 0.20,
    "new_score": 0.65,
    "delta": 0.45,
    "significance": "HIGH",
    "summary": "Record data center revenue exceeding expectations."
  }
  ```
