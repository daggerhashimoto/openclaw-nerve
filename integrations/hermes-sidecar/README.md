# nerve-hermes-sidecar

An opt-in sidecar that lets Nerve run on top of [Hermes Agent](https://github.com/NousResearch/hermes-agent) instead of an OpenClaw gateway. It speaks OpenClaw gateway protocol v4 to Nerve and drives a Hermes API server over HTTP.

Nothing in Nerve's own install, build, start or UI changes. The sidecar runs only when you start it, and one sidecar fronts one Hermes profile for one Nerve.

```
browser ── Nerve (/ws proxy) ──ws── nerve-hermes-sidecar ──http── Hermes API server
                 GATEWAY_TOKEN            HERMES_API_KEY (stays here)
```

With it, Nerve's chat, sessions, model picker, Crons tab, Attention queue (command approvals), question forms, usage panel, Kanban runs and subagents work against Hermes, and turns made in Hermes' own CLI or apps show up in an open Nerve tab without a reload. [What it does](#what-it-does) lists each feature and [Known limits](#known-limits) what is left out.

> **Trust boundary.** The Hermes API key is all-powerful: anyone holding it can run shell commands as the user Hermes runs as, and create, read and delete sessions and cron jobs. Hermes has no scopes and no device pairing. The sidecar keeps the key inside its own process. It is never sent to a client, never logged, and never written to the state directory. Nerve and its browser hold only the sidecar token, which works only against the sidecar's protocol surface.
>
> - Keep the sidecar on loopback (the default). It refuses another bind address unless you set `HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1`.
> - Keep Hermes on loopback too. Plain `http://` to a remote Hermes is refused unless you set `HERMES_SIDECAR_ALLOW_INSECURE_HERMES=1`.
> - Anyone who can use your Nerve can drive Hermes through it. Put Nerve behind its own authentication (`NERVE_AUTH`) if anyone else can reach it.
> - Set Hermes' `approvals.mode` to `manual` (step 1). Then Hermes asks before running a command it flags as dangerous, and the request shows in Nerve's Attention queue. Ordinary commands (`ls`, `uname`, `sleep`) still run without asking, and most other tools (web, memory, skills, cron) never ask, so run Hermes with a sandboxed terminal backend if you can.
> - To make a leaked token alone not enough to open the WebSocket, turn on the device allow-list (`HERMES_SIDECAR_ALLOWED_DEVICES`, see [Optional features](#optional-features)).

## Run it from a Nerve checkout

You need Hermes Agent v1.0.0 (the version the sidecar is tested against; at startup it warns about another version and checks the routes it uses) and a Nerve checkout. Hermes' home is `~/.hermes` by default (`HERMES_HOME`, or a profile's own directory, when you use profiles).

### 1. Turn on Hermes' API server, with manual approvals

Add these lines to Hermes' `.env` (`~/.hermes/.env`):

```bash
API_SERVER_ENABLED=true
API_SERVER_KEY=<a long random key, for example from: openssl rand -hex 32>
# Optional; these are the defaults
API_SERVER_HOST=127.0.0.1
API_SERVER_PORT=8642
```

Hermes refuses to start its API server without `API_SERVER_KEY`, also on loopback. Two profiles on one host need different `API_SERVER_PORT`s.

Set approvals to manual in Hermes' `config.yaml` (`~/.hermes/config.yaml`):

```yaml
approvals:
  mode: manual
  timeout: 300        # seconds Hermes waits for an answer (Hermes' default)
```

or run `hermes config set approvals.mode manual`. **Do this before you rely on Nerve's Attention queue.** Hermes' default is `smart`: an auxiliary model decides on dangerous commands itself, and approves many with no prompt at all, so they never reach Nerve. With `off`, Hermes runs every command without asking. If you change `approvals.timeout`, set `HERMES_SIDECAR_APPROVALS_TIMEOUT_S` to the same number, so the deadline Nerve shows is Hermes' own.

Then start (or restart) Hermes' gateway, which runs the API server and the cron scheduler:

```bash
hermes gateway run        # in the foreground; `hermes gateway install` sets it up as a background service
```

Check it: `curl -s http://127.0.0.1:8642/health` answers without a key.

### 2. Start the sidecar

From the root of the Nerve checkout:

```bash
export HERMES_API_KEY='<the Hermes API_SERVER_KEY>'
export HERMES_SIDECAR_TOKEN="$(openssl rand -hex 32)"
npm run hermes-sidecar
# [hermes-sidecar] info listening on ws://127.0.0.1:18791
```

Set `HERMES_URL` if Hermes is not on `http://127.0.0.1:8642`. The startup log says which optional features are off and how to turn them on. Stop the sidecar with Ctrl-C or `SIGTERM`. A run that is still going stays in its state and resumes on the next start.

### 3. Point Nerve at the sidecar

In Nerve's `.env`, then restart Nerve:

```bash
GATEWAY_URL=http://127.0.0.1:18791
GATEWAY_TOKEN=<the same value as HERMES_SIDECAR_TOKEN>
```

Nerve treats the sidecar as its gateway: nothing else in Nerve is configured for Hermes. Nerve names the agent from the sidecar (`Hermes` by default, `HERMES_SIDECAR_AGENT_NAME`), so its own `AGENT_NAME` does not matter here.

**Nerve's setup wizard** (`npm run setup`) checks that the gateway answers and takes the token (it prints "Gateway reachable and token validated"). It is written for OpenClaw, so some of what it prints does not apply to the sidecar. Skip these:

- adding origins to `gateway.controlUi.allowedOrigins` in `~/.openclaw/openclaw.json`, and `openclaw gateway restart`. Nerve on the same host works from any origin with no setting; for Nerve on another host see [Nerve on another host](#nerve-on-another-host);
- `openclaw devices list` and `openclaw devices approve`. The sidecar has no pairing; use the device allow-list instead;
- "Remote gateway detected: run `npm run skills:install` on the gateway host", and the bundled skills it installs into `~/.openclaw/skills`. Hermes does not read OpenClaw skills; it keeps its own;
- "the gateway at 127.0.0.1 is forwarded from elsewhere (an SSH tunnel or a container)": the sidecar is simply not OpenClaw;
- finding the token in `~/.openclaw/openclaw.json` or with `openclaw gateway status`. The token is your `HERMES_SIDECAR_TOKEN`.

The wizard keeps `GATEWAY_TOKEN` in Nerve's `.env` (and a `.env.backup`), both mode 0600.

## Optional features

Each is off, or set to its safe choice, until you change it. The sidecar's startup log names what is off.

### Questions (Hermes' clarify tool)

When a run asks the operator something with Hermes' `clarify` tool, Nerve shows the question in its form above the composer and the answer goes back to the run. Hermes leaves `clarify` out of API runs by default, so turn it on in Hermes' `config.yaml`:

```yaml
platform_toolsets:
  api_server: [hermes-api-server, clarify]
```

Hermes picks the change up at its next run; restart the sidecar, which decides at startup whether questions are on (`HERMES_SIDECAR_QUESTIONS=auto` reads Hermes' toolsets; `on` or `off` decide without asking). If you changed Hermes' `agent.clarify_timeout` (90 s by default), set `HERMES_SIDECAR_QUESTIONS_TIMEOUT_S` to the same value. Details: [questions](docs/questions.md).

### Skills

Nerve's Skills tab lists Hermes' skills. Without `HERMES_SIDECAR_HERMES_HOME`, it shows the skills Hermes offers to API runs, all active, with source `hermes`. Where each came from, which ones are off, and the skills Hermes does not offer need a sidecar on Hermes' machine with `HERMES_SIDECAR_HERMES_HOME` set. The tab is read-only: turn skills on or off with `hermes skills` or `skills.disabled` in Hermes' `config.yaml`. Nothing needs changing in Hermes' config. Skip Nerve's `npm run skills:install` step; it installs OpenClaw skills, which Hermes does not read. Nerve reads the list through its skills route, which asks the gateway when its host has no OpenClaw CLI of its own. Details: [skills](docs/skills.md).

### Desk summaries and the day brief (one-shot runs)

Nerve's Desk asks the gateway for short summaries of threads and for a day brief with a bare model call. Hermes has no bare model call: every run through its API is a full agent turn with every tool Hermes enables for API runs (terminal, files, web, browser, memory, skills, cron, delegation and any MCP servers). So these are off by default, and Nerve shows no new summaries. Turn them on with:

```bash
export HERMES_SIDECAR_ALLOW_ONESHOT_RUNS=1
```

With it on, the sidecar tells the model to use no tools, stops a run at the first sign of a tool, and fails a summary whose run used one. That cannot undo what the first batch of tool calls did before the stop, and text in a summarised thread (from a web page or a file, say) could ask for tools. Before you turn it on, narrow `platform_toolsets.api_server` in Hermes to what your chats need and use a sandboxed terminal backend; `approvals.mode: manual` does not cover most other tools (web, memory, skills, cron, session search). At startup the sidecar warns about each toolset these runs can reach. `HERMES_SIDECAR_ONESHOT_TIMEOUT_MS` and `HERMES_SIDECAR_ONESHOT_CONCURRENCY` tune them. Details, and why it is off: [roster, models and status](docs/models-and-status.md#why-agent-is-off-by-default).

### SOUL.md and memory in Nerve (sidecar on Hermes' machine)

Nerve's config panel, Memory panel and file browser can show and edit Hermes' persona (`SOUL.md`) and its memory (`memories/MEMORY.md`, `memories/USER.md`). Hermes' API has no route for these files, so the sidecar reads and writes them on disk: this works only when the sidecar runs on the same machine as Hermes, as an OS user that can read and write Hermes' home.

1. Set `HERMES_SIDECAR_HERMES_HOME` to Hermes' home (its `HERMES_HOME`, `~/.hermes` by default, or a profile's own directory), as an absolute path.
2. Make sure `python3` with its `fcntl` module runs for the sidecar's user, or set `HERMES_SIDECAR_WORKSPACE_PYTHON`. The sidecar takes Hermes' own memory lock through it; without it, memory writes are refused (the startup log warns).
3. If you changed `memory.memory_char_limit` or `memory.user_char_limit` in Hermes' `config.yaml`, set `HERMES_SIDECAR_WORKSPACE_MEMORY_CHAR_LIMIT` and `HERMES_SIDECAR_WORKSPACE_USER_CHAR_LIMIT` to the same numbers.
4. Start Nerve with `NERVE_WORKSPACE_REMOTE=true`, so it reads and writes the agent's files through the sidecar rather than a local OpenClaw workspace.

Unset or unreadable, the three `agents.files.*` methods are not advertised and the startup log says why. Hermes reads `SOUL.md` and the memory snapshot when a session starts, so an edit reaches the model in the next new chat. Details: [workspace files and memory](docs/workspace.md).

### Device allow-list

Nerve's server signs every connect with its ed25519 device identity, and the sidecar verifies the signature the way an OpenClaw gateway does. To let only your Nerve connect, list its device id:

```bash
export HERMES_SIDECAR_ALLOWED_DEVICES=<64 hex characters>
```

The id is `deviceId` in `device-identity.json` in Nerve's data directory (`~/.nerve` unless `NERVE_DATA_DIR` says otherwise), and the sidecar logs it (`client device verified`). Several ids are comma-separated. With the list set, the token alone no longer opens the WebSocket; keep Nerve's and the sidecar's clocks within 2 minutes of each other. `POST /tools/invoke` still takes the token alone, because Nerve's server calls it with nothing else. Details: [security](docs/security.md).

### Nerve on another host

The sidecar takes connections from loopback only. For a Nerve on another machine, bind the sidecar to an address that machine reaches and allow it:

```bash
export HERMES_SIDECAR_HOST=<an address on a private network>
export HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1
export HERMES_SIDECAR_ALLOWED_PEERS=<Nerve's address, or a CIDR block>
```

The sidecar has no TLS: put it on a private network (a VPN, a tailnet) or behind a TLS reverse proxy, and list the proxy in `HERMES_SIDECAR_ALLOWED_PEERS`. A browser page that talks to the sidecar directly, not through Nerve's `/ws` proxy, also needs its origin in `HERMES_SIDECAR_ALLOWED_ORIGINS`. Turn on the device allow-list too.

### Allow always

Nerve's "Allow always" sends Hermes `session` by default: Hermes stops asking about commands of that kind in that Hermes session until Hermes restarts. `HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS=always` makes it Hermes' permanent allow-list instead (`command_allowlist` in its `config.yaml`, for every session and client until you remove the entry), and `off` stops offering it. Details: [approvals](docs/approvals.md).

## What it does

`hello-ok` advertises exactly what is implemented. Everything else answers `INVALID_REQUEST` with `unknown method: <name>`, and Nerve's fallbacks already handle that text. `src/manifest.ts` lists every gateway method, tool and event Nerve uses, marked implemented or unsupported, with the reason when it is left out.

| Feature in Nerve | Methods and events | Hermes behind it | More |
|---|---|---|---|
| Chat: send, stream, stop, history | `chat.send`, `chat.history`, `chat.abort`, `chat.message.get`; events `chat`, `agent` | `POST /v1/runs` with `Idempotency-Key`, `GET /v1/runs/{id}/events`, `POST /v1/runs/{id}/stop`, `GET /api/sessions/{id}/messages` | [Sessions](#sessions), [Turns](#turns), [History](#history) |
| The agent | `agents.list` | (the one agent this sidecar fronts, named by `HERMES_SIDECAR_AGENT_NAME`) | |
| Sessions: list, new chat, rename, pin, archive, delete, reset, subagents and Kanban runs | `sessions.list`, `sessions.create`, `sessions.patch`, `sessions.delete`, `sessions.reset`, `sessions.get`, `sessions.send`; event `sessions.changed` | `/api/sessions` | [sessions lifecycle](docs/sessions.md) |
| Model picker and effort, per session | `models.list`, `status`, `sessions.patch` (`model`, `thinkingLevel`) | `GET /api/model/options`; the model goes in each run body | [sessions lifecycle](docs/sessions.md), [roster, models and status](docs/models-and-status.md) |
| Desk summaries and day brief (opt-in) | `agent` | one-shot `POST /v1/runs` in a throwaway session | [Optional features](#desk-summaries-and-the-day-brief-one-shot-runs) |
| Crons tab | `cron.list`, `cron.runs`, `cron.add`, `cron.update`, `cron.remove`, `cron.run` | Hermes' own scheduler, `/api/jobs` | [crons](docs/crons.md) |
| Skills tab (read-only) | `skills.status` | `GET /v1/skills`; with `HERMES_SIDECAR_HERMES_HOME`, also Hermes' `skills/` directory and the `skills:` block of its `config.yaml` | [skills](docs/skills.md) |
| Attention queue: command approvals | `exec.approval.list`, `exec.approval.resolve`; events `exec.approval.requested`, `exec.approval.resolved` | `approval.request` on the run's stream, `POST /v1/runs/{id}/approval` | [approvals](docs/approvals.md) |
| Question forms (opt-in in Hermes) | `question.list`, `question.resolve`; events `question.requested`, `question.resolved` | `clarify.request` on the run's stream, `POST /v1/runs/{id}/clarify` | [questions](docs/questions.md) |
| Usage panel and the Desk's activity | `sessions.usage`, `sessions.usage.logs`, `usage.status` | token and cost columns of `GET /api/sessions`, message pages | [usage](docs/usage.md) |
| Turns from Hermes' CLI, apps and crons in an open tab | `sessions.messages.subscribe`, `sessions.messages.unsubscribe`; event `session.message` | polling the session's newest rows and the session list | [session events](docs/session-events.md) |
| Config panel, Memory panel and file browser: `SOUL.md`, `MEMORY.md`, `USER.md` (sidecar on Hermes' machine) | `agents.files.list`, `agents.files.get`, `agents.files.set` | Hermes' files under its home, memory changed under Hermes' own lock | [workspace files and memory](docs/workspace.md) |
| Nerve's server: Kanban results, session info | `POST /tools/invoke` with `sessions_history`, `subagents`, `sessions_list`, `session_status` | the same methods, inside the sidecar | [tools](docs/tools.md) |
| Health and compatibility | `GET /health` (with `checks`) | Hermes' `/health`, and route probes when the version is in doubt | [conformance](docs/conformance.md) |
| Access control | token, device signatures and allow-list, peers, origins, rate limits, lockout | | [security](docs/security.md) |

It also sends `tick` and `shutdown`. `GET /health` answers 200 while Hermes answers, otherwise 503; also 503, with `status` `starting` or `stopping`, while the sidecar starts or stops, when it refuses WebSocket upgrades too. A frame before `connect` is at most 64 KiB (the socket closes with 1009); an event larger than a quarter of a client's buffer (at most 4 MiB) is not sent to it, and the gap it leaves in `seq` makes Nerve read history again; a run's `chat`, `agent` and `sessions.changed` frames go only to connections with the scope to read a chat.

## Configuration

Every setting is an environment variable of the sidecar's process. Startup errors list every problem at once, name the variable, and never print a value.

### Settings you may change

| Variable | Default | What it is |
|---|---|---|
| `HERMES_URL` | `http://127.0.0.1:8642` | Base URL of the Hermes API server. A `/p/<profile>` prefix is kept. |
| `HERMES_API_KEY` | (required) | Hermes' `API_SERVER_KEY`. |
| `HERMES_SIDECAR_TOKEN` | (required) | What Nerve sends as `GATEWAY_TOKEN`. At least 16 characters, and different from the Hermes key. |
| `HERMES_SIDECAR_HOST` | `127.0.0.1` | Bind address. A non-loopback address needs `HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1`. |
| `HERMES_SIDECAR_PORT` | `18791` | Port for the WebSocket, `/health` and `/tools/invoke`. |
| `HERMES_SIDECAR_STATE_DIR` | `~/.nerve/hermes-sidecar` | Where `state.json` lives. The directory is set to `0700` and the file to `0600` at every start, also when they existed with wider modes; when that fails, the sidecar does not start. |
| `HERMES_SIDECAR_AGENT_ID` | `hermes` | The agent id Nerve sees. Sessions are `agent:<id>:…`. |
| `HERMES_SIDECAR_AGENT_NAME` | `Hermes` | The agent's name in Nerve (at most 64 printable characters). |
| `HERMES_SIDECAR_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Logs go to stderr, with credentials scrubbed. |
| `HERMES_SIDECAR_ALLOW_NON_LOOPBACK` | off | Allow a non-loopback bind. |
| `HERMES_SIDECAR_ALLOW_INSECURE_HERMES` | off | Allow `http://` to a non-loopback Hermes. |
| `HERMES_SIDECAR_ALLOWED_DEVICES` | empty (off) | Comma-separated device ids (64 hex characters). When set, only these devices connect, each with a verified signature. |
| `HERMES_SIDECAR_ALLOWED_PEERS` | empty | Comma-separated addresses or CIDR blocks (`10.0.0.5`, `100.64.0.0/10`, `fd00::/8`) that may connect besides loopback, and the reverse proxies whose forwarded requests are let in. |
| `HERMES_SIDECAR_ALLOWED_ORIGINS` | empty | Comma-separated origins (`https://nerve.example`) whose browser pages may connect directly; once set, every request that sends an Origin must send a listed or loopback one. |
| `HERMES_SIDECAR_WORKSPACE_PYTHON` | `python3` | The Python (with `fcntl`) that holds Hermes' memory lock: a program name on `PATH` or an absolute path. |
| `HERMES_SIDECAR_WORKSPACE_MEMORY_CHAR_LIMIT` | `2200` | Hermes' `memory.memory_char_limit` (1 to 1000000). Keep it equal to Hermes'. |
| `HERMES_SIDECAR_WORKSPACE_USER_CHAR_LIMIT` | `1375` | Hermes' `memory.user_char_limit` (1 to 1000000). Keep it equal to Hermes'. |
| `HERMES_SIDECAR_APPROVALS_TIMEOUT_S` | `300` | Hermes' `approvals.timeout`, in seconds (0 to 31536000): the deadline Nerve shows for each approval. Keep it equal to Hermes'. `0` shows no deadline. |
| `HERMES_SIDECAR_APPROVALS_ALLOW_ALWAYS` | `session` | What Nerve's "Allow always" sends: `session`, `always` (Hermes' permanent allow-list) or `off` (not offered). |
| `HERMES_SIDECAR_QUESTIONS` | `auto` | Question forms: `auto` (on when Hermes offers `clarify` to API runs, or when the sidecar cannot tell), `on` or `off`. |
| `HERMES_SIDECAR_QUESTIONS_TIMEOUT_S` | `90` | Hermes' `agent.clarify_timeout`, in seconds (0 to 86400), for the countdown Nerve shows. `0`: Hermes waits without limit. |
| `HERMES_SIDECAR_SKILLS_STATUS` | `true` | `false` leaves skill status out altogether. See [Skills](#skills). |
| `HERMES_SIDECAR_ALLOW_ONESHOT_RUNS` | off | Desk summaries and the day brief. Read [Optional features](#desk-summaries-and-the-day-brief-one-shot-runs) first. |
| `HERMES_SIDECAR_EVENTS` | on | `0` turns off live updates of turns made outside the sidecar; Nerve then shows them at its next history read. |
| `HERMES_SIDECAR_HERMES_HOME` | unset | Hermes' home directory, as an absolute path (`~/.hermes` written out, or the profile's own directory when you use Hermes profiles). Needs the sidecar on the same machine as Hermes, running as a user that can read that directory. With it, the Skills tab shows every skill, including the ones Hermes does not offer and why, where each came from, and which ones `config.yaml` turns off. The workspace files (memory, SOUL.md) also need it. Unset or unusable: skills come from Hermes' API alone (the startup log says why). |

### Tuning and debugging

The defaults suit a Nerve with a few tabs; change these only for a reason.

| Variable | Default | What it is |
|---|---|---|
| `HERMES_SIDECAR_FRAME_LOG` | (off) | Path of a JSONL log of every protocol frame, for debugging. Credentials are blanked, but conversation text is not: keep the file private. It is set to `0600` at every start (the sidecar does not start when that fails), and stops at 64 MB. |
| `HERMES_SIDECAR_HERMES_TIMEOUT_MS` | `15000` | Deadline for one Hermes HTTP request (100 to 600000). Event streams use an idle timeout instead. |
| `HERMES_SIDECAR_MODELS_CACHE_MS` | `30000` | How long Hermes' model options are kept (0 to 600000; 0 reads them on every call). |
| `HERMES_SIDECAR_ONESHOT_TIMEOUT_MS` | `90000` | The longest one Desk summary run may take, waiting included (5000 to 600000). |
| `HERMES_SIDECAR_ONESHOT_CONCURRENCY` | `2` | Desk summary runs at once in Hermes (1 to 8). |
| `HERMES_SIDECAR_CRON_RUN_SESSIONS` | `600` | The most cron-run sessions one `cron.runs` reads from Hermes (50 to 5000). |
| `HERMES_SIDECAR_CRON_QUEUE_WAIT_MS` | `4000` | How long a change to a job waits for the change before it on the same job before it is refused (100 to 60000). Keep it below Nerve's 10 s gateway timeout. |
| `HERMES_SIDECAR_APPROVALS_RECONCILE_MS` | `15000` | How often pending approvals are checked against Hermes while a tab is connected (1000 to 600000). |
| `HERMES_SIDECAR_USAGE_CACHE_MS` | `30000` | How long one read of Hermes' session list answers usage requests (0 to 600000). |
| `HERMES_SIDECAR_USAGE_MAX_SESSIONS` | `5000` | The most sessions one usage read takes in (200 to 50000); past it the panel says the total may be short. |
| `HERMES_SIDECAR_WORKSPACE_LOCK_TIMEOUT_MS` | `10000` | How long a memory write from Nerve waits for Hermes' memory lock before it answers "try again" (100 to 120000). |
| `HERMES_SIDECAR_EVENTS_POLL_MS` | `2000` | How often a session open in a tab is read for turns made elsewhere (250 to 60000). Quiet sessions are read up to 8 times less often. |
| `HERMES_SIDECAR_EVENTS_LIST_POLL_MS` | `15000` | How often the session list is read while a tab is subscribed (1000 to 600000). Up to 4 times less often while nothing changes. |
| `HERMES_SIDECAR_TOOLS_MAX_IN_FLIGHT` | `8` | Calls to `/tools/invoke` answered at once (1 to 64); more get 503 with `Retry-After: 1`. |
| `HERMES_SIDECAR_PROBES_INTERVAL_MS` | `60000` | How often Hermes' `/health` is read again while a client is connected (0 to 3600000; 0 turns the re-check off). |
| `HERMES_SIDECAR_PROBES_ROUTES` | `auto` | When the routes are probed: `auto` (when the Hermes version is outside the tested range or unknown), `always` (for a Hermes built from a source checkout) or `off`. |
| `HERMES_SIDECAR_PROBES_TIMEOUT_MS` | `5000` | Deadline of one probe request (100 to 60000). |
| `HERMES_SIDECAR_MAX_CONNECTIONS` | `64` | Open connections (1 to 1024). |
| `HERMES_SIDECAR_MAX_FRAME_BYTES` | `8388608` | Largest inbound frame (64 KiB to 64 MiB), advertised in `hello-ok`. |
| `HERMES_SIDECAR_MAX_IN_FLIGHT` | `64` | Requests one connection may have open (1 to 1024). |
| `HERMES_SIDECAR_REQUEST_BURST` | `200` | Requests one connection may send at once (1 to 100000). |
| `HERMES_SIDECAR_REQUEST_RATE` | `50` | Requests per second one connection may keep up after the burst (1 to 10000). |
| `HERMES_SIDECAR_AUTH_MAX_FAILURES` | `10` | Authentication failures of one client within 60 s that lock it out (1 to 10000). |
| `HERMES_SIDECAR_AUTH_LOCKOUT_MS` | `300000` | The first lockout (1000 to 86400000); a repeated one doubles, up to 8 times as long. |

## How it works

### Sessions

- `agent:hermes:main` is the default conversation. The sidecar creates its Hermes session on the first send.
- Every other Hermes session appears in the list as `agent:hermes:direct:<id>`, including ones created in Hermes' own apps or CLI before the sidecar existed. An id with characters outside `A-Za-z0-9._-` gets a hashed slug (`h~…`) instead. Keys stay stable across calls and restarts. If the state is lost, a plain direct key is found again by asking Hermes for that id, and a hashed one among the sessions Hermes lists.
- **One key per Hermes session.** A direct key naming a session that another key already maps (for example `agent:hermes:direct:<the main conversation's session id>`) is refused with `INVALID_REQUEST`, so two run queues never drive one Hermes session.
- **Only `main` gets a session made on send.** A send to any other key that has no Hermes session is `NOT_FOUND`. `sessions.create` (a new chat, a subagent, a Kanban run) makes the Hermes session and maps its key before anything is sent to it.
- The list shows up to 200 sessions, newest activity first, plus the pinned ones. When Hermes holds more, up to 50 more are read to fill in for sessions left out; if that second read fails, the first page is shown and the list is marked as cut short. Hidden, archived and delegate-child sessions are left out. A session made with `sessions.create` under a parent carries `parentSessionKey` and `spawnedBy`, so Nerve's subagent lists find it.
- Sessions that Hermes' cron runs make are listed under keys of their own, `agent:hermes:cron:jobs:run:<id>`, which Nerve files as cron runs.
- **Compaction.** Hermes v1.0.0 compacts in place by default: the active transcript is rewritten as new rows with new ids under the same session id, and the old rows are archived. `chat.history` reads the active view, which is what the model sees. A cursor whose row was archived gets a fresh tail with `windowReset: true`, and a tail read that shares no id with what Nerve holds makes Nerve replace it. The `include_compacted=true` view would show every turn twice (archived originals and their compacted copies), so it is not used.
- **Rotation.** With `compression.in_place: false`, compaction gives the session a new id. The sidecar follows the live id Hermes returns, and a cursor from before the rotation gets a fresh tail with `windowReset: true`.
- **Deleted sessions.** A session deleted in Hermes' own apps or CLI reads as empty, under the session id `hermes-deleted:<old id>`, so a tab still holding its transcript sees another conversation and lets it go. The next send to `agent:hermes:main` starts the conversation over in a new Hermes session. A send to any other deleted conversation fails with `NOT_FOUND`, every time, because Hermes fences deleted ids. A history read that answers after `main` already moved to a new session is read again on the new one.

### Turns

- **Run ids.** The run id Nerve sees is the send's idempotency key. The key also goes to Hermes as `Idempotency-Key`; a key Hermes would refuse, because it is not 1-255 visible ASCII characters, is sent as a digest.
- **Model.** `/v1/runs` ignores a session's stored model lock, so the model and effort Nerve's picker set for the session go in each run body. A session with none uses Hermes' configured model (`model.default`).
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
| A send whose POST got no answer (network, timeout) | It fails as `UNAVAILABLE`, but the prompt and the first request are kept. A resend with the same key posts the same request again, to the same conversation (a compacted session id is resolved by Hermes), and Hermes replays the run if it had taken it; it replays only for the same body, and answers a different one with 409. When that conversation was deleted or reset since, the resend is refused (`INVALID_REQUEST`): send it again as a new message. A resend under that key with other words is refused too (`INVALID_REQUEST`), so Hermes never gets them under the first message's key. A queued send was already acknowledged, so it ends with an `error` frame; it can be sent again in the same way. |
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

## Known limits

- **Not supported:** voice (Hermes reports no audio or realtime voice), Better (an OpenClaw plugin; Nerve hides it), creating and deleting agents (Hermes profiles are made with its CLI; one sidecar fronts one profile), artifact downloads, the `memory_store` tool (memories reach Hermes only through `agents.files.set` until the tool is wired), and restarting the gateway from a client. Nerve hides or falls back for each.
- **No attachments on `chat.send`.**
- **Turns made outside the sidecar** (Hermes' CLI, its apps, its crons) appear in an open tab row by row as Hermes stores them, within a few seconds, not streamed word by word, and with no "running" indicator: nothing in Hermes' HTTP API says such a turn is going.
- **Approvals and questions only for runs the sidecar started.** A dangerous command or a clarify question in a turn started in Hermes' own apps, its CLI or a cron does not reach Nerve; Hermes has no HTTP feed of other runs' prompts.
- **Usage by model.** Hermes keeps one model per session and reports no per-call model, so the usage panel files a session's whole usage under the model it has now; a conversation that switched models shows all of it under the last one. The totals are right.
- **Desk summaries are off by default**, and when on they are full agent turns (see [Optional features](#desk-summaries-and-the-day-brief-one-shot-runs)).
- **Nerve's context meter** reads 0% for Hermes sessions.
- `reasoning.available` events are not streamed live; thinking shows from history.
- After an in-place compaction, the turns Hermes summarised leave the open chat (Hermes rewrites the transcript), and prompts sent before it lose their `idempotencyKey` and `runId` marks, because Hermes rewrote those rows under new ids.

## Layout

```
src/
  index.ts  config.ts  server.ts  manifest.ts  log.ts  settings.ts  probes.ts
  protocol/   frames, handshake, scopes, device signatures, hardening, registry, connection, hub, endpoint, frame log
  hermes/     transport (node:http, typed errors), SSE parser, types, one API per area
  state/      atomic files, the state store
  mapping/    session keys, transcript rows, run events → frames, paging cursors
  core/       session directory, history reader, prompt/row bindings, run manager
  methods/    one file per method group; index.ts is the only place they are wired
  workspace/  Hermes' files on disk for agents.files.*: allow-list, memory format, lock, content scan
  tools/      /tools/invoke
test/
  fake-hermes/  in-process fake of Hermes v1.0.0, one file per API area
  fixtures/     live captures from Hermes v1.0.0 (with provenance), the schema subset, one protocol schema file per method group
  unit/ gateway/ schema/ conformance/ seams/ methods/   tests; helpers/ for the harness and schema validation
docs/           extending.md, and one file per method group
scripts/extract-protocol-subset.mjs  extract-card-schemas.mjs
```

## Extending it

A method group is advertised only when its module exports handlers (and it is enabled). [docs/extending.md](docs/extending.md) is the contributor guide: the seams a group builds on (settings, per-connection state, persistent tables, key rules, run event listeners, hardening and probe hooks, the fake's control prompts, each group's own schema file), and which files each group owns. Each group writes up what it adds, its settings and its limits in its own file:

- [Sessions lifecycle](docs/sessions.md): new chats, rename, delete, reset, models and effort, subagents and Kanban runs
- [Roster, models and status](docs/models-and-status.md): the model catalog, status, the agent's name, Desk summaries
- [Crons](docs/crons.md)
- [Approvals](docs/approvals.md)
- [Questions](docs/questions.md)
- [Usage](docs/usage.md)
- [Session events](docs/session-events.md): turns made outside the sidecar
- [Tools facade](docs/tools.md): `POST /tools/invoke`
- [Workspace files and memory](docs/workspace.md): Hermes' `SOUL.md`, `MEMORY.md` and `USER.md` in Nerve, on Hermes' machine
- [Conformance and drift guard](docs/conformance.md): startup checks, `/health` checks, and what to do when a guard fires
- [Security hardening](docs/security.md): the threat model, devices, peers, origins and limits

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
