# Adding a method group to the Hermes sidecar

This is a contributor's guide to adding a group of gateway methods to the sidecar: what a group owns, the seams it builds on, the fake Hermes, the test helpers, the conventions groups share, and the files no group edits. Read it before you write code.

Each method group is one card (HS-01 to HS-10, in the table at the end). Groups are developed side by side, so a change to a shared file collides with every other group's work. The rule is:

**A group changes only the files it owns (the table below) and its own lines in `src/manifest.ts`. Nothing else.**

Besides the files in the table, a group owns the new files it adds for its tests: test files whose names start with its group's name (`test/methods/cron.test.ts`, `test/methods/cron-paging.test.ts`; under `test/methods/` unless they belong with another kind of test), and fixtures whose names start with its card id (`test/fixtures/hs-03-jobs-list.json`).

The shared code has a seam for everything a group needs from it. If you still find you need a change in a file your group does not own, raise it with the maintainers instead of changing it yourself: the fix goes into the shared code first, and every group builds on it.

A group never edits a shared test (any test outside its own files). Shared tests rely only on the chat core and on what the manifest says, so if one fails because your group implemented a method, tool or event, that is a defect in the shared code: report it to the maintainers.

## The loop

Run these from the root of your Nerve checkout. Tests put their temp files under `os.tmpdir()`; where `/tmp` is held in RAM, point `TMPDIR` at a directory on disk.

```bash
# A directory on disk for the tests' temp files (any path you like)
export TMPDIR="$HOME/hermes-sidecar-tmp" && mkdir -p "$TMPDIR"

# Fast: the sidecar's tests only (about 10 s), or one file
npx vitest run --project node integrations/hermes-sidecar
npx vitest run --project node 'integrations/hermes-sidecar/test/methods/<group>.test.ts'   # put your group's test file in the quotes

# Types and lint of the sidecar
npm run typecheck:hermes-sidecar
npx eslint integrations/hermes-sidecar

# The full check, green before every push: the CI checks of the repository's contributing guide
# (../../../CONTRIBUTING.md), plus the sidecar's typecheck
npm run lint && npm run build && npm run typecheck:hermes-sidecar && npm test -- --run
```

Nerve's own tests read `OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`, `OPENCLAW_HOME` and `OPENCLAW_PROFILE`. If your shell sets them (inside an OpenClaw agent, say), unset them for the full check.

No test may need a real Hermes or the network. Checks against a real Hermes are run by the maintainers, not by the tests.

## What you build on

### A method group

Your methods live in `src/methods/<group>.ts`, which exports `group = defineGroup({...})`. `src/methods/index.ts` already lists every group, so you never edit it.

```ts
export const settings = defineSettings('cron', (read) => ({
  pollMs: read.integer('HERMES_SIDECAR_CRON_POLL_MS', { default: 30_000, min: 1_000, max: 600_000 }),
}));

export const group = defineGroup({
  name: 'cron',
  settings,                                   // parsed at startup, problems reported with the core's
  handlers: { 'cron.list': list, 'cron.add': add },
  events: [],                                 // events you send, advertised in hello-ok
  enabled: (ctx) => true,                     // optional; may be async (startup waits 5 s at most); no ctx.invoke here
  attach: (ctx) => {                          // optional; once at startup, before runs are restored and requests served; returns the cleanup
    const off = ctx.directory.addKeyRule(cronKeys);
    return () => off();
  },
});
```

- **Advertising.** hello-ok advertises a method only when a handler exists and the group is enabled. Then flip the method's line in `src/manifest.ts` to `'implemented'`. A startup check and `test/manifest.test.ts` fail if the two disagree. A disabled group's methods may stay `implemented` in the manifest.
- **Handlers.** A handler is `(params, ctx, call) => result`.
  - `params` is untrusted. Check it with the readers in `src/protocol/params.ts`, and check session keys with `ctx.keys.check()`.
  - Throw `MethodError` (`src/protocol/frames.ts`) to answer `ok: false`. A thrown `HermesError` is mapped for you.
  - `call.connection` is the connection the request came on, for per-connection state (`call.connection.data(owner, init)`). It is absent for internal calls.
  - `call.afterResponse(fn)` runs `fn` once the answer is out.
