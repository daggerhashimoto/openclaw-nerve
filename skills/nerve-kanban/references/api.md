# Nerve Kanban API reference

All paths are relative to the Nerve server origin. The examples use `$NERVE_URL` for it, for example `http://localhost:3080` (3080 is the default `PORT`; use whatever host and port your Nerve instance listens on). Send `Content-Type: application/json` with every request body.

**Authentication:** when Nerve runs with `NERVE_AUTH=true`, every `/api/kanban` request needs the session cookie from `POST /api/auth/login` (body `{ "password": "..." }`). Without it you get `401 { "error": "Authentication required" }` (or `"Invalid or expired session"`). With auth off, no cookie is needed.

```bash
export NERVE_URL=http://localhost:3080
# Only when auth is on: log in once and reuse the cookie jar with -b
curl -c /tmp/nerve.cookies -X POST "$NERVE_URL/api/auth/login" \
  -H 'Content-Type: application/json' -d '{ "password": "<password>" }'
```

The examples below leave the cookie out. With auth on, add `-b /tmp/nerve.cookies` to every `curl`.

**Rate limits:** `GET /api/kanban/tasks` and `GET /api/kanban/proposals` use the Polling limiter (150 requests per minute per client, method and path). Every other Kanban route uses the General limiter (60 requests per minute per client, method and path). Over the limit you get `429` with a plain-text body and a `Retry-After` header.

---

## Type definitions

### TaskStatus
```typescript
// Lowercase kebab-case, 1 to 64 chars. Must be a built-in status or a key in the board config's columns.
type TaskStatus = string;
// Built-in: 'backlog' | 'todo' | 'in-progress' | 'review' | 'done' | 'cancelled'
```

### TaskPriority
```typescript
type TaskPriority = 'critical' | 'high' | 'normal' | 'low';
```

### TaskActor
```typescript
type TaskActor = 'operator' | `agent:${string}`;
```

### ThinkingLevel
```typescript
type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'adaptive' | 'max' | 'ultra';
```

### ProposalStatus
```typescript
type ProposalStatus = 'pending' | 'approved' | 'rejected';
```

### KanbanTask
Optional fields are left out of the JSON when unset.
```typescript
interface KanbanTask {
  id: string;                // slug from the title (max 30 chars), "-2", "-3"... on clash; never changes
  creationId?: string;       // UUID assigned on creation (absent on legacy tasks); distinguishes reused slugs
  prerequisiteIds?: string[]; // up to 50 distinct task IDs; advisory only (never blocks or triggers runs)
  unresolvedPrerequisiteCount?: number; // list responses only, when prerequisiteIds is non-empty; count not in "done"
  title: string;             // 1 to 500 chars
  description?: string;      // max 10000 chars
  status: TaskStatus;
  priority: TaskPriority;
  createdBy: TaskActor;      // as sent by the creator, default "operator"
  createdAt: number;         // epoch ms
  updatedAt: number;         // epoch ms
  version: number;           // CAS version: starts at 1, +1 on every PATCH, reorder, workflow transition, unconfirmed stop, applied update proposal
  sourceSessionKey?: string;
  assignee?: TaskActor;      // canonical form, see "Assignee rules"
  labels: string[];          // max 50, each max 100 chars
  columnOrder: number;       // position within the column, lowest first
  run?: TaskRunLink;         // server-owned, PATCH ignores it
  result?: string;           // agent result, Kanban markers stripped
  resultAt?: number;         // epoch ms
  completedAt?: number;      // epoch ms; stamped on entering "done", cleared on leaving "done"
  reviewAt?: number;         // epoch ms; stamped on entering "review" and on a new result there, cleared on leaving "review"
  model?: string;            // model override for execution
  thinking?: ThinkingLevel;
  dueAt?: number;            // epoch ms
  estimateMin?: number;
  actualMin?: number;
  feedback: TaskFeedback[];  // added by approve (with note), reject, abort (with note), triage (as agent:nerve-triage)
  triageLabels?: Record<string, 'added' | 'removed'>; // read-only; what the triage sweep last did with each duplicate label
}
```

### TaskRunLink
```typescript
interface TaskRunLink {
  sessionKey: string;        // run correlation key: "kanban-root:kb-..." ("kb-<id>-<ms>" on runs an earlier Nerve spawned)
  parentSessionKey?: string; // root session key the run launched under
  resultUnavailable?: boolean; // true when the worker finished but its result could not be read; recover via /retry-result
  childSessionKey?: string;  // real worker session key, attached after launch
  sessionId?: string;        // same value as childSessionKey
  runId?: string;            // gateway run ID when returned
  startedAt: number;
  endedAt?: number;
  status: 'running' | 'done' | 'error' | 'aborted';
  error?: string;            // e.g. "Spawn failed: ...", "Run timed out (polling limit reached)", or unconfirmed stop warning on "aborted"
}
```

