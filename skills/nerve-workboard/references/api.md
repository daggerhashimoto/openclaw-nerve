## Workboard

The Workboard plugin is an optional OpenClaw plugin that keeps agent-owned cards
in its own Gateway store. It is separate from the Kanban board above: the Kanban
store is Nerve's own, while Workboard cards live on the Gateway. These routes are
Nerve's native view onto that store, so the dashboard can read cards and set,
reassign, move or comment on them without a second local copy.

Nerve reaches Workboard through the Gateway's WebSocket RPC
(`workboard.cards.list`, `workboard.cards.move`, and so on). When the connected
Gateway does not have the plugin, every route answers with the shared
`gateway_unsupported` body: reads answer **200**, actions answer **501**. The routes never fall back to a local store.

**Rate limit:** `GET /api/workboard/cards` and `GET /api/workboard/boards` use the
Polling limiter (150/min); the rest use the General limiter (60/min).

### `GET /api/workboard/boards`

List the boards the Gateway knows.

**Response (200):** `{ "ok": true, "boards": [ { "id": "default", "name": "Default", ... } ] }`

### `GET /api/workboard/cards`

List cards, newest first, with keyset paging.

**Query parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `boardId` | `string` | Only this board |
| `status` | `string` | Only this status (one of `triage`, `backlog`, `todo`, `scheduled`, `ready`, `running`, `review`, `blocked`, `done`) |
| `agentId` | `string` | Only cards owned by this agent |
| `includeArchived` | `"true"` | Include archived cards |
| `limit` | `number` | Page size, 1 to 200 |
| `after` | `string` | URL-encoded JSON object from the previous page’s `nextCursor` |

**Response (200):** `{ "ok": true, "cards": [...], "total": <number?>, "nextCursor": <object?>, "revision": <object?> }`. Nerve filters each Gateway page by status and owner and excludes archived cards unless requested. `total` is the Gateway total, not a count of local matches. Even an empty page can have a `nextCursor`; pass it back as `after` until absent.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "invalid_request", "details": "...", "allowed": [...] }` | Invalid cursor, unknown `status`, or `limit` out of range |
| 422 | `{ "error": "unsupported_limit", "details": "..." }` | More matches than requested; retry without `limit` rather than skipping cards |

### `GET /api/workboard/stats`

Read card statistics.

**Response (200):** `{ "ok": true, "stats": { ... } }`

### `POST /api/workboard/cards`

Create a card.

**Request body:**

```json
{
  "title": "Draft the Q1 report",
  "notes": "Use last quarter's template.",
  "status": "todo",
  "priority": "normal",
  "agentId": "nexus",
  "labels": ["reporting"],
  "boardId": "default",
  "parents": ["3f2a..."]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | `string` | Yes | 1 to 180 chars |
| `notes` | `string` | No | Max 4000 chars |
| `status` | `string` | No | One of the nine card statuses |
| `priority` | `string` | No | `low`, `normal`, `high` or `urgent` |
| `agentId` | `string` | No | Owner agent |
| `labels` | `string[]` | No | Up to 12 labels, each max 40 chars |
| `boardId` | `string` | No | Board to create on |
| `parents` | `string[]` | No | Up to 20 parent card ids/prefixes |

**Response (201):** `{ "ok": true, "card": { ... } }`

### `PATCH /api/workboard/cards/:id`

Patch a card. Send only the fields to change.

**Request body:** any subset of `title`, `notes`, `status`, `priority`, `agentId` (null clears the owner), `labels` and `parents` (1–50 parent IDs, each at most 80 characters). Parent IDs add dependencies via `workboard.cards.linkDependency`; omitted links are not removed. Fields are updated first, then links are added individually, so a failure can leave earlier changes saved.

**Response (200):** `{ "ok": true, "card": { ... } }`

### `POST /api/workboard/cards/:id/move`

Move a card to a status, optionally on another board or at a position.

**Request body:** `{ "status": "ready", "boardId": "default", "position": 0 }` (`status` required).

**Response (200):** `{ "ok": true, "card": { ... } }`

### `POST /api/workboard/cards/:id/reassign`

Set the card's owner agent. This is a patch of `agentId` in one call, so the
dashboard can reassign a Workboard card from the unified view.

**Request body:** `{ "agentId": "nexus" }`, or `{ "agentId": null }` to clear the owner.

**Response (200):** `{ "ok": true, "card": { ... } }`

### `POST /api/workboard/cards/:id/comment`

Add a comment to a card.

**Request body:** `{ "body": "Looks good." }` (1 to 2000 chars).

**Response (200):** `{ "ok": true }`
