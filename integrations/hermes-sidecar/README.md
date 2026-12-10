# nerve-hermes-sidecar

An opt-in sidecar that lets Nerve run on top of [Hermes Agent](https://github.com/NousResearch/hermes-agent) instead of an OpenClaw gateway. It speaks OpenClaw gateway protocol v4 to Nerve and drives a Hermes API server over HTTP.

Nothing in Nerve's own install, build, start or UI changes. The sidecar runs only when you start it, and one sidecar fronts one Hermes profile for one Nerve.

```
browser ── Nerve (/ws proxy) ──ws── nerve-hermes-sidecar ──http── Hermes API server
                 GATEWAY_TOKEN            HERMES_API_KEY (stays here)
```

> **Trust boundary.** The Hermes API key is all-powerful: anyone holding it can run shell commands as the user Hermes runs as, and create, read and delete sessions and cron jobs. Hermes has no scopes and no device pairing. The sidecar keeps the key inside its own process. It is never sent to a client, never logged, and never written to the state directory. Nerve and its browser hold only the sidecar token, which works only against the sidecar's protocol surface.
>
> - Keep the sidecar on loopback (the default). It refuses another bind address unless you set `HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1`.
> - Keep Hermes on loopback too. Plain `http://` to a remote Hermes is refused unless you set `HERMES_SIDECAR_ALLOW_INSECURE_HERMES=1`.
> - Anyone who can use your Nerve can drive Hermes through it. Put Nerve behind its own authentication (`NERVE_AUTH`) if anyone else can reach it.
> - Run Hermes with a sandboxed terminal backend if you can. Ordinary commands (`ls`, `uname`, `sleep`) run without an approval prompt, and approvals do not show in Nerve until HS-04 lands.

## Run it from a Nerve checkout

1. Run Hermes Agent v1.0.0 with its API server on, and give it an `API_SERVER_KEY`. It listens on `127.0.0.1:8642` by default.
2. Start the sidecar from the root of the Nerve checkout:

   ```bash
   export HERMES_API_KEY='<the Hermes API_SERVER_KEY>'
   export HERMES_SIDECAR_TOKEN="$(openssl rand -hex 32)"
   npm run hermes-sidecar
   # [hermes-sidecar] info listening on ws://127.0.0.1:18791
   ```

3. Point Nerve at the sidecar in Nerve's `.env`, then restart Nerve:

   ```bash
   GATEWAY_URL=http://127.0.0.1:18791
   GATEWAY_TOKEN=<the same value as HERMES_SIDECAR_TOKEN>
   ```

4. Stop the sidecar with Ctrl-C or `SIGTERM`. A run that is still going stays in its state and resumes on the next start.

## Configuration

| Variable | Default | What it is |
|---|---|---|
| `HERMES_URL` | `http://127.0.0.1:8642` | Base URL of the Hermes API server. A `/p/<profile>` prefix is kept. |
| `HERMES_API_KEY` | (required) | Hermes' `API_SERVER_KEY`. |
| `HERMES_SIDECAR_TOKEN` | (required) | What Nerve sends as `GATEWAY_TOKEN`. At least 16 characters, and different from the Hermes key. |
| `HERMES_SIDECAR_HOST` | `127.0.0.1` | Bind address. A non-loopback address needs `HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1`. |
| `HERMES_SIDECAR_PORT` | `18791` | Port for the WebSocket, `/health` and `/tools/invoke`. |
| `HERMES_SIDECAR_STATE_DIR` | `~/.nerve/hermes-sidecar` | Where `state.json` lives. The directory is set to `0700` and the file to `0600` at every start, also when they existed with wider modes; when that fails, the sidecar does not start. |
| `HERMES_SIDECAR_AGENT_ID` | `hermes` | The agent id Nerve sees. Sessions are `agent:<id>:…`. |
| `HERMES_SIDECAR_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Logs go to stderr, with credentials scrubbed. |
| `HERMES_SIDECAR_FRAME_LOG` | (off) | Path of a JSONL log of every protocol frame, for debugging. Credentials are blanked, but conversation text is not: keep the file private. It is set to `0600` at every start (the sidecar does not start when that fails), and stops at 64 MB. |
| `HERMES_SIDECAR_HERMES_TIMEOUT_MS` | `15000` | Deadline for one Hermes HTTP request. Event streams use an idle timeout instead. |
| `HERMES_SIDECAR_ALLOW_NON_LOOPBACK` | off | Allow a non-loopback bind. |
| `HERMES_SIDECAR_ALLOW_INSECURE_HERMES` | off | Allow `http://` to a non-loopback Hermes. |

Startup errors list every problem at once, name the variable, and never print a value.

## What v1 (HS-00) does

`hello-ok` advertises exactly what is implemented. Everything else answers `INVALID_REQUEST` with `unknown method: <name>`, and Nerve's fallbacks already handle that text. `src/manifest.ts` lists every gateway method, tool and event Nerve uses, marked implemented or unsupported, with the card that will implement it or the reason v1 leaves it out.

| Method | Hermes behind it |
|---|---|
| `chat.send` | `POST /v1/runs` with `Idempotency-Key`, then `GET /v1/runs/{id}/events` |
| `chat.history` | `GET /api/sessions/{id}/messages` (`order=latest`, `before_cursor`) |
| `chat.abort` | `POST /v1/runs/{id}/stop` |
| `chat.message.get` | `GET /api/sessions/{id}/messages/{message_id}` |
| `sessions.list` | `GET /api/sessions` |
| `agents.list` | (the one agent this sidecar fronts) |

It also sends the events `chat`, `agent`, `sessions.changed`, `tick` and `shutdown`, serves `GET /health` (200 while Hermes answers, otherwise 503; also 503, with `status` `starting` or `stopping`, while the sidecar starts or stops, when it refuses WebSocket upgrades too), and mounts `POST /tools/invoke`, which answers 404 `unsupported tool` for every tool until HS-08. A frame before `connect` is at most 64 KiB (the socket closes with 1009); an event larger than a quarter of a client's buffer (at most 4 MiB) is not sent to it, and the gap it leaves in `seq` makes Nerve read history again, and a run's `chat`, `agent` and `sessions.changed` frames go only to connections with the scope to read a chat.

### Sessions

- `agent:hermes:main` is the default conversation. The sidecar creates its Hermes session on the first send.
- Every other Hermes session appears in the list as `agent:hermes:direct:<id>`, including ones created in Hermes' own apps or CLI before the sidecar existed. An id with characters outside `A-Za-z0-9._-` gets a hashed slug (`h~…`) instead. Keys stay stable across calls and restarts. If the state is lost, a plain direct key is found again by asking Hermes for that id, and a hashed one among the sessions Hermes lists.
- **One key per Hermes session.** A direct key naming a session that another key already maps (for example `agent:hermes:direct:<the main conversation's session id>`) is refused with `INVALID_REQUEST`, so two run queues never drive one Hermes session.
- **Only `main` gets a session made for it.** A send to any other key that has no Hermes session is `NOT_FOUND`. A card that creates conversations (HS-01) maps the new key before sending to it.
- The list shows up to 200 sessions, newest activity first. Hidden, archived and delegate-child sessions are left out. There is no subagent tree in v1, so a `spawnedBy` list is empty.
- **Compaction.** Hermes v1.0.0 compacts in place by default: the active transcript is rewritten as new rows with new ids under the same session id, and the old rows are archived. `chat.history` reads the active view, which is what the model sees. A cursor whose row was archived gets a fresh tail with `windowReset: true`, and a tail read that shares no id with what Nerve holds makes Nerve replace it. The `include_compacted=true` view would show every turn twice (archived originals and their compacted copies), so it is not used.
- **Rotation.** With `compression.in_place: false`, compaction gives the session a new id. The sidecar follows the live id Hermes returns, and a cursor from before the rotation gets a fresh tail with `windowReset: true`.
- **Deleted sessions.** A session deleted in Hermes' own apps or CLI reads as empty, under the session id `hermes-deleted:<old id>`, so a tab still holding its transcript sees another conversation and lets it go. The next send to `agent:hermes:main` starts the conversation over in a new Hermes session. A send to any other deleted conversation fails with `NOT_FOUND`, every time, because Hermes fences deleted ids. A history read that answers after `main` already moved to a new session is read again on the new one.

### Turns

- **Run ids.** The run id Nerve sees is the send's idempotency key. The key also goes to Hermes as `Idempotency-Key`; a key Hermes would refuse, because it is not 1-255 visible ASCII characters, is sent as a digest.
- **Model.** Runs use Hermes' configured model. `/v1/runs` ignores a session's stored model lock, so a model has to go in each run body; `RunManager.setRunOptions` is the seam HS-01's model picker fills.
- **Frames.** A run streams `agent` lifecycle start, a `chat` status frame, `agent` tool start/result with Hermes' `tool_call_id`, and `chat` deltas with v4 `deltaText`. It ends with the `agent` lifecycle end (or error), then `chat` `final`, `aborted` or `error`, in the order OpenClaw 2026.9 uses. The first text after a tool call starts a new text baseline, so narration before a tool call is not glued to the answer after it.
- **After every run end** (completed, cancelled, failed, interrupted, or the stream lost), the sidecar:
  - reads back what Hermes stored and binds those rows to the send;
  - puts the stored reply's words into the terminal frame, so Hermes' canned answer to an early stop shows at once;
  - sends `sessions.changed` with `phase: 'message'`, which makes every Nerve tab showing that session read history again.

  A second read a moment later catches rows Hermes committed after its terminal event. The live view therefore converges on what a reload shows, including a tool row cut off by a stop.

What each awkward case does:

| Case | Behaviour |
|---|---|
| A send while a run is going in the same session | Queued (up to 8 per session), written to disk, and only then acknowledged as `started`. It starts when the run before it ends, as an OpenClaw gateway queues a follow-up. A ninth, or one that cannot be written, gets `UNAVAILABLE` and is not kept. |
| Several sends at once to an idle session | The first is posted; the rest queue behind it in order. |
| A duplicate idempotency key | The key is reserved before the sidecar waits on anything, so a duplicate answers `in_flight` while that run is queued, being posted or going, and `ok` once it is over. Nothing new starts. The same key for another session is `INVALID_REQUEST`. |
| `chat.abort` | Stops the run going in the session and drops what is queued. With `runId`, it stops or drops only that run. Each dropped send ends with an `aborted` frame. Answers `{ok, aborted, runIds}`. |
| A tab that disconnects mid-run and reconnects | The run keeps going: runs belong to the sidecar, not to a connection. The tab's `chat.history` reports `sessionInfo.hasActiveRun` and an `inFlightRun` snapshot (text so far, tool calls), and the tab gets the run's later frames and its end. |
| Two tabs on one session | Both get every frame of the run, each with its own gap-free frame `seq`. Either can stop it. |
| The Hermes event stream drops | Reopened from the last event seq (`Last-Event-ID`); no event is repeated or lost. If Hermes no longer has the stream (it sweeps one after 5 minutes without a reader), the run's status is polled until it ends. |
| Hermes unreachable mid-run | Retried. After 2 minutes without an answer the run ends with an error: "Lost contact with Hermes; the run may still be going." |
| A send that fails before its POST (Hermes unreachable, the state cannot be written) | It fails (UNAVAILABLE, retryable, when the state cannot be written), and nothing is kept, so a resend under the same key posts it. A queued send that fails this way was already acknowledged: it ends with an `error` frame and is kept as failed, with its error, so a resend under its key answers `ok` and posts nothing. A duplicate of a send whose answer is still being prepared gets that answer: `in_flight` once the first is on disk, or the first one's refusal. |
| Hermes refuses a send (4xx/5xx) | The send fails with the reason, and nothing is kept, so a resend posts again. |
| A send whose POST got no answer (network, timeout) | It fails as `UNAVAILABLE`, but the prompt and the first request are kept. A resend with the same key posts the same request again, to the same conversation (a compacted session id is resolved by Hermes), and Hermes replays the run if it had taken it; it replays only for the same body, and answers a different one with 409. When that conversation was deleted or reset since, the resend is refused (`INVALID_REQUEST`): send it again as a new message. A queued send was already acknowledged, so it ends with an `error` frame; it can be sent again in the same way. |
| A sidecar restart mid-run | Each unsettled run replays its stream from Hermes' backlog: events streamed before the restart rebuild the text, tool calls and frame numbering without being sent again, so `chat.history` reports the run as it was and the next frame continues it. When Hermes no longer holds the events streamed before the restart (it truncated the replay), `chat.history` reports the run as going without its in-flight text, and the last frame carries the reply Hermes stored. Queued sends start, and a send whose POST was in flight is posted again under the same key. |
| Hermes no longer holds every event since the stream's cursor (`replay.truncated`) | The next text starts a new baseline (`replace`) rather than being glued to text it does not follow. The final frame carries the reply Hermes stored. |
| Attachments on `chat.send` | Refused with `INVALID_REQUEST`. The sidecar advertises no attachment policy, so Nerve treats it as an older gateway. |

### History

- `chat.history` honours `limit` (up to 1000), `cursor`, and the UTF-8 `maxBytes` page budget (512 KiB by default), which counts what `JSON.stringify(messages)` would be. A page always holds at least one entry, and is never over budget otherwise.
- Hermes pages by row count, so the sidecar's cursor wraps Hermes' `before_cursor` together with the id of the oldest row already handed out. A walk back through any limit and budget gives the same entries as one full read.
- Text fields longer than `maxChars` (8000 by default) are cut and marked as OpenClaw does. `chat.message.get` reads an entry whole.
- Each Hermes row becomes one entry with `__openclaw.id` = `h<row id>`. The roles are `user`, `assistant` (with `thinking`, text and `toolCall` blocks) and `toolResult`. Rows of runs the sidecar started also carry `runId`, `runTerminal` on the reply that ended the run, and `idempotencyKey: '<key>:user'` on the prompt. Rows from before the sidecar carry none of these, which Nerve treats like an older gateway.

### State

`state.json` in the state directory holds:

- the session-key map: Nerve key → Hermes session id, lineage root, and the last row bound to a send;
- the send map: idempotency key → session, Hermes run id, a digest of the prompt, status, and the row ids the run wrote. The prompt itself is kept only until Hermes has taken it;
- the run registry: unsettled runs with their last event seq.

Each send also records its floor, the newest Hermes row id in its session just before it was posted. Its own rows are newer than its floor and no newer than the floor of the next send made after it, so an older turn with the same words (in a conversation imported from Hermes) is not taken for its prompt.

One exception: a send whose POST got no answer keeps its first floor when it is sent again, because Hermes may already hold its prompt. If a turn with the same words is made outside the sidecar (Hermes' own app, its CLI) between the two POSTs, that turn can be taken for the send's prompt, and its reply for the send's reply.

Writes are atomic (temp file, fsync, rename) and debounced; a failed write leaves no temp file. A send is written before it is acknowledged or posted. A corrupt file is moved aside, not overwritten. Every table is bounded. Settled sends are pruned oldest first; a pruned send's key is remembered for up to 24 hours (Hermes' own idempotency window), within a table of 20,000 keys whose oldest go first when it is full, so a resend under it is answered as settled and not posted again; a key that has left the table reaches Hermes, which replays or refuses it within its own window. A pruned send whose POST got no answer is sent again, to the conversation it was posted to, with its first floor and request. The run registry is never pruned (a restart finds a run Hermes holds through it): when it holds 256 runs, a new send is refused with `UNAVAILABLE`, retryable, before it is written as being posted. Session mappings are evicted only when Hermes can give them back (`direct:` keys); the `main` mapping is always kept, and when the map is full of mappings that cannot be rebuilt, a new one of that kind is refused with `UNAVAILABLE` rather than evicting a conversation. The file never holds the Hermes key or the sidecar token.

## Layout, and where later cards go

```
src/
  index.ts  config.ts  server.ts  manifest.ts  log.ts  settings.ts  probes.ts
  protocol/   frames, handshake, scopes, device-block seam, hardening hooks, registry, connection, hub, endpoint, frame log
  hermes/     transport (node:http, typed errors), SSE parser, types, one API per area
  state/      atomic files, the state store
  mapping/    session keys, transcript rows, run events → frames, paging cursors
  core/       session directory, history reader, prompt/row bindings, run manager
  methods/    one file per method group; index.ts is the only place they are wired
  tools/      /tools/invoke
test/
  fake-hermes/  in-process fake of Hermes v1.0.0, one file per API area
  fixtures/     live captures from Hermes v1.0.0 (with provenance), the schema subset, protocol/<card> schema files
  unit/ gateway/ schema/ conformance/ seams/   tests; helpers/ for the harness and schema validation
docs/           extending.md, and one file per method-group card
scripts/extract-protocol-subset.mjs  extract-card-schemas.mjs
```

A method group is advertised only when its module exports handlers (and it is enabled). Each card fills its own files and flips its entries in `src/manifest.ts`, the one shared change it needs; [docs/extending.md](docs/extending.md) lists, card by card, the files it owns and the seams it uses (settings, per-connection state, persistent tables, key rules, run event listeners, hardening and probe hooks, the fake's control prompts, each card's own schema file).

## Extending it

Each method group builds on the seams described in [docs/extending.md](docs/extending.md) and writes up what it adds in its own file:

- [HS-01 sessions lifecycle](docs/hs-01.md)
- [HS-02 roster, models and status](docs/hs-02.md)
- [HS-03 crons](docs/hs-03.md)
- [HS-04 approvals](docs/hs-04.md)
- [HS-05 questions](docs/hs-05.md)
- [HS-06 usage](docs/hs-06.md)
- [HS-07 session events](docs/hs-07.md)
- [HS-08 tools facade](docs/hs-08.md)
- [HS-09 conformance and drift guard](docs/hs-09.md)
- [HS-10 security hardening](docs/hs-10.md)

## Tests

Run them from the Nerve checkout. They need no network and no real Hermes; every test starts its own fake Hermes and sidecar on ephemeral loopback ports.

```bash
npx vitest run integrations/hermes-sidecar
npm run typecheck:hermes-sidecar
```

Temp files go under `os.tmpdir()`. Where `/tmp` is RAM-backed, point `TMPDIR` at a disk directory.

- **The fake Hermes** copies what real Hermes does, as captured from Hermes v1.0.0 at commit 2e0157dd on 2026-12-09: event and row shapes, abort sequences, Hermes' canned reply as a `failed_turn` row, steer rows, and fenced deleted ids. The captures it uses are in `test/fixtures`, each with its provenance.
- `test/conformance/` drives Nerve's real browser code against the sidecar: `useWebSocket` through Nerve's real `/ws` proxy, with token injection and a real ed25519 device block, plus `readChatHistory`, `startHistory`, `historyRecordsSend`, `rowsHoldSendReply` and the stream classifiers. It covers the handshake, method gating, history paging with the byte budget, a streamed run, both kinds of abort and reading a cut reply whole, and validates every frame of the session.
- `test/schema/` validates every frame of a busy scripted session against `@openclaw/gateway-protocol` 2026.12.2. The schema is a vendored subset in `test/fixtures/protocol-subset.schema.json`, regenerated with `scripts/extract-protocol-subset.mjs`; vendoring keeps the 10 MB package out of Nerve's dependencies. To check another release, set `HERMES_SIDECAR_PROTOCOL_SCHEMA` to its full `protocol.schema.json`.
- **The one schema exception.** The published `AgentEvent` forbids `sessionKey` and `agentId`, but Nerve requires `sessionKey` on agent events, and Nerve's own gateway simulator sends both. Agent events are validated with those two fields taken out.
- `test/manifest.test.ts` checks that hello-ok advertises exactly the manifest's implemented methods and events, that every scope matches the published schema, and that every gateway method Nerve's code calls is listed.

## Known gaps in v1

- Everything the manifest marks unsupported: session lifecycle, models, status, crons, approvals, questions, usage, session subscriptions, the tools facade, voice, Better, remote workspace files, and agents create/delete.
- No attachments on `chat.send`.
- Turns started outside the sidecar (Hermes' own apps, its CLI, its crons) show up on the next history read, not live. That is HS-07.
- The device block is parsed and kept, not verified. That is HS-10.
- `reasoning.available` events are not streamed live; thinking shows from history.
- After an in-place compaction, prompts sent before it lose their `idempotencyKey` and `runId` marks, because Hermes rewrote those rows under new ids.