### TaskFeedback
```typescript
interface TaskFeedback {
  at: number;
  by: TaskActor;             // workflow endpoints always record "operator"
  note: string;
  result?: string;           // on a reject: the result it sent back (up to 4000 chars), sent to the next run with the note
}
```

### KanbanBoardConfig
```typescript
interface KanbanBoardConfig {
  columns: Array<{
    key: TaskStatus;         // custom keys allowed
    title: string;           // 1 to 100 chars
    visible: boolean;        // whether the board shows the column
  }>;                        // 1 to 10; must include backlog, todo, in-progress, review, done
  defaults: {
    status: TaskStatus;      // default "todo"
    priority: TaskPriority;  // default "normal"
  };
  proposalPolicy: 'confirm' | 'auto';  // default "confirm"
  defaultModel?: string;         // max 100 chars, unset by default
  defaultThinking?: string;      // any string, max 20 chars, unset by default
}
```

### KanbanProposal
```typescript
interface KanbanProposal {
  id: string;               // UUID
  type: 'create' | 'update';
  payload: Record<string, unknown>;  // assignee canonicalized
  sourceSessionKey?: string;
  proposedBy: TaskActor;
  proposedAt: number;       // epoch ms
  status: ProposalStatus;
  version: number;          // 1 when created, 2 after API approve/reject; not used for concurrency
  resolvedAt?: number;
  resolvedBy?: TaskActor;   // "operator" via the API, the proposer under auto policy
  reason?: string;          // rejection reason
  resultTaskId?: string;    // created or updated task ID
}
```

### TaskListResult (pagination envelope)
```typescript
interface TaskListResult {
  items: KanbanTask[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}
```

### Assignee rules

- Accepted: `"operator"` and `"agent:<id>"`. Anything after the agent ID is dropped: `agent:designer:main` is stored as `agent:designer`.
- `agent:main` (with or without a suffix) is rejected: `400 { "error": "validation_error", "details": "Invalid Kanban assignee: agent:main" }`.
- The assignee decides how `execute` launches the task. A stored legacy `agent:main` counts as unassigned.

---

## Error responses

Handler errors are JSON:

| Error code | HTTP status | Shape | When |
|---|---|---|---|
| `validation_error` | 400 | `{ error, details }` | Invalid JSON (`details: "Invalid JSON body"`), schema failure (`details` is `<field>: <message>` pairs joined by `; `), invalid assignee, invalid `limit`/`offset`, invalid prerequisites (missing, duplicate, self-link, cycle, replaced `prerequisiteCreations`, or >50), invalid proposal status filter |
| `validation_error` | 400 | `{ error, details, allowed }` | Well-formed status that the board does not allow. `details: "status: Unknown status \"<status>\""` |
| `validation_error` | 400 | `{ error, details, statuses }` | Board config: `Missing required board columns: ...` or `Cannot remove columns still in use: ...` |
| `not_found` | 404 | `{ error, details }` | `Task not found: <id>`, `Proposal not found: <id>`, `Referenced task not found: <id>`. `GET /api/kanban/tasks/:id` returns `{ error }` only |
| `version_conflict` | 409 | `{ error, serverVersion?, latest?, details? }` | Stale `version` or `creationId` on PATCH, reorder, execute, approve, reject, or retry-result. PATCH, reorder, approve and reject include `serverVersion` and `latest`; execute includes `details` and `latest`; retry-result includes `details` |
| `anchor_changed` | 409 | `{ error, details, serverVersion, latest }` | Reorder with `anchor` when the neighboring card is no longer in the target column |
| `invalid_transition` | 409 | `{ error, from, to, details, message }` | Workflow action not allowed from the task's current state, or `abort` `expectedRunKey` mismatch (`details` and `message` carry the same reason) |
| `duplicate_execution` | 409 | `{ error, details }` | Execute on a task that is already `in-progress`. `details: "Task is already being executed"` |
| `invalid_execution_target` | 409 | `{ error, details }` | Execute: parent root session is missing, gateway default agent could not be determined, or previous run ended with `resultUnavailable: true` (use `/retry-result`) |
| `already_resolved` | 409 | `{ error, proposal }` | Approve or reject on a proposal that is not `pending` |
| `gateway_unsupported` | 501 | `{ ok: false, code, error, missing }` | Execute on a gateway that does not advertise `sessions.list`, `sessions.create` or `sessions.send` |
| `result_unavailable` | 503 | `{ error, details }` | `/retry-result` could not read or attribute the original run's result yet |

Outside the handlers: `401` JSON from the auth middleware, `429` plain text from the rate limiter, `500 { "error": "Internal server error" }` for unexpected failures (for example a failed gateway session lookup during execute).

---

## Endpoints

### GET /api/kanban/tasks

List tasks with optional filters, pagination and conditional polling. Uses the Polling rate limiter (150/min).

**Query parameters:**