- **Scopes.** Each method's scope is its manifest line, copied from the published schema. The registry enforces it.
- **Sessions of your own.** A group that makes Hermes sessions for itself (a one-shot run's throwaway session, say) keeps them out of the session list with `excludeSession(hermesId) => boolean` on the group: while the group is enabled, a session whose id or lineage root id it says yes to is left out of `ctx.directory.listHermes()`, and so of `sessions.list`. It must be quick and must not throw (a throw counts as no). `ctx.directory.excludeSessions(fn)` does the same from code and returns its removal.
- **Start and close.** The order is written at the top of `startSidecar` in `src/server.ts`. For a group: `enabled` runs before the groups are registered, so `ctx.invoke` throws there. `attach` runs after that and before the runs are restored (so a run listener sees the replayed events) and before any request is served; it must not start a run. At close, the requests still being handled and the runs finish first, then the groups detach (the last attached first), then the state is written a last time: nothing written to `ctx.state` after a group's cleanup returns is kept.

### Settings

Declare them in your own file with `defineSettings(owner, (read) => ...)` and read them with `ctx.settings.get(spec)`.

- **Names.** Every name is `HERMES_SIDECAR_<SOMETHING>`. Use a prefix that names your area (for example `HERMES_SIDECAR_EVENTS_POLL_MS`). A name the core uses, or one that two owners both read, is a startup error.
- **Readers.** `string`, `integer`, `boolean`, `oneOf`, `list`, and `problem` for cross-field checks.
- **Errors.** Every problem is reported together with the core's. It names the variable, never its value; never put a value into `problem()` either.
- **Tests.** Pass settings as `startHarness({ env: { HERMES_SIDECAR_... } })`. The process environment is only read by the CLI.
- **Where to declare.** Method groups declare settings on the group. The tools facade uses `toolSettings` in `src/tools/invoke.ts`, the hardening uses `hardening.settings` in `src/protocol/hardening.ts`, and the probes use `probes.settings` in `src/probes.ts`.

### The context (`ctx`)

| | What you use |
|---|---|
| `ctx.hermes` | The Hermes client, one API per area: `sessions`, `runs`, `capabilities`, `jobs`, `models`, `skills`, `usage`. |
| `ctx.state` | `state.extension<T>(owner, { maxEntries, parse })` is a persistent, bounded key → value table that is yours: a per-session model, poll cursors, a pending-approval registry. Values are JSON and never hold a credential. Do not add fields to the core tables. |
| `ctx.directory` | `resolve(key)`, `ensureForSend(key)`, `keyFor(session)`, `listHermes()`, `listHermesPage()` (`{ sessions, truncated, oldestActive }`: `truncated` is true whenever Hermes' first read said it holds more than 200, or its answer filled the 200-session window (Hermes' `has_more` counts unpinned sessions only), even when the backfill of up to 50 more brought the rest; `oldestActive` is a read boundary, the `last_active` of the oldest unpinned session the read went through (Hermes adds pinned sessions after its window). What it guarantees: when `truncated` is false the list came from one Hermes query, and that query held every unpinned session last active after `oldestActive`. It is not proof that a session missing from `sessions` is absent from Hermes: `sessions` leaves out hidden, archived and delegate-child sessions, those a group excludes, those being made, and those removed here or deleted by a group (`noteDeleted`, by id or lineage root); and when `truncated` is true the list may come from two queries, and a session can move between them; sessions a group excludes are filled in from up to 50 more; the pinned sessions Hermes adds after its window are kept on top of the 200), `invalidate()`, `noteSessionId(key, id, expected?)`, `forget(key, expected?)`, `rememberGone(key, id)` (keep a tombstone for a direct key whose session Hermes confirmed deleted, after `forget`), `noteDeleted(sessionId, lineageRootId?)` (a card that deleted a session, with Hermes answering `deleted: true` or 404, calls it with the id and lineage root it mapped: a list Hermes answered before the delete then never shows the session or maps it to a key, also when it holds a tip of that lineage the card never saw, since Hermes deletes a lineage whole; call `forget` for the key as well), `excludeSessions(fn)`, `makeSession({ title })`, `bindMade(key, session)` and `discard(sessionId, release)` (below), and `addKeyRule(rule)` to name your kind of Hermes session under your own keys. |
| `ctx.runs` | `send`, `abort`, `isBusy(key)`, `snapshot(key)`, `activeRuns()`, and `restored(key)`, which resolves once a run restored after a restart has its earlier text back (until then `snapshot` holds less). When Hermes truncated that replay, the earlier text is gone and `snapshot` is null for the rest of the run. Also `onEvent(listener)` for every raw Hermes run event; after a restart, a resumed run's earlier events come again with `{ replayed: true }`. Every run `activeRuns()` lists ends with exactly one end-of-run event (`run.completed`, `run.failed` with its `error`, `run.cancelled` or `run.interrupted`), whatever ended it: Hermes' own from the stream, or one the sidecar makes from the outcome it learned (a swept stream, a run Hermes no longer knows, a restart), marked `{ synthesized: true }`. A send acknowledged as queued that fails before Hermes took it ends with a synthesized `run.failed` (with its `error`) whose `hermesRunId` is `''`. So does one whose POST got no answer (kept as `lost`), marked `{ resendable: true }`: Hermes may have the run, and the client may send it again under the same key; that resend posts the first request again (Hermes replays it) and is a run of its own, with the same `runId`, a later `createdAt` and its own end, so a listener that keeps the newest end by `createdAt` shows the resend's. After a reset the resend is refused (at once, or, when it was queued before the reset, with a `run.failed` end without `resendable`) and the last `resendable` end stands. A send acknowledged as queued that `abort` drops from its queue ends with a synthesized `run.cancelled` whose `hermesRunId` is `''`, with its own `createdAt`, so a run that was before it in the queue and ends later never stands for it. Every other end is final for its send. Every `RunRef` the run manager hands out (to listeners and from `activeRuns()`) carries `createdAt`, the send's reservation order (`SendRecord.createdAt`, unique and never lower than one given before, also across a restart after the clock moved back: the last one is kept in the state file): order a run's end against other sends with it rather than reading the send record, which the send map may prune as soon as the run has ended. `setRunOptions(source)` supplies the model and provider of each session's runs; a send is posted with what it gives at its first POST, and a resend of one whose answer was lost repeats that request (`SendRecord.posted`), since Hermes replays a key only for the same body. |
| `ctx.hub` | `broadcast(event, payload, filter?)`, `sendTo(connId, event, payload)`, `readyCount` (0 means nobody is connected: do not poll), `onReady(fn)`, `onClose(fn)`, `ready()`, `get(connId)`. An event larger than a quarter of a client's buffer (at most 4 MiB, `MAX_EVENT_BYTES`) is not sent: `sendTo` answers false and the client sees a gap in `seq`, so keep event payloads small and let the client read the rest. |
| `ctx.hooks.history` | Add a function from `attach` to change every `chat.history` answer (a compaction signal, say). |
| `ctx.invoke(method, params)` | Call another registered method from inside the sidecar, with every scope. It works from `attach` on, not in `enabled`. |
| `ctx.keys`, `ctx.log`, `ctx.scrub`, `ctx.agentId`, `ctx.hermesVersion()` | Session-key helpers, the logger (it redacts the key and token), `ctx.scrub(text)`, which takes the Hermes key and the sidecar token out of text going to a client and never shortens it, and so on. |

