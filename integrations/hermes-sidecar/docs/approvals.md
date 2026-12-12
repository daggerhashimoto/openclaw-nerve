# Approvals

Written by the approvals group, which owns this file (see [extending.md](extending.md)). The README links every group's file.

## What it adds

When a Hermes run stops to ask whether it may run a command, the request shows in Nerve's Attention queue, and the operator's answer goes back to Hermes.

| Gateway side (Nerve) | Hermes side |
|---|---|
| `exec.approval.list` | The sidecar's registry of prompts Hermes waits on, in the runs the sidecar started |
| `exec.approval.resolve` `{id, decision}` | `POST /v1/runs/{run_id}/approval` with exactly `{request_id, execution_generation, choice}` |
| event `exec.approval.requested` | run event `approval.request {prompt_id, execution_generation, command, description, choices}` |
| event `exec.approval.resolved` | the prompt left Hermes' wait: answered, `approval.settled`, the asking tool failed closed, the run ended |

Each entry Nerve reads looks like an OpenClaw one: `{id, approvalKind: "exec", createdAtMs, expiresAtMs, request: {command, warningText, agentId, sessionKey, runId, allowedDecisions}}`. `command` is the command Hermes shows (Hermes redacts what looks like a secret in it first; the sidecar also replaces the Hermes key and its own token with `[redacted]` wherever they appear, before the text is kept or sent). `warningText`, which Nerve shows under the command, is Hermes' description of why it asks (`recursive delete`, say) and, when Allow always is offered, one sentence on what Allow always does in Hermes (see Decisions). `sessionKey` is the Nerve session of the run that asks. `expiresAtMs` is the deadline Nerve shows: Hermes does not send its timeout on API runs, so it is `HERMES_SIDECAR_APPROVALS_TIMEOUT_S` after Hermes asked (Hermes' own `timeout_s` when it does send one).

The `id` is derived from the Hermes run and prompt, so it stays the same across a sidecar restart.

### Decisions

| Nerve | Hermes | What Hermes does |
|---|---|---|
| Allow once | `once` | Runs this command this one time. |
| Deny | `deny` | Blocks the command; the tool fails and the model is told. |
| Allow always (default) | `session` | Runs it, and does not ask again for commands of the same kind (the same danger pattern, such as any recursive delete) in that Hermes session, until Hermes restarts (`approval/gate.py:321-324`). |
| Allow always with `HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS=always` | `always` | Runs it, and adds the pattern (for example `recursive delete`) to `command_allowlist` in Hermes' `config.yaml`: every session, every client, for good, until someone removes it from that file (`approval/gate.py:492-503`). |

Nerve offers a decision only when Hermes offered its choice for that prompt. Hermes offers only `once` and `deny` for some prompts (a command its smart check flagged, a file edit), and then Nerve shows no Allow always.