| Param | Type | Description |
|---|---|---|
| `status` | string (repeatable, comma-separated; `status[]` also works) | Filter by status(es) |
| `priority` | string (repeatable, comma-separated; `priority[]` also works) | Filter by priority(ies) |
| `assignee` | string | Exact match on the stored assignee (e.g. `operator`, `agent:designer`) |
| `label` | string (repeatable) | Exact label match; every repeated `label` parameter must match |
| `view` | string | Set `board` for lightweight summary cards (`summary: true`, `descriptionPreview` up to 180 chars, `description` and `result` omitted, `feedback: []`); when `offset` is `0`, the response also includes `config` |
| `q` | string | Case-insensitive substring search over title, description, labels |
| `limit` | number | Page size (positive integer, default 50, clamped to max 200; non-integers or `< 1` return `400`) |
| `offset` | number | Skip N tasks (non-negative integer, default 0; non-integers or `< 0` return `400`) |

Unknown `status` or `priority` values match nothing. Tasks with `prerequisiteIds` include `unresolvedPrerequisiteCount` computed against the complete board at the same revision.

**Caching and revision headers:** responses set `Cache-Control: private, no-store`, `X-Kanban-Revision` (shared with `GET /api/kanban/proposals`) and a per-URL weak `ETag`. Send that `ETag` in `If-None-Match` to get `304` with no body when the board has not changed. Restart pagination if `X-Kanban-Revision` changes between pages. When using `view=board`, fetch `GET /api/kanban/tasks/:id` before editing a task.

**Response:** `200` with `TaskListResult` (or `304` when `If-None-Match` matches). With `view=board` and `offset=0`, the envelope also includes `config: KanbanBoardConfig`.

**Errors:** `400 validation_error` for invalid `limit` or `offset`.

**Sort order:** board column order, then `columnOrder`, then `updatedAt` descending.

```bash
# List all todo tasks
curl "$NERVE_URL/api/kanban/tasks?status=todo"

# Search with pagination
curl "$NERVE_URL/api/kanban/tasks?q=deploy&limit=10&offset=0"

# Multiple status filters
curl "$NERVE_URL/api/kanban/tasks?status=todo,in-progress"
```

---

### GET /api/kanban/tasks/:id

Fetch one task.

**Response:** `200` with `KanbanTask`.

**Errors:** `404 { "error": "not_found" }` (no `details` on this route).

```bash
curl "$NERVE_URL/api/kanban/tasks/fix-login-bug"
```

---

### POST /api/kanban/tasks

Create a task. It is appended to the end of its column.

**Body:**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `title` | string (1 to 500) | **yes** | | |
| `prerequisiteIds` | string[] (max 50, each 1 to 200 chars) | no | | Advisory prerequisite task IDs (distinct, existing, no self-link or cycles) |
| `description` | string (max 10000) | no | | |
| `status` | TaskStatus | no | config `defaults.status` | Any allowed status, no workflow check |
| `priority` | TaskPriority | no | config `defaults.priority` | |
| `createdBy` | TaskActor | no | `"operator"` | |
| `sourceSessionKey` | string (max 500) | no | | |
| `assignee` | TaskActor | no | | Canonicalized, `agent:main` rejected |
| `labels` | string[] (max 50 items, 100 chars each) | no | `[]` | |
| `model` | string (max 200) | no | | Model for execution |
| `thinking` | ThinkingLevel | no | | |
| `dueAt` | number | no | | epoch ms |
| `estimateMin` | number (0 or more) | no | | |

**Response:** `201` with `KanbanTask` (`version: 1`).

**Errors:** `400 validation_error` (bad JSON or fields, unknown status with `allowed`, invalid assignee).

```bash
curl -X POST "$NERVE_URL/api/kanban/tasks" \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "Fix login bug",
    "description": "Users report 500 on /auth/login with special chars",
    "priority": "high",
    "labels": ["bug", "auth"]
  }'
```

---

### PATCH /api/kanban/tasks/:id

Update a task. Requires the CAS version. Omitted fields are left alone; `null` clears a nullable field.

**Path params:** `id`: task ID (slug)

