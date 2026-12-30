---
name: nerve-workboard
description: Read and control OpenClaw Workboard cards over Nerve's REST API. List boards and cards, create, update, move, reassign, and comment.
---

# Nerve Workboard API skill

Nerve's Workboard routes are a native view onto the OpenClaw **Workboard plugin**,
whose cards live in the Gateway's own store. This is a different board from
Nerve's Kanban (the `/api/kanban` routes, see the `nerve-kanban` skill): use
Workboard routes for cards created by agents and the Control UI on the Gateway,
and Kanban routes for cards created in Nerve.

## Base URL and access

- Paths are relative to the Nerve server origin (default `http://localhost:3080`).
- Send JSON bodies with `Content-Type: application/json`.
- If Nerve runs with `NERVE_AUTH=true`, every request needs the session cookie from `POST /api/auth/login`.
- **Rate limits:** `GET /api/workboard/cards` and `GET /api/workboard/boards` allow 150 requests per minute; the rest allow 60.

## Gateway dependency

The routes call the Gateway's WebSocket RPC (`workboard.cards.list`,
`workboard.cards.move`, `workboard.cards.update`, `workboard.cards.create`,
`workboard.cards.comment`, `workboard.boards.list`, `workboard.cards.stats`).
When the connected Gateway does not have the Workboard plugin, every route answers
with the shared `gateway_unsupported` body: reads with **200**, actions with
**501**. There is no local fallback — the cards are the Gateway's.

## When a call fails

Read `code` in the body:

- `gateway_refused` (403, 404, 409, 422): nothing changed. `error` says why, for example `card dependencies are not done.` Fix the cause before you try again; after a 409, read the card first.
- `gateway_error` (502) and `gateway_unavailable` (504): the change may have gone through. Read the card, or list the cards after a create, before you send it again.

## Card statuses and priorities

- **Statuses:** `triage`, `backlog`, `todo`, `scheduled`, `ready`, `running`, `review`, `blocked`, `done`.
- **Priorities:** `low`, `normal`, `high`, `urgent`.

## Quick reference

| Action | Method | Path |
|---|---|---|
| List boards | GET | `/api/workboard/boards` |
| List cards | GET | `/api/workboard/cards?boardId=&status=&agentId=&includeArchived=true&limit=&after=` |
| Stats | GET | `/api/workboard/stats` |
| Create card | POST | `/api/workboard/cards` |
| Patch card | PATCH | `/api/workboard/cards/:id` |
| Move card | POST | `/api/workboard/cards/:id/move` |
| Reassign card | POST | `/api/workboard/cards/:id/reassign` |
| Comment | POST | `/api/workboard/cards/:id/comment` |

## Common patterns

### Triage unassigned cards
1. `GET /api/workboard/cards?status=triage` and pick the returned cards with no `agentId` to find cards with no owner.
2. `POST /api/workboard/cards/:id/reassign` with `{ "agentId": "nexus" }` to give one an owner.
3. `POST /api/workboard/cards/:id/move` with `{ "status": "todo" }` to leave triage.

Filters are applied across Gateway pages up to `limit` (default 100, max 200).
Pass the JSON-encoded `nextCursor` as the `after` query parameter for the next page.

### Move and comment in one pass
1. `POST /api/workboard/cards/:id/move` with `{ "status": "ready" }`.
2. `POST /api/workboard/cards/:id/comment` with `{ "body": "Promoted after dependency cleared." }`.

### Create a card for an agent
1. `POST /api/workboard/cards` with `{ "title": "...", "notes": "...", "status": "todo", "agentId": "nexus" }`.
2. Read the returned `card.id` and use it for later moves, reassigns or comments.

## Full reference

See [references/API.md](references/API.md) for every field, limit and error body.
