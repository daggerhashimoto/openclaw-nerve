# Nerve Notes API reference

All paths are relative to the Nerve server origin. The examples use `$NERVE_URL` for it, for example `http://127.0.0.1:3080` (3080 is the default `PORT`; use the origin your Nerve instance listens on). Send `Content-Type: application/json` with every request body.

## Authentication

Every request sends `Authorization: Bearer $NERVE_NOTES_TOKEN`. The value must equal `NERVE_NOTES_TOKEN` in Nerve's `.env`; when that variable is unset, no bearer token is accepted.

Never print or echo the token, and never write it into a reply, a file or a command you show the operator: use the environment variable by name.

```bash
export NERVE_URL="${NERVE_URL:-http://127.0.0.1:3080}"
```

**Who can call.** These routes serve the signed-in operator (session cookie, or any local caller without a bearer when `NERVE_AUTH=false`) and an agent holding `Authorization: Bearer $NERVE_NOTES_TOKEN`.

- The token opens only `/api/notes`: it cannot open the Scratchpad UI routes, `/api/calls` or anything else, and the calls token (`NERVE_CALLS_TOKEN`) cannot open these routes.
- A request that presents a bearer token is judged on the token alone: a wrong token answers `401 { "error": "Invalid notes token", "code": "unauthorized" }` even with auth off, and never falls back to the session cookie.
- With `NERVE_AUTH=false`, a caller without a bearer is the operator.
- Deleting is operator-only. An agent bearer gets `403 { "error": "operator_only" }` and should archive the note instead.

## Privacy and caching

Turning `NERVE_NOTES_TOKEN` on lets an agent read and search every note, so note text enters the agent's context and can be sent to the model provider that serves it. On the server, note text and search words are never logged and never quoted in a validation or server error, and search is a `POST` so the words never appear in a URL or the request log. A `409 version_conflict` returns the current note on purpose, so the caller can merge. Every response from the auth check onward carries `Cache-Control: no-store`, refusals included; a body over the size limit is refused earlier by `bodyLimit` (before auth) with a plain `413` that holds no note.

## Rate limits

| Routes | Limiter |
|---|---|
| `GET /api/notes`, `GET /api/notes/:id` | Polling: 150 requests per 60 seconds |
| `POST /api/notes/search`, `POST /api/notes`, `PATCH /api/notes/:id`, `DELETE /api/notes/:id` | General: 60 requests per 60 seconds |

The limit is per client IP, request method and request path. Over the limit the answer is `429` with the plain-text body `Too many requests. Please try again later.` and a `Retry-After` header in seconds. Every write, and any read that notices an announced change, broadcasts `scratchpad.changed`, so open Nerve tabs update live.

## Note object

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | UUID picked when the note is created |
| `text` | `string` | 1 to 20,000 characters, as written |
| `pinned` | `boolean` | Listed first |
| `archivedAt` | `number \| null` | When it was archived (epoch ms), or `null` |
| `createdAt` | `number` | When it was written (epoch ms) |
| `updatedAt` | `number` | Last change of any kind (epoch ms) |
| `version` | `number` | Goes up by one when the text changes. Pinning and archiving leave it alone |

`revision` in list, search, get, create and PATCH answers is a counter for the whole notes file: it goes up by one with every change. It is not the note's `version`.

---

## Endpoints

### `GET /api/notes`

Lists notes, pinned first, then by `updatedAt` newest first, then `id` ascending.

| Query parameter | Values | Default | Description |
|-----------------|--------|---------|-------------|
| `archived` | `exclude`, `include`, `only` | `exclude` | Archived notes left out, included, or shown alone |
| `pinned` | `true`, `false` | (none) | Only pinned, or only unpinned notes |
| `limit` | `1` to `500` | `100` | Page size |
| `offset` | `0` or more | `0` | Notes to skip after filtering |

`total` is the number of notes after filtering and before paging.

```bash
curl -sS "$NERVE_URL/api/notes?archived=exclude&limit=20&offset=0" \
  -H "Authorization: Bearer $NERVE_NOTES_TOKEN"
```

```json
{ "notes": [ { "id": "0b9f6c1e-6f0e-4a55-9d0a-3f2f0f6b7c11", "text": "Renew the domain", "pinned": false, "archivedAt": null, "createdAt": 1797500000000, "updatedAt": 1797500000000, "version": 1 } ], "total": 12, "revision": 34, "limit": 20, "offset": 0 }
```

Bad parameters answer `400 { "error": "validation_error", "details": "..." }` without touching the store.

### `POST /api/notes/search`

Searches note text. It is a `POST` so the search words stay out of URLs and the request log.

| Body field | Type | Required | Description |
|------------|------|----------|-------------|
| `query` | `string` | Yes | 1 to 500 characters after trimming; split on whitespace into terms |
| `archived` | `string` | No | `exclude` (default), `include` or `only` |
| `limit` | `number` | No | 1 to 100, default 20 |

Matching ignores case and accents (NFKD, combining marks removed, lower-cased, final `ς` read as `σ` and `ß` as `ss`) and every term must appear somewhere in the note. Results are ranked by total term occurrences, then pinned, then `updatedAt` newest first (then `id`). `total` counts every match before `limit`.

```bash
curl -sS -X POST "$NERVE_URL/api/notes/search" \
  -H "Authorization: Bearer $NERVE_NOTES_TOKEN" -H 'Content-Type: application/json' \
  -d '{ "query": "renew domain", "archived": "exclude", "limit": 20 }'
```