**Body:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `version` | number (integer, 1 or more) | **yes** | Must match the current version |
| `creationId` | string (UUID) \| null | no | Optional CAS guard for reused slugs (`null` for legacy tasks); mismatch returns `409 version_conflict`. Not stored |
| `prerequisiteIds` | string[] (max 50, each 1 to 200 chars) | no | Replaces prerequisite links (`[]` clears; omit to keep). Missing IDs, duplicates, self-links or cycles return `400` |
| `prerequisiteCreations` | `Array<{ id, creationId: string \| null }>` (max 50) | no | Optional guard checked under the write lock when `prerequisiteIds` is sent; a replaced prerequisite returns `400`. Not stored |
| `title` | string (1 to 500) | no | |
| `description` | string (max 10000) \| null | no | null clears |
| `status` | TaskStatus | no | No workflow check; moves to the end of the new column. A status change to any status other than `in-progress` while the run is `running` ends the run as `aborted` and asks the gateway to stop the agent session (best effort, as `/abort` does); with no run, or a run that is not `running`, nothing happens to the run |
| `priority` | TaskPriority | no | |
| `assignee` | TaskActor \| null | no | Canonicalized; null clears |
| `labels` | string[] (max 50, 100 chars each) | no | Replaces all labels |
| `model` | string (max 200) \| null | no | null clears |
| `thinking` | ThinkingLevel \| null | no | null clears |
| `dueAt` | number \| null | no | null clears |
| `estimateMin` | number (0 or more) \| null | no | null clears |
| `actualMin` | number (0 or more) \| null | no | null clears |
| `result` | string (max 50000) \| null | no | null clears |
| `resultAt` | number \| null | no | null clears |
| `feedback` | TaskFeedback[] | no | Replaces the whole list |
| `run` | TaskRunLink \| null | no | Accepted but ignored (server-owned) |

**Response:** `200` with the updated `KanbanTask` (version incremented).

**Errors:** `400 validation_error`, `404 not_found`, `409 version_conflict` (`{ error, serverVersion, latest }`).

```bash
curl -X PATCH "$NERVE_URL/api/kanban/tasks/fix-login-bug" \
  -H 'Content-Type: application/json' \
  -d '{
    "version": 1,
    "priority": "critical",
    "labels": ["bug", "auth", "urgent"]
  }'
```

---

### DELETE /api/kanban/tasks/:id

Permanently delete a task. Any status, no version needed. If the deleted task has a run with `status: "running"`, Nerve asks the gateway to stop the worker's agent session (`chat.abort` on `run.childSessionKey`, best effort; if the launch is still in flight without a child session key yet, Nerve sends `chat.abort` when the launch finishes). If another task still lists this task's ID in `prerequisiteIds`, its slug stays reserved until those links are removed or replaced.

**Path params:** `id`: task ID

**Response:** `200` `{ "ok": true }`

**Errors:** `404 not_found`.

```bash
curl -X DELETE "$NERVE_URL/api/kanban/tasks/fix-login-bug"
```

---

### POST /api/kanban/tasks/:id/reorder

Move a task to a position in its own column or another column. A plain move with no workflow check (moving to `in-progress` does not start a run). A status change to any status other than `in-progress` while the run is `running` ends the run as `aborted` and asks the gateway to stop the run's agent session (best effort, as for `/abort`); with no run, or a run that is not `running`, nothing happens to the run. The task stays in the column it was moved to.

**Path params:** `id`: task ID

**Body:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `version` | number (integer, 1 or more) | **yes** | CAS version |
| `targetStatus` | TaskStatus | **yes** | Destination column (any allowed status) |
| `targetIndex` | number (integer, 0 or more) | **yes** | Zero-based position; past the end is clamped to the end |
| `anchor` | `{ id: string, side: 'before' \| 'after' }` | no | For filtered views: locate the position relative to a neighboring card in the full column (takes precedence over `targetIndex`). Returns `409 anchor_changed` if that card is no longer in `targetStatus` |

The target column is renumbered `0, 1, 2...` with the task inserted at the resolved position. Only the moved task's `version` goes up.

**Response:** `200` with the moved `KanbanTask`.

**Errors:** `400 validation_error`, `404 not_found`, `409 version_conflict` (`{ error, serverVersion, latest }`), `409 anchor_changed` (`{ error: "anchor_changed", details, serverVersion, latest }`).

```bash
curl -X POST "$NERVE_URL/api/kanban/tasks/fix-login-bug/reorder" \
  -H 'Content-Type: application/json' \
  -d '{ "version": 2, "targetStatus": "todo", "targetIndex": 0 }'
```

---

### POST /api/kanban/tasks/:id/execute

Start an agent run. Moves the task from `todo` or `backlog` to `in-progress` and launches the worker in the background; the response comes back before the launch finishes.

**Path params:** `id`: task ID

**Body (optional, may be empty):**

| Field | Type | Notes |
|---|---|---|
| `version` | number (integer, 1 or more) | Optional CAS check against the current task version; mismatch returns `409 version_conflict` and launches nothing |
| `creationId` | string (UUID) \| null | Optional CAS check against the task's `creationId` (`null` for legacy tasks); mismatch returns `409 version_conflict` |
| `model` | string (max 200) | Model for this run, saved on the task |
| `thinking` | ThinkingLevel | Thinking level for this run, saved on the task |

**Launch settings:** model is request, then task `model`, then config `defaultModel` (no model is sent if all are unset). Thinking is request, then task `thinking`, then config `defaultThinking`; empty/unset launches as `low` (an explicit `off` is preserved). The prompt contains the task title and description, plus the last rejected result and up to five operator feedback notes when re-running a rejected task.