### The Hermes client

Each API area is one file in `src/hermes/`. Put your area's types in your area file, not in `types.ts`.

The calls two cards need already exist:
- **Sessions:** `sessions.delete`, and `sessions.list({ source, includeChildren })`.
- **Runs:**
  - `runs.approval(runId, { promptId, executionGeneration, choice })` and `runs.clarify(runId, { promptId, executionGeneration, answer })`. The body is exactly `{request_id, execution_generation, choice|answer}`, where `request_id` is the event's `prompt_id`; any other key set is 400 `invalid_params` (`api_server_authority_runs.py:114-123`).
  - `runs.status(id).pending_controls`.
  - `runs.start({ input })` without a session; the run gets a session named after its run id.
  - `HermesControlPrompt`, `asControlPrompt`, `HermesApprovalChoice` are in `types.ts`.
- **Capabilities:** `capabilities.healthDetailed()`.
- **Skills:** `skills.toolsets()`, which is how clarify is detected.

### The fake Hermes

The fake is in `test/fake-hermes/`, with one file per API area, all registered by `index.ts`. In your area file:

- `fake.route(method, pattern, handler)` registers a route, answering with `sendJson` / `sendError` in Hermes' envelope.
- `fake.area(name, init)` holds your area's own model. Do not add fields to `store.ts`.
- `session.extra` takes more fields on a session row (cost columns, `parent_session_id`).
- `fake.store` is the shared model. Use it, do not change it:
  - sessions: `createSession`, `appendRow`, `seedTurn`, `rotate`, `compactInPlace` (Hermes' default compaction: same id, new row ids, old rows only with `include_compacted=true`), `deleteSession` (fenced afterwards);
  - runs: `startRun(sessionId | null, input)`, and `scripts.push([...steps])` for the next run's script;
  - gates: `openGate(name)` releases a run waiting at a `{ gate }` step;
  - `answerControl(...)`, `backlogLimit`, `chunkFrames`, `maxConcurrentRuns`.
- **Script steps:** `delta`, `interim`, `reasoning`, `tool` (with `ms`, `error`, `noCallId`, `narration`, `control`), `steer`, `gate`, `hang`, `complete`, `fail`, `dropStream`, `forgetStream`, `emit`.
- **Approval or clarify prompts.** Give a tool step a `control: { kind: 'approval' | 'clarify', fields, timeoutMs?, failsOn? }`.
  - The run emits `<kind>.request`, lists the prompt in `pending_controls`, and waits (an approval sets the status `waiting_for_approval`).
  - It ends when the prompt is answered through the approvals or clarify route, timed out, or stopped. On stop: `tool.completed {error}`, then `.settled`, then `run.cancelled`, as captured.
- **Scripted controls:**
  - `fake.delayNext(method, pattern, ms, { mode: 'before' | 'after' })`: `after` builds the answer now and sends it late;
  - `fake.failNext(method, pattern, status, { code, times })`;
  - `fake.down()`, `fake.up()`, `fake.dropConnections()`;
  - `fake.requests`, a log of what the sidecar sent.

The fake's shapes follow responses captured from Hermes v1.0.0 at commit 2e0157dd on 2026-12-09. The ones the tests rely on are in `test/fixtures/`, unchanged, each with its provenance (Hermes version and commit, date, and the handler's `file:line`). The maintainers keep the full set; ask them for the captures of your area, or capture from a Hermes v1.0.0 of your own. Add each capture your group relies on to `test/fixtures/` the same way, unchanged, under a name that starts with your card (`hs-03-jobs-list.json`).

