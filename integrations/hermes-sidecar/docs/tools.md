# Tools facade

Written by the tools facade group, which owns this file (see [extending.md](extending.md)). The README links every group's file.

## What it adds

Nerve's server reads some things through the gateway's HTTP tool API, `POST /tools/invoke` (`server/lib/gateway-client.ts`), rather than the WebSocket. The sidecar answers the four tools Nerve uses there. Each one stands for gateway methods and calls them inside the sidecar, so it reads the same data and gets the same checks as the WebSocket methods:

| Tool | Gateway methods behind it | Where Nerve reads it | What Nerve reads |
|---|---|---|---|
| `sessions_history` | `chat.history` | Kanban: a run's result (`server/routes/kanban.ts` pollSessionCompletion, `limit: 3`) | `messages`: the last assistant message, and whether it ended the run (`__openclaw.runTerminal` or `stopReason: 'stop'`) |
| `subagents` | `sessions.list` (`spawnedBy`), and the sidecar's own send records | Kanban: tracking a run launched as a subagent (pollSessionCompletion, `action: 'list'`, `recentMinutes: 120`) | `active`, `recent`; per entry `sessionKey`, `runId`, `label`, `status`, `error` |
| `sessions_list` | `sessions.list` | Model and effort of the session shown (`server/routes/gateway.ts`, session-info and session-patch) | `sessions[]`: `key`, `model`, `modelProvider`, `thinkingLevel` |
| `session_status` | `sessions.list`, and `sessions.patch` to change a model | session-info (no arguments) and session-patch (`{model, sessionKey}`) | `details.changedModel`, and the `Model: <ref>` line of the card |

**When Nerve reaches the two Kanban tools.** Nerve (at the version this was built against) launches every Kanban run with `sessions.create` and `sessions.send` under an agent's main session, and tracks it with `sessions.list` and `sessions.get`: the [sessions lifecycle](sessions.md), not this facade. `subagents` and `sessions_history` are read only by the poller Nerve resumes after a restart for a run launched the older way, with `sessions_spawn`. They are here so that path works too, and for any caller of the HTTP tool API.

Every result has the shape OpenClaw's tools answer with: `{content: [{type: 'text', text}], details}`, where `text` is the details as JSON (for `session_status`, the status card). Nerve parses either part.