**How the worker is launched:**
- Every task runs under an agent root: `agent:<id>:main` when assigned to `agent:<id>`, or for an unassigned or `operator` task, the gateway's default agent resolved from `agents.list` (`agent:<defaultId>:<mainKey>`, with `mainKey` defaulting to `main`; legacy gateways without `agents.list` fall back to `agent:main:main`). Nerve checks that the root exists (`sessions.list`), stores it on `run.parentSessionKey`, creates a child session `agent:<id>:subagent:<uuid>` under it (`sessions.create`), sends the prompt (`sessions.send`), polls until the child is done, and posts a completion report back into the root. Works on every platform, and the child has the root agent's tools, `exec` included.

**Response:** `200` with the updated `KanbanTask` (`status: "in-progress"`, `run.status: "running"`, `run.parentSessionKey` set, `result` and `resultAt` cleared). `run.childSessionKey` and `run.runId` are attached later.

**Completion:** the server checks 3 seconds after launch, then every 5 seconds, up to 720 checks (about 60 minutes). Success moves the task to `review` with the agent's last message as `result` (markers become proposals and are stripped). If the worker finishes but its result cannot be read after retries, the task returns to `todo` with `run.status: "error"`, `run.error: "Result unavailable"` and `run.resultUnavailable: true` (recover via `POST /api/kanban/tasks/:id/retry-result`). Failure, launch failure (`run.error: "Spawn failed: ..."`), an agent run that timed out, was interrupted or was stopped (`"Agent run timed out"`, `"Agent run was interrupted"`, `"Agent run was stopped"`) or the polling limit (`"Run timed out (polling limit reached)"`) moves it back to `todo` with `run.status: "error"`.

**Errors:**
- `400 validation_error`: invalid JSON or fields.
- `404 not_found`.
- `409 duplicate_execution`: task is already `in-progress`, with or without an active run (`details: "Task is already being executed"`).
- `409 version_conflict`: `version` or `creationId` changed before launch (`{ error, details, latest }`).
- `409 invalid_execution_target`: parent root session not found (`Parent agent session not found: ...`), gateway default agent could not be determined, or previous run needs `POST /api/kanban/tasks/:id/retry-result` (`run.resultUnavailable: true`).
- `409 invalid_transition`: task not in `todo` or `backlog` (`This task is not waiting to run. It is in <column title>.`).
- `501 gateway_unsupported`: gateway lacks `sessions.list`, `sessions.create` or `sessions.send`.
- `500`: the gateway session lookup for the parent root failed.

```bash
curl -X POST "$NERVE_URL/api/kanban/tasks/fix-login-bug/execute" \
  -H 'Content-Type: application/json' \
  -d '{ "thinking": "medium" }'
```

---

### POST /api/kanban/tasks/:id/retry-result

Recover the result of a finished run whose history could not be read (`run.resultUnavailable: true`, `run.status: "error"`, task in `todo` or `backlog`). Reads the original child session without creating a new session or relaunching the agent.

**Path params:** `id`: task ID

**Body:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `version` | number (integer, 1 or more) | **yes** | Current task version |
| `sessionKey` | string (non-empty) | **yes** | Must match `task.run.sessionKey` |

**Response:** `200` with the updated `KanbanTask` (moved to `review` with `result`, `resultAt`, markers applied and `run.resultUnavailable` cleared).

**Errors:**
- `400 validation_error`: missing or invalid `version` or `sessionKey`.
- `404 not_found`.
- `409 version_conflict`: task version, status, `resultUnavailable` flag or `run.sessionKey` no longer matches.
- `503 result_unavailable`: result still cannot be read or attributed to the original run.

```bash
curl -X POST "$NERVE_URL/api/kanban/tasks/fix-login-bug/retry-result" \
  -H 'Content-Type: application/json' \
  -d '{ "version": 3, "sessionKey": "kanban-root:kb-fix-login-bug-fix-login-bug-v2-1708100000000" }'
```

---

### POST /api/kanban/tasks/:id/approve

Approve a task in review: `review` to `done`.

**Path params:** `id`: task ID

**Body (optional):**

| Field | Type | Notes |
|---|---|---|
| `note` | string (max 5000) | Added to feedback as `operator` |
| `version` | number | Optional. The task `version` that was reviewed; a task changed since stays in `review` and answers `409 version_conflict` |

**Response:** `200` with the updated `KanbanTask`.

**Errors:** `400 validation_error`, `404 not_found`, `409 invalid_transition` if not in `review` (`This task is not waiting for review. It is in <column title>.`), `409 version_conflict` if `version` was given and the task changed since (the body carries `serverVersion` and `latest`).

```bash
curl -X POST "$NERVE_URL/api/kanban/tasks/fix-login-bug/approve" \
  -H 'Content-Type: application/json' \
  -d '{ "note": "Looks good, merging." }'
```

---

### POST /api/kanban/tasks/:id/reject