### Test helpers

- **`startHarness(options)`** (`test/helpers/harness.ts`) starts a fake Hermes and a sidecar on ephemeral ports. Options:
  - `env` for settings;
  - `seed(fake)` to set up the fake before the sidecar starts;
  - `timing`;
  - `sidecar: { groups, hardening, probes, policy, enableTimeoutMs }`. `groups` swaps in stand-in groups: HS-08 uses it to provide HS-01's methods it calls through `ctx.invoke`.

  `h.client()` connects a `GatewayClient` with `request`, `waitFor`, `runKinds`, `streamKinds`, `streamEvents` and `waitForRunEnd`. Close the harness in `afterEach`.
- **Schema validation** (`test/helpers/schema.ts`):
  - `validatePayload(group, definition, value)` and `expectValidPayload(...)` check a params, result or event payload against a definition of the published schema, from your group's own file `test/fixtures/protocol/<group>.schema.json`;
  - `validateFrames(readFrameLog(file))` checks a whole frame log (`HERMES_SIDECAR_FRAME_LOG`).
- **Your group's schema file.** It holds the published definitions your methods and events use, already generated (the next point lists the payloads that have none). If you need another one, add a pattern to `<group>.roots.json` and regenerate your file only:

  ```bash
  node integrations/hermes-sidecar/scripts/extract-group-schemas.mjs <protocol.schema.json> 2026.12.2 <group>
  ```

  `<protocol.schema.json>` is the file in the unpacked `@openclaw/gateway-protocol` 2026.12.2 package (`npm pack` it into an empty directory and untar it); the script takes its path as an argument and has no default. Never regenerate another group's file or `protocol-subset.schema.json`.