```json
{ "results": [ { "note": { "id": "0b9f6c1e-6f0e-4a55-9d0a-3f2f0f6b7c11", "text": "Renew the domain before 3 March", "pinned": false, "archivedAt": null, "createdAt": 1797500000000, "updatedAt": 1797500000000, "version": 2 }, "snippet": "Renew the domain before 3 March" } ], "total": 1, "revision": 35 }
```

`snippet` is up to 160 characters of the original note text around the first match, newlines turned into spaces, with `…` where it was cut.

### `GET /api/notes/:id`

Returns `{ "note": { ... }, "revision": 35 }`. `404 { "error": "not_found" }` for an unknown id; `410 { "error": "deleted" }` for a deleted note.

```bash
ID=0b9f6c1e-6f0e-4a55-9d0a-3f2f0f6b7c11   # a note id from a list or search answer
curl -sS "$NERVE_URL/api/notes/$ID" \
  -H "Authorization: Bearer $NERVE_NOTES_TOKEN"
```

### `POST /api/notes`

| Body field | Type | Required | Description |
|------------|------|----------|-------------|
| `text` | `string` | Yes | 1 to 20,000 characters, not only spaces |
| `id` | `string` | No | A UUID; the server picks one when it is missing |

Answers `201 { "note": { ... }, "revision": 36 }` when the note is new. The same `id` again answers `200` with the note as it stands, so a create whose answer was lost can be sent again; the text of a retry is ignored. Only a caller that sends its own `id` gets this: without one, every request makes a new note, so send one (for example from `uuidgen`) when you may retry. An `id` that was deleted answers `410`.

```bash
NOTE_ID=$(uuidgen | tr 'A-Z' 'a-z')   # keep it: a retry sends the same id
curl -sS -X POST "$NERVE_URL/api/notes" \
  -H "Authorization: Bearer $NERVE_NOTES_TOKEN" -H 'Content-Type: application/json' \
  -d "{ \"id\": \"$NOTE_ID\", \"text\": \"Renew the domain before 3 March\" }"
```

### `PATCH /api/notes/:id`

| Body field | Type | Description |
|------------|------|-------------|
| `text` | `string` | The new text, 1 to 20,000 characters and not only spaces. Needs `version` |
| `version` | `number` | The version the new text is based on, from `GET /api/notes/:id` or a list/search result |
| `pinned` | `boolean` | Pin or unpin |
| `archived` | `boolean` | Archive or restore |

Send at least one of `text`, `pinned` and `archived`; `text` without `version` is `400`. Answers `200 { "note": { ... }, "revision": 37, "changed": true }`; `changed` is `false` when the note already matched. A stale `version` answers `409 { "error": "version_conflict", "latest": { ... }, "revision": 37 }`; `latest` is the note as it stands. Read it, merge your change and retry with `latest.version`.

```bash
curl -sS -X PATCH "$NERVE_URL/api/notes/$ID" \
  -H "Authorization: Bearer $NERVE_NOTES_TOKEN" -H 'Content-Type: application/json' \
  -d '{ "text": "Renew the domain before 3 March", "version": 3 }'

curl -sS -X PATCH "$NERVE_URL/api/notes/$ID" \
  -H "Authorization: Bearer $NERVE_NOTES_TOKEN" -H 'Content-Type: application/json' \
  -d '{ "pinned": true }'

curl -sS -X PATCH "$NERVE_URL/api/notes/$ID" \
  -H "Authorization: Bearer $NERVE_NOTES_TOKEN" -H 'Content-Type: application/json' \
  -d '{ "archived": true }'
```

### `DELETE /api/notes/:id?version=<version>`

Operator only. Deletes the note for good if its text is still at `version` and answers `{ "ok": true }`, also when it was already deleted. An agent bearer gets `403 { "error": "operator_only" }` before the store is touched; agents archive instead. Other errors match the Scratchpad delete and PATCH.

Agents cannot use it, so there is no agent example. The operator's own Nerve session (the session cookie when `NERVE_AUTH=true`) sends it, for example from the Scratchpad view.

---

## Errors

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid body, missing `version` for text, or bad query parameters |
| 401 | `{ "error": "Invalid notes token", "code": "unauthorized" }` | A bearer token was sent and it does not match `NERVE_NOTES_TOKEN` |
| 401 | `{ "error": "Authentication required" }` | No bearer token, `NERVE_AUTH=true`, and no valid session (a stale session cookie answers `{ "error": "Invalid or expired session" }`) |
| 403 | `{ "error": "operator_only" }` | An agent bearer tried to delete a note |
| 404 | `{ "error": "not_found" }` | No such note |
| 409 | `{ "error": "version_conflict", "latest": { ... }, "revision": 37 }` | The text changed since `version`. `latest` is the note as it stands |
| 410 | `{ "error": "deleted" }` | The note was deleted |
| 429 | plain text `Too many requests. Please try again later.` | Rate limit exceeded; `Retry-After` gives the seconds |
| 413 | plain text `Request body too large` | The body is over the server's size limit; refused before auth |
| 500 | `{ "error": "Internal server error" }` | A write could not be confirmed, including a disk sync failure; it may still have been applied. Check with `GET` or search first; a create can be sent again with the same `id` |
| 503 | `{ "error": "store_unreadable" }` | `notes.json` is damaged, was written by a newer Nerve, or a write would overflow a counter |
