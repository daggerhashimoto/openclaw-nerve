# Workboard API reference

_Extracted from docs/API.md so the skill is self-contained after install._

## Workboard

The Workboard plugin is an optional OpenClaw plugin that keeps agent-owned cards
in its own Gateway store. It is separate from the Kanban board: the Kanban
store is Nerve's own, while Workboard cards live on the Gateway. These routes are
Nerve's native view onto that store, so the dashboard can read cards and set,
reassign, move or comment on them without a second local copy.

Nerve reaches Workboard through the Gateway's WebSocket RPC
(`workboard.cards.list`, `workboard.cards.move`, and so on). When the connected
Gateway does not have the plugin, every route answers with the shared
`gateway_unsupported` body: reads answer **200**, actions answer **501**. Check
`code` for `gateway_unsupported` even on a successful HTTP read. The routes never fall back to a local store.

**Gateway failures.** Every route tells a refusal from an outage:

| Status | `code` | Meaning |
|--------|--------|---------|
| 403, 404, 409, 422 | `gateway_refused` | The Gateway refused and nothing changed. `error` is its reason: 404 `card not found: <id>`, 409 the state of the card (`card dependencies are not done.`, `card is scheduled for later.`, a change made at the same time), 422 a value it does not take, 403 a missing scope |
| 502 | `gateway_error` | The Gateway reported some other error. Its text is only in the Nerve log. An action may have gone through |
| 504 | `gateway_unavailable` | The Gateway did not answer (timeout or no connection). An action may have gone through |

The body is `{ "ok": false, "code": "...", "error": "..." }`. After a 502 or 504 on an
action, read the card (or list the cards after a create) before you send it again.

**Rate limit:** `GET /api/workboard/cards` and `GET /api/workboard/boards` use the
Polling limiter (150/min); the rest use the General limiter (60/min).

### `GET /api/workboard/boards`

List the boards the Gateway knows.

**Response (200):** `{ "ok": true, "boards": [ { "id": "default", "name": "Default", ... } ] }`

### `GET /api/workboard/cards`

List cards, newest first, with keyset paging. The Gateway exposes only `boardId`
and cursor paging, so Nerve applies `status`, `agentId`, `includeArchived` and
`limit` locally across Gateway pages (up to 100 cards each).

**Query parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `boardId` | `string` | Only this board |
| `status` | `string` | Only this status (one of `triage`, `backlog`, `todo`, `scheduled`, `ready`, `running`, `review`, `blocked`, `done`) |
| `agentId` | `string` | Only cards owned by this agent |
| `includeArchived` | `"true"` | Include archived cards (default hides them) |
| `limit` | `number` | Page size, 1 to 200 (default 100) |
| `after` | `string` | URL-encoded JSON cursor `{"position":0,"createdAt":123,"id":"card-1"}`, from the previous page's `nextCursor` |

**Response (200):** `{ "ok": true, "cards": [...], "total": <number?>, "nextCursor": <object?>, "revision": <object?> }`. To fetch the next page, encode `nextCursor` as JSON and pass it as the `after` query parameter. `nextCursor` is absent on the last page. A filter that matches few cards can return fewer than `limit`, even none, with a `nextCursor`: go on until it is absent. `total` is included only when it describes the returned result (the Gateway's own total with no local filters); filtered responses omit it.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "invalid_request", "details": "...", "allowed": [...] }` | Unknown `status`, `limit` out of range, or invalid `after` cursor |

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

**Request body:** any subset of `title`, `notes`, `status`, `priority`, `agentId` (null clears the owner) and `labels`.

**Response (200):** `{ "ok": true, "card": { ... } }`

### `POST /api/workboard/cards/:id/move`

Move a card to a status, optionally at a position on its current board.

**Request body:** `{ "status": "ready", "position": 0 }` (`status` required). The
Gateway's move method cannot change boards, so a `boardId` field is rejected
with **400** rather than reporting a move that did not happen.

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