Nerve labels the button "Allow always" whatever it sends, so when it is offered the text under the command says what it does: "Allow always lets commands of this kind ("recursive delete") run without asking for the rest of this Hermes session only." by default, and "Allow always saves commands of this kind ("recursive delete") to Hermes' permanent allow-list (command_allowlist in its config.yaml): Hermes stops asking about them in every session until the entry is removed." with `always`.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS` | `session` | What Nerve's Allow always sends: `session`, `always` (Hermes' durable, global allow-list; see above), or `off` (Allow always is not offered). |
| `HERMES_SIDECAR_APPROVALS_RECONCILE_MS` | `15000` | How often pending approvals are checked against Hermes' `pending_controls` while a tab is connected (1000 to 600000). |
| `HERMES_SIDECAR_APPROVALS_TIMEOUT_S` | `300` | Hermes' `approvals.timeout`, in seconds (0 to 31536000): each approval's deadline in Nerve, counted from when Hermes asked (from when the sidecar found it, for one it only learned of from `pending_controls`, so never earlier than Hermes' own). Set it to the same value as Hermes. `0` shows no deadline (for a Hermes that waits very long; in Hermes itself 0 means it does not wait at all). Shorter than Hermes' timeout, Nerve stops showing a request Hermes still waits on; longer, Nerve shows it until it sees Hermes stop waiting. |

## What to set in Hermes

- **`approvals.mode: manual`** in Hermes' `config.yaml` if you expect Nerve's Attention queue to gate commands. Hermes' default, `smart` (`hermes_cli/config_defaults.py:1620`), lets an auxiliary model approve many dangerous commands with no prompt at all, so they never reach Nerve. `off` runs every command without asking (`approval/gate.py:615`).
- **`approvals.timeout`** (default 300 seconds, `hermes_cli/config_defaults.py:1621`): how long Hermes waits for an answer. When it runs out Hermes blocks the command at once and the run goes on. Nerve takes the request out of its queue at the deadline `HERMES_SIDECAR_APPROVALS_TIMEOUT_S` gives it (so keep the two equal), and the sidecar drops it when it sees that Hermes stopped waiting: normally the asking tool's failure on the run's stream, which comes at the same moment; failing that, the next check of `pending_controls`, the run's end, or the deadline plus 5 seconds.
- **`command_allowlist`**: where `always` answers end up. Remove an entry there to make Hermes ask again.

## Behaviour

| Case | What happens |
|---|---|
| A run the sidecar started asks | Every tab with the `operator.approvals` scope gets `exec.approval.requested`, and the entry is in `exec.approval.list` until Hermes stops waiting for it. The event can come again for the same id (Nerve keeps one entry per id): after a sidecar restart, and when the sidecar found the request in `pending_controls` before its own event, whose time then corrects the deadline. |
| The operator answers | One answer goes to Hermes. When Hermes takes it, the entry leaves and every tab gets `exec.approval.resolved` with the decision, once, whether Hermes' `approval.settled` reaches the sidecar before or after Hermes' answer to the POST. |
| Hermes settles it, or the run ends, while an answer is on its way | The entry is no longer listed, and every tab gets one `exec.approval.resolved` once the answer's outcome is in. When Hermes took that answer (its settle simply came first), the event carries the decision and the answer succeeds with `{ok: true}`. When Hermes did not take it, the event has no decision and the answer fails with the reason first seen. |
| Two tabs answer at once | The first answer goes to Hermes; the other waits for its outcome, and nothing is sent to Hermes twice. When Hermes takes the first answer, the same decision from the other tab succeeds (as OpenClaw answers a repeat) and another decision fails with `approval already resolved (<decision>)`. When the first answer fails (Hermes down, a 5xx), every waiting answer gets that same failure and the entry stays, so it can be answered again. |
| Nobody answers | Hermes blocks the command after `approvals.timeout` (its tool fails) and sends no `approval.settled` until the run ends. Nerve hides the request at its deadline; the sidecar drops it when it sees the tool fail (or at the next check of `pending_controls`, the run's end, or 5 seconds past the deadline, whichever comes first). |
| The run is stopped (`chat.abort`, or in Hermes) | Hermes ends the tool and settles the prompt; the entry leaves. |
| The approval is answered in Hermes itself | `approval.settled` arrives; the entry leaves. |
| A late or second answer | `INVALID_REQUEST` `approval expired or not found: <why>`, for example "Hermes stopped waiting for it: the command was blocked (no answer in time) or its run was stopped". Nerve shows it as "Could not allow once: …". |
| Hermes refuses the answer as stale (409), does not know the run (404), or says another responder won (`already_resolved`) | The entry leaves, and the answer fails with the reason. |
| Hermes is down or busy (network error, 5xx) | The answer fails with `UNAVAILABLE`; the entry stays and can be answered again. If the lost answer did reach Hermes, its `approval.settled` clears the entry. |
| A decision this prompt does not offer | `INVALID_REQUEST`, nothing is sent, the entry stays. |
| The sidecar restarts | Pending entries are kept on disk and rebuilt from the replayed run events and from `GET /v1/runs/{id}` `pending_controls`, under the same ids. An approval settled or raised while the sidecar was down is caught up. |
| Hermes swept a run's event stream | The sidecar finds its approvals in `pending_controls` (checked every `HERMES_SIDECAR_APPROVALS_RECONCILE_MS` while a tab is connected). |
| Several tools run at once | Hermes does not say which tool asked; the entry is tied to the tools running when it asked, and checked against `pending_controls` when that is not enough. A tool's failure is only taken as the end of the wait when it was the last tool that could have asked; if that was wrong, the next check of `pending_controls` brings the request back. |
| More than 64 runs going at once | Each check reads 64 runs' `pending_controls`, those read least recently first, so every run is read in turn. |
| A connection without the approvals scope | It cannot call the methods and gets neither event: the events carry commands. `operator.admin` includes every scope, so an admin connection can, without `operator.approvals`. |
| `grantExpiresInDays` | Refused: Hermes' allow-list entries do not expire. `reviewer` is accepted and not used. |

Limits: at most 256 pending approvals in all, and 32 per run. A 33rd prompt in one run is not shown. When 256 are pending and a new prompt comes, the new one is shown and the oldest pending one (by when Hermes asked, never one whose answer is on its way) stops being shown: tabs get `exec.approval.resolved` for it and a late answer is told why. When all 256 have an answer on its way, the new one is not shown yet (none of those is taken out, so a failed answer can be given again); a check of `pending_controls` shows it once there is room. A prompt not shown fails closed in Hermes when its wait ends. Commands longer than 64 KiB are cut, and the cut says so. The `exec.approval.list` answer stays under 4 MiB: when whole entries do not fit, its commands and descriptions are cut shorter (each cut says so, and the `exec.approval.requested` event carried them whole); no entry and no decision is left out.

## Left out

- **Approvals of runs the sidecar did not start** (Hermes' own apps, its CLI, cron runs, other API clients) are not visible: Hermes' API lists a run's prompts only by its run id, and only the sidecar knows its own runs.
- **Approvals through Hermes' session chat stream** (`/api/sessions/{id}/chat/stream`): the sidecar starts turns with `/v1/runs` only.
- **Where the command runs** (`cwd`, `host`): Hermes does not say, so Nerve shows neither.
- **Hermes' `resolve_all`**: one answer answers one prompt.
- **Expiring grants** (`grantExpiresInDays`): Hermes has none.
