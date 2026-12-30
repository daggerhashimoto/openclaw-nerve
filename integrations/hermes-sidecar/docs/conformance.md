# Conformance and drift guard

Two fast release trains meet in this sidecar: OpenClaw's gateway protocol, which Nerve follows, and Hermes' API. The suite makes drift on either side show up as a failing test or a clear startup warning, not as a broken chat. It adds no gateway method, tool or event.

## What it adds

- **A compatibility check at startup and on reconnect** (`src/probes.ts`): the Hermes version against the versions the sidecar was tested with, and, when that is in doubt, the routes the sidecar uses, each probed without side effects. Results go to the log (one warning per finding) and to `GET /health` under `checks`.
- **Route probes** (`src/hermes/capabilities.ts` `probeRoute`, `classifyProbeAnswer`): a question to one route whose answer at the tested version is known from a capture.
- **Conformance suites** under `test/conformance/`, which drive Nerve's real client code against the sidecar and the fake Hermes, and **robustness suites** that abuse it from both sides.
- **Drift guards**: a scan of Nerve's code for every gateway method, tool and event it uses (stricter than the manifest test), a check of an `@openclaw/gateway-protocol` release against what is vendored, and a check of a live Hermes against the tested one.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_PROBES_INTERVAL_MS` | `60000` | How often Hermes' public `/health` is read again while a client is connected, to notice a Hermes that came back or came back as another version; with no client connected, a `GET /health` of the sidecar reads it again once the last read is this old. `0` turns the re-check off (the startup check still runs, and so do the reads a `GET /health` prompts before the first check or when the server saw another version). |
| `HERMES_SIDECAR_PROBES_ROUTES` | `auto` | When the routes are probed. `auto`: only when the version is outside the tested range or unknown, and never with a post to `/v1/runs`. `always`: at every check, including the interval's re-reads that find the same version, `POST /v1/runs` included (use it with a Hermes built from a source checkout, which reports the version of its last release). `off`: never. |
| `HERMES_SIDECAR_PROBES_TIMEOUT_MS` | `5000` | Deadline of one probe request. |

Nothing has to be set in Hermes' own config for these checks.

## Behaviour

The tested range is Hermes Agent **1.0.0** (commit 2e0157dd), inclusive at both ends (`TESTED_HERMES` in `src/probes.ts`). Hermes reports its base version on `/health`: `X.Y.Z` from its install stamp or its nearest release tag, or `unknown` (`gateway/platforms/api_server.py:164`, `hermes_cli/version_info.py:305-325`).

| Case | What happens |
|---|---|
| Hermes 1.0.0 | Nothing is logged, no probe is sent, and `/health` is unchanged. The check uses the version the server already read; it makes no request of its own. |
| Another version (`1.0.1`, `1.1.0`, `0.9.9`, a pre-release such as `1.0.0-rc.1`) | One warning: `Hermes 1.1.0 is newer than the Hermes this sidecar was tested against (1.0.0). It may work; if something breaks, see docs/conformance.md.` Then the routes are probed (with `auto`), and a second warning names any route that is missing or answers otherwise, and what fails with it (`chat will fail`, `crons may fail`, and so on). |
| No version, `unknown`, or one that is not a string | One warning: Hermes did not report a version the sidecar can read. The routes are probed (with `auto`). When the server's startup read found no version at all, startup does not read Hermes again (a read started there could outlive a sidecar told to stop while that read was out); the check runs at the first client connection or `GET /health`. |
| Hermes refuses the API key during the probes | One warning to check `HERMES_API_KEY` against Hermes' `API_SERVER_KEY`. The key is never logged. |
| Hermes unreachable at startup, or `/health` answers something that is not Hermes' answer (a proxy's error page) | The server reports Hermes unreachable (`/health` 503); the check waits, and runs once Hermes answers: when a client connects, at the next interval read while one is connected, or from the next `GET /health` of the sidecar (the first two do not depend on the interval, so it runs with the interval at `0` too). |
| Hermes restarts, or is upgraded, while the sidecar runs | While a client is connected, `/health` is read every interval. Hermes answering again after a failed read, or answering with another version, or with no version it can read where it had one, runs the whole check again. A version the server saw on a `GET /health` of the sidecar that differs from the last check's prompts a fresh read of Hermes; the server's read is never taken as the answer, since it can be older than the last check. |
| A check that needs no route probes after one that made them (Hermes back to the tested release), or a new version whose probes are still out | The earlier route verdicts are dropped as soon as the version changes: `/health` and `featureRoutesOk` speak only of the Hermes now there (`routes.probed: false` until its own probes answer). A re-check of the same version keeps them until new ones replace them. |
| The same finding again | Each warning is logged once per finding (a bounded set), however often the check runs. |
| No client connected | Hermes is not polled. A client that connects after the last check is older than the interval gets a check at once. The poll timer is cleared when the last client goes, which includes the sidecar's own shutdown. |