- **What the published schema does not cover.** Some payloads Nerve reads have no definition in `@openclaw/gateway-protocol` 2026.12.2, so no pattern brings them into a group's file. Test those against what Nerve's code reads (its parser, or the fields it uses), and never hand-edit a generated file:
  - HS-04: the `exec.approval.list` result and the `exec.approval.requested` / `exec.approval.resolved` payloads. The file holds the params, the presentation and the snapshot (Nerve reads approvals in `src/features/attention/execApprovals.ts`).
  - HS-06: the `usage.status` result: `^UsageStatus` matches no definition, and the file holds `SessionsUsageParams` only (Nerve reads the result with `parseUsageStatus` in `server/lib/gateway-usage.ts`).
  - HS-07: the `session.message` and `sessions.changed` payloads; the file holds the subscribe params (Nerve reads the events in `src/features/chat/operations/streamEventHandler.ts`).
  - HS-08: `POST /tools/invoke` is Nerve's HTTP contract, `{tool, args, sessionKey}` in and `{ok, result}` or `{ok: false, error}` out (`server/lib/gateway-client.ts`). `ToolsInvokeParams` in the file is the gateway method `tools.invoke`, whose tool is `name`: do not validate the HTTP body against it.

### Docs

Write what your card adds in `docs/<card>.md` (it exists): settings, behaviour, the cases a reader would ask about, and what is left out. Do not edit `README.md`; it already links every card's file. The README is the operator's guide: it names no card ids, lists every setting (the ones an operator may change, and a tuning table), and says what each feature needs in Hermes' own config. When your card adds a setting, a Hermes config step or a limit an operator should know, say so in your report, so the README is updated with it.

### Hardening additions

Three optional additions to the hardening hooks (HS-10), all additive:

- **A refused connect's close reason.** `admitConnect` may return `{ code, message, closeReason }`, where `closeReason` is a `ConnectCloseReason` (`src/protocol/endpoint.ts`): one of `CONNECT_CLOSE_REASONS`, `device token mismatch`, `device signature invalid`, `unknown device` or `pairing required`. The socket is then closed with 1008 and that reason; on these, Nerve's proxy is written to connect again without its device block, as with an OpenClaw gateway. Nerve's browser and RPC paths do not recover through it today, though: the proxy hands the refusal to the browser before it retries, and Nerve's own RPC connection does not retry. A refusal on these reasons locks a stock Nerve out, which is why HS-10 does not use them. Any other value, or none, closes with `refused`; a wrong token still closes with `unauthorized`. `ConnectRefusal.closeReason` is typed `string` so a `Refusal` with `closeReason?: string` fits; only the four reasons are ever sent.
- **`noteHttpAuthFailure(req, ctx)`** (`HttpAuthFailureHook` in `src/server.ts`): called for every `POST /tools/invoke` the tools facade answers 401, with the request (peer address, headers) as `admitHttp` gets it. Add it to the `Hardening` object to count those failures.
- **`noteConnectAuthFailure(info, ctx)`** (`ConnectAuthFailureHook` in `src/server.ts`): called once for every `connect` refused for a wrong or missing token, with `info = { remoteAddress: string | null; origin: string | null }`. The endpoint checks the token before `admitConnect`, so this is the only way such a refusal reaches the hardening. A throw is logged; the refusal goes out as before.
- **An HTTP refusal's status.** `admitHttp` may answer 413 or 429 (`httpStatus`): the body's `type` is then `invalid_request_error` or `rate_limited`, as an OpenClaw gateway's, and a 429 carries `Retry-After` in seconds from an optional `retryAfterMs` on the refusal (1 s without it). Add `retryAfterMs?: number` to `Refusal` to set it. The same field sets `Retry-After` on a 429 from `admitSocket` (the refused WebSocket upgrade), and goes to the client as `retryAfterMs` in the error of an `admitRequest` refusal (rounded up to whole milliseconds), next to `retryable`.

## Conventions groups must agree on