Reject a task in review: `review` to `todo`. Clears `run`, `result` and `resultAt` so it can be executed again.

**Path params:** `id`: task ID

**Body:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `note` | string (1 to 5000) | **yes** | Added to feedback as `operator` |
| `version` | number (integer, 1 or more) | no | Optional CAS check for the reviewed task version; a task changed since stays in `review` and answers `409 version_conflict` |

**Response:** `200` with the updated `KanbanTask`.

**Errors:** `400 validation_error` (missing body, missing note or invalid `version`), `404 not_found`, `409 invalid_transition` if not in `review` (`This task is not waiting for review. It is in <column title>.`), `409 version_conflict` (`{ error, details, serverVersion, latest }`) if `version` was given and the task changed since.

```bash
curl -X POST "$NERVE_URL/api/kanban/tasks/fix-login-bug/reject" \
  -H 'Content-Type: application/json' \
  -d '{ "note": "Missed edge case with unicode chars. Retry." }'
```

---

### POST /api/kanban/tasks/:id/abort

Abort a running task: `in-progress` to `todo`, run marked `aborted`. Nerve stops tracking the run and asks the gateway to stop the run's agent session (`chat.abort` on `run.childSessionKey`). That request is best effort: it is skipped when the run has no child session yet (the launch is still in flight; Nerve then sends it when the launch links the child), and a failed or slow gateway does not change the response. If the gateway does not confirm the stop, Nerve records a warning in `run.error` asynchronously and increments `version` again.

**Path params:** `id`: task ID

**Body (optional):**

| Field | Type | Notes |
|---|---|---|
| `expectedRunKey` | string (non-empty) | Optional `run.sessionKey` of the run to stop; if the task is running a different run, nothing is stopped and the response is `409 invalid_transition` |
| `note` | string (max 5000) | Added to feedback as `operator` |

**Response:** `200` with the updated `KanbanTask`.

**Errors:** `400 validation_error`, `404 not_found`, `409 invalid_transition` if not `in-progress` with a running run (`This task is not running. It is in <column title>.`) or if `expectedRunKey` does not match the active run (`This task run changed. Refresh before stopping it.`).

```bash
curl -X POST "$NERVE_URL/api/kanban/tasks/fix-login-bug/abort" \
  -H 'Content-Type: application/json' \
  -d '{ "note": "Taking too long, will rethink approach." }'
```

---

### POST /api/kanban/tasks/:id/complete

Complete the task's active run yourself. Nerve's own pollers update the store directly and do not call this endpoint. No separate webhook secret: same authentication as every other route.

**Path params:** `id`: task ID

**Body:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `sessionKey` | string (1 to 500) | **yes** | Must match the run's `sessionKey`, `childSessionKey`, `sessionId` or `runId` |
| `result` | string (max 50000) | no | Agent output. Kanban markers become proposals and are stripped |
| `error` | string (max 5000) | no | Marks the run failed |

**Behavior:**
- With `error`: run `status` becomes `error`, task goes to `todo`, `result` is cleared, markers are not parsed.
- Without `error`: run `status` becomes `done`, task goes to `review`, a non-empty `result` is stored with `resultAt`. Marker proposals get `proposedBy` set to `task.assignee ?? "operator"` for agent-root runs (or `"agent:<sessionKey>"` for legacy runs without a parent root). When both parent and child session keys are known, Nerve also attempts a completion report to the parent root.

**Response:** `200` with the updated `KanbanTask`.

**Errors:** `400 validation_error` (including a missing `sessionKey`), `404 not_found`, `409 invalid_transition` with `message` `No active run to complete on task "<id>"` or `Run key mismatch for task "<id>": active run is "<key>", got "<sessionKey>"` (nothing is changed).

```bash
# Success
curl -X POST "$NERVE_URL/api/kanban/tasks/fix-login-bug/complete" \
  -H 'Content-Type: application/json' \
  -d '{ "sessionKey": "kb-fix-login-bug-1708100000000", "result": "Fixed the bug. Escaped special chars in auth handler." }'

# Error
curl -X POST "$NERVE_URL/api/kanban/tasks/fix-login-bug/complete" \
  -H 'Content-Type: application/json' \
  -d '{ "sessionKey": "kb-fix-login-bug-1708100000000", "error": "Agent timed out" }'
```

---

### GET /api/kanban/proposals

List proposals, optionally filtered by status. Uses the Polling rate limiter (150/min).

**Query parameters:**

| Param | Type | Notes |
|---|---|---|
| `status` | ProposalStatus | `pending`, `approved`, or `rejected` |

**Caching and revision headers:** responses set `Cache-Control: private, no-store`, `X-Kanban-Revision` (shared with `GET /api/kanban/tasks`) and a per-URL weak `ETag`. Send `If-None-Match` to get `304` with no body when unchanged.

**Response:** `200` `{ proposals: KanbanProposal[] }`, most recent first (or `304` when `If-None-Match` matches).