`GET /health` gains `checks` only when there is something to report (a version outside the range, or routes that were probed):

```json
{ "ok": true, "status": "live", "hermes": "ok", "hermesVersion": "1.1.0",
  "checks": {
    "hermesVersion": { "reported": "1.1.0", "tested": "1.0.0", "verdict": "newer" },
    "routes": { "probed": true, "at": 1796870000000, "ok": false, "problems": { "GET /v1/runs/{run_id}/events": "missing" } } } }
```

### The probes

Each question changes nothing in Hermes 1.0.0: reads, a run id Hermes can never make (its ids are `run_` and 32 hex digits), a session id the API cannot create (over 256 characters), or a run body Hermes refuses before it reads anything else. The run body is asked only with `HERMES_SIDECAR_PROBES_ROUTES=always`: the default probes a Hermes that is not the tested one, where nothing guarantees that body is still refused before a run is made, so the default never posts a run. `POST /api/sessions`, `PATCH` and `DELETE` are not probed, since no question to them is certain to change nothing. The capabilities document is never used: it says `jobs_admin: false` while `/api/jobs` works, and leaves out routes the sidecar uses.

| Feature | Route | Question | Answer at 1.0.0 (evidence) |
|---|---|---|---|
| chat | `GET /api/sessions` | `limit=1` | 200 (`api_server.py:1559`) |
| chat | `GET /api/sessions/{session_id}/messages` | an unknown session | 404 `session_not_found` (`messages-error-unknown-session.json`) |
| chat | `GET /api/sessions/{session_id}/messages/{message_id}` | message 1 of an unknown session | 404 `session_not_found` (`api_server_store.py:160-170`) |
| chat | `POST /v1/runs` (`always` only) | `{}` | 400, no code (`conformance-runs-start-error-no-input.json`) |
| chat | `GET /v1/runs/{run_id}`, `…/events`, `POST …/stop` | an unknown run | 404 `run_not_found` (`conformance-runs-*-error-unknown.json`) |
| sessions | `GET /api/sessions/{session_id}` | an unknown session | 404 `session_not_found` (`conformance-sessions-get-error-unknown.json`) |
| models | `GET /api/model/options`, `GET /health/detailed` | as is | 200 (`api_server.py:2335`, `:2273`) |
| crons | `GET /api/jobs` | as is | 200 (`api_server.py:1577`) |
| approvals | `POST /v1/runs/{run_id}/approval` | `{choice: "deny"}` to an unknown run | 404 `run_not_found` (`conformance-approvals-error-unknown-run.json`) |
| questions | `POST /v1/runs/{run_id}/clarify` | `{answer: ""}` to an unknown run | 404 `run_not_found` (`conformance-clarify-error-unknown-run.json`) |
| questions | `GET /v1/toolsets` | as is | 200 (`api_server.py:2395`) |

