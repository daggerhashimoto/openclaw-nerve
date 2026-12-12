# Roster, models and status

Written by the roster and models group, which owns this file (see [extending.md](extending.md)). The README links every group's file.

## What it adds

| Method | Nerve uses it for | Hermes behind it |
|---|---|---|
| `models.list` | The model picker's catalog (`/api/gateway/models`) | `GET /api/model/options?include_unconfigured=false` |
| `status` | The model Nerve falls back to for a chat without one (polled every 10 s per tab) | The same model options (cached), and the version `/health` reported |
| `agent` (off by default) | Desk thread summaries and the day brief (one-shot model runs) | `POST /api/sessions`, `PATCH /api/sessions/{id}`, `POST /v1/runs`, `GET /v1/runs/{id}/events`, `GET /v1/runs/{id}`, `GET /api/sessions/{id}/messages`, `POST /v1/runs/{id}/stop`, `DELETE /api/sessions/{id}` |
| `agents.list` | The agent roster and the agent's name | Nothing: the configured id and name |

`models.list`, `status` and `agents.list` are always advertised in `hello-ok`. `agent` is advertised only when `HERMES_SIDECAR_ALLOW_ONESHOT_RUNS` is on; see [Why `agent` is off by default](#why-agent-is-off-by-default). Every model reference is `<provider>/<model>`, split at the first `/`; that is what the [sessions lifecycle](sessions.md) sends back to Hermes as separate `provider` and `model` fields.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_MODELS_CACHE_MS` | `30000` | How long Hermes' model options are kept before they are read again (0 to 600000; 0 reads them on every call). `models.list` with `refresh: true` reads them again anyway. |
| `HERMES_SIDECAR_ALLOW_ONESHOT_RUNS` | off | Turns `agent` on (Nerve's Desk summaries and day brief). Off, `agent` is not advertised and answers `unknown method: agent`, so Nerve makes no new summaries; summaries Nerve made and cached before it was turned off can still show, from Nerve's own cache. Read [Why `agent` is off by default](#why-agent-is-off-by-default) before you turn it on. |
| `HERMES_SIDECAR_ONESHOT_TIMEOUT_MS` | `90000` | The longest one `agent` run may take, counted from when the request arrived, waiting time included (5000 to 600000). Nerve itself gives a summary 90 s. |
| `HERMES_SIDECAR_ONESHOT_CONCURRENCY` | `2` | `agent` runs at once in Hermes (1 to 8). A run keeps its slot until Hermes' turn is over, also after its answer when it was stopped (up to 2 minutes if Hermes never confirms the stop). Up to 16 more wait for a slot; past that a request gets `UNAVAILABLE`. Nerve itself runs two summaries at a time. |
| `HERMES_SIDECAR_AGENT_NAME` | `Hermes` | The agent's name in Nerve (at most 64 printable characters). |

## Behaviour

### `models.list`

- **Only models Hermes can run.** A provider is listed only when Hermes reports `authenticated: true` for it, that is, it holds credentials for it. The rows Hermes adds for providers without credentials (setup hints, `include_unconfigured`) are not asked for, and dropped if they come anyway.
- **Each row** is `{id: "<provider>/<model>", name: "<model>", provider, providerName, available: true}`. Hermes says nothing more about a model than its id, so the name is the id. Nerve shows the provider's name as the harness: `OpenCode Go - deepseek-v4.1-flash`.
- **The default** is the model and provider in Hermes' `config.yaml` (`model.default`, `model.provider`). Its row carries the tag `default`, which Nerve takes as the primary model. A default its provider's catalog does not list (typed into `config.yaml`) is listed too, first.
- **Ids that cannot make a reference** (spaces, control characters, a trailing `/`, a reference longer than 256 characters) are left out, and a repeated id is listed once. At most 4000 rows; the default of a provider that can run always has one of them.
- **Params.** `provider` filters to one provider. `agentId` other than this sidecar's, or a `sessionKey` of another agent, is `INVALID_REQUEST` (as OpenClaw answers an agent it does not know), and Nerve then falls back to its own config. `view`, `includeDetails` and the other flags change nothing: the catalog only ever holds runnable models.
- **Hermes unreachable.** The last catalog is served for up to 10 minutes. With none, the call fails (`UNAVAILABLE`), and Nerve's route falls back to its config.

### `status`

```json
{ "ts": 1796860749616, "agentId": "hermes", "model": "opencode-go/deepseek-v4.1-flash",
  "defaultModel": "opencode-go/deepseek-v4.1-flash", "hermes": { "reachable": true, "version": "1.0.0" } }
```

- `model` and `defaultModel` are the configured default as a reference, whether or not its provider can run now. They are left out when Hermes has no default, or has not been read in the last 10 minutes.
- `hermes.reachable` is whether the last read of Hermes succeeded: after a read that failed (a `models.list` refresh, say) it stays false, also while the catalog is served from the cache, until a read succeeds.
- There is no thinking level. Hermes keeps its reasoning effort in `config.yaml`, which no API route serves, so Nerve shows none rather than an invented one. Nerve then asks `sessions.list` for one on each poll, as it does with any gateway that does not report one.
- A run's own status cannot tell which model served it: Hermes reports the virtual model `hermes-agent` and an empty `runtime` for every run.

### Why `agent` is off by default

- **What Nerve asks for.** Nerve's Desk calls `agent` with `modelRun: true` and `promptMode: 'none'`: on an OpenClaw gateway that is a bare model call, with no tools, over the text of a thread it wants summarised.
- **What Hermes runs.** Hermes has no bare model call. Every run through its API is a full agent turn with the toolsets Hermes enables for the API platform (by default: the terminal, file read and write, code execution, web search and fetch, a browser, memory, skills, cron jobs, delegation to subagents, session search and more), plus any MCP servers configured in Hermes. The API cannot narrow them per run.
- **What could go wrong.** The thread being summarised can hold text from web pages, files and tool output. Text injected there can make the model call tools, which run as the Hermes host user.
- **What the sidecar does when it is on.**
  - A short preface ahead of Nerve's prompt tells the model to answer from the text only and use no tools. It is kept out of the reply.
  - The run is stopped at the first sign of a tool: a tool or subagent event, an approval or clarify prompt, on the event stream (opened again from its last event if it breaks) or in the run's status. The sidecar never answers an approval or a question.
  - Once the run is over or stopped, its transcript is read. Any tool call or tool result in it fails the summary with an error that says a tool was used and names it ("A tool was used in this one-shot run (web_search, session_search) ..."). That covers tools whose events the sidecar never saw and tools that finished before the stop. A reply whose transcript cannot be read is withheld.
  - A prompt whose run used a tool is remembered, by a digest of its text and model (never the text), and refused at once for a day if Nerve sends it again (Nerve tries a failed summary again every few minutes); a thread that changes is a new prompt. At most 256 are remembered, the oldest forgotten first, and they survive a restart.
  - At startup it reads which toolsets Hermes enables for API runs and logs one warning naming those that can reach the network, read files or other conversations, write something lasting, or run commands; or that it could not read them.
- **What runs before the stop.** The first batch of tool calls, not just the first call. A model turn can call several tools at once: Hermes starts the ones it deems read-only (web search and fetch, file reads, session search, ...) together, up to eight, and runs any other tool alone. That batch, or that one tool, is already running when the stop reaches Hermes. It is enough to send the text being summarised out through a web tool, to read files and other conversations, or to write something that outlives the stop: a memory, a skill, a file, a scheduled job. The sidecar then fails the summary; it cannot undo what ran.
- **Manual approvals do not cover this.** `approvals: manual` makes Hermes ask only for terminal commands its dangerous-command detector flags and for code execution. A web request, a file read or write, a memory or skill write, a cron job or a session search never asks.
- **The one setting that narrows it** is the API platform's toolset in Hermes, `platform_toolsets.api_server`, with no MCP servers you do not want these runs to reach. It narrows every API run, chat from Nerve included. A sandboxed terminal backend contains commands, and only those.

### `agent` (one-shot model runs, when on)

Each request runs once, on a throwaway Hermes session of its own, and never through the chat run manager: no `chat` or `agent` frame of it reaches Nerve, and it never touches a conversation. Nerve sends the text to summarise in the prompt.

1. The sidecar picks a session id (`nerve-oneshot-<uuid>`) and writes it to its state before Hermes hears of it.
2. It creates the session under that id (`POST /api/sessions`) and hides it (`PATCH {hidden: true}`). Hermes' session list leaves hidden sessions out, so neither Hermes' own apps nor `sessions.list` here show it, and a run does not unhide it. Hermes cannot create a session hidden, so a session list read in the moment between the two calls sees it; the sidecar leaves every session whose id starts with `nerve-oneshot-` out of its session list, whether `agent` is on or off, so such a read never shows it. Any session key one gets otherwise (a `direct:` key naming its id, or a state file from an older version) is dropped again after the hide, after the delete, every minute, and at startup.
3. It starts the run (`POST /v1/runs` with `session_id`, the preface ahead of Nerve's prompt, and `provider`/`model` when the request names a model) and reads its event stream to the end. `run.completed` carries the whole reply; `run.failed` its error. A stream that breaks is opened again from its last event, up to 3 times; then the run's status is polled. A sign of tool use on any of them stops the run.
4. It reads the session's transcript (after the run is over, or stopped and settled), and fails the answer if the transcript shows any tool, naming the tools.
5. It deletes the session, whatever happened, and only then answers (it waits for the delete 5 s at most).

The answer is the shape Nerve reads: `{runId, status: "ok", summary: "completed", result: {payloads: [{text}], meta: {durationMs}}}`, or `status: "error"` / `"timeout"` with the reason in `summary` and `result.meta.error.message`. `runId` is the request's `idempotencyKey`. The sidecar answers once, with the final result: Nerve's server client skips an interim `accepted` answer and resolves on the final one, so one answer is what it reads.

| Case | Behaviour |
|---|---|
| The run fails in Hermes (an unknown provider, say) | `status: "error"` with Hermes' message. The session is deleted. |
| The run calls a tool, starts a subagent, or raises an approval or a question | It is stopped, given up to 5 s to wind down (within the request's deadline; the stop goes on after it), its transcript read, and its session deleted; `status: "error"`, "A tool was used in this one-shot run (terminal), which it must not do: the run was stopped and its reply withheld. ..." with every tool the transcript shows. The prompt is never answered. The sidecar logs a warning and remembers the prompt. |
| The same prompt (text and model) again after its run used a tool | Refused at once, without a run: `status: "error"`, "Refused without a run: an earlier one-shot run of this prompt used a tool (terminal) ...", for a day or until the prompt changes. Nerve records the error each time it tries that thread again. |
| The run completes or fails, and its transcript shows a tool the stream did not | The same error, naming the tools. |
| The transcript cannot be read, or not whole (a row or its pagination Hermes sent in a form the sidecar cannot read) | A reply is withheld (`status: "error"`); a failure keeps its own error. |
| The run is still going at the deadline | It is stopped, given up to 5 s to wind down, and its session deleted; the answer is `status: "timeout"`. Its slot stays taken until Hermes confirms the turn is over or the session is gone. |
| Hermes answers a delete without confirming it (`deleted` not true) | The record is kept and the sweep tries again. |
| Hermes refuses the delete because the turn is still writing (409 `session_active_turn`) | Tried again 8 times, 250 ms apart. What is still left is tried again every minute, and at the next start, from the state, for up to a day; then it is given up with a warning and stays hidden in Hermes. |
| The sidecar stops mid-run | The run is stopped and the session deleted within 3 s; what is not done by then is done at the next start. |
| The sidecar crashed mid-run | At the next start every session in the state is stopped (if its run id is known) and deleted, also when the setting is off by then. |
| The state cannot be written before the run | `UNAVAILABLE`; nothing is made in Hermes. A write that stalls ends the request at its deadline (`timeout`) with no further wait, since nothing reached Hermes, and nothing is made in Hermes after it. |
| More than `HERMES_SIDECAR_ONESHOT_CONCURRENCY` requests at once | The rest wait (up to 16), within their own deadline; past that `UNAVAILABLE`. A request whose deadline has passed when its slot comes starts nothing. A request for a prompt whose run used a tool while it waited is refused when its slot comes. |
| More than 256 throwaway sessions are waiting to be deleted (Hermes keeps refusing), counting the runs under way | New runs get `UNAVAILABLE` until they are gone, rather than a record being dropped. |
| Two requests with the same `idempotencyKey` while the first is going | They share one run and one answer. |
| `agentId` | This sidecar's id, or `main`: Nerve runs its day brief as `agent:main:main` whatever the gateway's agents are called. Any other id is `INVALID_REQUEST`. |
| `sessionKey` | Only `agent:<agentId>:explicit:<name>` (a one-shot key, as Nerve sends). A key of a conversation is `INVALID_REQUEST`: running "in" it would silently run somewhere else here. |
| `provider` and `model` | Sent to Hermes as separate fields. `model` alone must be `<provider>/<model>`; `provider` alone is refused. |
| `deliver: true`, `attachments`, `extraSystemPrompt` | `INVALID_REQUEST`, rather than ignored. |
| `timeout` | Taken in seconds, as OpenClaw takes it, and never past the setting. |
| `thinking`, `promptMode`, `modelRun`, `sessionId`, and the other OpenClaw fields | Ignored. The session id is always the sidecar's own. |

### `agents.list`

`{defaultId, mainKey: "main", scope: "per-sender", agents: [{id, name, identity: {name, emoji: "☤"}}]}`, with the configured `HERMES_SIDECAR_AGENT_ID` and `HERMES_SIDECAR_AGENT_NAME`. Hermes keeps a profile's display name in its `profile.yaml`, but no API route serves it, so the name is a sidecar setting.

## What to set in Hermes

- **A default model** (`model.default` and `model.provider` in `config.yaml`, or `hermes model`): `status` and the primary model in Nerve's picker come from it.
- **Provider credentials**: only providers Hermes holds credentials for are listed.
- **For `agent`, if you turn it on:** a narrower `platform_toolsets.api_server` (and only the MCP servers you want these runs to reach); a sandboxed terminal backend contains commands. Manual approvals do not cover web, file, memory, skill, cron or session-search tools (see [Why `agent` is off by default](#why-agent-is-off-by-default)).
- **Title calls.** With `agent` on, Hermes may make its usual title-generation call (`auxiliary.title_generation`) for each throwaway session; the session is deleted right after.

## Left out

- **Thinking levels and effort**, context windows, aliases, Hermes' `reasoning` flag per model (Hermes sets it to true when it does not know), and `model_routes` aliases from `/v1/models` (they are not `<provider>/<model>` references).
- **Cooldowns.** A provider whose credentials are rate limited is still listed as available; Hermes' `limit` field is not read.
- **The interim `accepted` answer** to `agent`. The method's handler does not get the request id it would need to send two answers; Nerve does not need it.
- **A bare model call.** `agent` with `modelRun: true` runs a Hermes agent turn, not a model call without tools; Hermes has none. Hence the setting, off by default.
- **`agents.list` workspace and model.** Hermes has no file API, and Nerve reads no model from `agents.list`. `agents.create` and `agents.delete` are out of v1: Hermes profiles are made and removed with its CLI.