- **Model references** are the string Nerve shows: `<provider>/<model>`. HS-02 lists them that way (`formatModelRef`). HS-01 takes one from `sessions.patch` and sends it to Hermes as separate `provider` and `model` fields (`parseModelRef`, split at the first `/`): in every run body through `ctx.runs.setRunOptions`, and in a model lock. Never send the prefixed form to Hermes as a model name: a lock created that way breaks Hermes' own session chat, where every turn then fails with a "model lock runtime mismatch".
- **Session keys:**
  - `agent:<agentId>:main` is the default conversation; other Hermes sessions are `agent:<agentId>:direct:<id or h~hash>`;
  - your own kind gets its own keys through `ctx.directory.addKeyRule` (HS-03's cron runs);
  - one Hermes session has one key; a second key for it is refused;
  - only `main` gets a Hermes session made on send. A card that creates conversations (HS-01) makes the session with `ctx.directory.makeSession({ title })` (an id chosen here, left out of `listHermes` until it is bound, so a listing meanwhile cannot give it a key of its own), binds its key with `ctx.directory.bindMade(key, session)` (which takes back an untouched key handed out meanwhile), then calls `done()`; if binding throws, it hands the session to `ctx.directory.discard(session.id, done)`, which keeps it out of the list until Hermes confirms it is gone, tries a failed removal again (1 s, 5 s, 30 s) and stops at close. A create whose answer is lost is removed the same way inside `makeSession`. A send to main does all of this.
- **Unsupported is exact.** An unadvertised method answers `INVALID_REQUEST` `unknown method: <name>`; Nerve's fallbacks match that text.
- **Secrets.** The Hermes key and the sidecar token never reach a client, a log line, the state or the frame log. Errors from Hermes go to clients through `ctx.scrub`. A setting's value is never echoed.
- **Bounds.** Every map, queue and table you keep is bounded; every timer is cleared in your cleanup; there are no unhandled rejections.
- **Citations.** Every claim about Hermes behaviour your code depends on cites the source at the pinned commit (`gateway/platforms/api_server.py:NNNN`) or a capture in `test/fixtures/`.
- **Style.** Comments say why, in plain words, as the neighbouring files do.

## Cards

| Card | Owns (and nothing else, besides its manifest lines) | Exports / registers | Hermes sources, and behaviour to know |
|---|---|---|---|
| HS-01 sessions lifecycle | `src/methods/sessions.ts`, `src/hermes/sessions.ts` (patch, fork, model lock), `test/fake-hermes/sessions.ts`, `docs/sessions.md`, `test/fixtures/protocol/sessions.*` | handlers `sessions.create/delete/reset/patch/get/send` (keep `sessions.list`); from `attach`: `ctx.runs.setRunOptions` (model per session, from `ctx.state.extension('sessions')`), and a `ctx.hooks.history` hook if you add a compaction signal | `api_server.py:2572` create, `:2625` get, `:2633` patch (only `title`, `end_reason`, `pinned`, `archived`, `hidden`, `unread`), `:2677` delete (the id stays fenced), fork (ends the source session, `end_reason: "branched"`), model lock `:2770-2803` (applied by session chat only, not by `/v1/runs`). Compaction is in place by default (`hermes_cli/config_defaults.py:668-672`) |
| HS-02 roster, models, status | `src/methods/models.ts`, `src/methods/status.ts` (`status`), `src/methods/agentRuns.ts` (`agent`, a group of its own), `src/methods/agents.ts`, `src/hermes/models.ts`, `test/fake-hermes/models.ts`, `docs/models-and-status.md`, `test/fixtures/protocol/models.*` | handlers `models.list`, `status`, `agent`; `agents.list` from the profile. `agent` is off unless a setting turns it on (its group's `enabled`): Hermes has no bare model call, so it is a full agent turn with tools (`api_server.py:2215`). It runs on a throwaway session (`runs.start` without a session, then `sessions.delete`) and never through `ctx.runs`, so Nerve's chat does not show it | `api_server.py:2318` models, `:2335` model options, `:2273` health detailed; `test/fixtures/health-detailed.json`, `capabilities.json`. A run reports the virtual model `hermes-agent` and an empty `runtime`, not the model that served |
| HS-03 crons | `src/methods/cron.ts`, `src/hermes/jobs.ts`, `test/fake-hermes/jobs.ts`, `docs/crons.md`, `test/fixtures/protocol/cron.*` | handlers `cron.list/runs/add/update/remove/run`; a key rule for cron-run sessions (`source: "cron"`, list with `sessions.list({ source: 'cron' })`) | `api_server.py:1577-1584`, `:3292+`, `cron/jobs.py:788-860`. Job errors are `{error: "<text>"}`; capabilities says `jobs_admin: false` although `/api/jobs` works; "run now" only sets `next_run_at` for Hermes' 60 s ticker; each run makes a `source: "cron"` session |
| HS-04 approvals | `src/methods/approvals.ts`, `test/fake-hermes/approvals.ts`, `docs/approvals.md`, `test/fixtures/protocol/approvals.*` | handlers `exec.approval.list/resolve`; events `exec.approval.requested/resolved`; a pending registry built from `ctx.runs.onEvent` (rebuilt from replayed events and `runs.status(id).pending_controls` of `ctx.runs.activeRuns()` after a restart), cleared on `approval.settled` and on the tool's error result; settings for how Nerve's "always" maps (never send Hermes `always` for a one-time or session choice) | `api_server_runs.py:1396`, `api_server_authority_runs.py:114-123`. Choices come as `once, deny, session, always`; `always` writes Hermes' `config.yaml` (`approval/gate.py:492`); an unanswered approval fails closed after 300 s with no `approval.settled`; a stop settles the prompt; Hermes' default `smart` mode approves many commands without asking |
| HS-05 questions | `src/methods/questions.ts`, `test/fake-hermes/clarify.ts`, `docs/questions.md`, `test/fixtures/protocol/questions.*`; also `src/hermes/skills.ts` and `test/fake-hermes/skills.ts` if you need more than `toolsets()` | handlers `question.list/resolve`; events `question.requested/resolved`; `enabled`: a setting, or `skills.toolsets()` shows `clarify` enabled; tests switch it on with `fakeToolsets(fake).push(...)` | `api_server_runs.py:1462`, `gateway/session_pending_controls.py:97-103` (prompts are decorated; an empty answer skips), `tools/toolsets.py:210-213` (clarify is off on the API platform by default); `test/fixtures/toolsets.json`. An unanswered clarify settles after 90 s and the turn goes on |
| HS-06 usage | `src/methods/usage.ts`, `src/hermes/usage.ts`, `test/fake-hermes/usage.ts`, `docs/usage.md`, `test/fixtures/protocol/usage.*` | handlers `sessions.usage`, `sessions.usage.logs`, `usage.status`; cost columns from session rows (unknown cost is unknown, not zero) | `api_server.py:2438` session fields. Rows have no per-message token counts (`token_count: null`); cost is 0 with `cost_status: "unknown"` when Hermes has no prices for the provider |
| HS-07 session events | `src/methods/events.ts`, `docs/session-events.md`, `test/fixtures/protocol/events.*` | handlers `sessions.messages.subscribe/unsubscribe` (subscriptions in `call.connection.data('events', ...)`, dropped in `ctx.hub.onClose`); event `session.message` (and `sessions.changed`) for turns started outside the sidecar, by bounded polling that stops while `ctx.hub.readyCount` is 0; cursors in `ctx.state.extension('events')`; the poll interval as a setting. Simulate outside turns with `fake.store.startRun(id, text)` or `seedTurn` | HTTP has no push or since-cursor for new messages. Hermes' WebSocket change feed needs a single-use ticket from its local control socket (`gateway/run_api.py:603-622`), which the API key cannot get. CLI turns run inside the gateway as `local-…` sessions |
| HS-08 tools facade | `src/tools/invoke.ts`, `docs/tools.md`, `test/fixtures/protocol/tools.*` | `TOOL_HANDLERS` `sessions_history`, `subagents`, `sessions_list`, `session_status`, each calling its gateway method with `ctx.invoke`; `toolSettings`. Tests stand in for methods of other cards with `startHarness({ sidecar: { groups } })` | Nerve `server/lib/gateway-client.ts`, `server/routes/kanban.ts`, `server/routes/gateway.ts` |
| HS-09 conformance and drift guard | `src/probes.ts`, `src/hermes/capabilities.ts`, `test/fake-hermes/capabilities.ts`, new files under `test/conformance/`, `docs/conformance.md`, `test/fixtures/protocol/conformance.*` | `probes.startup` (warn on an untested Hermes version, probe the routes used), `probes.health` (fields under `checks` in `/health`); Nerve's paging and simulator suites against sidecar and fake, using the fake's scripted controls; validates other cards' payloads with their own schema files (read only) | `api_server.py:2268`, `:2273`, `:2355`. Capabilities leaves out `/api/jobs`, `/v1/runs/{id}/clarify` and `/api/sessions/{id}/messages/{message_id}`; `/health` is public, `/health/detailed` and `/v1/capabilities` need the key |
| HS-13 workspace files | `src/methods/workspace.ts`, `src/workspace/*`, `docs/workspace.md`, `test/fixtures/protocol/workspace.*`, `test/fixtures/workspace-home.json`; shares `src/hermes/home.ts` (the `hermes-home` group, `HERMES_SIDECAR_HERMES_HOME`) with HS-14 | handlers `agents.files.list/get/set` over a fixed allow-list (`SOUL.md`, `memories/MEMORY.md`, `memories/USER.md`); enabled only when the home is readable; `WORKSPACE_TOOL_HANDLERS` (`memory_store`) for the tools facade | No HTTP route for these files: read on disk. Memory entries joined by `\n§\n`, changed under an exclusive flock on `<file>.lock` (`tools/memory_tool_store.py:25`, `:260-303`, `:355-403`); content scan `approval/threat_patterns.py` (scope `strict`); prompt built at session start (`agent/conversation_loop.py:898`) |
| HS-10 security hardening | `src/protocol/hardening.ts`, `src/protocol/device.ts`, `src/protocol/scopes.ts`, `src/log.ts`, `src/config.ts` (bind rules only), `docs/security.md` (with the threat model), `test/fixtures/protocol/security.*` | the hooks `admitSocket`, `admitConnect`, `admitRequest`, `admitHttp`, `limits`, `settings`; `verifyDeviceBlock`; peer and origin from `conn.remoteAddress` / `conn.origin` | Nerve `server/lib/ws-proxy.ts`, `server/lib/device-identity.ts`. Hermes answers a bad key with 401 `gateway_auth_failed` on every route; its default `smart` approval mode lets a model approve commands |
| HS-14 skills | `src/methods/skills.ts`, `src/methods/skillsCatalog.ts`, `src/methods/skillsHome.ts`, `skills.list()` in `src/hermes/skills.ts`, the `/v1/skills` route in `test/fake-hermes/skills.ts`, `docs/skills.md`, `test/fixtures/protocol/skills.*` | handler `skills.status`; uses `hermesHomeSettings` and `checkHermesHome` from `src/hermes/home.ts` | `api_server.py:2383-2392` (`GET /v1/skills`: offered skills only, `{name, description, category}`), `tools/skills_tool.py:186-196`, `agent/skill_utils.py:276-317` (`skills.disabled`, `skills.platform_disabled`; `hermes-agent` never off), `tools/skills_sync.py:116-133` (`.bundled_manifest`); `test/fixtures/skills.json`, `test/fixtures/skills-hermes-home/` |

## Shared files: do not edit

These are shared by every group, and no group needs a change to them:

- `src/server.ts`, `src/index.ts`, `src/settings.ts`, `src/manifest.ts` (except your own lines);
- `src/methods/index.ts`, `src/methods/context.ts`, `src/methods/chat.ts`;
- `src/core/*`, `src/mapping/*`, `src/state/*`;
- `src/protocol/` (except HS-10's files), `src/hermes/http.ts`, `src/hermes/sse.ts`, `src/hermes/types.ts`, `src/hermes/client.ts`, `src/hermes/runs.ts`, `src/tools/invoke.ts` (except HS-08);
- `test/fake-hermes/server.ts`, `store.ts`, `runs.ts`, `index.ts`, `test/helpers/*`;
- `test/fixtures/protocol-subset.schema.json`, another card's `test/fixtures/protocol/*`;
- the existing tests, `README.md`;
- `package.json`, `package-lock.json` (no new dependency), and everything outside `integrations/hermes-sidecar/`.

If one of these stands in your way, raise it with the maintainers. Do not work around it in a shared file.