**Errors:** `400 { "error": "validation_error", "details": "Invalid status filter" }`.

```bash
# All pending proposals
curl "$NERVE_URL/api/kanban/proposals?status=pending"
```

---

### POST /api/kanban/proposals

Create a proposal for a task creation or update.

**Body:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `type` | `'create'` \| `'update'` | **yes** | |
| `payload` | object | **yes** | See below; unknown keys are dropped |
| `sourceSessionKey` | string (max 500) | no | |
| `proposedBy` | TaskActor | no | default `"operator"` |

**Payload for `type: 'create'`:**

| Field | Type | Required |
|---|---|---|
| `title` | string (1 to 500) | **yes** |
| `description` | string (max 10000) | no |
| `status` | TaskStatus | no |
| `priority` | TaskPriority | no |
| `assignee` | TaskActor | no |
| `labels` | string[] (max 50, 100 chars each) | no |
| `model` | string (max 200) | no |
| `thinking` | ThinkingLevel | no |
| `dueAt` | number | no |
| `estimateMin` | number (0 or more) | no |

The created task gets `createdBy` set to the proposal's `proposedBy`.

**Payload for `type: 'update'`:**

| Field | Type | Required |
|---|---|---|
| `id` | string (existing task) | **yes** |
| `title` | string (1 to 500) | no |
| `description` | string (max 10000) | no |
| `status` | TaskStatus | no |
| `priority` | TaskPriority | no |
| `assignee` | TaskActor | no |
| `labels` | string[] (max 50, 100 chars each) | no |
| `result` | string (max 50000) | no |

Applying an update skips the version check and workflow checks and increments the task's `version`. A status change to any status other than `in-progress` while the run is `running` ends the run as `aborted` and asks the gateway to stop the agent session (best effort, as PATCH does); with no run, or a run that is not `running`, nothing happens to the run. This also holds for an update applied at once under `proposalPolicy: "auto"`, including one from a marker in another task's result.

**Behavior:** with `proposalPolicy: "confirm"` (default) the proposal stays `pending`. With `"auto"` it is applied at once and returned as `approved` with `resultTaskId` set and `resolvedBy` equal to `proposedBy`.

**Response:** `201` with `KanbanProposal`.

**Errors:** `400 validation_error` (bad JSON, payload, status with `allowed`, assignee), `404 { "error": "not_found", "details": "Referenced task not found: <id>" }` for an update of a missing task.

```bash
# Agent proposes a new task
curl -X POST "$NERVE_URL/api/kanban/proposals" \
  -H 'Content-Type: application/json' \
  -d '{
    "type": "create",
    "payload": { "title": "Add rate limiting to uploads", "priority": "high" },
    "proposedBy": "agent:designer"
  }'

# Agent proposes updating an existing task
curl -X POST "$NERVE_URL/api/kanban/proposals" \
  -H 'Content-Type: application/json' \
  -d '{
    "type": "update",
    "payload": { "id": "fix-login-bug", "status": "done", "result": "Fixed and deployed." },
    "proposedBy": "agent:designer"
  }'
```

---

### POST /api/kanban/proposals/:id/approve

Approve a pending proposal and apply it (create or update the task). No body.

**Path params:** `id`: proposal UUID

**Response:** `200` with `{ proposal: KanbanProposal, task: KanbanTask }`.

**Errors:**
- `400 validation_error` if the proposed status is no longer allowed.
- `404 not_found` if the proposal (`Proposal not found: <id>`) or, for an update, the task (`Task not found: <id>`) does not exist.
- `409 already_resolved` (`{ error, proposal }`) if it was already approved or rejected.

```bash
curl -X POST "$NERVE_URL/api/kanban/proposals/<proposal-id>/approve"
```

---

### POST /api/kanban/proposals/:id/reject

Reject a pending proposal.

**Path params:** `id`: proposal UUID

**Body (optional):**

| Field | Type | Notes |
|---|---|---|
| `reason` | string (max 5000) | Rejection reason |

**Response:** `200` with `{ proposal: KanbanProposal }`.

**Errors:** `400 validation_error`, `404 not_found` (`Proposal not found: <id>`), `409 already_resolved`.

```bash
curl -X POST "$NERVE_URL/api/kanban/proposals/<proposal-id>/reject" \
  -H 'Content-Type: application/json' \
  -d '{ "reason": "Not needed right now." }'
```

---

### GET /api/kanban/config

Get the board configuration.

**Response:** `200` with `KanbanBoardConfig`. Defaults: columns `backlog`, `todo` ("To Do"), `in-progress`, `review`, `done` visible and `cancelled` hidden; `defaults` `{ status: "todo", priority: "normal" }`; `proposalPolicy: "confirm"`. `defaultModel` and `defaultThinking` are absent until set.

```bash
curl "$NERVE_URL/api/kanban/config"
```

---