`memory_store` stays unsupported, and so does every other OpenClaw tool: they answer 404.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_TOOLS_MAX_IN_FLIGHT` | `8` (1 to 64) | How many tool calls are answered at once. Each call can make several Hermes requests; a call past the limit gets 503 with `Retry-After: 1`. |

Nothing has to be set in Hermes' own config for the tools.

## Behaviour

### The endpoint

- **Request.** `POST /tools/invoke` with `Authorization: Bearer <sidecar token>`: `HERMES_SIDECAR_TOKEN`, what Nerve sends as `GATEWAY_TOKEN`, compared in constant time. The body is a JSON object, at most 256 KiB: `tool` (or `name`, which wins), `args`, `sessionKey`, and optionally `agentId` and `action` (merged into the args of `subagents` when they have no `action`). `dryRun` and `idempotencyKey` are taken and ignored, as on OpenClaw.
- **The session a call runs as.** `sessionKey: "main"` (what Nerve sends), an empty one or none is the agent's main conversation, `agent:<agentId>:main`. Another key must be one of this agent's. `subagents` lists the children of this session, and `current` in a tool's arguments names it.
- **Authority.** The sidecar token is the operator's, with every scope, as a shared-secret bearer is on OpenClaw's endpoint. A tool calls the methods it stands for with `ctx.invoke`, which runs their own parameter checks.
- **Answers**, with OpenClaw's status codes and error bodies (`{ok: false, error: {type, message}}`):

| Status | When |
|---|---|
| 200 | `{ok: true, result}`. A tool's own refusal can be in the result, as on OpenClaw: `sessions_history` for another agent's session answers `{status: 'error', error}`. |
| 400 | `invalid_request`: a body that cannot be read or is not a JSON object, no tool name, `args` that is not an object, a `sessionKey` or `agentId` of another agent. `tool_error`: arguments the tool cannot use, or a refusal of the method behind it. |
| 401 | `unauthorized`: no token, or the wrong one. |
| 403 | `tool_call_blocked`: the method behind the tool refused the caller. |
| 404 | `not_found`: a tool the sidecar does not have (`unsupported tool: <name>`). Nerve takes a 404 as "not available on this gateway". |
| 405 | Not POST. |
| 413 | A body over 256 KiB. |
| 500 | `tool_error`, "tool execution failed": a fault in the sidecar. The cause is logged, never sent. |
| 503 | `unavailable`: Hermes did not answer, or too many tool calls are in flight. |

Error messages go through the sidecar's scrubber, so the Hermes key and the sidecar token never reach a caller.

### `sessions_history`

- Reads `chat.history` for the session, then works as OpenClaw's tool does: tool results are left out unless `includeTools: true` (the calls stay in the assistant messages); `conversationOnly: true` also takes out tool-call blocks and empty thinking; `details`, `usage` and `cost` are taken off each message.
- Every text field is cut at `maxChars` (4000 by default, 64000 at most) and marked; `contentTruncated` says so.
- The whole result stays within 80 KiB. A window that does not fit is read again with a smaller `limit`, and `droppedMessages` says so; a single message that still does not fit is replaced by `[sessions_history omitted: message too large]`. The placeholder keeps the message's role, time and id, and what says a run ended on it (`stopReason`, `__openclaw.runId`, `__openclaw.runTerminal`), so a run whose last reply is too big to show still reads as finished. `bytes` is the size of the result.
- Paging is by cursor: `olderCursor` in an answer, `cursor` in the next call. `hasMore` says whether there are older messages.
- `main` and `current` name the main conversation and the calling session. A session of this agent the sidecar does not know reads as empty; another agent's answers `{status: 'error', error: 'Session not found: …'}`.
- The reply that ended a run the sidecar started carries `__openclaw.runId` and `runTerminal: true`, from the chat core. A Hermes reply that ended its turn has `stopReason: 'stop'`. Either tells Nerve the run is over.

### `sessions_list`

- Lists what `sessions.list` lists, as OpenClaw's tool rows: `key`, `sessionId`, `agentId`, `kind` (`main`, `cron`, otherwise `other`), `channel` (Hermes' session source; `internal` for cron), `archived`, `pinned`, `sidebarRoot`, `label`, `displayName`, `parentSessionKey`, `updatedAt`, `model`, `contextTokens`, `totalTokens`, `status`, `abortedLastRun`, each only when the row has it.
- **Two fields OpenClaw's tool does not have:** `modelProvider` and `thinkingLevel`, passed on when `sessions.list` has them, because Nerve's session-info route reads them. Keys are full keys: OpenClaw shows the caller's own main session as `main`, but Nerve looks a session up by its full key.
- 100 rows by default, 200 at most, paged with `offset` (`hasMore`, `nextOffset`), and the result kept within 64 KiB (`truncationReason: 'byte-limit'`, and `nextOffset` at the first row left out).
- Filters: `activeMinutes`, `agentId`, `label` (exact), `search` (key, label, title or Hermes session id, any case), `kinds`, `excludeSubagents`, `activeOnly`.
- **Cron runs are listed.** Each run of a Hermes cron job makes a session of its own (`source: "cron"`). It is listed with `kind: "cron"` and `channel: "internal"`, as OpenClaw lists its cron sessions, so `kinds: ["cron"]` selects them and `kinds: ["main", "other"]` leaves them out. Its key is the one the sidecar's session list gives it: `agent:<agent>:cron:…` with the [crons](crons.md) group, and a session under such a key is a cron run whatever its row says of its source; without that group, a `direct:` key with the `cron` source. Nerve's routes pick a session by its full key, so cron runs in the list do not change what they pick.

### `subagents`

- Hermes has no subagent tree the sidecar can read. The sidecar lists what it knows: the sessions made through it with the calling session as their parent (`sessions.create` with `parentSessionKey`, which `sessions.list` reports as `spawnedBy`), and the runs it started in them.
- A child is listed only with a run the sidecar can see. The status is the one its `sessions.list` row reports (`running`, `queued`, `done`, `failed`, `killed`, `timeout`, `interrupted`); the run id and start time come from the sidecar's send records. A child with no run is not listed.
- `active` holds runs queued or going; `recent` the runs that ended in the last `recentMinutes` (30 by default, 1440 at most). A run that ended without a known end time is counted in `total` but not placed in `recent`. Entries are newest first, numbered across both lists.
- A failed run's entry carries `error`, the failure its row reports. OpenClaw's entries have no `error`; Nerve's Kanban card shows it when it is there.
- This needs the [sessions lifecycle](sessions.md), whose `sessions.list` reports parents and run outcomes. Without it the lists are empty.

### `session_status`

- Without `model`: the status card of the session (`sessionKey`, default the calling session), from its `sessions.list` row: the session and its Hermes session id, `Model: <provider>/<model>`, the effort, the run state, token counts, and the Hermes version. Only what the row says is shown. A model Hermes did not report reads `Default model: not reported by Hermes`, so Nerve never takes a made-up name from the card.
- With `model`: the model is set with `sessions.patch`, as OpenClaw's tool does. `default` or an empty string goes back to Hermes' configured model. `changedModel` says whether the session's model changed; when it did not, Nerve reads the model from the card. `model`, `modelProvider` and `modelOverride` describe the result.
- A sidecar without `sessions.patch` refuses a model change with 400; reading still works.
- A session the list does not hold answers 400 `Unknown sessionKey`.

## Left out

- **`memory_store`.** Hermes has no memory write API (`memory_write_api: false` in its capabilities). Nerve calls it as a best-effort extra after it has written the memory file, and goes on when it fails.
- **Every other OpenClaw tool** answers 404, including the ones OpenClaw's endpoint denies by default (`exec`, `cron`, `sessions_spawn`, `sessions_send`, …).
- **Arguments the sidecar cannot honour are refused by name (400), never ignored:**
  - `sessions_history`: `offset`, `messageId`, `sessionId` (the sidecar pages by cursor only), `pendingBefore` (it keeps no pending-input rows);
  - `sessions_list`: archived sessions (`archived: true` or `"all"`; Hermes' archived sessions are not in the list), `relationship`, `ownerId`, `creatorId`, `projectId`, `workspaceDir`, `group`, `pinned`, `hasBoard`, and previews (`messageLimit`, `includeDerivedTitles`, `includeLastMessage`);
  - `subagents`: `action: "wait"` and `"cancel"`;
  - `session_status`: `changesSince`, `capabilities`.
- **Differences from OpenClaw's endpoint that Nerve does not depend on:**
  - The 404 message is `unsupported tool: <name>` (OpenClaw: `Tool not available: <name>`); Nerve reads only the status.
  - A body that is slow to arrive is cut by the sidecar's request timeout (30 s) rather than answered 408.
  - The `x-openclaw-*` headers (scopes, channel, account) are ignored: there are no channels or group policies to resolve.
  - `sessions_list` rows carry no `childSessions`, owner, creator, project, worktree or `stateVersion`; `session_status` has no `stateVersion` and no route context. The sidecar has none of these.
  - `subagents` entries carry no `task` (the sidecar keeps a prompt only until Hermes has taken it), `pendingDescendants`, `execution` or delivery state.