A verdict is `ok` (answered as at 1.0.0), `missing` (aiohttp's own `404: Not Found` without a Hermes code, `conformance-unknown-route.json`, or 405), `changed` (answers, but not as tested: another status or code), `unauthorized` (401 or 403), or `unreachable` (no answer, 429, 5xx). `compatibility(ctx)` and `featureRoutesOk(ctx, feature)` give the results to any part of the sidecar that wants them.

## The tests

All run in the normal suite, with no network and no real Hermes.

| File | What it checks |
|---|---|
| `test/conformance/chat-view.conformance.test.ts` | Nerve's real chat view (`ChatProvider` with its hooks) on a real connection to the sidecar (`live-gateway.ts`), scrolling back: a byte-budgeted conversation to its start, an agent answering meanwhile, a failed page and Retry, a slow page, the connection dropping mid page read, compaction in place and rotation under the reader. The oracle is Nerve's own: the rows end equal to one read of the whole transcript. |
| `test/conformance/chat-run.conformance.test.ts` | The same view while a run goes: the connection dropping mid tool, a send whose answer was lost, history answers out of order, every frame delivered twice, a reply cut short and read whole with "Show more". The oracle is the simulator's: no run left on screen, no prompt pending or shown as failed, and the live view equals a fresh load. Shared setup: `chat-support.ts`. |
| `test/conformance/robustness.test.ts` | Seeded garbage from a client (every chat method with nonsense, forged cursors, frames that are not requests), a deeply nested frame, a flood of requests, connections that close, are cut or are left mid handshake, a client that stops reading or vanishes; and a Hermes (through `hermes-proxy.ts`) that answers garbage, a wrong shape, 418, 429, 500, 502, a redirect, a body cut short, nothing, or 40 MB, and an event stream that repeats, garbles, cuts or reorders frames. Every request named by an id gets one answer with a protocol error code, never `INTERNAL`; nothing is left running or open. |
| `test/conformance/readme-table.test.ts` | Every row of the README's table of awkward cases, as worded, and a guard that the table and the tests have the same rows. |
| `test/conformance/compaction.test.ts` | Compaction in place under a cursor that names a row and under one that ends at a Hermes page boundary; two rotations in one run. |
| `test/conformance/probes.test.ts` | The version check, the probes, `/health`, the re-check on reconnect, polling only while a client is connected and never after shutdown, and garbage on `/health`. |
| `test/conformance/drift.test.ts` | The drift guards on Nerve's real code, and on planted drift of each kind. |

These suites found four defects in the sidecar's core, all fixed there since and now held by ordinary tests: a paging cursor that stopped at the edge of a Hermes page went unchecked after an in-place compaction (it now names its oldest row, checked on the next read); the frame log threw on a deeply nested frame, which then went unanswered; a send to an idle session that could not be saved answered `INTERNAL` instead of a retryable `UNAVAILABLE`; and a client closed for not reading kept its connection slot until the close handshake timed out (it is now cut at once).

The limits themselves (frame size, connection cap, request rate, authentication lockouts) are the hardening's, and its tests cover them ([security](security.md)); the tests here hold whichever limits apply, so they pass with or without its settings.

The fuzz runs seeds 1 to 3. To replay a failure: `SIDECAR_FUZZ_SEED=<n> npx vitest run --project node integrations/hermes-sidecar/test/conformance/robustness.test.ts`. For a soak: `SIDECAR_FUZZ_SEEDS=500`.

## When a guard fires

### Nerve calls something new (`drift.test.ts`, or `test/manifest.test.ts`)

The scan (`test/conformance/drift-scan.ts`) finds the functions that send a gateway request by what they do (build a `{type: 'req', method}` frame, pass a parameter on to one that does, are typed as an RPC function, come from `useGateway()`), and follows every parameter a wrapper passes on, through wrappers of any depth. It reads each call's method through the binding its argument names (resolved by TypeScript's binder, imports and renamed imports included): a literal, a `const`, a property of a `const` object that no code writes, a `for … of` over a list, either side of a `?:`; a parameter, a destructured value, a `let`, a written property or a computed value is reported as unresolved. An omitted argument is read from the parameter's default. It also flags any string literal with a dot that names a published method; every published method named in a recognised check of the advertised list, dotted or not, the readable branches of a `?:` included; every tool passed to a function that posts `/tools/invoke`; and every event name compared with `….event`.

The recognised forms, and what falls outside them:

- **Request senders**: a function that builds a `{type: 'req', method}` frame from a parameter, and everything that reaches it as above. A sender built some other way is found only through the name heuristic (`…rpc…`).
- **Tool senders**: a function that calls `fetch` with a URL containing `/tools/invoke` and has a parameter named `tool`. A wrapper whose parameter has another name (`name`) is not registered, and its calls are missed.
- **Checks of the advertised list**: a call of `gatewayLacks`, `useGatewayLacks`, `gatewayLacksNow`, `gatewayKnownToLack`, `gatewayLacksMethod` or `gatewayLacksMethodNow`, or `.has(…)` / `.includes(…)` on a receiver whose name ends in `methods` (`methods`, `advertisedMethods`). A list held under another name (`const supported = new Set(hello.methods); supported.has('health')`) is not recognised; there only a dotted name is caught, by the literal backstop.
- **Written properties**: an assignment (`=`, `+=`, `??=`, …) or a `delete` of the property. Other writes are not seen: a `for (cfg.method of …)` target, a destructuring assignment (`({ method: cfg.method } = …)`), `Object.assign`, or a write through an element access with a computed key. After such a write a call is still read as the property's initializer.
- **Untraceable calls**: a call through a function value the scan cannot trace by name, type, alias or binding, whose method is a published name without a dot (`health`, `status`, `agent`) appearing nowhere else. The literal backstop covers dotted names only, since bare words such as `status` are everywhere in Nerve's code; such a call slips by.