### PUT /api/kanban/config

Update the board configuration. Send only the fields to change.

**Body:** any subset of `KanbanBoardConfig` fields:

| Field | Type | Notes |
|---|---|---|
| `columns` | Column[] (1 to 10) | Replaces the whole list. Must include `backlog`, `todo`, `in-progress`, `review`, `done`. A column still used by a task or by a pending proposal's `status` cannot be removed |
| `defaults` | `{ status, priority }` | Both keys required when sent |
| `proposalPolicy` | `'confirm'` \| `'auto'` | `auto` applies proposals immediately |
| `defaultModel` | string (max 100) | Fallback model for execute |
| `defaultThinking` | string (max 20) | Fallback thinking for execute; empty/unset launches as `low` (an explicit `off` is preserved) |

**Column shape:**
```typescript
{ key: TaskStatus, title: string /* 1 to 100 */, visible: boolean }
```

**Response:** `200` with the full updated `KanbanBoardConfig`.

**Errors:** `400 validation_error`: schema failure; `{ error, details, statuses }` for `Missing required board columns: ...` or `Cannot remove columns still in use: ...`; `{ error, details, allowed }` for an unknown `defaults.status`.

```bash
curl -X PUT "$NERVE_URL/api/kanban/config" \
  -H 'Content-Type: application/json' \
  -d '{
    "proposalPolicy": "auto",
    "defaults": { "status": "todo", "priority": "high" }
  }'
```

---

## Task lifecycle

**Transitions:**

| From | To | Trigger | Notes |
|---|---|---|---|
| `todo`, `backlog` | `in-progress` | `/execute` | Launches the agent |
| `in-progress` | `review` | Run finishes (automatic, or `/complete` without `error`) | `result` stored |
| `in-progress` | `todo` | Run fails, times out or cannot launch | `run.status: "error"` |
| `in-progress` | `todo` | `/abort` | `run.status: "aborted"`; the agent session gets a best-effort `chat.abort` |
| `todo`, `backlog` (`run.resultUnavailable: true`) | `review` | `/retry-result` | Reads the finished worker's result without relaunching |
| `review` | `done` | `/approve` | |
| `review` | `todo` | `/reject` | Clears run and result |
| any (run `running`) | any other allowed status except `in-progress` | PATCH `status`, `/reorder`, applied update proposal | `run.status: "aborted"` whatever column the task was in; the agent session gets a best-effort `chat.abort`; the task stays in the column it was moved to. No run, or a run that is not `running`: nothing happens to the run |
| any | any allowed status | PATCH `status`, `/reorder`, applied update proposal | No workflow checks; the run is not touched except as the row above says |

No workflow endpoint moves a task to `cancelled`; use PATCH or reorder.

## Kanban markers

An agent run's result text can propose board changes with markers:

```text
[kanban:create]{"title":"Write migration guide","priority":"normal"}[/kanban:create]
[kanban:update]{"id":"fix-login-bug","labels":["bug","auth"]}[/kanban:update]
```

They are parsed when the run completes (automatically, via `/retry-result`, or via `/complete` without `error`): at most 5 per result, each payload at most 2048 bytes and a JSON object with a non-empty `title` (create) or `id` (update). Each payload is validated against the same `create` / `update` proposal payload schema as `POST /api/kanban/proposals` (dropping unknown keys), plus board `status`, `assignee`, and (for `update`) task existence; any marker that fails validation is skipped. Valid markers become proposals (subject to `proposalPolicy`, committed atomically with the run completion) and are stripped from the stored `result`.

## Fetch examples (JavaScript)

```javascript
const NERVE_URL = 'http://localhost:3080'; // your Nerve origin
// When NERVE_AUTH=true, run in a context that sends the session cookie (credentials: 'include').

// List todo tasks
const res = await fetch(`${NERVE_URL}/api/kanban/tasks?status=todo`);
const { items, total, hasMore } = await res.json();

// Create a task
const task = await fetch(`${NERVE_URL}/api/kanban/tasks`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    title: 'Implement caching layer',
    description: 'Add Redis caching for API responses',
    status: 'todo', // execute accepts only todo or backlog
    priority: 'high',
    labels: ['backend', 'performance'],
  }),
}).then(r => r.json());

// Update with CAS, retrying once on a version conflict
let patch = await fetch(`${NERVE_URL}/api/kanban/tasks/${task.id}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ version: task.version, assignee: 'agent:designer' }),
});
if (patch.status === 409) {
  const { latest } = await patch.json();
  patch = await fetch(`${NERVE_URL}/api/kanban/tasks/${task.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: latest.version, assignee: 'agent:designer' }),
  });
}
if (!patch.ok) throw new Error(`Assignment failed: ${patch.status}`); // do not execute an unassigned task

// Execute
await fetch(`${NERVE_URL}/api/kanban/tasks/${task.id}/execute`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ thinking: 'medium' }),
});
```