Every gateway call in Nerve today goes through `rpc`, `gatewayRpcCall` or `invokeGatewayTool`, which the scan follows.

1. Find the call in Nerve the failure names (file and line).
2. Add the method, tool or event to `src/manifest.ts`: `unsupported` with the group that will implement it, or `v1-out` with the reason. Until a handler is available, check that the new caller handles `unknown method: <name>`.
3. If the scan says it cannot read a call (`unresolved`), make the method readable (a literal or a constant) or add the call to `UNRESOLVED_OK` in the test with why it is fine. If an event name it found is Nerve's own (not the gateway's), add it to `NOT_GATEWAY_EVENTS` with where it comes from.
4. If the manifest lists something Nerve no longer uses, remove the line (or mark it `v1-out` with the reason).

### Core protocol versus plugin contracts

The core schema and every file under `test/fixtures/protocol/` remain pinned to `@openclaw/gateway-protocol 2026.12.2`. `chat.predict` is already present there (`since: 2026.10`, `operator.write`). Regenerate the core subset with `scripts/extract-protocol-subset.mjs`; do not add methods or manufacture `since` values by editing the JSON.

Workboard is an OpenClaw plugin. Its `workboard.boards.list` and `workboard.cards.list` registrations are not core protocol methods, including in registry release `2026.12.21`. Their canonical authority is `extensions/workboard/src/gateway.ts`, which registers both with `READ_SCOPE` and forwards that scope to `registerGatewayMethod`. `extensions/workboard/src/change-events.ts` emits the plugin-namespaced `plugin.workboard.changed` event. Nerve's Workboard API and controls also call `workboard.cards.create`, `.update`, `.move` and `.comment` (registered there with `WRITE_SCOPE`) and `.stats` (`READ_SCOPE`); the fixture below does not hold these yet. Hermes implements neither the store nor the feed, so these stay explicitly unsupported and unadvertised.

`test/fixtures/workboard-contract.json` records these separately, generated from the installed OpenClaw `2026.12.24-beta.1` distribution (build commit and exact source SHA-256 hashes included). The registration module is bundled into `dist/runtime-api-*.mjs`; the event service is in `dist/extensions/workboard/index.js`. No Workboard payload schema is inferred or inserted into the published core fixtures. Reproduce with an installation of that build:

```bash
node integrations/hermes-sidecar/scripts/extract-workboard-contract.mjs \
  /path/to/installed/openclaw \
  integrations/hermes-sidecar/test/fixtures/workboard-contract.json
```

The extractor fails closed if the canonical registration wrapper, methods, scope constants, or change-event registration no longer match. Review such changes rather than weakening the check. The drift scan uses the union of core and plugin method inventories; manifest tests check plugin scopes against the separate contract. Core release comparisons still compare core data only.

### OpenClaw publishes a new `@openclaw/gateway-protocol`

```bash
TMPDIR=<a disk directory> npx tsx integrations/hermes-sidecar/test/conformance/protocol-release.ts <version> --test
```

It fetches the release into a temp directory, refuses a file that is not a release's schema before it compares or writes anything, prints what changed for the sidecar (the root frame union, manifest methods gone or with another scope, vendored definitions changed or gone, each with the vendored files whose copy differs, methods added or removed), and with `--test` runs the sidecar's tests with `HERMES_SIDECAR_PROTOCOL_SCHEMA` pointing at the release. It exits 1 when something the sidecar relies on changed (any definition difference, `AgentEvent` included) or a test failed.

What the tests validate against the release, and what they do not:

- **Frames**: every frame the tests record is checked against the root frame union.
- **Payloads in the frame log** (`test/helpers/schema.ts` `validateFrames`): only these definitions are checked. Params: `connect`, `chat.send`, `chat.history`, `chat.abort`, `chat.message.get`, `sessions.list`, `agents.list`. Results: `connect` (`HelloOk`), `agents.list`, `chat.message.get`. Events: `chat`, `agent`, `tick`, `shutdown`. Other results and events, such as the `chat.send` acknowledgement and `sessions.changed`, get the root frame check only.
- **Group payloads**: each group's own tests check its payloads with `validatePayload`, which uses the release when the variable is set. They cover what each group wrote tests for, not every payload.
- **The agent-event exception**: `validateFrames` checks an `agent` event without its `sessionKey` and `agentId`, which Nerve requires and the published `AgentEvent` does not allow. This applies to frame validation only. A release that changed just those two fields would pass the tests, but the definition comparison still reports `definition changed: AgentEvent`, and the command still exits 1.

1. A scope changed: update the manifest line (the registry enforces it) and check Nerve still asks for that scope.
2. A method the manifest lists is gone: find what replaced it in the release notes; mark it `unsupported` until a group implements the new one.
3. A definition changed: read the change. New optional fields (most changes) need nothing unless Nerve starts sending or reading them; check whether the sidecar should honour them. A new required field, a renamed field or a new enum value needs a fix in the group that owns the payload.
4. To move to the release (a test checks that every vendored file names the same release, and names the one left behind): regenerate the core subset (`scripts/extract-protocol-subset.mjs`), each group's file (`scripts/extract-group-schemas.mjs … <group>`), and the method names (`protocol-release.ts <version> --write-names`), together, in one change.

Checked on 2026-12-10 against 2026.12.6-beta.2: no manifest method gone and no scope changed; 16 vendored definitions changed, all by new optional fields (for example `ChatSendParams.expectedSessionId`, `ChatHistoryParams.restoreRange`, `SessionsPatchParams.requestArchiveUndo`), and 7 methods added.

### Hermes ships a new version

The sidecar warns at startup. Before widening `TESTED_HERMES`:

1. Run `HERMES_URL=… HERMES_API_KEY=… npx tsx integrations/hermes-sidecar/test/conformance/check-hermes.ts` against it: one line per route, exit 1 when a chat route is not as tested. Add `--always` to ask `POST /v1/runs` too, on a Hermes you can afford to see a run start on.
2. Read Hermes' changes to `gateway/platforms/api_server*.py` and `persistence/conversation/` since the pinned commit: the routes in the table above, the run events (`api_server_runs.py`), the message rows (`_message_response`) and the cursor format.
3. Capture the cases the fake copies again (run events of a tool turn and of both kinds of abort, a failed run, message pages and a cursor, a deleted session) and compare them with `test/fixtures/`; update the fake from any difference.
4. Run the live checklist below against it.
5. Then widen `TESTED_HERMES` and say so in the change.

## Live checklist (against a real Hermes)

Against a real Hermes, through Nerve and the sidecar:

1. Hermes 1.0.0, sidecar started with default settings: no warning in the sidecar log; `curl /health` shows `hermesVersion: "1.0.0"` and no `checks`.
2. Restart the sidecar with `HERMES_SIDECAR_PROBES_ROUTES=always`: `/health` `checks.routes` is `{probed: true, ok: true, problems: {}}`; Hermes' access log shows only the probe requests (the unknown run `run_nerve_sidecar_probe`, an unknown session, one `POST /v1/runs` answered 400), and no session or run was created (`GET /api/sessions` lists the same sessions before and after).
3. With Nerve open, stop Hermes and start it again: within one interval (60 s) the sidecar checks it again; for the same version nothing is logged. Then set `HERMES_SIDECAR_PROBES_INTERVAL_MS=5000`, start a Hermes that reports another version (a later release, or a checkout without its install stamp, which reports `unknown`): one warning within 5 s, routes probed, and no second warning for the same version later.
4. With Nerve open on a session of more than 500 entries (or 1 MB), scroll to the start: no row twice, no gap, the "start of conversation" reached; compare with a fresh tab.
5. With `compression.threshold_tokens` lowered so a turn compacts, keep a tab scrolled back a page or two (fewer than 500 rows) during the turn: Nerve says the history was reloaded, and scrolling back again reaches the compacted start. Repeat with `compression.in_place: false`. Then repeat scrolled back further than 500 rows, where the next page is asked with a cursor at the edge of a Hermes page: the same reload, and the same rows as a fresh tab.
6. Kill Nerve's network to the sidecar for 5 s during a tool call (`sleep 6`), then restore it: the turn ends on screen as a fresh load shows it.
7. Ask for a reply of about 300 KB (for example, the output of a command that prints that much): after a reload the row shows cut short with "Show more", which shows it whole.

## Left out

- The version check cannot see changes between releases: a Hermes built from a source checkout reports its last release's version. Use `HERMES_SIDECAR_PROBES_ROUTES=always` there.
- No probe for `POST /api/sessions`, `PATCH` or `DELETE` routes, and none for the run event shapes: a probe could not ask them without changing something. The captures, the fake and the live checklist cover them.
- The capabilities document is not read at all.
- No probe of Hermes' WebSocket change feed ([session events](session-events.md) do not use it in v1).
- The scan of Nerve's code reads syntax, not types: a call through a function value it cannot trace by name, type or alias is not found, unless its method is a literal somewhere (the literal backstop) or the call is reported unresolved.
