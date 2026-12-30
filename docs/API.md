# API reference

Nerve exposes a REST + SSE API served by [Hono](https://hono.dev/) on the configured `PORT` (default **3080**). All API routes are prefixed with `/api/` except the health endpoint. Responses are JSON unless otherwise noted. Browsers reach the OpenClaw gateway through a WebSocket proxy at `/ws` (see [WebSocket proxy](#websocket-proxy)).

> **Authentication:** When `NERVE_AUTH=true`, all API endpoints require a valid session cookie except `/api/auth/login`, `/api/auth/logout`, `/api/auth/status`, `/api/version` and `/health`. Obtain a cookie via `POST /api/auth/login`. When `NERVE_AUTH=false` (the default), no authentication is required. Agent/plugin callers may present a scoped bearer token instead of the cookie on `/api/calls` (`NERVE_CALLS_TOKEN`) and `/api/notes` (`NERVE_NOTES_TOKEN`); each token opens only its own API. See [SECURITY.md](./SECURITY.md) for details.

---

## Table of contents

- [Authentication](#authentication)
- [Health](#health)
- [Server info](#server-info)
- [System resources](#system-resources)
- [Version](#version)
- [Connect defaults](#connect-defaults)
- [Events (SSE)](#events-sse)
- [Text-to-speech](#text-to-speech)
- [Transcription](#transcription)
- [Language & voice phrases](#language--voice-phrases)
- [Token usage](#token-usage)
- [Memories](#memories)
- [Gateway](#gateway)
- [Sessions](#sessions)
- [Desk](#desk)
- [Channels](#channels)
- [Workspace files](#workspace-files)
- [Cron jobs](#cron-jobs)
- [Skills](#skills)
- [Beads](#beads)
- [File browser](#file-browser)
- [File serving](#file-serving)
- [Chat media](#chat-media)
- [Agent avatars](#agent-avatars)
- [Uploads](#uploads)
- [Codex limits](#codex-limits)
- [Claude Code limits](#claude-code-limits)
- [Kanban](#kanban)
- [Workboard](#workboard)
- [Scratchpad](#scratchpad)
- [Notes (agent API)](#notes-agent-api)
- [Web push](#web-push)
- [Voice calls](#voice-calls)
- [Agent calls](#agent-calls)
- [Native app push](#native-app-push)
- [WebSocket proxy](#websocket-proxy)
- [Error handling](#error-handling)
- [Rate limiting](#rate-limiting)
- [Global middleware](#global-middleware)
- [Static files & SPA](#static-files--spa)

---

## Authentication

### `GET /api/auth/status`

Check whether authentication is enabled and whether the current request is authenticated.

**Rate limit:** None (public endpoint)

**Response:**

```json
{
  "authEnabled": true,
  "authenticated": false,
  "loginMethod": "password"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `authEnabled` | `boolean` | Whether `NERVE_AUTH` is enabled on the server |
| `authenticated` | `boolean` | Whether the current request has a valid session cookie. Always `true` when auth is disabled. |
| `loginMethod` | `string` | The sign-in prompt uses `password` or `gateway-token`. Omitted when authentication is disabled. |

### `POST /api/auth/login`

Authenticate with a password and receive a session cookie.

**Rate limit:** Auth (5/min)

**Request body:**

```json
{
  "password": "your-password"
}
```

**Response (200):**

```json
{ "ok": true }
```

On success the server sets an `HttpOnly`, `SameSite=Strict` session cookie named `nerve_session_{PORT}` (the port is part of the name so several Nerve instances on one host do not collide). The cookie is `Secure` when the request URL is `https`, has path `/`, and lasts `NERVE_SESSION_TTL` milliseconds (default 30 days).

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "Password required" }` | Empty or missing password (the value is trimmed) |
| 400 | `{ "error": "Invalid request" }` | Body is not valid JSON |
| 401 | `{ "error": "Invalid password" }` | Wrong password |
| 429 | plain text | Rate limit exceeded |

**Notes:**
- When auth is disabled, the endpoint skips the password check and returns `{ "ok": true, "message": "Auth disabled" }`.
- When no password hash is configured, the gateway token is accepted as the password.

### `POST /api/auth/logout`

Clear the session cookie.

**Rate limit:** None (public endpoint)

**Response:**

```json
{ "ok": true }
```

---

## Health

### `GET /health`

Health check with gateway connectivity probe. Public: it needs no session cookie even when `NERVE_AUTH=true`.

**Rate limit:** None

**Response:**

```json
{
  "status": "ok",
  "uptime": 3621.42,
  "gateway": "ok"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `status` | `string` | Always `"ok"` if the server is running |
| `uptime` | `number` | Server uptime in seconds |
| `gateway` | `"ok" \| "unreachable"` | Result of a 3-second probe of `GET {GATEWAY_URL}/health` |

---

## Server info

### `GET /api/server-info`

Returns server time, gateway process start time, timezone, agent name and the default agent workspace root.

**Rate limit:** General (60/min)

**Response:**

```json
{
  "serverTime": 1708100000000,
  "gatewayStartedAt": 1708090000000,
  "timezone": "Europe/Berlin",
  "agentName": "Agent",
  "defaultAgentWorkspaceRoot": "/home/user/.openclaw/workspace"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `serverTime` | `number` | Current epoch milliseconds |
| `gatewayStartedAt` | `number \| null` | Gateway process start time (epoch ms). Found by looking for an `openclaw-gateway` process on the Nerve host (Linux reads `/proc`, other platforms use `ps`), so it is `null` when the gateway runs elsewhere or is not running. Cached for 30 seconds. |
| `timezone` | `string` | IANA timezone of the server |
| `agentName` | `string` | Configured agent display name |
| `defaultAgentWorkspaceRoot` | `string \| null` | `agents.defaults.workspace` from the active OpenClaw config, resolved to an absolute path. `null` when it is not set. |

---

## System resources

### `GET /api/system/resources`

The host Nerve runs on: CPU, memory, disks, network, processes and temperatures, plus about 15 minutes of history for the Host tab's lines. It serves the signed-in operator's browser (Settings > Host, and the optional status bar readout) and nothing else: it needs the session cookie when `NERVE_AUTH=true`, and the calls or notes tokens do not open it. No agent tool reads it. Like every other route, it is open to any local caller when `NERVE_AUTH=false`.

One sampler serves every caller. It starts on the first request, samples every 2 seconds while somebody keeps asking, and stops 30 seconds after the last request, so Nerve does nothing for this while nobody looks. CPU and the rates come from the change between two samples over the time that really passed. The first request after a start waits up to about a second for the first change, so it already carries percentages.

Linux reads `/proc` and `/sys`; macOS runs `vm_stat`, `sysctl`, `df`, `netstat`, `ioreg` and `ps`, which cost real CPU, so on a Mac the status bar view starts only `vm_stat` and `df`, and the process table and disk rates refresh every 10 seconds. Any other platform gets CPU, load and plain memory from Node's `os` module. A field the platform cannot provide is `null` (or left out of a list), never an error.

**Rate limit:** 150/min, room for several tabs polling every couple of seconds

**Query parameters:**

| Parameter | Description |
|-----------|-------------|
| `view=summary` | Return only `{ sampledAt, cpuPercent, memoryPercent, disk }`, and leave the process table unread. The status bar readout uses this. `disk` is `{ mount, percent }` for the root filesystem, or the Data volume on a Mac |
| `since` | Epoch ms of the newest history point the caller already has. `history` then holds only newer points |

**Response (full view, trimmed):**

```json
{
  "platform": "linux",
  "sampledAt": 1796052043059,
  "intervalMs": 2000,
  "historyWindowMs": 900000,
  "cpu": { "percent": 23.4, "perCore": [20.1, 26.7], "cores": 2, "model": "Intel Core Processor", "load": [0.24, 0.23, 0.26], "iowait": 0.4, "steal": 0.1 },
  "memory": {
    "totalBytes": 12238282752, "usedBytes": 4338503680, "availableBytes": 7899779072, "usedPercent": 35.4,
    "cachedBytes": 3466399744, "wiredBytes": null, "compressedBytes": null,
    "swap": { "totalBytes": 8589930496, "usedBytes": 896460800, "usedPercent": 10.4 },
    "tmpfs": [{ "mount": "/tmp", "fsType": "tmpfs", "totalBytes": 6119141376, "usedBytes": 160489472, "availableBytes": 5958651904, "usedPercent": 2.6, "inodesTotal": 1048576, "inodesUsed": 12149, "inodesPercent": 1.2 }],
    "oomKills": 2
  },
  "disks": {
    "mounts": [{ "mount": "/", "fsType": "ext4", "totalBytes": 102915489792, "usedBytes": 51156316160, "availableBytes": 51742396416, "usedPercent": 49.7, "inodesTotal": 12418560, "inodesUsed": 990764, "inodesPercent": 8.0 }],
    "readBytesPerSec": 0, "writeBytesPerSec": 18432
  },
  "network": { "interfaces": [{ "name": "ens3", "rxBytesPerSec": 1024, "txBytesPerSec": 2048 }] },
  "processes": {
    "nerve": { "pid": 1234, "name": "node", "cpuPercent": 1.2, "memoryBytes": 94371840 },
    "gateway": { "pid": 987, "name": "openclaw-gatewa", "cpuPercent": 0.4, "memoryBytes": 412000000 },
    "topCpu": [{ "pid": 4321, "name": "node", "cpuPercent": 85.3, "memoryBytes": 120000000 }],
    "topMemory": [{ "pid": 555, "name": "chrome", "cpuPercent": 3.1, "memoryBytes": 900000000 }]
  },
  "host": { "hostname": "box", "os": "Ubuntu 26.04 LTS", "kernel": "Linux 7.0.0-28-generic", "uptimeSeconds": 4772802, "nodeVersion": "v22.22.3", "temperatures": null },
  "history": [{ "t": 1796052043059, "cpu": 23.4, "mem": 35.4, "rx": 1024, "tx": 2048 }]
}
```

| Field | Description |
|-------|-------------|
| `cpu.percent` | Busy share of all CPUs since the previous sample: everything except idle and iowait, steal included (the reading `htop` gives). `null` until two samples exist |
| `cpu.iowait`, `cpu.steal` | Percent of CPU time waiting on disk and taken by the hypervisor. Linux only, `null` elsewhere |
| `memory.usedBytes` | Linux: `MemTotal - MemAvailable`, which is what `free` calls used. macOS: app memory plus wired plus compressed, as Activity Monitor counts it (`top`'s PhysMem also counts cached files as used) |
| `memory.cachedBytes` | Buffers plus page cache (Linux) or file-backed pages (macOS) |
| `memory.wiredBytes`, `memory.compressedBytes` | macOS only, so the figures reconcile with `top` |
| `memory.swap.usedPercent` | `null` on macOS, where swap grows on demand |
| `memory.tmpfs` | RAM-backed mounts (`/tmp`, `/dev/shm`) of at least 64 MiB, largest first. Their files are held in memory. Linux only |
| `memory.oomKills` | Processes the kernel's OOM killer has ended since boot. Linux only |
| `disks.mounts` | Real filesystems with `df`'s numbers. `usedPercent` is `used / (used + available)`, df's Capacity. Pseudo filesystems, snap images, repeats of one device and (on a Mac) the APFS helper volumes are left out |
| `disks.readBytesPerSec`, `writeBytesPerSec` | Summed over whole disks |
| `network.interfaces` | Up to 6 interfaces that have carried traffic, busiest first. Loopback and container plumbing are left out |
| `processes` | Present for the full view only. Names and PIDs: never a command line, an argument or an environment. `cpuPercent` is percent of one core as `top` shows it, so it can pass 100. Nerve's own row is named `Nerve`. `gateway` (named `OpenClaw gateway`) is the process listening on the port of the gateway URL when that URL is this machine (found by its socket in `/proc` on Linux, by `lsof` on macOS), or else a process named `openclaw-gateway`; it is `null` when the gateway runs elsewhere. A Node process whose name is only `MainThread` is listed by its program's file name, `node`, never its path |
| `host.temperatures` | Linux `thermal_zone*` and `hwmon` sensors, up to 6; `null` when there are none (most VPSes) and on macOS |
| `history` | Up to `historyWindowMs` of points, one per sample: `cpu` and `mem` in percent, `rx` and `tx` in bytes per second summed over interfaces. A gap in `t` means nobody was reading |

The client colours a figure with the operator colour from 85% and red from 95%, with the state in words beside it. Nothing alerts or notifies.

---

## Version

### `GET /api/version`

Returns the application name and version from `package.json`. Public: it needs no session cookie even when `NERVE_AUTH=true`.

**Rate limit:** General (60/min)

**Response:**

```json
{
  "version": "1.7.0",
  "name": "openclaw-nerve"
}
```

### `GET /api/version/check`

Compares the running version with the newest published one. The newest version comes from the latest GitHub release of the repository behind the install's `origin` remote, with the highest semver tag (`git ls-remote --tags origin`, then local tags) as a fallback. Successful lookups are cached for 1 hour.

**Rate limit:** General (60/min)

**Response:**

```json
{
  "current": "1.6.0",
  "latest": "1.7.0",
  "source": "release",
  "updateAvailable": true,
  "projectDir": "/path/to/nerve",
  "sudoRestartUnit": null
}
```

| Field | Type | Description |
|-------|------|-------------|
| `current` | `string` | Version from `package.json` |
| `latest` | `string \| null` | Newest version found, or `null` if the lookup failed |
| `source` | `"release" \| "tag" \| null` | Where `latest` came from |
| `updateAvailable` | `boolean` | `true` when `latest` is a higher semver than `current` |
| `projectDir` | `string` | Absolute path of the Nerve install directory |
| `sudoRestartUnit` | `string \| null` | The systemd system unit Nerve runs under (read from `/proc/self/cgroup`) when it runs as a user other than root, otherwise `null`. Only root restarts a system unit, so the Update dialog then shows `npm run update -- --yes --no-restart && sudo systemctl restart <unit>`. |
| `error` | `string` | Only present when the lookup failed: `"Could not fetch release or semver tags"` (status is still 200) |

---

## Connect defaults

### `GET /api/connect-defaults`

Provides the gateway WebSocket URL and trust metadata for the frontend's auto-connect flow. The `token` field is always `null`; when `serverSideAuth` is `true`, the browser connects with an empty token and the WebSocket proxy injects `GATEWAY_TOKEN` during the handshake.

**Rate limit:** General (60/min)

**Response (token injected server-side):**

```json
{
  "wsUrl": "ws://127.0.0.1:18789/ws",
  "token": null,
  "agentName": "Agent",
  "authEnabled": false,
  "serverSideAuth": true
}
```

**Response (token entered manually):**

```json
{
  "wsUrl": "ws://127.0.0.1:18789/ws",
  "token": null,
  "agentName": "Agent",
  "authEnabled": true,
  "serverSideAuth": false
}
```

| Field | Type | Description |
|-------|------|-------------|
| `wsUrl` | `string` | `GATEWAY_URL` with the scheme switched to `ws` or `wss` and the path set to `/ws` |
| `token` | `null` | Always `null`; the gateway token never leaves the server |
| `agentName` | `string` | Configured agent display name |
| `authEnabled` | `boolean` | Whether `NERVE_AUTH` is enabled |
| `serverSideAuth` | `boolean` | `true` when a gateway token is configured and the request is trusted for injection |

A request is trusted when `NERVE_AUTH` is enabled (the request already passed the session check) or when the client address is loopback. The client address is the socket address, except that when the direct connection is itself loopback (a local reverse proxy), Nerve reads the header selected by `TRUSTED_PROXY_HEADER`. With the default `x-forwarded-for`, it is the first non-loopback entry of `X-Forwarded-For`, read from the right, or `X-Real-IP` when that header is missing or lists only loopback addresses. With `x-real-ip`, only `X-Real-IP` is read and `X-Forwarded-For` is ignored. A remote client behind such a proxy is therefore judged by the forwarded address and is not trusted, while a loopback hop that adds no forwarded header, such as a local tunnel, counts as loopback access. If none of the headers the current mode reads carries a client address, the socket address is used and the proxied client looks local. If `serverSideAuth` is `false`, the connect dialog keeps the token field visible and the user must supply the token.

---

## Events (SSE)

### `GET /api/events`

Server-Sent Events stream for real-time push updates. Compression is **disabled** on this route to prevent chunk buffering. There is no rate limiter.

**Headers sent by server:**

```
Content-Type: text/event-stream
Cache-Control: no-cache
Connection: keep-alive
X-Accel-Buffering: no
```

**Event format:**

Each SSE message has an `event` field and a JSON `data` payload that repeats the event name and adds a timestamp:

```
event: memory.changed
data: {"event":"memory.changed","data":{"source":"api","action":"create","section":"General","agentId":"main"},"ts":1708100000000}
```

`connected` and `ping` carry no `data` key: `{"event":"ping","ts":1708100000000}`.

Each client has a bounded send queue (64 messages or 256 KiB) and a 5-second write timeout. A client that falls behind is disconnected and should reconnect.

### Event types

| Event | Trigger | Payload `data` fields |
|-------|---------|-----------------------|
| `connected` | Each time a client connects, including when it comes back after a drop | none (only `ts`) |
| `ping` | Every 30 seconds (keep-alive) | none (only `ts`) |
| `memory.changed` | Memory changed through the API or seen by the file watcher | `source` (`"api"` or `"file"`), `action?` (`"create"`, `"update"` or `"delete"`, API only), `section?`, `file?`, `agentId?` |
| `file.changed` | Workspace file changed (file watcher) | `path`, `agentId` |
| `call.incoming` | An agent call request started ringing | `request` (see [Agent calls](#agent-calls)) |
| `call.updated` | A call request changed: answered, declined, missed, cancelled, expired, seen or dismissed | `request` |
| `scratchpad.changed` | A scratchpad note was written, changed or deleted, through the Scratchpad UI or the Notes API | `revision`, and `note` or `deletedId` (see [Scratchpad](#scratchpad)) |

The client listens for the events in the table above.

### `POST /api/events/test`

**Development only.** Registered only when `NODE_ENV=development`; otherwise the route does not exist. Broadcasts a test event to all connected clients.

**Request body:**

```json
{
  "event": "test",
  "data": { "message": "Hello" }
}
```

Both fields are optional (defaults: `"test"` and `{ "message": "Test broadcast" }`).

**Response:**

```json
{ "ok": true, "event": "test", "data": { "message": "Hello" } }
```

---

## Text-to-speech

### `POST /api/tts`

Synthesizes speech from text. Returns the audio as a binary body.

**Rate limit:** TTS (10/min)

**Request body:**

```json
{
  "text": "Hello, world!",
  "provider": "openai",
  "voice": "marin",
  "model": "gpt-realtime-2.1-mini"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `text` | `string` | Yes | Text to synthesize (1 to 5000 chars, non-empty after trim) |
| `provider` | `"openai" \| "replicate" \| "edge" \| "qwen" \| "xiaomi"` | No | TTS provider. `"qwen"` is a legacy alias for `"replicate"` with model `"qwen-tts"` |
| `voice` | `string` | No | Provider-specific voice name. When omitted, the voice from the TTS config is used |
| `model` | `string` | No | Provider-specific model ID. When omitted, the model from the TTS config is used |

**Provider selection (when `provider` is omitted):**

1. OpenAI, if `OPENAI_API_KEY` is set
2. Replicate, if `REPLICATE_API_TOKEN` is set
3. Edge TTS, always available (free, no API key)

Xiaomi MiMo is used only when `provider: "xiaomi"` is requested and `MIMO_API_KEY` is configured. It is not part of the automatic fallback chain. An explicit provider is always honoured, so requesting a provider whose key is missing returns an error instead of falling back.

**Providers:**

| Provider | Requires | Model | Voice | Response content type |
|----------|----------|-------|-------|-----------------------|
| `openai` | `OPENAI_API_KEY` | `model`, else `openai.model` from the TTS config (default `gpt-realtime-2.1-mini`) | `voice`, else `openai.realtimeVoice` (default `marin`) for the Realtime model, or `openai.voice` (default `nova`) for other models | `audio/wav` for `gpt-realtime-2.1-mini`, `audio/mpeg` for Speech API models |
| `replicate` | `REPLICATE_API_TOKEN` | Only `qwen-tts` (the default) | `voice` is ignored. Mode, speaker and style come from the `qwen` section of the TTS config | `audio/wav` |
| `edge` | None | Ignored | `voice`, else a voice chosen for the current language (see below) | `audio/mpeg` |
| `xiaomi` | `MIMO_API_KEY` | `model`, else `xiaomi.model` (default `mimo-v2-tts`) | `voice`, else `xiaomi.voice` (default `mimo_default`) | `audio/wav` |

Provider notes:

- **OpenAI Realtime** (`gpt-realtime-2.1-mini`) only accepts these voices: `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar`. Any other voice, including a legacy voice such as `nova`, is rejected with a 400. Audio is returned as 24 kHz mono 16-bit PCM in a WAV container.
- **OpenAI Speech API models** (`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`) return MP3. The `model` and `voice` values are forwarded to OpenAI without validation. The Settings UI offers these three plus the Realtime model.
- **`openai.instructions`** is sent as style guidance to the Realtime model and to `gpt-4o-mini-tts`. `tts-1` and `tts-1-hd` ignore it.
- **Edge** picks a voice from the server language (`NERVE_LANGUAGE`) and `EDGE_VOICE_GENDER`. A configured `edge.voice` takes priority when it is a non-default English voice, or when its locale matches one of the current language's Edge locales.
- **Replicate (Qwen3-TTS)** uses the server language, falling back to English when Qwen3 does not support it (Hindi, Arabic, Bengali and Turkish). `qwen.language` is stored in the TTS config but is not used for synthesis.
- **Xiaomi** prepends `xiaomi.style` to the text as a `<style>` tag when it is not empty.

**Response:** the audio binary (200). The `Content-Type` is `audio/mpeg` or `audio/wav` as listed above.

**Errors:** all bodies are plain text unless noted.

| Status | Body | Condition |
|--------|------|-------------|
| 400 | Message of the first validation issue, for example `Text cannot be empty or whitespace` or `Text too long (max 5000 chars)` | Invalid body (missing or non-string `text`, empty text, text over 5000 chars, unknown `provider`) |
| 400 | `Unsupported Realtime voice: <voice>` | Voice not supported by the Realtime model |
| 400 | `Unknown Replicate TTS model: <id>. Available: qwen-tts` | Unknown Replicate model (checked only after the Replicate token is confirmed) |
| 429 | `Too many requests. Please try again later.` | Rate limit exceeded |
| 500 | `OpenAI API key not configured`, `No TTS provider configured (need REPLICATE_API_TOKEN)` or `Xiaomi MiMo API key not configured` | Explicit provider without its key |
| 500 | `TTS failed` | Unexpected error |
| 500 | JSON `{ "error": "Internal server error" }` | Request body is not valid JSON |
| 502, 504 | Provider message, for example `OpenAI Realtime TTS timed out`, `Qwen TTS timed out` or `Edge TTS failed: ...` | Provider failure or timeout (Realtime 60 s, Replicate 120 s, Edge 30 s) |
| Upstream status | Upstream response body | OpenAI Speech API and Xiaomi errors are passed through with their own status and body |

Results are cached in memory (LRU). The cache key is an MD5 hash of `provider:model:voice:style:text`, where `style` is the configured OpenAI `instructions` or Xiaomi `style`, and model and voice are the resolved values for OpenAI. Entries expire after `TTS_CACHE_TTL_MS` (default 1 hour), the cache holds up to `TTS_CACHE_MAX` entries (default 200), and total cached audio is capped at 100 MB.

### `GET /api/tts/config`

Returns the current TTS voice configuration. It is stored in `tts-config.json` in the project root, which is created with these defaults on first read.

**Rate limit:** General (60/min)

**Response:**

```json
{
  "qwen": {
    "mode": "voice_design",
    "language": "English",
    "speaker": "Serena",
    "voiceDescription": "",
    "styleInstruction": ""
  },
  "openai": {
    "model": "gpt-realtime-2.1-mini",
    "voice": "nova",
    "realtimeVoice": "marin",
    "instructions": "Speak naturally and conversationally, like a real person. Warm, friendly tone with a slight British accent. Keep it casual and relaxed, not robotic or overly formal."
  },
  "edge": { "voice": "en-US-AriaNeural" },
  "xiaomi": { "model": "mimo-v2-tts", "voice": "mimo_default", "style": "" }
}
```

### `PUT /api/tts/config`

Partially updates the TTS voice configuration. Sections are deep-merged into the stored config and saved to `tts-config.json`. Only known keys are accepted.

**Rate limit:** General (60/min)

**Request body (partial update):**

```json
{
  "openai": { "voice": "nova", "instructions": "Speak cheerfully" },
  "edge": { "voice": "en-GB-SoniaNeural" },
  "xiaomi": { "voice": "default_en", "style": "Happy" }
}
```

**Allowed keys:**

| Section | Fields |
|---------|--------|
| `qwen` | `mode` (`voice_design` or `custom_voice`), `language`, `speaker`, `voiceDescription`, `styleInstruction` |
| `openai` | `model`, `voice`, `realtimeVoice`, `instructions` |
| `edge` | `voice` |
| `xiaomi` | `model`, `voice`, `style` |

All values must be strings, max 2000 characters each. Values are not checked against provider lists.

**Response:** the full updated configuration, in the same shape as `GET /api/tts/config` (200).

**Errors:** 400 with a plain text body.

| Body | Condition |
|------|-----------|
| `Body must be a JSON object` | Body is not an object |
| `Unknown section: "<name>"` | Section other than `qwen`, `openai`, `edge`, `xiaomi` |
| `"<section>" must be an object` | Section value is not an object |
| `Unknown key: "<section>.<key>"` | Field not in the allowed list |
| `"<section>.<key>" must be a string` | Non-string value |
| `"<section>.<key>" exceeds max length (2000)` | Value longer than 2000 characters |
| `Invalid config` | Body could not be parsed as JSON |

### `GET /api/keys`

Returns whether optional provider keys are configured. Key values are never returned.

**Rate limit:** General (60/min)

**Response:**

```json
{
  "openaiKeySet": true,
  "replicateKeySet": false,
  "xiaomiKeySet": true
}
```

### `PUT /api/keys`

Writes optional provider keys to the `.env` file in the server's working directory and hot-reloads the in-memory config.

**Rate limit:** General (60/min)

**Request body (partial update):**

```json
{
  "openaiKey": "sk-...",
  "replicateToken": "r8_...",
  "mimoApiKey": "sk-mimo-..."
}
```

| Field | Type | Env key written |
|-------|------|-----------------|
| `openaiKey` | `string` | `OPENAI_API_KEY` |
| `replicateToken` | `string` | `REPLICATE_API_TOKEN` |
| `mimoApiKey` | `string` | `MIMO_API_KEY` |

Any subset of fields may be provided. Values are trimmed. Sending an empty string clears that key. Fields are processed in the order above.

**Response:**

```json
{
  "ok": true,
  "message": "OPENAI_API_KEY saved, MIMO_API_KEY saved",
  "openaiKeySet": true,
  "replicateKeySet": false,
  "xiaomiKeySet": true
}
```

`message` lists one `<ENV_KEY> saved` or `<ENV_KEY> cleared` entry per field provided, or `No changes` when the body has none of the three fields.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `Invalid request` (plain text) | Body is not valid JSON, a value is not a string, or a value contains a line break. Fields processed before the failing one stay saved |

---

## Transcription

### `POST /api/transcribe`

Transcribes audio using the configured STT provider.

**Rate limit:** Transcribe (30/min)

**Providers:**

| Provider | Config | Requirements |
|----------|--------|-------------|
| `openai` | `STT_PROVIDER=openai` | `OPENAI_API_KEY`. Uses the `whisper-1` model |
| `local` (default) | `STT_PROVIDER=local` | `ffmpeg` on the server's `PATH` and a downloaded Whisper model |

The installer installs `ffmpeg` on Debian-family and Fedora-family Linux and downloads the Whisper model (`base`, or the `WHISPER_MODEL` already set in `.env`). On macOS, install `ffmpeg` yourself (`brew install ffmpeg`). The request itself never downloads a model: if the model file is missing the request fails with a 500. A model is also downloaded by `PUT /api/transcribe/config` with a `model`.

**Local STT** uses `@fugood/whisper.node` (whisper.cpp bindings). Available models:

| Model | Size | Speed | Quality |
|-------|------|-------|---------|
| `tiny` | 75 MB | Fastest | Good baseline, multilingual |
| `base` (default) | 142 MB | Fast | Better conversational accuracy, multilingual |
| `small` | 466 MB | Moderate | Best accuracy (CPU-intensive), multilingual |
| `tiny.en` | 75 MB | Fastest | English-only variant |
| `base.en` | 142 MB | Fast | English-only variant |
| `small.en` | 466 MB | Moderate | English-only variant |

Configure the model with `WHISPER_MODEL`. Model files are stored in `WHISPER_MODEL_DIR` (default `~/.nerve/models/`). The language hint comes from `NERVE_LANGUAGE` (the deprecated `LANGUAGE` is still read as a fallback), or from `PUT /api/language` and `PUT /api/transcribe/config` at runtime. An English-only model always transcribes as English. Models are downloaded from HuggingFace.

**Request:** `multipart/form-data` with a `file` field containing audio data. The request body is limited to about 13 MB overall and the file itself to 12 MB.

**Accepted MIME types:** `audio/webm`, `audio/mp3`, `audio/mpeg`, `audio/mp4`, `audio/m4a`, `audio/wav`, `audio/x-wav`, `audio/ogg`, `audio/flac`, `audio/x-flac`. The type of the `file` part is matched exactly, so a value with parameters such as `audio/webm;codecs=opus` is rejected.

```bash
curl -X POST http://localhost:3080/api/transcribe \
  -F "file=@recording.webm"
```

**Response:**

```json
{
  "text": "The transcribed text goes here."
}
```

**Errors:** all bodies are plain text.

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `No file found in request` | No `file` field, or it is not a file |
| 413 | `File too large (max 12MB)` | File exceeds 12 MB |
| 413 | `Request body too large` | Whole request body exceeds about 13 MB (rejected before the handler runs) |
| 415 | `Unsupported audio format: <type>` | MIME type not in the accepted list |
| 429 | `Too many requests. Please try again later.` | Rate limit exceeded |
| 500 | `OpenAI API key not configured. Set OPENAI_API_KEY in .env or switch to STT_PROVIDER=local` | `openai` provider without a key |
| 500 | `Speech model not found at <path>. Re-run the installer or set STT_PROVIDER=openai with an OPENAI_API_KEY.` | Local model file missing |
| 500 | `ffmpeg not found. Install it: apt install ffmpeg (Linux) or brew install ffmpeg (macOS)` | `ffmpeg` missing for local STT |
| 500 | `Audio format conversion failed`, `Transcription returned empty result`, `Local transcription failed: ...` or `Transcription failed` | Other transcription failures |
| Upstream status | Upstream response body | OpenAI API errors are passed through with their own status and body |

### `GET /api/transcribe/config`

Returns the current STT runtime config plus local model readiness and download state.

**Rate limit:** 150/min, room for the settings panel to follow a model download

**Response (example):**

```json
{
  "provider": "local",
  "model": "base",
  "language": "en",
  "modelReady": true,
  "openaiKeySet": false,
  "replicateKeySet": true,
  "hasGpu": false,
  "availableModels": {
    "tiny.en": { "size": "75MB", "ready": false, "multilingual": false },
    "base.en": { "size": "142MB", "ready": false, "multilingual": false },
    "small.en": { "size": "466MB", "ready": false, "multilingual": false },
    "tiny": { "size": "75MB", "ready": true, "multilingual": true },
    "base": { "size": "142MB", "ready": true, "multilingual": true },
    "small": { "size": "466MB", "ready": false, "multilingual": true }
  },
  "download": null
}
```

| Field | Type | Description |
|-------|------|-------------|
| `provider` | `"local" \| "openai"` | Active STT provider |
| `model` | `string` | Active local Whisper model |
| `language` | `string` | Current language code |
| `modelReady` | `boolean` | Whether the active model file exists. Always `true` when the provider is `openai` |
| `openaiKeySet`, `replicateKeySet` | `boolean` | Whether the keys are configured |
| `hasGpu` | `boolean` | Whether a GPU (CUDA, Vulkan or Apple Silicon Metal) was detected |
| `availableModels` | `object` | One entry per Whisper model with `size`, `ready` (file downloaded) and `multilingual` |
| `download` | `object \| null` | Current or just-finished model download: `{ model, downloading, percent, error? }`. `error` is present only when the download failed or was cancelled. It stays set for a few seconds after the download ends |

### `PUT /api/transcribe/config`

Hot-reloads STT config at runtime.

**Rate limit:** None

**Request body (partial):**

```json
{
  "provider": "local",
  "model": "base",
  "language": "tr"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `provider` | `"local" \| "openai"` | STT provider. Any other value is ignored without an error |
| `model` | `string` | Whisper model id: `tiny`, `base`, `small`, or the `.en` variants |
| `language` | `string` | Language code. One of `en`, `zh`, `hi`, `es`, `fr`, `ar`, `bn`, `pt`, `ru`, `ja`, `de`, `tr` |

Changes apply in the order provider, model, language. If a later change is rejected, the earlier ones stay applied.

Each change is also written to `.env`, so it survives a restart: `provider` as `STT_PROVIDER`, `model` as `WHISPER_MODEL` and `language` as `NERVE_LANGUAGE`. `model` is written only once the server has switched to it.

If the requested `model` is not downloaded yet, the server starts the download in the background and responds immediately with `Downloading <model>...`. The `model` in that response is still the previous one. Poll `GET /api/transcribe/config` and watch `download`; the server switches to the new model automatically when the download finishes, and only then writes `WHISPER_MODEL`. A failed or cancelled download leaves `.env` as it was. Starting a download for a different model cancels the one in progress.

**Response:**

```json
{
  "provider": "local",
  "model": "base",
  "language": "tr",
  "message": "Provider set to local, Switched to base, Language set to tr"
}
```

`message` lists what was changed, or is `No changes` when nothing was applied.

**Errors:** all bodies are plain text.

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `Unknown model: <id>. Available: tiny.en, base.en, small.en, tiny, base, small` | Unknown `model` |
| 400 | `Unsupported language: <code>. Available: en, zh, hi, es, fr, ar, bn, pt, ru, ja, de, tr` | Unknown `language` |
| 400 | `Invalid request` | Body is not valid JSON |
| 500 | `Failed to update transcription config` | Unexpected error |

---

## Language & voice phrases

The server language is one of 12 codes: `en`, `zh`, `hi`, `es`, `fr`, `ar`, `bn`, `pt`, `ru`, `ja`, `de`, `tr`. It sets the language hint for STT, the Edge TTS voice, and the Qwen3 TTS language, and it is stored as `NERVE_LANGUAGE`.

### `GET /api/language`

Returns current language settings and compatibility flags.

**Rate limit:** General (60/min)

**Response (example):**

```json
{
  "language": "en",
  "edgeVoiceGender": "female",
  "supported": [
    { "code": "en", "name": "English", "nativeName": "English" },
    { "code": "tr", "name": "Turkish", "nativeName": "Türkçe" }
  ],
  "providers": {
    "edge": true,
    "qwen3": true,
    "openai": true
  }
}
```

`supported` lists all 12 languages (two shown above). `providers` says whether the current language is supported by each TTS provider. `qwen3` is `false` when the current language is `hi`, `ar`, `bn` or `tr`.

### `PUT /api/language`

Hot-reloads language settings at runtime.

**Rate limit:** General (60/min)

**Request body (partial):**

```json
{
  "language": "tr",
  "edgeVoiceGender": "male"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `language` | `string` | One of the 12 supported language codes |
| `edgeVoiceGender` | `"female" \| "male"` | Preferred Edge TTS voice gender |

Persists to `.env` keys:
- `NERVE_LANGUAGE`
- `EDGE_VOICE_GENDER`

**Response:**

```json
{
  "language": "tr",
  "edgeVoiceGender": "male",
  "providers": {
    "edge": true,
    "qwen3": false,
    "openai": true
  }
}
```

**Errors:** all bodies are plain text. If `language` is valid and `edgeVoiceGender` is not, the language change stays applied.

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `Unsupported language: <code>. Available: en, zh, hi, es, fr, ar, bn, pt, ru, ja, de, tr` | Unknown `language` |
| 400 | `edgeVoiceGender must be "female" or "male"` | Invalid gender |
| 400 | `Invalid request` | Body is not valid JSON |
| 500 | `Failed to update language settings` | Unexpected error |

### `GET /api/language/support`

Returns the full provider by language support matrix and the current local model state.

**Rate limit:** General (60/min)

**Response (shape):**

```json
{
  "languages": [
    {
      "code": "en",
      "name": "English",
      "nativeName": "English",
      "edgeTtsVoices": { "female": "en-US-AriaNeural", "male": "en-US-GuyNeural" },
      "stt": { "local": true, "openai": true },
      "tts": { "edge": true, "qwen3": true, "openai": true }
    }
  ],
  "currentModel": "base",
  "isMultilingual": true
}
```

`currentModel` is the active local Whisper model and `isMultilingual` is `false` when it is an English-only (`.en`) model. `stt.local` is `true` for English, and for other languages only when the active model is multilingual. `stt.openai`, `tts.edge` and `tts.openai` are always `true`. `tts.qwen3` is `false` for `hi`, `ar`, `bn` and `tr`.

### `GET /api/voice-phrases`

Returns the phrase set used for voice recognition matching (stop, cancel and optional wake phrases) for one language.

**Rate limit:** None

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `lang` | `string` | No | Language code (case-insensitive). Defaults to the current server language |

For the language, custom phrases saved with `PUT /api/voice-phrases/:lang` are used, otherwise the built-in defaults. Phrases are not merged with English. English phrases are returned only when the language has neither custom nor built-in phrases.

**Response:**

```json
{
  "stopPhrases": ["envoie", "terminé"],
  "cancelPhrases": ["annuler", "laisse tomber"],
  "wakePhrases": ["salut toi"]
}
```

`wakePhrases` is present only when a custom wake phrase has been saved. Built-in defaults have none.

### `GET /api/voice-phrases/status`

Returns whether each supported language has custom phrase overrides configured.

**Rate limit:** None

**Response (example):**

```json
{
  "en": { "configured": false, "hasDefaults": true },
  "tr": { "configured": true, "hasDefaults": true }
}
```

The response has one entry for each of the 12 supported languages (two shown above).

### `GET /api/voice-phrases/:lang`

Returns language-only phrase config (no English fallback).

**Rate limit:** None

**Response:**

```json
{
  "source": "custom",
  "stopPhrases": ["gönder"],
  "cancelPhrases": ["iptal"],
  "wakePhrases": ["selam kim"]
}
```

`source` is one of `custom`, `defaults`, or `none`. `wakePhrases` is present only for `custom` entries that have one. `none` (a language with no phrases at all) returns empty `stopPhrases` and `cancelPhrases` arrays. The language is matched case-insensitively and is not validated against the supported list.

### `PUT /api/voice-phrases/:lang`

Saves per-language custom phrase overrides.

**Rate limit:** None

**Request body (partial):**

```json
{
  "stopPhrases": ["gönder"],
  "cancelPhrases": ["iptal"],
  "wakePhrases": ["selam kim"]
}
```

At least one of `stopPhrases`, `cancelPhrases`, or `wakePhrases` is required. Fields you omit keep their current custom value, or the built-in default if none was saved. Blank strings are removed from `stopPhrases` and `cancelPhrases`. Only the first non-blank entry of `wakePhrases` is stored, and sending an empty array clears the saved wake phrase.

**Response:**

```json
{ "ok": true, "lang": "tr" }
```

**Errors:** all bodies are plain text.

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `Unsupported language: <lang>` | `:lang` is not one of the 12 supported codes |
| 400 | `At least one of stopPhrases, cancelPhrases, or wakePhrases required` | None of the three fields given |
| 400 | `Invalid JSON body` | Body is not valid JSON, or a phrase is not a string |

Custom phrase overrides are stored in `~/.nerve/voice-phrases.json` (created on first save). Set `NERVE_VOICE_PHRASES_PATH` to use another file. If that file does not exist, a `voice-phrases.json` in the project root is read as a legacy fallback, but saves always go to the primary path.

---

## Token usage

### `GET /api/tokens`

Returns token usage and OpenClaw's cost estimate for one date range, per provider. The numbers come from the Gateway's `sessions.usage` over the persistent Gateway connection, so they cover every agent and need no local files; Nerve and the Gateway can run on different hosts. Nerve asks for the short form of that report (`projection: "overview"`), which has the same totals and also counts sessions deleted since; a Gateway that does not know it gets the request without. The page reads this only while the usage panel is open.

**Rate limit:** General (60/min)

**Query parameters:**

| Parameter | Default | Description |
|-----------|---------|-------------|
| `range` | `30d` | `today`, `7d` or `30d`. Each ends today and counts days inclusive, so `30d` on Nov 30 is Nov 1 to Nov 30. Anything else returns 400 |
| `tz` | the server's zone | An IANA time zone such as `Europe/Vienna`, used to decide where days start and end. An unknown zone falls back to the default |

**Response:**

```json
{
  "source": "gateway",
  "range": "30d",
  "startDate": "2026-11-01",
  "endDate": "2026-11-30",
  "totalCost": 0.96,
  "subscriptionEstimate": 293.21,
  "totalInput": 27842056,
  "totalOutput": 6195421,
  "totalCacheRead": 1195102236,
  "totalMessages": 7936,
  "totalErrors": 176,
  "entries": [
    {
      "source": "claude-cli",
      "cost": 287.17,
      "billing": "subscription",
      "messageCount": 479,
      "inputTokens": 5232,
      "outputTokens": 3621583,
      "cacheReadTokens": 358375339,
      "cacheWriteTokens": 20831728,
      "totalTokens": 382833882,
      "missingCostEntries": 4
    }
  ],
  "incomplete": false,
  "cacheStatus": "fresh",
  "missingCostEntries": 0,
  "updatedAt": 1796050488643
}
```

| Field | Type | Description |
|-------|------|-------------|
| `source` | `"gateway" \| "files"` | `files` only for a Gateway without `sessions.usage`; see below |
| `range`, `startDate`, `endDate` | `string` | The range answered and its first and last day. `files` answers with `range: "all"` and no dates |
| `totalCost` | `number` | OpenClaw's estimate of the spend **billed per token**, in dollars. Providers on a plan are left out |
| `subscriptionEstimate` | `number` | What the providers on a plan would have cost at API prices. Not billed, and not in `totalCost` |
| `totalInput`, `totalOutput`, `totalCacheRead`, `totalMessages` | `number` | Totals across all listed providers |
| `totalErrors` | `number` | Errors across the whole fleet. The Gateway keeps no per-provider error count, so entries carry no `errorCount` (the `files` source does) |
| `entries` | `object[]` | One entry per provider (`source`), highest cost first. `OpenClaw`'s own delivery notes are left out |
| `entries[].billing` | `"per-token" \| "subscription"` | See the rule below |
| `entries[].missingCostEntries` | `number` | Messages OpenClaw had no price for; they count as $0 |
| `incomplete` | `boolean` | The totals may be short: OpenClaw's usage cache is not `fresh`, or providers billed per token have unpriced messages |
| `cacheStatus` | `string` | OpenClaw's cache state: `fresh`, `refreshing`, `partial` or `stale` |
| `missingCostEntries` | `number` | Unpriced messages among the providers billed per token |
| `error`, `stale` | `string`, `boolean` | Present when the Gateway could not answer. With `stale: true` the numbers are the last good ones; otherwise the entries are empty. The status stays 200 |
| `updatedAt` | `number` | Time of the response, epoch ms |

**Per token or on a plan.** OpenClaw does not say how a credential is billed, so Nerve decides per provider, in one place (`billingFor` in `server/lib/gateway-usage.ts`), following OpenClaw's own convention of showing tokens only for plans:

- A provider id ending in `-cli` (`claude-cli`, ...) is a CLI runtime that reuses a subscription: `subscription`.
- A provider that `usage.status` reports with a plan and at least one quota window (for example OpenAI with ChatGPT Plus) has a plan credential: `subscription`. `openai-codex` and `codex` count as `openai`. A provider with both a plan and an API key is treated as a plan, as OpenClaw's composer does.
- Everything else is `per-token`.

If `usage.status` fails, only the first rule applies until it answers again.

**Older Gateways.** When the Gateway answers `unknown method` for `sessions.usage`, Nerve scans the `*.jsonl` transcripts in `SESSIONS_DIR` (and the `sessions` folder of every other agent beside it) as before. That layout is no longer written by current OpenClaw releases, and the scan has no date range. Any other failure is reported in `error` instead of reading as $0.

Results are cached per range and time zone for 60 seconds, and for 30 seconds while the cache is not `fresh`.

**Errors:** an invalid `range` returns 400 with `{ "error": "Invalid range. Use today, 7d or 30d." }`.

---

## Memories

All memory routes accept an optional `agentId` scope: a query parameter on every route, or a body field on `POST`, `PUT` and `DELETE`. If omitted, Nerve uses `main`. An id is 1 to 64 characters of lowercase letters, digits, hyphens and underscores, starting with a letter or digit (the ids OpenClaw gives agents). Anything else returns 400 with `{ "ok": false, "error": "Invalid agentId" }`.

Files for `main` come from `MEMORY_PATH` and `MEMORY_DIR` (defaults `~/.openclaw/workspace/MEMORY.md` and `~/.openclaw/workspace/memory/`). Other agents use the workspace configured for them in the OpenClaw config. If that workspace is not on the local filesystem (or `NERVE_WORKSPACE_REMOTE=true`), `GET /api/memories`, `GET` and `PUT /api/memories/text`, `GET /api/memories/section`, `POST /api/memories`, `PUT /api/memories/section` and `DELETE /api/memories` read and write `MEMORY.md` through the gateway instead. Daily files are always local-only.

`PUT /api/memories/text`, `POST /api/memories` and `DELETE /api/memories` change only what they name. Every other byte of the file stays, also blank lines, spaces at the end of a line, and line ends of both kinds in one file. A file that is not valid UTF-8 could not be written back unchanged, so they refuse it with 422. For `GET /api/memories`, `POST` and `DELETE`, nothing in a fenced code block is a heading or a bullet, and neither is a `## ` indented by four spaces or more. A fence that nothing closes is an ordinary line.

Error bodies on these routes are JSON `{ "ok": false, "error": "..." }`.

### `GET /api/memories`

Returns parsed memory data from `MEMORY.md` (sections + bullet and numbered items) and the 7 most recent daily files that show an entry (section headers only, or one entry for a whole day) for the selected workspace agent.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Response:**

```json
[
  { "type": "section", "text": "Preferences" },
  { "type": "item", "text": "Prefers dark mode" },
  { "type": "daily", "date": "2025-02-15", "text": "Worked on API docs" }
]
```

`section` entries come from `## ` headings in `MEMORY.md`, and `item` entries from the bullet or numbered lines under them, with bold markers and backticks removed. `daily` entries are the `## ` headings of the newest `*.md` files in the memory directory (newest first), with `date` taken from the file name. A file with no `## ` heading, such as notes written as bullets under a `# 2026-05-10` heading, gives one `daily` entry for the whole file, titled by its `# ` heading when that opens the file and by the file name otherwise. Files that give no entry (empty, or a `# ` heading alone) are skipped, so the entries cover up to 7 days. A missing file or directory just yields fewer entries.

### `GET /api/memories/text`

Returns `MEMORY.md` and the daily files as they are written. Nothing in a text is changed: no trimming, no other line ends.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |
| `from` | `string` | No | The oldest day to send, as `YYYY-MM-DD`. All files of that day and of every later day are sent. Without it, the newest 14 daily files are |

**Response:**

```json
{
  "ok": true,
  "memory": "# MEMORY.md\n\n## Launch\n- Signups close at 1,284.\n",
  "days": [
    { "date": "2026-11-23", "file": "2026-11-23", "content": "## Morning\n- Drafted the retro.\n" },
    { "date": "2026-11-23", "file": "2026-11-23-standup", "content": "- Two people were ill.\n" },
    { "date": null, "file": "people", "content": "- Atlas looks after the launch.\n" }
  ],
  "older": true,
  "daily": "ok"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `memory` | `string` or `null` | The text of `MEMORY.md`, or `null` when there is no such file |
| `days` | `array` | One entry per file of the memory directory, the newest day first. A day can have several files. Files without a date come last and are sent whatever `from` says; they do not count towards the 14. A missing directory gives an empty list |
| `days[].date` | `string` or `null` | The date the file name starts with, or `null` when it starts with none |
| `days[].file` | `string` | The file name without `.md`. Send it as `date` to the other memory routes |
| `days[].content` | `string` | The text of the file, up to 100,000 bytes |
| `days[].cut` | `true` | Only there when the file is longer than that and `content` is its beginning. A character is never cut in two |
| `older` | `boolean` | There are older daily files than the ones sent. Ask for them with an earlier `from` |
| `daily` | `string` | `ok`, or `unavailable` when the workspace is on the gateway: then only `MEMORY.md` can be read and `days` is empty |

Only files whose name ends in `.md` and has no characters but letters, digits, `.`, `_` and `-` are read. The answer is never longer than 2,000,000 bytes. When the next file would not fit, it and everything after it is left out and `older` is `true`.

A gateway that cannot read files gives the answer described under [Not available on this gateway](#not-available-on-this-gateway).

**Errors:** a file that cannot be read fails the whole request, so an answer with `ok: true` never misses one quietly.

| Status | Body `error` | Condition |
|--------|--------------|-----------|
| 400 | `Invalid from date` | `from` is not a day of the calendar written as `YYYY-MM-DD` |
| 400 | `Invalid agentId` | Invalid `agentId` |
| 413 | `MEMORY.md is too large to show (max 2MB)` | `MEMORY.md` alone does not fit into the answer |
| 500 | `Could not read MEMORY.md. Try again.`, `Could not read memory/<file>.md. Try again.` or `Could not read the memory folder. Try again.` | A local read failed |
| 502 | `Could not read MEMORY.md. Try again.` | The gateway read failed |

### `PUT /api/memories/text`

Replaces a range of `MEMORY.md` or of a daily file, and leaves every other byte as it is. The server knows nothing of sections here: send the range you read with [`GET /api/memories/text`](#get-apimemoriestext).

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "file": "2026-11-23-standup",
  "at": 11,
  "baseContent": "- Drafted the retro.",
  "content": "- Sent the retro."
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `file` | `string` or `null` | Yes | `days[].file` from the read, or `null` for `MEMORY.md` |
| `at` | `number` | Yes | Where the range starts in the text the read sent, in UTF-16 units (an index into a JavaScript string) |
| `baseContent` | `string` | Yes | The text you read there. Empty only when `at` is `0` and the whole file is empty, so to insert a line, send a line beside it as `baseContent` and both as `content` |
| `content` | `string` | Yes | The text to put there. Empty takes the range out. It is written as sent, so use the line ends that stand around the range |
| `agentId` | `string` | No | Workspace agent id. Falls back to the `agentId` query parameter, then `main` |

**Response:**

```json
{ "ok": true, "file": "2026-11-23-standup", "content": "## Morning\n- Sent the retro.\n" }
```

`content` is the whole text of the file as it is now, with what others changed elsewhere in it, so there is no need to read again. A daily file over 100,000 bytes comes with `cut: true` and its beginning, as in the read. When the gateway stored the text in a form of its own (Hermes does this with `MEMORY.md`), `content` is the text it stored.

Broadcasts a `memory.changed` SSE event (`{ "source": "api", "action": "update", "file": "2026-11-23-standup.md", "agentId": "..." }`). When `content` equals `baseContent`, nothing is written and no event is sent.

**Errors:** nothing is written in any of these cases.

| Status | Body `error` | Condition |
|--------|--------------|-----------|
| 400 | First validation message, for example `Invalid filename` or `Content too long` | Invalid body. `baseContent` and `content` take at most 2,000,000 characters each |
| 400 | `Invalid agentId` | Invalid `agentId` |
| 400 | `baseContent can only be empty when the whole file is` | `baseContent` is empty and the file is not, or is not any more: read again |
| 400 | `This part of the file was cut off when it was read, so it cannot be changed here` | The range reaches past what the read sent of a daily file with `cut`, or takes in its last line and that line was sent in part |
| 400 | `The range or the new text cuts a character in two` | The save would leave half of a surrogate pair, such as half an emoji |
| 404 | `File not found` | There is no such file. This route never makes one |
| 409 | `The text changed since you read it` | The file does not read `baseContent` at `at`. It is not looked for anywhere else: read again |
| 409 | `MEMORY.md changed while it was being saved. Try again.` | The gateway refused the write because the file changed after the server compared it |
| 413 | `The file would be too large (max 2MB)` | The read could no longer send the file |
| 422 | `The file is not valid UTF-8, so saving would change other parts of it. Nothing was saved.` | The file has bytes that are not UTF-8 |
| 422 | the gateway's reason | The gateway refused the write, for example after a content check |
| 500 | `Failed to save the note` | The file could not be read or written |
| 501 | `Daily memory files are not supported for remote workspaces`, with `"code": "REMOTE_WORKSPACE"` | A daily file of a workspace on the gateway |

### `GET /api/memories/section`

Returns the raw markdown content of a specific section.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | `string` | Yes | Section title (exact match). For a daily file with no `## ` heading, the `text` of its `daily` entry: the notes below the file's `# ` heading are the section |
| `date` | `string` | No | `YYYY-MM-DD` for daily files; omit for MEMORY.md. Only letters, digits, `.`, `_` and `-` are accepted |
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Response:**

```json
{
  "ok": true,
  "content": "- Prefers dark mode\n- Likes TypeScript"
}
```

`content` is the section body without its heading, trimmed.

**Errors:**

| Status | Body `error` | Condition |
|--------|--------------|-----------|
| 400 | `Missing title parameter` | No `title` |
| 400 | `Invalid filename` | Invalid `date` |
| 400 | `Invalid agentId` | Invalid `agentId` |
| 404 | `File not found` | File missing or empty |
| 404 | `Section not found` | No `## <title>` heading in the file |
| 500 | `Failed to read memory section` | Unexpected error |
| 502 | `Could not read the memory file. Try again.` | The gateway read failed |

### `POST /api/memories`

Adds a bullet to the specified section of `MEMORY.md` and attempts to store it in the gateway’s vector database. A confirmed missing file can be created. A failed read stops the request before either write. The bullet goes behind the last line of the section and takes that line's line end. A section that does not exist yet is added at the end of the file.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "text": "Prefers dark mode",
  "section": "Preferences",
  "category": "preference",
  "importance": 0.8
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `text` | `string` | Yes | Memory text (1 to 10000 chars, non-blank). Stored trimmed, on one line: each line break (with the spaces around it) becomes a single space, so one memory is always one bullet |
| `section` | `string` | No | Section heading (max 200 chars). Line breaks become spaces. Defaults to "General" when omitted or blank. Matched case-insensitively against existing headings |
| `category` | `"preference" \| "fact" \| "decision" \| "entity" \| "other"` | No | Category for the vector store (default: `other`) |
| `importance` | `number` | No | 0 to 1 importance score for the vector store (default: 0.7) |
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Response:**

```json
{ "ok": true, "result": { "written": true, "section": "Preferences" } }
```

The file write is what counts: if the gateway `memory_store` call fails, the error is only logged and the response is still a success. Broadcasts a `memory.changed` SSE event on success (`{ "source": "api", "action": "create", "section": "...", "agentId": "..." }`).

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "<first validation message>" }`, for example `Text is required` or `Text too long (max 10000 chars)` | Invalid body |
| 400 | `{ "ok": false, "error": "Invalid agentId" }` | Invalid `agentId` |
| 409 | `{ "ok": false, "error": "MEMORY.md changed while it was being saved. Try again." }` | The workspace is on the gateway and the file changed during the save. Nothing was written |
| 422 | `{ "ok": false, "error": "The file is not valid UTF-8, so saving would change other parts of it. Nothing was saved." }` | `MEMORY.md` has bytes that are not UTF-8 |
| 422 | `{ "ok": false, "error": "<the gateway's reason>" }` | The workspace is on the gateway and the gateway refused the write (for example a content check or a size limit) |
| 500 | `{ "ok": false, "error": "Failed to store memory" }`, or with `Failed to store memory (remote workspace)` as the message | Write failed |
| 500 | `{ "error": "Internal server error" }` | Request body is not valid JSON |

### `PUT /api/memories/section`

Replaces the content of an existing section. The `## <title>` heading is kept and everything up to the next `## ` heading is replaced. The save also tidies the rest of the file: double blank lines become one and all line ends become the same. Use [`PUT /api/memories/text`](#put-apimemoriestext) to change a note and nothing else.

Send `baseContent`, the section text you loaded, to avoid overwriting lines someone else added in the meantime: the section is compared with it just before the write, and when it no longer matches, nothing is written and the answer is 409. Without `baseContent` the section is replaced unconditionally.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "title": "Preferences",
  "content": "- Prefers dark mode\n- Likes TypeScript",
  "baseContent": "- Prefers dark mode",
  "date": "2025-02-15"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | `string` | Yes | Section title (1 to 200 chars, exact match). For a daily file with no `## ` heading, the `text` of its `daily` entry: the notes below the file's `# ` heading are replaced and the heading stays |
| `content` | `string` | Yes | New markdown content (max 50000 chars) |
| `baseContent` | `string` | No | The section text the caller started from, as `GET /api/memories/section` returned it (max 50000 chars). An empty string means the section was empty. When it differs from the section now, the save is refused with 409 |
| `date` | `string` | No | `YYYY-MM-DD` for daily files; omit for MEMORY.md. Only letters, digits, `.`, `_` and `-` are accepted |
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Response:**

```json
{ "ok": true, "result": { "updated": true, "file": "2025-02-15.md", "section": "Preferences" } }
```

`file` is `MEMORY.md` or the daily file name. Broadcasts a `memory.changed` SSE event (`action: "update"`).

**Errors:**

| Status | Body `error` | Condition |
|--------|--------------|-----------|
| 400 | First validation message, for example `Title is required` or `Content too long` | Invalid body |
| 400 | `Invalid filename` | Invalid `date` |
| 400 | `Invalid agentId` | Invalid `agentId` |
| 404 | `File not found` or `Section not found` | Missing file or section |
| 409 | `Section changed since you opened it` | `baseContent` no longer matches the section. The file is left as it is |
| 422 | the gateway's reason | The workspace is on the gateway and the gateway refused the write (for example a content check, a size limit, or the file changed since it was read) |
| 500 | `Failed to update memory section` | Write failed |

A request body that is not valid JSON returns 500 with `{ "error": "Internal server error" }`.

### `DELETE /api/memories`

Deletes a memory entry from the file.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "query": "Prefers dark mode",
  "type": "item"
}
```

```json
{
  "query": "Worked on API docs",
  "type": "daily",
  "date": "2025-02-15"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `query` | `string` | Yes | Text to find (1 to 1000 chars). For items, matched exactly against the bullet text with bold markers and backticks removed. For sections, the section title. For a daily file with no `## ` heading, the `text` of its `daily` entry |
| `type` | `"section" \| "item" \| "daily"` | No | What to delete. `section` and `daily` remove the heading and all its content; for a daily file with no `## ` heading, `daily` removes the whole file. Default: `item` |
| `section` | `string` | No | For items: only look in the section with this title (max 200 chars) |
| `date` | `string` | No | `YYYY-MM-DD`. Selects the daily file for `type: "daily"` and is ignored for other types. Without it, a `daily` request searches `MEMORY.md` |
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

An `item` delete removes one line: the first bullet or numbered line in `MEMORY.md` that matches `query`, in the section `section` when that is sent. A `section` delete takes the first section with that title.

**Response:**

```json
{ "ok": true, "result": { "deleted": 1, "source": "file", "file": "MEMORY.md", "type": "item" } }
```

`deleted` is always `1`. `file` is `MEMORY.md`, or the daily file name for `type: "daily"`. Broadcasts a `memory.changed` SSE event (`action: "delete"`).

**Errors:**

| Status | Body `error` | Condition |
|--------|--------------|-----------|
| 400 | First validation message, for example `Query is required` or `Query too long` | Invalid body |
| 400 | `Invalid agentId` | Invalid `agentId` |
| 404 | `Memory not found in MEMORY.md` or `Memory not found in memory/<date>.md` | Nothing matched, the file is missing, or `date` is invalid |
| 409 | `MEMORY.md changed while it was being saved. Try again.` | The workspace is on the gateway and the file changed during the save. Nothing was deleted |
| 422 | `The file is not valid UTF-8, so saving would change other parts of it. Nothing was saved.` | The file has bytes that are not UTF-8 |
| 422 | the gateway's reason | The workspace is on the gateway and the gateway refused the write (for example a content check or a size limit) |
| 500 | `Failed to delete memory` | Unexpected error |

A request body that is not valid JSON returns 500 with `{ "error": "Internal server error" }`.

---

## Gateway

### `GET /api/gateway/models`

Returns the models the model picker offers. Nerve asks the gateway's `models.list` RPC first (`includeDetails: true`, 15 second timeout), so the list covers every model enabled on the gateway, not only those named in the OpenClaw config. The config only enriches those rows (aliases and roles), and a missing or unreadable config does not hide models the gateway reports. The endpoint falls back to the config alone when the gateway is unreachable or predates `models.list`, when it answers with no models, or when every row it sends has `available: false`. The config file is `OPENCLAW_CONFIG_PATH` if set, otherwise `~/.openclaw/openclaw.json`.

**Rate limit:** General (60/min)

**Query parameters:**

| Parameter | Description |
|-----------|-------------|
| `agentId` | Optional. Scopes the catalog to one OpenClaw agent: Nerve passes it to `models.list`, as the Control UI does. Without it the gateway answers for its default agent. An id that is not an OpenClaw agent id (letters, digits, `-` and `_`, up to 64 characters) returns 400 with `{ "models": [], "error": "Invalid agentId", "source": "gateway" }` |

The chat header asks for the open room's agent. It matters for native-agent models such as `acp-antigravity/gemini-4-neon`: OpenClaw finds those separately for each agent, starts looking only when `models.list` is asked for that agent, and answers that first request before it has finished, so they appear in a later answer. Until then a `sessions.patch` that picks one for that agent's sessions fails with `Unknown provider "acp-antigravity"`.

**Response:**

```json
{
  "models": [
    {
      "id": "anthropic/claude-sonnet-4-20250514",
      "label": "sonnet",
      "provider": "anthropic",
      "name": "Claude Sonnet 4",
      "alias": "sonnet",
      "providerName": "Anthropic",
      "runtime": { "id": "claude-cli", "label": "Claude Code" },
      "configured": true,
      "role": "primary",
      "available": true,
      "tags": ["default", "configured"],
      "thinkingLevels": [{ "id": "off" }, { "id": "low" }, { "id": "high", "label": "High" }],
      "thinkingDefault": "low"
    }
  ],
  "error": null,
  "source": "gateway"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `models` | `array` | With `source: "gateway"`, the gateway's rows in the order it sent them, without duplicate ids and without rows marked `available: false`. With `source: "config"`, the primary and fallbacks from `agents.defaults.model`, then the remaining `agents.defaults.models` allowlist entries sorted by id |
| `models[].id` | `string` | Full model id, `provider/model`. The gateway's bare id is prefixed with its provider |
| `models[].label` | `string` | The alias if one is set, otherwise (gateway source) the row's `name`, otherwise the model id without the provider prefix |
| `models[].provider` | `string` | The row's provider. For config entries, the part of the id before the first `/` |
| `models[].name` | `string` | Gateway source only: the row's `name`, sent when `label` shows an alias instead. The pickers read the name, with the alias after it as a hint |
| `models[].alias` | `string` | Only present when an alias is set: the config's `alias` for the model, else the gateway row's |
| `models[].providerName` | `string` | Gateway source only: the provider's display name from the row (such as `OpenCode Go`) |
| `models[].runtime` | `{ id, label }` | Gateway source only, when the row carries an `agentRuntime`: the harness that runs the model. `id` is the gateway's runtime id (`claude-cli`, `codex`, `openclaw`, `acp-antigravity`), `label` what a person reads: `Claude Code`, `Codex`, `GitHub Copilot`, `Muse`, `Antigravity`, another runtime named from its id, and for the built-in `openclaw` loop the provider's name (`OpenCode Go`), because the provider is what tells those rows apart |
| `models[].configured` | `boolean` | Gateway source: `true` when the gateway tags the model `configured`, when it is the primary or a fallback, or when the config's allowlist names it; `false` for a model the gateway offers that none of these covers. Config source: always `true` |
| `models[].role` | `"primary" \| "fallback" \| "allowed"` | Gateway source: from the config's primary and fallbacks and the gateway's `default` and `fallback` tags, otherwise `allowed`. Config source: primary, fallbacks, then the allowlist |
| `models[].available` | `boolean` | Gateway source only, when the row carries it. Rows with `false` are left out, so it is `true` when present |
| `models[].tags` | `string[]` | Gateway source only: the row's tags (such as `default`, `configured`), when it has any |
| `models[].thinkingLevels` | `array` | Gateway source only: the thinking levels this model supports, as `{ id, label? }` with lower-cased, de-duplicated ids. Entries that are not valid level ids are dropped, and the field is absent when none is left |
| `models[].thinkingDefault` | `string` | Gateway source only: the level an unset thinking level resolves to for this model, lower-cased |
| `error` | `string \| null` | `null` for the gateway source. For the config source `"Could not read OpenClaw config."` or `"No models configured in OpenClaw config."`, otherwise `null` |
| `source` | `"gateway" \| "config"` | Which of the two answered |

When the config fallback is used and the config cannot be read, or no models are configured, the endpoint still returns 200 with an empty `models` array and the matching `error` string.

**How the pickers read a row.** The chat header's model select, the New agent dialog and the cron dialog all show `<Harness> - <Model name>`, with the alias after it as a hint (`Claude Code - Claude Opus 5.5 (opus)`), so the same name offered by two harnesses reads differently (`Claude Code - Claude Haiku 5.5`, `OpenCode Go - Claude Haiku 5.5`). The harness is `runtime.label`; a row without one (the config fallback) shows its provider instead. This is display text only: choosing an option sends the row's `id`, and a session's model is still matched against `label`. If two rows would still read alike, the id follows the text in brackets.

**Picking a native-agent model.** A row whose `runtime.id` is its own `provider` (`acp-antigravity`) runs in a native agent. The header switches the chat with `sessions.patch { key, model }`, as the Control UI does. While the gateway is still finding that agent's models it answers `Unknown provider`; the header then asks for the agent's catalog and tries again after 1.5, 3 and 5 seconds before saying the model is not available to the agent yet. When the native agent cannot run under the chat's permissions the gateway refuses with `AGENT_RUNTIME_RESTRICTED`; if its details allow it, the header asks "Use <runtime>'s native permissions?" and on Continue sends the Control UI's guarded patch (`nativeRuntimeConsent`, `permissionMode: "full"`, `sandboxMode: "off"` and the `expected*` fields from the refusal) for that chat alone. Any other refusal is shown as the gateway's reason with a **New chat on <model>** button, which creates a chat with the same agent on that model (`sessions.create` under the agent's main session) and opens it. A refused native-agent pick never falls back to the same model name on another harness or to `POST /api/gateway/session-patch`, and no fallback moves a chat onto a native agent.

### `GET /api/gateway/session-info`

Returns a session's model and thinking level.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Default | Description |
|-------|---------|-------------|
| `sessionKey` | preferred root session | Session identifier. When omitted, Nerve picks `agent:main:main` if the gateway lists it, otherwise the first top-level `agent:<id>:main` session, otherwise the first listed session |

**Response:**

```json
{
  "model": "anthropic/claude-opus-4-6",
  "thinking": "medium"
}
```

Both fields are optional and omitted when unknown, so the response can be `{}`. `thinking` is lower-cased. The status is always 200.

Resolution order: per-session data from the gateway's `sessions_list` tool, then the gateway's global `session_status` tool (defaults, not per-session values).

### `POST /api/gateway/session-patch`

HTTP fallback for **model changes** when the frontend cannot apply `sessions.patch` over WebSocket. Thinking-only changes are not supported here.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "sessionKey": "agent:main:main",
  "model": "anthropic/claude-sonnet-4-20250514",
  "thinkingLevel": "high"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `sessionKey` | `string` | No | Target session (max 200 characters). If omitted, Nerve picks a preferred active root session, as in `session-info` |
| `model` | `string` | No | Model to apply via the gateway's `session_status` tool (max 200 characters) |
| `thinkingLevel` | `string \| null` | No | Accepted by the schema (max 50 characters), but not applied by this HTTP fallback |

**Response:**

```json
{ "ok": true, "model": "anthropic/claude-sonnet-4-20250514" }
```

**Behavior notes:**
- Thinking changes belong on WebSocket RPC `sessions.patch`, alongside other session metadata and settings updates.
- A request with `thinkingLevel` (even `null`) and no `model` returns **501**.
- If both `model` and `thinkingLevel` are sent, the model change is applied and the thinking change is ignored.
- If `sessionKey` is omitted and no active root session is found, the endpoint returns **409** before looking at the other fields.

**Errors:** every error body has the shape `{ "ok": false, "error": "..." }`.

| Status | Condition |
|--------|-----------|
| 400 | Invalid JSON (`Invalid JSON body`) or a schema violation (first issue message) |
| 409 | No active root session available (`No active root session available. Provide sessionKey explicitly.`) |
| 501 | Thinking-only change (`Thinking level changes are only supported via WebSocket RPC`) |
| 502 | The model change failed (`Model change failed: <reason>`) |

### `GET /api/model-settings`

Every model and effort an operator can set, for Models in Settings: everyone's defaults, each agent's default, main chat and subagents, and the crons that run an agent. Nothing else from the config, no prompt and no account leaves the server.

**Rate Limit:** General (60/min)

**Response:**

```json
{
  "ok": true,
  "everyone": { "main": { "model": "anthropic/claude-opus-5-6", "effort": "high" }, "sub": { "model": null, "effort": null } },
  "agents": [
    {
      "id": "main",
      "name": "Kim",
      "main": { "model": null, "effort": "xhigh" },
      "sub": { "model": null, "effort": null },
      "chat": { "key": "agent:main:main", "model": "anthropic/claude-sonnet-5-6", "effort": null },
      "modelEfforts": {}
    }
  ],
  "crons": [
    { "id": "…", "name": "Daily brief", "agentId": "main", "model": null, "effort": "low", "enabled": true, "running": false, "lastStatus": "ok", "schedule": { "kind": "cron", "expr": "0 9 * * *", "tz": "Europe/Istanbul" }, "nextRunAtMs": 1797922800000 }
  ],
  "otherCrons": 2,
  "models": [{ "id": "anthropic/claude-opus-5-6", "label": "opus", "name": "Claude Opus 5.6", "runtime": { "id": "claude-cli", "label": "Claude Code" }, "levels": ["low", "medium", "high"], "agents": ["main"] }],
  "modelEfforts": { "anthropic/claude-haiku-5-5": "low" },
  "settled": true,
  "partial": false
}
```

- `model` and `effort` are what that place sets itself; `null` follows its default. An agent's default follows everyone's, its main chat follows the agent's, its subagents follow everyone's subagents and then the chat that starts them. A cron takes the model of its agent's subagents before the agent's default, and its effort from the agent's default. That is OpenClaw's own order.
- `chat` is `null` for an agent without a main chat, and `crons` is `null` on a gateway without `cron.list`. `otherCrons` counts the active crons that run no agent.
- `models[].agents` is there only when not every agent can use the model. `models[].thinkingDefault` is the model's own default effort; it is left out while the config sets one, because the gateway then reports that instead. `modelEfforts` are efforts the config sets for single models (`models.<ref>.params.thinking`), which come before everyone's default effort.
- `settled: false` means the gateway is still finding models or Nerve is reading a newer catalog: ask again in a few seconds.
- `partial: true` means the gateway held config values back because Nerve's connection has no admin access.

A gateway without `config.get`, `models.list` or `sessions.describe` gets the typed `gateway_unsupported` body.

### `POST /api/model-settings`

Save a list of changes. Each says what the page showed (`from`) and what the place should become (`to`), so nothing somebody else set meanwhile is overwritten, and each gets its own answer: one that fails does not stop the others.

**Request Body:**

```json
{
  "changes": [
    { "target": { "kind": "main", "agentId": null }, "from": { "model": "anthropic/claude-opus-5-6", "effort": "high" }, "to": { "model": "anthropic/claude-sonnet-5-6", "effort": "high" } },
    { "target": { "kind": "cron", "id": "…" }, "from": { "model": null, "effort": "low" }, "to": { "model": null, "effort": null } }
  ]
}
```

`target` is `{ "kind": "main" | "sub", "agentId": string | null }` (`null` is everyone), `{ "kind": "chat", "agentId": string }` or `{ "kind": "cron", "id": string }`. A model is a `provider/model` ref without an account: the account a place is pinned to (`model@profile`) is kept while it serves the new model.

**Response:** `{ "ok": true, "results": [...] }`, one per change in the order sent: `{ "ok": true, "note"?: string, "now"?: { "model", "effort" } }`, or `{ "ok": false, "code": "changed" | "refused" | "failed", "error": string }`.

- `now`: what the place holds when that is not word for word what was asked for. The gateway stores a chat's pick of its agent's default model as following it. Use it as `from` to undo the change.
- `changed`: the place no longer held `from`. Read again and decide again.
- `refused`: the agent cannot use the model, the model does not offer the effort, or the gateway would have to restart for the change.
- `failed`: the gateway's own error. What the gateway shows afterwards decides, so a write whose answer was lost still counts as saved.

All config changes of one request go out as one `config.patch`, which OpenClaw takes a few seconds over. Crons (`cron.update`) are saved beside it, except one whose effort has to fit a model it follows: like the main chats (`sessions.patch`), it waits until the config is in force. A place that goes back to the model it had before its last save here gets back exactly what it held, its account included. Without `config.patch` on the gateway the answer is **501**.

### `POST /api/gateway/restart`

Restarts the OpenClaw gateway service with `openclaw gateway restart` (15-second timeout), then waits 2 seconds and checks `openclaw gateway status` up to 8 times, 1 second apart, until it reports `Runtime: running` and the gateway port accepts a TCP connection.

**Rate limit:** Restart (3/min)

**Response:**

```json
{ "ok": true, "output": "Gateway restarted successfully" }
```

**Errors:** 500 with `{ "ok": false, "output": "..." }` when the restart command fails, or when the gateway is not running and listening after the retries (`output` then holds the last status text).

---

## Sessions

### `GET /api/sessions/hidden`

Returns hidden cron-like sessions (keys that match `agent:<id>:cron:<job>` or `agent:<id>:cron:<job>:run:<run>`) from the gateway's `sessions.json`, sorted by recent activity. Used to surface session metadata that is not part of the normal active session tree.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Default | Description |
|-------|---------|-------------|
| `activeMinutes` | `1440` | Include sessions updated within the last N minutes. Non-positive or non-numeric values fall back to the default |
| `limit` | `200` | Maximum results. Clamped to `2000` |

**Response:**

```json
{
  "ok": true,
  "sessions": [
    {
      "key": "agent:main:cron:daily:run:abc",
      "sessionKey": "agent:main:cron:daily:run:abc",
      "id": "123e4567-e89b-12d3-a456-426614174000",
      "label": "daily summary",
      "displayName": "daily summary",
      "updatedAt": 1708100000000,
      "model": "openai/gpt-5",
      "thinking": "medium",
      "thinkingLevel": "medium",
      "totalTokens": 1234,
      "contextTokens": 456,
      "parentId": "agent:main:cron:daily"
    }
  ]
}
```

`parentId` is the cron job session for a run (`...:cron:<job>`) and `agent:<id>:main` for a job session.

This reads the main agent's `sessions.json`, for older gateways that leave cron sessions out of `sessions.list`. Current OpenClaw keeps sessions in a database, writes no such file and lists cron sessions itself. When the file does not exist (that case, or a remote gateway) the endpoint returns `{ "ok": true, "sessions": [], "storeMissing": true, "remoteWorkspace": true }` without logging, and the UI asks again only after five minutes. Any other read or parse failure returns `{ "ok": true, "sessions": [] }`.

### `GET /api/sessions/runtime`

Returns the model and thinking level a session actually runs with, recovered from the session store and the start of its transcript. The gateway's session listing can omit them, especially after a reload.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Required | Description |
|-------|----------|-------------|
| `sessionKey` | Yes | Session key. The agent is taken from the `agent:<id>:` prefix, and the matching agent's `sessions.json` is read |

**Response:**

```json
{ "ok": true, "model": "openai/gpt-5", "thinking": "medium", "missing": false }
```

| Field | Type | Description |
|-------|------|-------------|
| `model` | `string \| null` | The first `model_change` entry in the first 20 transcript lines, else the model stored for the session |
| `thinking` | `string \| null` | The first `thinking_level_change` entry in the first 20 transcript lines, else the stored level (lower-cased) |
| `missing` | `boolean` | `true` when the session is not in the store or its transcript file cannot be found. Stored values are still returned |

**Errors:** 400 `{ "ok": false, "error": "sessionKey is required" }`. An agent id in the key that is not a valid agent id (lowercase letters, digits, hyphens and underscores) is not caught and returns 500 `{ "error": "Internal server error" }`.

### `GET /api/sessions/:id/model`

Reads the model and thinking level used by a session from its transcript. This is mainly for cron-run sessions where gateway session listings may only expose the parent agent's default model. Deleted one-shot cron transcripts (`<id>.jsonl.deleted*`) are also found.

**Rate limit:** General (60/min)

**Path parameters:**

| Param | Description |
|-------|-------------|
| `id` | Session UUID |

**Query parameters:**

| Param | Default | Description |
|-------|---------|-------------|
| `agentId` | `main` | Agent whose sessions directory holds the transcript |

**Response:**

```json
{ "ok": true, "model": "openai/gpt-5", "thinking": "medium", "missing": false }
```

If the transcript cannot be found, the endpoint returns 200 with `{ "ok": true, "model": null, "thinking": null, "missing": true }`. Fields are read as for `/api/sessions/runtime`.

**Errors:** 400 `{ "ok": false, "error": "Invalid session ID" }` if `id` is not a valid UUID. An `agentId` that is not a valid agent id is not caught and returns 500 `{ "error": "Internal server error" }`.

### `GET /api/sessions/media`

Returns an image that chat history left out of a message. On current OpenClaw, `chat.history` puts an `artifactId` on each omitted image, and the server downloads the image from the gateway with `artifacts.download`. The gateway answers with the bytes (an image held in the transcript) or with a short-lived URL on its own origin (managed media), which the server then fetches without any gateway credential, accepting only images up to 12 MiB. Without an `artifactId` (older OpenClaw), the server looks the session up in the main agent's `sessions.json`, opens its transcript, and returns the image block at the given index of the message with the given timestamp.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `sessionKey` | `string` | Yes | Session key. Without `artifactId`, it must be present in `sessions.json` |
| `timestamp` | `number` | Yes | `timestamp` of the transcript message |
| `imageIndex` | `integer` | No | Zero-based index among the message's image blocks. Default `0` |
| `artifactId` | `string` | No | The gateway's id for an omitted image: `artifact_transcript_image_` or `artifact_managed_image_` followed by base64url characters (a managed id ends in a UUID), at most 8192 characters. When present, the image is downloaded from the gateway and `sessions.json` is not read |

**Response:** the raw image bytes, with `Content-Type` set to the recorded MIME type (lower-cased, parameters removed), `X-Content-Type-Options: nosniff`, `Content-Disposition: inline; filename="message-<timestamp>-image-<index>.<ext>"`. Only `image/png`, `image/jpeg`, `image/gif`, `image/webp` and `image/avif` are served. The handler sets `Cache-Control: private, no-cache`; the API cache middleware preserves a route's non-public cache header, so clients receive that value and must revalidate protected media.

**Errors:** all bodies have the shape `{ "ok": false, "error": "..." }`.

| Status | `error` | Condition |
|--------|---------|-----------|
| 400 | `Invalid media lookup params` | Missing `sessionKey`, non-numeric `timestamp`, `imageIndex` that is not a non-negative integer, or an `artifactId` with the wrong form or more than 8192 characters |
| 404 | `Unknown session key` | Without `artifactId`: the key is not in `sessions.json`, or `sessions.json` does not exist |
| 404 | `Transcript not found` | No transcript file for the session |
| 404 | `Image not found` | No such message, image block, or image data, or the gateway has no such artifact |
| 415 | `Not a supported image type` | The recorded MIME type is not one of the five raster types |
| 500 | `Failed to load media` | Without `artifactId`: `sessions.json` exists but cannot be read or parsed |
| 502 | `Gateway unavailable` | With `artifactId`: the gateway could not be reached or failed the `artifacts.download` call |

### `POST /api/sessions/spawn-subagent`

Starts a subagent under a root session and monitors it. The server owns the lifecycle: the client only asks for the spawn and then switches focus to the returned session.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "parentSessionKey": "agent:main:main",
  "task": "Summarize the open pull requests",
  "label": "PR summary",
  "model": "anthropic/claude-sonnet-4-20250514",
  "thinking": "medium",
  "cleanup": "keep"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `parentSessionKey` | `string` | Yes | Top-level root session key, `agent:<id>:main` |
| `task` | `string` | Yes | Prompt for the subagent (1 to 50000 characters) |
| `label` | `string` | No | Display label (max 500 characters) |
| `model` | `string` | No | Model override (max 200 characters) |
| `thinking` | `string` | No | Thinking level (max 20 characters) |
| `cleanup` | `"keep" \| "delete"` | No | What to do with the child session after it reports back. Default `"keep"` |

**Response:**

```json
{
  "ok": true,
  "sessionKey": "agent:main:subagent:5b0e9c2e-0000-4000-8000-000000000000",
  "runId": "run-123",
  "mode": "direct"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `sessionKey` | `string` | Key of the new child session |
| `runId` | `string` | Run id of the first turn. Only present in `direct` mode |
| `mode` | `"direct" \| "marker"` | `direct`: Nerve created the child with the gateway's `sessions.create` and sent the task with `sessions.send`. `marker`: the gateway does not support those methods, so Nerve sent a `[spawn-subagent]` message to the parent session and waited (up to 60 seconds) for the new child to appear |

After the spawn the server polls the child session every 5 seconds (for about an hour). When the child finishes, fails, times out or is interrupted, the server sends a completion report to the parent session straight away; a timeout or an interruption is reported as a failed run with its real reason. When the operator stops the child, no report is sent. With `cleanup: "delete"` the child session and its transcript are deleted once the report was sent, or right away after a stop.

**Errors:** all bodies have the shape `{ "ok": false, "error": "..." }`.

| Status | Condition |
|--------|-----------|
| 400 | Invalid JSON (`Invalid JSON body`) or a schema violation (`<field>: <message>`, joined with `; `) |
| 500 | The spawn failed (gateway error, or `Timed out waiting for the new subagent session to appear` in `marker` mode) |

---

## Desk

The Desk's routes keep the page's first name: `/api/attention/...`.

### `POST /api/attention/summaries`

"What happened" summaries of agent threads for the Desk's cards, Start here and Today's chats, with the question each thread puts to the operator. For each session key Nerve reads the thread with `chat.history` (last 40 messages) and returns a cached summary when the newest user or assistant text message is unchanged. Otherwise it starts a one-shot model run in the background (gateway `agent` with `modelRun: true` and `promptMode: "none"` in a throwaway explicit session, so the summarized thread gets nothing) and answers `pending`; poll again. The same run writes the summary and judges the `ask`: the question the agent's newest message puts to the operator, in one sentence, or none. At most two summaries run at once, each is cut off after 90 seconds, and a failed one is retried after 5 minutes. A thread that keeps changing is summarized again at most once a minute; until then it answers `pending` with the previous text. The model is `NERVE_ATTENTION_SUMMARY_MODEL`, or the thread agent's default model when it is unset. Ready summaries are kept in `${NERVE_DATA_DIR:-~/.nerve}/attention/summaries.json`.

**Request body:**

```json
{ "sessionKeys": ["agent:main:subagent:abc"] }
```

Each key is 1 to 512 characters and at most 80 keys are accepted; more, or any other body shape, is `400` with `{ "error": "Expected { sessionKeys: string[] }" }`. Duplicates are dropped and the first 50 distinct keys are answered; later keys are missing from the response.

**Response:**

```json
{
  "summaries": {
    "agent:main:subagent:abc": {
      "status": "ready",
      "text": "You asked for a retry fix. The agent patched it and it waits for your review.",
      "updatedAt": 1795856335163,
      "lastSpeaker": "agent",
      "lastAt": 1795856330000,
      "judged": true,
      "ask": "Should the retry fix be merged?"
    }
  }
}
```

| Field | Description |
|-------|-------------|
| `status` | `ready`; `pending` (being summarized, or summarized again too soon after the last text; `text` holds the previous summary, if any); `error` (the thread could not be read, or the last run failed, and there is no earlier summary: with one, the answer is `ready` with that text); `empty` (no user or assistant text yet) |
| `text`, `updatedAt` | The summary and when it was written (ms). Absent until the first one exists |
| `lastSpeaker` | `"operator"` or `"agent"`: who wrote the thread's newest user or assistant text message. Read from the history on every request, never cached, so it is present on every answer built from a read thread, `pending` ones included |
| `lastAt` | When that message was written (ms), when the history carries a time |
| `judged` | `true` when `text` and `ask` were written for the thread's newest message. Without it the text may be older than the thread, and no ask can be read from it |
| `ask` | Only with `judged: true` and `lastSpeaker: "agent"`: the question the agent's newest message puts to the operator, in one sentence. Absent when it asks nothing. The board treats a chat as waiting on the operator when the agent spoke last and `ask` is set |

**Rate limit:** General (60/min)

---

### `POST /api/attention/day-summary`

The paragraph at the top of the Desk's Today digest: at most two plain sentences about the day so far, from the day's compact facts the client sends. The facts are fingerprinted; the same facts return the cached text. New facts start a background one-shot model run (the same `agent` call and `NERVE_ATTENTION_SUMMARY_MODEL` as the thread summaries, run as the main agent in a throwaway explicit session) and answer `pending`; poll again. The prompt asks for 45 words at most, and the text is cut after its second sentence (and at 360 characters) whatever the model wrote. Within 10 minutes of the last text, changed facts still answer `ready` with that text, and the next request after the interval writes a new one. A change in what waits on the operator, what is failing, how many tasks were done or merged, how many cron jobs fail or which sources could not be read writes a new text at once. A failed run is retried after 5 minutes; until then the answer is `error` when no text exists, otherwise `ready` with the last text. Texts are kept per day in `${NERVE_DATA_DIR:-~/.nerve}/attention/day-summary.json`, the newest 14 days.

**Request body:**

```json
{
  "facts": {
    "day": "2026-11-28",
    "counts": { "sessions": 9, "done": 7, "merged": 6, "cronFailed": 1 },
    "waiting": ["Kim asks whether to merge the retry fix"],
    "failing": ["Nightly backup: exit code 1"],
    "done": ["18:36 PR #458 merged (Render flow visualizations in chat)", "16:33 Task done: Address PR 452 findings"],
    "chats": ["Linus, cli", "Kim, telegram, needs reply (Review)"],
    "missing": []
  }
}
```

| Field | Description |
|-------|-------------|
| `day` | The viewer's day key, `YYYY-MM-DD`. The page keeps the previous day's until 04:00 local |
| `counts` | `sessions`, `done`, `merged` and `cronFailed` (cron jobs whose latest run failed), each an integer from 0 to 1,000,000. `cronOk` is accepted for older pages and ignored |
| `waiting`, `failing` | Optional, at most 40 lines each: what waits on the operator, and what is failing now with its error. Older pages leave them out |
| `done`, `chats` | At most 60 lines each: what got done (newest first), and one line per session active today |
| `missing` | At most 8 names (40 characters each) of sources the client could not read; the model is told not to guess about them |

Every line is at most 300 characters. A body outside these limits is `400` with `{ "error": "Expected { facts }" }`.

**Response:**

```json
{ "summary": { "status": "ready", "text": "Kim is waiting on your review of the retry fix. The nightly backup is failing.", "updatedAt": 1795856335163 } }
```

`status` is `ready`, `pending` (being written; `text` holds the previous text for the day, if any) or `error` (the last run failed and no text exists yet). `stale: true` accompanies a `ready` text that was written for older facts that matter (what waits, fails or got done) and cannot be rewritten yet because a failed run is backing off; the page shows it as the previous reading, as it does for `pending`.

**Rate limit:** General (60/min)

---

### `GET /api/attention/activity`

The facade's data: per agent, how many assistant and tool entries its transcripts hold in each hour of the working day. Counts only, never message content.

**Query:** `start`, the start of the working day in milliseconds. The page sends 04:00 local (04:00 yesterday before 04:00 today), which only the browser knows. It must be a positive number, otherwise `400` with `{ "error": "Expected ?start=<the working day start in ms>" }`.

Nerve lists the sessions (`sessions.list`, up to 1000) and keeps those active since `start`, leaving out cron runs and its own one-shot model runs (keys containing `:cron:` or `:explicit:`). It reads the newest 1000 entries of each with `sessions.usage.logs` (three at a time) and counts the ones whose role is `assistant`, `tool` or `toolResult` in the 24 hours from `start`. A session whose last activity is unchanged is not read again.

**Response:**

```json
{
  "agents": [
    { "agentId": "linus", "hours": [0, 0, 0, 0, 0, 0, 3, 12, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "coveredFrom": null }
  ]
}
```

| Field | Description |
|-------|-------------|
| `agents` | One row per agent with activity, sorted by `agentId`. An agent's sessions are added together |
| `agents[].hours` | 24 counts; index 0 is the hour that starts at `start` |
| `agents[].coveredFrom` | `null` when the whole day is known. Otherwise a time (ms): a transcript was cut off at its newest 1000 entries, or a session could not be read, and the hours before it are unknown, not quiet. With several such sessions the latest time stands |

`502` with `{ "error": "..." }` when the session list cannot be read.

**Rate limit:** General (60/min)

---

### `GET /api/attention/later`

The items the operator parked with Later on the Desk. Nerve keeps them so a Later set on the phone also holds on desktop, in memory and in `${NERVE_DATA_DIR:-~/.nerve}/attention/later.json`. An entry names the board item by its `key` and says when it comes back: `wake: "time"` at `until` (ms), or `wake: "change"` when the item shows anything newer than `stamp`, its newest activity when it was parked. The server stores the entry; the board does the comparing. The Desk's Dismiss is also kept here, as a change entry whose `stamp` is `Number.MAX_SAFE_INTEGER`: nothing the same item does is newer, so only a new item (a new key) comes up, and the board reads such an entry as dismissed, not as later. A review's dismissal is kept under its item key with `:v<task version>` added.

**Response:**

```json
{
  "later": [
    { "key": "<item key>", "wake": "time", "until": 1795860000000, "parkedAt": 1795856400000 },
    { "key": "<item key>", "wake": "change", "stamp": 1795856335163, "parkedAt": 1795856400000 }
  ]
}
```

Oldest parked first. A time entry stays listed for three days after its `until`, and a change entry for a week after it was parked; then it expires. At most 500 entries are kept, the oldest going first.

**Rate limit:** General (60/min)

---

### `POST /api/attention/later`

Parks an item, replacing any entry its key had.

**Request body:** `{ "key": "<item key>", "wake": "time", "until": 1795860000000 }` or `{ "key": "<item key>", "wake": "change", "stamp": 1795856335163 }`.

| Field | Type | Description |
|-------|------|-------------|
| `key` | `string` | The board item's key, 1 to 1,024 characters |
| `wake` | `"time" \| "change"` | When it comes back |
| `until` | `number` | Required for `time`: when, in ms. It must be in the future and within a week |
| `stamp` | `number` | Optional for `change`: the item's newest activity (ms) when it was parked |

**Response:** `{ "entry": { "key": "...", "wake": "time", "until": 1795860000000, "parkedAt": 1795856400000 } }`.

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "error": "Expected { key, wake: 'time', until } or { key, wake: 'change', stamp? }" }` | Invalid body |
| 400 | `{ "error": "until must be in the future" }` | A `time` entry whose `until` has passed |
| 400 | `{ "error": "until must be within a week" }` | `until` is more than a week ahead |

**Rate limit:** General (60/min)

---

### `DELETE /api/attention/later`

Brings an item back: `?key=<item key>`. The entry does not go; it wakes now, as a time entry whose time has come, and stays listed until it expires.

**Response:** `{ "ok": true, "removed": true }`. `removed` is `false` when the key was not parked, or its time had already come.

`400` with `{ "error": "Expected ?key=<item key>" }` when `key` is missing or empty.

**Rate limit:** General (60/min)

---

### `GET /api/attention/seen`

The Desk items the operator marked seen, kept by Nerve beside the Later list so a failure marked seen on the phone also leaves Failing on desktop. The board reads the list when it opens, every two minutes while it is on screen and the page is visible, when the page or window comes back, and on Refresh, and joins it to the keys its own browser holds. Keys are kept in `${NERVE_DATA_DIR:-~/.nerve}/attention/seen.json`, the newest 500.

**Response:**

```json
{ "seen": ["tasks:f1:task-failed:1795856335163", "crons:c1:cron-failed:2026-11-28T09:00:00.000Z"] }
```

`seen` lists board item keys, oldest first. A failure's key names its run, so a job failing again is a new item and does not arrive already seen.

**Rate limit:** General (60/min)

---

### `POST /api/attention/seen`

Marks board items seen. A key marked again becomes the newest, so nothing is listed twice, and once more than 500 are kept the oldest go first. Nothing un-sees a key.

**Request body:**

```json
{ "keys": ["tasks:f1:task-failed:1795856335163"] }
```

One to 500 keys of at most 1024 characters each; anything else answers 400.

**Response:**

```json
{ "ok": true }
```

**Rate limit:** General (60/min)

---

## Channels

### `GET /api/channels`

Lists the messaging channels configured in OpenClaw (for example `whatsapp` or `discord`); the cron form uses it to offer delivery channels. Reads the keys of `channels` in the OpenClaw config and leaves out `webchat`. The config is parsed as JSON5, like OpenClaw does (comments and trailing commas are fine), and found at `OPENCLAW_CONFIG_PATH` when that is set, else at `~/.openclaw/openclaw.json`. A good answer is cached for 5 minutes.

**Rate limit:** General (60/min)

**Response:**

```json
{ "channels": ["whatsapp", "discord"] }
```

If the config file has no `channels` object, the response is `{ "channels": [] }` and is cached like any other answer. If the config file cannot be read or parsed (for example when the gateway runs on another machine and has no config here), the response is `{ "channels": [] }` for that request only and is not cached, so the next request reads the file again.

---

## Workspace files

Workspace file routes read and write a fixed set of top-level agent files. They accept an optional `agentId` scope. If omitted, Nerve uses the `main` workspace.

**Workspace selection.** `agentId` is trimmed. An empty value or `main` selects the main workspace, which is the directory that contains `MEMORY_PATH` (default `~/.openclaw/workspace`). Any other id must match `^[a-z0-9][a-z0-9_-]{0,63}$` (lowercase letters, digits, hyphens and underscores, 1 to 64 characters, starting with a letter or digit; this is the id rule OpenClaw uses, so `code_reviewer` is valid). It maps to the `workspace` configured for that agent in the OpenClaw config (`agents.entries.<agentId>`, or `agents.list[]` in configs older than OpenClaw 2026.9; when `agents.entries` is present, `agents.list` is not read, as in OpenClaw), otherwise to `<agents.defaults.workspace>/<agentId>`, otherwise to `workspace-<agentId>` in OpenClaw's state directory (`~/.openclaw` unless `OPENCLAW_STATE_DIR`, `OPENCLAW_PROFILE` or `OPENCLAW_HOME` moves it). An invalid id returns 400 with `{ "ok": false, "error": "Invalid agent id: <id>" }`. The File browser routes use the same rule.

**Remote workspaces.** A workspace counts as remote when `NERVE_WORKSPACE_REMOTE=true`, or when its directory does not exist on the machine running Nerve (the check is cached for 60 seconds per directory). Remote files are read and written through the gateway RPC methods `agents.files.list`, `agents.files.get` and `agents.files.set`, and responses carry `"remoteWorkspace": true`.

**Valid keys:**

| Key | File |
|-----|------|
| `soul` | `SOUL.md` |
| `tools` | `TOOLS.md` |
| `identity` | `IDENTITY.md` |
| `user` | `USER.md` |
| `agents` | `AGENTS.md` |
| `heartbeat` | `HEARTBEAT.md` |
| `chatPathLinks` | `CHAT_PATH_LINKS.json` |

### `GET /api/workspace`

Lists the workspace file keys and whether each file exists in the selected workspace.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Response:**

```json
{
  "ok": true,
  "files": [
    { "key": "soul", "filename": "SOUL.md", "exists": true },
    { "key": "tools", "filename": "TOOLS.md", "exists": true },
    { "key": "identity", "filename": "IDENTITY.md", "exists": false },
    { "key": "user", "filename": "USER.md", "exists": true },
    { "key": "agents", "filename": "AGENTS.md", "exists": true },
    { "key": "heartbeat", "filename": "HEARTBEAT.md", "exists": false },
    { "key": "chatPathLinks", "filename": "CHAT_PATH_LINKS.json", "exists": true }
  ]
}
```

For a remote workspace the response also contains `"remoteWorkspace": true`. If the gateway call fails, the response is still 200 with every file reported as `"exists": false`.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Invalid agent id: <id>" }` | `agentId` fails the id rule |
| 500 | `{ "ok": false, "error": "<message>" }` | The workspace could not be resolved for another reason |

### `GET /api/workspace/:key`

Reads a workspace file by key. For a local workspace, Nerve reads the file from disk and, if that fails (for example the file does not exist), asks the gateway for it. A remote workspace goes straight to the gateway.

**Rate limit:** General (60/min)

**Path parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `key` | `string` | One of the valid keys above |

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Response:**

```json
{ "ok": true, "content": "# SOUL.md\n\nYou are...", "mtime": 1771355007542 }
```

`mtime` is the version of the text. Send it as `expectedMtime` with [`PUT /api/workspace/:key`](#put-apiworkspacekey) (as the Config tab does) or [`PUT /api/files/write`](#put-apifileswrite) to save over that version and no later one. It is `null` when the gateway offered a text for a file that a local workspace does not have yet.

When the content came from the gateway, the response also contains `"remoteWorkspace": true`. It also contains `"readOnly": true` when a save of the file cannot happen: the workspace is not on the Nerve host and the connected gateway lists its methods without `agents.files.set`. When the gateway cannot hand out the file at all, see [Not available on this gateway](#not-available-on-this-gateway).

A missing local `CHAT_PATH_LINKS.json` is recreated and returned instead of a 404. The file is written to the workspace and seeded with `prefixes` (`/workspace/`, the workspace root, and `<home>/.openclaw/workspace/` and `<home>/workspace/` when the home directory can be inferred) and empty `aliases`.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Invalid agent id: <id>" }` | `agentId` fails the id rule (checked before the key) |
| 400 | `{ "ok": false, "error": "Unknown file key" }` | `key` is not one of the valid keys |
| 404 | `{ "ok": false, "error": "File not found" }` | The file was confirmed missing. With `"remoteWorkspace": true` the gateway was the one asked |
| 500, 502 | `{ "ok": false, "error": "Could not read the workspace file. Try again." }` | A local read failed (500) or the gateway read failed (502) |
| 500 | `{ "ok": false, "error": "<message>" }` | The workspace could not be resolved for another reason |

### `PUT /api/workspace/:key`

Writes content to a workspace file. With `expectedMtime` it saves over the version you read and over no other, so what somebody else wrote since is kept. Without it the content goes over whatever is there. The parent directory is created if needed. `CHAT_PATH_LINKS.json` is stored as sent; its content is not validated as JSON.

**Rate limit:** General (60/min)

**Path parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `key` | `string` | One of the valid keys above |

**Request body:**

```json
{ "content": "# Updated content\n\nNew text here.", "expectedMtime": 1771355007542, "agentId": "research" }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `content` | `string` | Yes | New file contents. At most 100,000 bytes |
| `expectedMtime` | `number` or `null` | No | `mtime` from the last read or save. `0` or `null` says that there was no file: then one made since is not overwritten. Anything else is ignored |
| `agentId` | `string` | No | Workspace agent id. Falls back to the `agentId` query parameter, then `main` |

**Response:**

```json
{ "ok": true, "mtime": 1771355107000 }
```

`mtime` is the version just saved. Send it as `expectedMtime` with the next save.

When the write went through the gateway, the response also contains `"remoteWorkspace": true`. The server compares `expectedMtime` with the gateway timestamp and sends the hash of the text it compared, so the gateway refuses the write if the file changes in between. `mtime` is then the gateway timestamp, or `null` when the text was saved but its version could not be read. Send that `null` as it is: the next save then asks instead of overwriting. When the gateway stored the text in a form of its own (Hermes does this with `USER.md`), `content` is the text it stored.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Invalid JSON body" }` | Body is not valid JSON |
| 400 | `{ "ok": false, "error": "Invalid agent id: <id>" }` | `agentId` fails the id rule |
| 400 | `{ "ok": false, "error": "Unknown file key" }` | `key` is not one of the valid keys |
| 400 | `{ "ok": false, "error": "Missing content field" }` | `content` is not a string |
| 400 | `{ "ok": false, "error": "Content too large (max 100KB)" }` | `content` is longer than 100,000 bytes |
| 409 | `{ "ok": false, "error": "File was modified since you loaded it", "currentMtime": <number> }` | The file is another version than `expectedMtime`, or `expectedMtime` said there was none and there is one now. Nothing was written. `currentMtime` is missing when the gateway refused the write and did not say its version |
| 409 | `{ "ok": false, "error": "File was deleted since you loaded it" }` | `expectedMtime` was sent and the file no longer exists |
| 500 | `{ "ok": false, "error": "Could not check the file before saving." }` | The version of a local file could not be read. Nothing was written |
| 500 | `{ "ok": false, "error": "Failed to write file" }` | Local or gateway write failed |

---

## Cron jobs

Cron routes go through the gateway's `cron.*` RPC methods (`cron.list`, `cron.get`, `cron.add`, `cron.update`, `cron.remove`, `cron.run`, `cron.runs`) over Nerve's persistent gateway WebSocket. Job objects and gateway results are passed through as the gateway returns them; Nerve validates only the request fields listed below.

**Rate limit:** General (60/min) on all endpoints.

**Errors:** a failure on the gateway side, and also a malformed JSON body, returns **502** with `{ "ok": false, "error": "<message>" }`. The one exception is `POST /api/crons/:id/toggle`, which returns **400** for a missing or malformed body. A request that fails validation returns **400** with the same body shape.

### `GET /api/crons`

Lists all cron jobs, including disabled ones. The gateway returns at most 200 jobs per page; Nerve follows the pages (up to 50) and returns them as one list. `partial: true` marks a list that may lack jobs: the gateway cut it, the page limit was reached, or it changed between pages. For jobs with an entry in the old manual-run ledger (see `GET /api/crons/:id/runs`) newer than the gateway's `state.lastRunAtMs`, Nerve raises that timestamp and also returns the original as `state.schedulerLastRunAtMs` (0 if absent) and the manual timestamp as `state.lastManualAtMs`. A spawned child is not evidence of scheduler success.

**Response:**

```json
{ "ok": true, "result": { "jobs": [] } }
```

`result` is the gateway's `cron.list` result with the merged `jobs` array.

### `POST /api/crons`

Creates a cron job.

**Request body:**

```json
{
  "job": {
    "name": "Check email",
    "schedule": { "kind": "cron", "expr": "*/30 * * * *", "tz": "Europe/Berlin" },
    "payload": { "kind": "agentTurn", "message": "Check email" },
    "delivery": { "mode": "announce", "channel": "telegram" },
    "sessionTarget": "isolated",
    "enabled": true
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `name` | `string` | 1 to 200 characters |
| `schedule` | `object` | One of `{ "kind": "at", "at": string }`, `{ "kind": "every", "everyMs": number, "anchorMs"?: number }` or `{ "kind": "cron", "expr": string, "tz"?: string, "staggerMs"?: number }` |
| `payload` | `object` | `{ "kind": "systemEvent", "text": string }` or `{ "kind": "agentTurn", "message": string, "model"?: string, "thinking"?: string, "timeoutSeconds"?: number }` |
| `delivery` | `object` | `{ "mode"?: "none" \| "announce", "channel"?: string, "to"?: string, "bestEffort"?: boolean }` |
| `sessionTarget` | `"main" \| "isolated"` | Where the job runs |
| `sessionKey` | `string` | Max 200 characters. If it looks like `agent:<id>:...`, `agentId` is set from it |
| `agentId` | `string` | Max 200 characters |
| `enabled` | `boolean` | Whether the job is active |

All fields inside `job` are optional for Nerve; the gateway enforces which ones it requires. The flat fields of the old cron tool (`prompt`, `model`, `thinkingLevel`, `channel`, `notify`) are rejected with 400 `Unsupported field(s): ... Use payload (message, model, thinking) and delivery instead.`

**Response:**

```
{ "ok": true, "result": <gateway cron.add result> }
```

### `PATCH /api/crons/:id`

Updates a cron job.

**Request body:**

```json
{ "patch": { "schedule": { "kind": "cron", "expr": "0 9 * * *" } } }
```

`patch` holds only what changes. The gateway merges it into the job and leaves everything else as it is.

- The fields are those of `job` above, with the same rejection of the legacy flat fields, and `displayName`, the name for people that OpenClaw keeps beside `name`.
- `payload` names its `kind` and the fields that change. For `agentTurn`, `model`, `thinking` and `timeoutSeconds` take `null` to go back to the default. A different `kind` replaces the payload, and needs the matching `sessionTarget`.
- In `delivery`, `channel`, `to` and `target` take `null` to clear them.
- `schedule` is replaced as a whole. Send a cron schedule's `staggerMs` along to keep it: with a new `expr` and without it, the gateway picks its own spread.

`expectedConfigRevision` is optional: the job's `configRevision` as `GET /api/crons` returned it. With it, a job that somebody else changed since then is not overwritten.

```json
{ "patch": { "payload": { "kind": "agentTurn", "model": null } }, "expectedConfigRevision": "<configRevision>" }
```

**Response:**

```
{ "ok": true, "result": <gateway cron.update result> }
```

**409** when the job no longer has the expected revision. `job` is the job as it is now; it is missing when it could not be read.

```
{ "ok": false, "code": "cron_changed", "error": "This job was changed since you opened it.", "job": <job> }
```

### `DELETE /api/crons/:id`

Deletes a cron job.

**Response:**

```
{ "ok": true, "result": <gateway cron.remove result> }
```

### `POST /api/crons/:id/toggle`

Sets a cron job's enabled state with `cron.update`.

**Request body:**

```json
{ "enabled": false }
```

`enabled` is required and must be a boolean. A missing body, invalid JSON or any other value returns 400 and leaves the job as it was.

**Response:**

```
{ "ok": true, "result": <gateway cron.update result> }
```

### `POST /api/crons/:id/run`

Triggers immediate execution of a cron job. Timeout: 60 seconds.

Every job is run with `cron.run` in `force` mode, so the gateway scheduler runs it exactly as a timer run: with the job's own agent, tools, timeout and run history. The gateway answers as soon as the run is enqueued, not when it finishes, and `result` is that acknowledgement (it includes the `runId`). Read the outcome from the run history.

**Response:**

```
{ "ok": true, "result": ... }
```

### `GET /api/crons/:id/runs`

Returns recent receipts for one job, newest first. With no window, reads one gateway page (100 records). The optional `X-Nerve-Run-Since` header is an inclusive Unix timestamp in milliseconds, calculated by the client (local midnight, or earlier for the Now board). Nerve reads until the first page crossing that boundary, including older rows on that page. The read stops at 10 pages or after 12 seconds, connecting to the gateway included, and rechecks the first page after paging. No transcript or all-jobs scope is used.

Nerve merges deduplicated legacy manual records from `~/.openclaw/cron/nerve-manual-runs/<jobId>.jsonl` without writing to that ledger. Gateway and manual sources are distinct. `total` counts returned rows, not the lifetime run count. `hasMore` indicates older rows, not an HTTP cursor. `partial` and `gaps` flag uncertain coverage (including legacy or partial sources, overlap, caps, or a changed head). When the gateway fails part way, the receipts read so far come with `interrupted: true`, and asking again can complete them. Removed jobs are outside the list, but this route does not check the list: if the gateway cannot return runs, old manual records can still appear, and the ledger of a removed job stays readable by its id, to everyone who can use this route, until the file is deleted.

**Response (without a window):**

```json
{
  "ok": true,
  "result": {
    "entries": [],
    "total": 0,
    "offset": 0,
    "limit": 100,
    "hasMore": false,
    "nextOffset": null,
    "partial": false,
    "gaps": []
  }
}
```

Manual-run entries have the shape `{ "ts", "jobId", "action": "spawned", "status": "ok", "summary", "runAtMs", "nextRunAtMs"?, "childSessionKey"?, "runId"?, "manual": true }`. Other entries are the gateway's.

---

## Skills

### `GET /api/skills`

Lists the OpenClaw skills of the selected agent via `openclaw skills list --json --agent <agentId>` (15-second timeout), so the CLI picks the agent by id.

An older OpenClaw CLI that rejects `--agent` is handled by a fallback: Nerve creates a temporary OpenClaw config whose `agents.defaults.workspace` points at the selected agent workspace, then runs `openclaw skills list --json` from that workspace.

Nerve asks the connected gateway's own `skills.status` (with `agentId`) instead, and returns its `skills` the same way, when the gateway listed that method at connect and either:

- it is another gateway on the Nerve host: the gateway URL is loopback but on another port than this host's OpenClaw uses (`OPENCLAW_GATEWAY_PORT`, else `gateway.port` in its config, else 18789; with a named `OPENCLAW_PROFILE` this is not decided and the CLI runs), or
- the Nerve host has no `openclaw` CLI.

With no CLI and a gateway that lists its methods without `skills.status`, the answer is "not available on this gateway" (see [Not available on this gateway](#not-available-on-this-gateway)).

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Response:**

```json
{
  "ok": true,
  "skills": [
    {
      "name": "web-search",
      "description": "Search the web using Brave Search API",
      "emoji": "🔍",
      "eligible": true,
      "disabled": false,
      "blockedByAllowlist": false,
      "source": "/home/user/.openclaw/skills/web-search",
      "bundled": true,
      "homepage": "https://github.com/example/skill"
    }
  ]
}
```

Skill entries are passed through from the CLI. `homepage` is optional. A skill that cannot run on this host can carry a `missing` object that lists what is absent (`bins`, `anyBins`, `env`, `config`, `os`).

**Errors:** all bodies have the shape `{ "ok": false, "error": "..." }`.

| Status | Condition |
|--------|-----------|
| 400 | `agentId` is not a valid agent id (`Invalid agent id: <id>`) |
| 502 | The CLI is missing (and the gateway sent no method list), timed out, failed, or printed output that is not a skills list (for example `openclaw CLI not found in PATH`); or the gateway's `skills.status` failed |

---

## Beads

### `GET /api/beads/:id`

Returns the details of one bead (an issue tracked by the `bd` CLI), read with `bd show <id> --json`. The bead viewer tab uses this. `bd` is looked up through `BD_BIN`, then in `~/.local/bin`, `~/.npm-global/bin`, `~/.volta/bin` and `~/.bun/bin`, then on `PATH`. The command has a 15-second timeout.

**Rate limit:** General (60/min)

**Path parameters:**

| Param | Description |
|-------|-------------|
| `id` | Bead id |

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `targetPath` | `string` | No | Beads repository to read. Absolute, or relative to the directory of `currentDocumentPath`. A trailing `.beads` segment is stripped. Must stay inside the workspace root |
| `currentDocumentPath` | `string` | No | Workspace file that contains the link. Required when `targetPath` is relative; when `targetPath` is omitted, the nearest parent directory of that file with a `.beads` folder is used (else the file's own directory) |
| `workspaceAgentId` | `string` | No | Agent whose workspace is the root for the path checks. Defaults to `main` |

Without either parameter, the lookup runs in the server's working directory (in the agent's workspace root when `workspaceAgentId` is set and the working directory is outside the default workspace).

**Response:**

```json
{
  "ok": true,
  "bead": {
    "id": "nerve-fms2",
    "title": "Implement read-only bead viewer tab foundation",
    "notes": "Open a bead viewer tab.",
    "status": "in_progress",
    "priority": 1,
    "issueType": "task",
    "owner": "someone",
    "createdAt": "2026-04-06T13:23:33Z",
    "updatedAt": "2026-04-06T13:26:10Z",
    "closedAt": null,
    "closeReason": null,
    "dependencies": [
      { "id": "nerve-qkdo", "title": "Create branch", "status": "closed", "dependencyType": "blocks" }
    ],
    "dependents": [],
    "linkedPlan": {
      "path": ".plans/2026-04-06-bead-viewer-tab-foundation-execution.md",
      "workspacePath": ".plans/2026-04-06-bead-viewer-tab-foundation-execution.md",
      "title": "Bead viewer tab foundation",
      "planId": "plan-bead-viewer-tab-foundation-execution",
      "archived": false,
      "status": "In Progress",
      "updatedAt": 1712409970000
    }
  }
}
```

Only `id` and `title` are always set. `notes`, `status`, `priority`, `issueType`, `owner`, the four timestamp and reason fields are `null` when `bd` does not return them. `linkedPlan` is `null` when no plan in the repository references the bead; its `workspacePath` is the plan path relative to the workspace root, or `null` when the plan lies outside it.

**Errors:** all bodies have the shape `{ "error": "<code>", "details": "<message>" }`.

| Status | `error` | Condition |
|--------|---------|-----------|
| 400 | `invalid_request` | Empty id, a path outside the workspace root, a relative `targetPath` without `currentDocumentPath`, or a repository root that is not a directory |
| 404 | `not_found` | `bd` does not know the bead |
| 502 | `beads_adapter_error` | `bd` is not installed, timed out, failed, or printed unparsable output |

---

## File browser

Browse, read and edit workspace files. Every path is relative to the selected workspace root and is validated before use.

**Rate limit:** None on any File browser route.

**Workspace scope.** All routes accept an optional `agentId` (query parameter, or JSON body field on `POST` and `PUT` routes where the body value wins). If omitted, Nerve uses `main`. The id rule and the 400 error are the same as in [Workspace files](#workspace-files). If `FILE_BROWSER_ROOT` is set to a directory, `agentId` is ignored and every request browses that one root. In that mode `workspaceInfo.isCustomWorkspace` is `true`, the default exclusions below are switched off, `.trash` is hidden, and deletes are permanent. If `FILE_BROWSER_ROOT` is not a directory at startup, Nerve logs a warning and ignores it.

**Path rules.**

- A path must stay inside the workspace root. Absolute paths and `..` traversal are rejected, and after symlinks are resolved the real location must still be inside the real workspace root.
- Every path segment is checked against the exclusion list. A path that does not exist is rejected like an excluded one, except that `GET /api/files/read` and `GET /api/files/resolve` answer 404 for a missing path the rules otherwise allow. Only `PUT /api/files/write` accepts a path that does not exist yet and creates it, provided its nearest existing parent is inside the root.
- A rejected path returns 403 `Invalid or excluded path` (400 `Invalid path` for `GET /api/files/tree`).

**Default exclusions** (default workspace only; hidden from listings and rejected in paths, and rejected as new names):

| Rule | Matches |
|------|---------|
| Exact names | `node_modules`, `.git`, `dist`, `build`, `server-dist`, `certs`, `.env`, `agent-log.json` |
| Name pattern | `.env` and `.env.*` (for example `.env.local`) |
| Name suffix | Any name ending in `.log` |

**Binary files.** A file is treated as binary by extension (case-insensitive): `png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `svg`, `ico`, `mp3`, `mp4`, `wav`, `ogg`, `flac`, `webm`, `zip`, `tar`, `gz`, `bz2`, `7z`, `rar`, `pdf`, `doc`, `docx`, `xls`, `xlsx`, `exe`, `dll`, `so`, `dylib`, `woff`, `woff2`, `ttf`, `eot`, `sqlite`, `db`. Binary files are listed with `binary: true` but cannot be read or written as text (415).

**Size limit.** The limit is 1,048,576 for both text reads and writes, but it is counted differently. A local read is rejected (413) when the file is larger than 1,048,576 bytes. A write is rejected (413) when `content` is longer than 1,048,576 characters (JavaScript string length, not bytes). Multibyte text can therefore be accepted by a write and still be too large to read back: 600,000 `é` characters write successfully, but the resulting 1,200,000-byte file returns 413 on read.

**Errors.** File browser errors are JSON: `{ "ok": false, "error": "<message>" }`. Failures from rename, move, trash and restore also include `"code"` (a machine-readable string, listed per route). Routes that do not support remote workspaces answer 501 with `"code": "REMOTE_WORKSPACE"`.

**Remote workspaces.** Remote workspaces (see [Workspace files](#workspace-files)) only expose top-level files through the gateway. `tree`, `read` and `write` work on the gateway's top-level files only (the per-route notes below give the details), `raw` returns 404, and `resolve`, `rename`, `move`, `trash` and `restore` return 501. Responses that came from the gateway carry `"remoteWorkspace": true`.

**Change notifications.** File changes on disk are announced on the SSE stream as `file.changed` events with `{ path, agentId }` (see [Events (SSE)](#events-sse)). The watcher covers each agent workspace (not `FILE_BROWSER_ROOT`), reports every file type (images, PDFs, video and audio included, so new ones show in the tree and open viewers reload), ignores excluded names and any path with a segment that starts with `.`, sends one event per path for a burst of writes, 500 ms after the first one (so the last write is always announced, and a file written to all the time still updates twice a second), queues the paths of a bulk change (a clone, an install) and sends them 16 at a time with 50 ms between chunks, which keeps a burst under the 64 messages a page's event stream may queue (so the 500 ms is when a path is queued, and the last of 10,000 paths goes out about half a minute later; a page too slow to keep up is still disconnected and reads its open tabs and tree again when it reconnects), and is off when the main workspace is remote. On Linux, excluded and dot folders are not watched at all, and at most 4,000 folders per workspace are; changes past that need a manual refresh. `NERVE_WATCH_WORKSPACE_RECURSIVE=false` turns off the recursive workspace watch; `MEMORY.md` and `memory/*.md` still notify. Events sent while the stream is down are not replayed. When the browser's stream comes back after a drop (a sleeping laptop, a Nerve restart), it reads its open text tabs and the open folders of the file tree again: a tab whose file changed takes the new version, and a tab with unsaved edits keeps them and is marked as changed on disk. Image, PDF, video and audio viewers are not read again on a reconnect; they refresh from live `file.changed` events.

### `GET /api/files/paths`

Pass the optional `agentId` used by the tree route. Returns `{ ok, scope, paths, truncated }` for client-side matching. There is no search term parameter. Paths are workspace-relative. The response is private and uncached.

- `workspace` lists visible text file names under the configured root. It skips hidden entries, symlinks, excluded names and known binaries. A walk stops at 1,000 files or the lower tree limit, 5,000 entries, 256 directories or 600 ms between reads. Long paths and inaccessible subdirectories can also make the result partial.
- `top-level` contains only available names from the gateway listing. Nerve never requests file content for this lookup.
- `truncated` marks incomplete coverage. An unavailable listing returns 503.

### `GET /api/files/search`

Finds files and folders by name in the whole workspace. The search bar of the workspace panel uses it. File contents are never read. The response is private and uncached.

**Rate limit:** None

**Query parameters:**

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `q` | `string` | Required | What to find, up to 1,000 characters |
| `showHidden` | `string` | `false` | `true` includes entries whose name starts with `.` |
| `fresh` | `string` | `false` | `true` reads the disk again instead of reusing the names of an earlier search |
| `agentId` | `string` | `main` | Workspace agent id |

**Response:**

```json
{
  "ok": true,
  "scope": "workspace",
  "results": [
    { "path": "docs/API.md", "type": "file", "matches": [[5, 8]] },
    { "path": "artifacts/api-map.png", "type": "file", "binary": true, "matches": [[10, 13]] }
  ],
  "total": 2,
  "truncated": false
}
```

| Field | Type | Description |
|-------|------|-------------|
| `scope` | `string` | `workspace`, or `top-level` for a remote workspace, where only the names the gateway lists can be searched |
| `results` | `array` | The best 100 matches, best first. `type` is `file` or `directory`, and `binary` is `true` for a known binary file |
| `results[].matches` | `array` | The parts of `path` that matched, as `[start, end)` offsets, in order |
| `total` | `number` | Everything that matched, including what is not in `results` |
| `truncated` | `boolean` | `true` when the workspace was too large to look at every name |

**Matching.** Letter case and accents don't count (`isik` finds `Işık`). `q` is split at spaces. Every word (the first 16 count) has to be in the path and at least one in the name, so a folder that matches does not bring in everything inside it. A word with a slash is part of a path that has to reach the name: `docs/api` finds `docs/api.md`, and `docs/` finds what is directly in `docs`. A pasted path works however it is written: absolute, from `~`, as `/workspace/...` or `./...`, in quotes or backticks, and with a line number at its end (`API.md:12`). The whole name comes first, then a name that starts with the word, then one with the word at the start of a later part (`FileTreePanel` for `panel`), then the rest. Between equals, the one fewer folders down and then the shorter name come first.

**Coverage.** The same entries as the tree: excluded names, symlinks and, without `showHidden`, hidden entries are left out. So is everything in the trash. A walk goes level by level and stops at 200,000 names or after 5 seconds, so what is missing from a truncated answer is what lies deepest. The names are then reused for 5 seconds, or for four times as long as the walk took when that is more. Writing, renaming, moving, trashing or restoring a file through this API makes the next search read the disk again.

**Errors:** 400 for a missing or too long `q` or an invalid `agentId`, 503 `File names unavailable` when the workspace or the gateway's list cannot be read.

### `GET /api/files/tree`

Lists the entries of one workspace directory, optionally expanding nested directories. Listings are bounded and paged.

**Rate limit:** None

**Query parameters:**

| Param | Type | Default | Description |
|-------|------|------------------|-------------|
| `path` | `string` | Workspace root | Relative directory path to list |
| `depth` | `number` | `1` | Levels to expand, clamped to 1 to 5. At `1`, directories have `children: null` |
| `limit` | `number` | `1000` | Entries per directory page. Positive integer, capped at `5000`. Missing, invalid or non-positive values use the default |
| `cursor` | `string` | `0` | Zero-based offset into the directory's sorted listing. Pass the `nextCursor` of the previous page. Invalid or non-positive values mean `0` |
| `showHidden` | `string` | `false` | `true` includes entries whose name starts with `.` |
| `agentId` | `string` | `main` | Workspace agent id |

**Response:**

```json
{
  "ok": true,
  "root": ".",
  "entries": [
    {
      "name": "memory",
      "path": "memory",
      "type": "directory",
      "children": null
    },
    {
      "name": "logo.png",
      "path": "logo.png",
      "type": "file",
      "size": 2048,
      "mtime": 1771355007542,
      "binary": true
    },
    {
      "name": "MEMORY.md",
      "path": "MEMORY.md",
      "type": "file",
      "size": 128,
      "mtime": 1771355007542
    }
  ],
  "totalEntries": 3,
  "returnedEntries": 3,
  "limit": 1000,
  "cursor": 0,
  "truncated": false,
  "workspaceInfo": {
    "isCustomWorkspace": false,
    "rootPath": "/home/user/.openclaw/workspace"
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `root` | `string` | The requested `path`, or `.` for the workspace root |
| `entries` | `array` | Entries of this page (see entry fields below) |
| `totalEntries` | `number` | Number of visible entries in the requested directory (after exclusions and hidden filtering), not only this page |
| `returnedEntries` | `number` | Number of top-level entries in `entries` |
| `limit` | `number` | Effective page size |
| `cursor` | `number` | Effective start offset (clamped to `totalEntries`) |
| `truncated` | `boolean` | `true` when `nextCursor` is present or the response-wide entry budget ran out anywhere in the response |
| `nextCursor` | `string` | Offset of the first entry not returned. Omitted when there is nothing more |
| `workspaceInfo` | `object` | `{ isCustomWorkspace: boolean, rootPath: string }`. `rootPath` is the absolute workspace root |
| `remoteWorkspace` | `boolean` | Present and `true` only for remote workspaces |

**Entry fields:**

| Field | Type | Description |
|-------|------|-------------|
| `name` | `string` | File or directory name |
| `path` | `string` | Path relative to the workspace root |
| `type` | `string` | `file` or `directory` |
| `size` | `number` | Files only. Size in bytes |
| `mtime` | `number` | Files only. Modification time in epoch milliseconds |
| `binary` | `boolean` | Files only. Present (as `true`) only for binary files |
| `children` | `array` or `null` | Directories only. `null` when not expanded, `[]` for an empty directory, otherwise the nested entries |
| `childrenTruncated` | `boolean` | Directories only. `true` when the nested listing, or something below it, was cut short by `limit` or the response budget |
| `childrenNextCursor` | `string` | Directories only. Present when the directory's own listing has more entries; offset to resume from |

**What is listed.**

- Only regular files and directories. Symlinks, sockets, FIFOs and devices are omitted.
- Order: directories first, then files, each sorted by name case-insensitively.
- Names starting with `.` are omitted unless `showHidden=true`. `.nerveignore` and `.trash` are always listed, except that `.trash` is never listed when `FILE_BROWSER_ROOT` is set.
- Inside `.trash`, every entry is listed except the index file `.index.json`.
- The default exclusions listed above are omitted (none are applied when `FILE_BROWSER_ROOT` is set).

**Paging.** `cursor` is an offset into the sorted listing of the single directory named by `path`. To get the next page, repeat the request with `cursor` set to the previous `nextCursor`. With `depth` above 1, nested directories are listed from offset 0 using the same `limit`. A nested directory that did not fit gets `childrenTruncated: true` and, if its own listing has more entries, `childrenNextCursor`. Fetch the rest with `?path=<that directory's path>&cursor=<childrenNextCursor>`.

**Caps.** Two limits apply. `limit` bounds each directory page (default 1000, maximum 5000). A response-wide budget bounds the total number of entries returned across all levels: `FILE_BROWSER_MAX_TREE_ENTRIES`, default 5000 (an invalid or non-positive value falls back to 5000). Each directory and each file spends one unit. When the budget runs out the listing stops and `truncated` is `true`. If entries of the requested directory itself were dropped, `nextCursor` points at the first one that was not returned, so paging does not skip entries. If the budget runs out only inside a nested directory, the root has `truncated: true` but no `nextCursor`, and the missing entries are reached through that directory's `childrenNextCursor`. A client that needs the complete listing must follow the root `nextCursor` and also page every nested directory that carries `childrenNextCursor` (see Paging above). A directory with `childrenTruncated: true` and no `childrenNextCursor` has a directory further down that carries one.

**Remote workspaces.** Entries are the gateway's top-level files (all `type: "file"`; hidden names follow `showHidden`), paged with `limit` and `cursor`. A non-empty `path`, or a gateway failure, returns 200 with an empty `entries` list.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Invalid path" }` | `path` is outside the workspace, excluded, a broken symlink, or does not exist |
| 400 | `{ "ok": false, "error": "Not a directory" }` | `path` is a file |
| 400 | `{ "ok": false, "error": "Invalid agent id: <id>" }` | `agentId` fails the id rule |
| 404 | `{ "ok": false, "error": "Directory not found" }` | The directory disappeared between validation and listing |
| 500 | `{ "ok": false, "error": "<message>" }` | The workspace could not be resolved for another reason |

### `GET /api/files/resolve`

Maps a path found in text (a markdown link, a path printed by an agent) to a workspace-relative path and reports whether it is a file or a directory. The client uses it to open a file or reveal a folder. It does not read file contents.

**Rate limit:** None

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | The path to resolve |
| `relativeTo` | `string` | No | Workspace path of the document the link came from. Relative `path` values are resolved against this document's directory |
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Resolution rules**, applied in order:

1. Backslashes in `path` become `/`.
2. `/workspace` and `/workspace/<rest>` are treated as relative to the workspace root, whatever `relativeTo` says.
3. An absolute path that starts with the workspace root (or its symlink-resolved real path) is made relative to it. The root itself becomes `.`.
4. Otherwise, with `relativeTo`: a path with a leading `/` is relative to the workspace root (leading slashes are removed), and any other path is joined to the directory of `relativeTo` (which is normalised the same way).
5. Otherwise the path is used as given, relative to the workspace root.

The result goes through the standard path rules, except that the target may be missing, so a missing file yields 404 rather than 403. Hidden files resolve.

**Response:**

```json
{ "ok": true, "path": "docs/guide/advanced.md", "type": "file", "binary": false }
```

| Field | Type | Description |
|-------|------|-------------|
| `path` | `string` | Workspace-relative path using `/` separators |
| `type` | `string` | `file` or `directory` |
| `binary` | `boolean` | `true` for a file with a binary extension; always `false` for directories |

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Missing path parameter" }` | `path` is missing or empty |
| 400 | `{ "ok": false, "error": "Invalid agent id: <id>" }` | `agentId` fails the id rule |
| 403 | `{ "ok": false, "error": "Invalid or excluded path" }` | Traversal, excluded name, or a symlink that leaves the workspace |
| 404 | `{ "ok": false, "error": "Path not found" }` | The target does not exist, or resolves to the workspace root itself |
| 501 | `{ "ok": false, "error": "Not supported for remote workspaces", "code": "REMOTE_WORKSPACE" }` | Remote workspace |

### `GET /api/files/read`

Reads a text file with its modification time, for conflict detection on save.

**Rate limit:** None

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | Relative path within the selected workspace |
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |

**Response:**

```json
{
  "ok": true,
  "content": "# MEMORY.md\n...",
  "size": 128,
  "mtime": 1771355007542
}
```

`size` is in bytes and `mtime` in epoch milliseconds. For a remote workspace the response also contains `"remoteWorkspace": true`.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Missing path parameter" }` | `path` is missing or empty |
| 400 | `{ "ok": false, "error": "Invalid agent id: <id>" }` | `agentId` fails the id rule |
| 400 | `{ "ok": false, "error": "Not a file" }` | `path` is a directory whose name has no binary extension (the binary check runs first, so a directory named like `dir.png` gets 415) |
| 403 | `{ "ok": false, "error": "Invalid or excluded path" }` | Traversal, excluded name, or a symlink leaving the workspace |
| 404 | `{ "ok": false, "error": "File not found" }` | The path is allowed but nothing is there, for example a file that was deleted or moved away while it was open. For remote workspaces: not found, or `path` is not a top-level file name (response also has `"remoteWorkspace": true`) |
| 502 | `{ "ok": false, "error": "Could not read the gateway file. Try again." }` | The gateway read failed |
| 413 | `{ "ok": false, "error": "File too large (<n>KB, max 1MB)" }` | File is larger than 1 MB |
| 415 | `{ "ok": false, "error": "Binary file", "binary": true }` | Extension is in the binary list |
| 500 | `{ "ok": false, "error": "Failed to read file" }` | Read failed |

### `PUT /api/files/write`

Writes a text file with optimistic concurrency. If `expectedMtime` is sent and the file's current modification time differs, the write is refused with 409, and so is a write with `expectedMtime` to a file that no longer exists (it was deleted or moved away since it was read), so a save does not quietly bring it back. Without `expectedMtime` the file is created or overwritten. Missing parent directories are created.

When saving a file you opened, send its `agentId` and `source` on every write, including an overwrite. The server rechecks the workspace location before saving. For a new file, omit `source` and `expectedMtime` to allow creation of a local workspace unless `NERVE_WORKSPACE_REMOTE=true`.

**Rate limit:** None

**Request body:**

```json
{
  "path": "MEMORY.md",
  "content": "# Updated content\n...",
  "expectedMtime": 1771355007542,
  "source": "local",
  "agentId": "research"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | Relative file path within the selected workspace |
| `content` | `string` | Yes | UTF-8 file contents. At most 1,048,576 characters |
| `expectedMtime` | `number` or `null` | No | Modification time from the last read, or `null` when the read found no file: then a file made since is not overwritten (409). Anything else is ignored |
| `source` | `string` | No | Send `gateway` if the read returned `remoteWorkspace: true`, otherwise `local`. Keep this value even when overwriting a conflict. |
| `agentId` | `string` | No | Workspace agent id. Falls back to the `agentId` query parameter, then `main` |

**Response:**

```json
{
  "ok": true,
  "mtime": 1771355107000
}
```

For a remote workspace the server compares `expectedMtime` with the gateway timestamp when supplied. It reads back the saved contents and returns `{ "ok": true, "remoteWorkspace": true, "mtime": <gateway timestamp> }` after verification.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Invalid JSON body" }` | Body is not valid JSON |
| 400 | `{ "ok": false, "error": "Missing path" }` | `path` is missing or not a string |
| 400 | `{ "ok": false, "error": "Missing or invalid content" }` | `content` is not a string |
| 400 | `{ "ok": false, "error": "Invalid agent id: <id>" }` | `agentId` fails the id rule |
| 403 | `{ "ok": false, "error": "Invalid or excluded path" }` | Traversal, excluded name, or a symlink leaving the workspace |
| 409 | `{ "ok": false, "error": "File was modified since you loaded it", "currentMtime": <number> }` | `expectedMtime` differs from the file's current modification time |
| 409 | `{ "ok": false, "error": "File was deleted since you loaded it" }` | `expectedMtime` was sent and the file no longer exists |
| 409 | `{ "ok": false, "error": "Gateway file changed since you loaded it" }` | The gateway timestamp changed or the file disappeared |
| 412 | `{ "ok": false, "error": "Workspace location changed. Copy your edits and reopen the file before saving." }` | The location changed, or an auto-detected remote workspace received a timestamp without a source |
| 502 | `{ "ok": false, "error": "Could not verify this save on the gateway. Your edits are still here." }` | The gateway returned different content after the write |
| 413 | `{ "ok": false, "error": "Content too large (max 1MB)" }` | `content` is longer than 1,048,576 characters |
| 415 | `{ "ok": false, "error": "Cannot write binary files" }` | Extension is in the binary list |
| 501 | `{ "ok": false, "error": "Not supported for remote workspaces", "code": "REMOTE_WORKSPACE" }` | Remote workspace and `path` is not a top-level file name |
| 500 | `{ "ok": false, "error": "Failed to write file" }` | Write failed |
| 500 | `{ "error": "Internal server error" }` | Creating the parent directory failed (for example a parent of `path` is an existing file). This is the global error handler's body, without `ok` |

### `POST /api/files/rename`

Renames a file or directory within its current directory.

**Rate limit:** None

**Request body:**

```json
{ "path": "notes/today.md", "newName": "tomorrow.md", "agentId": "research" }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | Existing relative path |
| `newName` | `string` | Yes | New name for the last path segment. Trimmed; not `.` or `..`; no `/` or `\`; no control characters; at most 255 bytes (UTF-8); not an excluded name |
| `agentId` | `string` | No | Workspace agent id. Falls back to the `agentId` query parameter, then `main` |

**Response:**

```json
{ "ok": true, "from": "notes/today.md", "to": "notes/tomorrow.md" }
```

`from` and `to` are workspace-relative paths. Renaming to the current name succeeds without changing anything.

**Errors:**

| Status | Code | Body `error` | Condition |
|--------|------|--------------|-----------|
| 400 | none | `Invalid JSON body`, `Missing path`, `Missing newName` | Malformed request |
| 400 | none | `Invalid agent id: <id>` | `agentId` fails the id rule |
| 400 | `invalid_name` | `Name cannot be empty`, `Invalid name`, `Name cannot include path separators`, `Name contains unsupported control characters`, `Name is too long (max 255 bytes)` | `newName` is not allowed |
| 403 | none | `Invalid or excluded path` | `path` is outside the workspace, excluded, or does not exist |
| 403 | `invalid_path` | `Invalid or excluded path` | The new path is not valid (for example `newName` starts with `..`) |
| 403 | `excluded_name` | `Name is not allowed` | `newName` is an excluded name |
| 404 | `not_found` | `Path not found` | The source disappeared after validation |
| 409 | `conflict` | `A file or folder with this name already exists` | Target name is taken |
| 422 | `protected_path` | `This path is protected` | `path` is the `.trash` root |
| 422 | `protected_path` | `Cannot target reserved .trash root path` | The new path would be the `.trash` root |
| 501 | `REMOTE_WORKSPACE` | `Not supported for remote workspaces` | Remote workspace |
| 500 | none | The error message, or `Operation failed` | Other failure |

Error bodies have the form `{ "ok": false, "error": "<error>", "code": "<code>" }`; `code` is omitted where the table says none.

### `POST /api/files/move`

Moves a file or directory into another directory. The name is kept.

**Rate limit:** None

**Request body:**

```json
{ "sourcePath": "notes/today.md", "targetDirPath": "archive", "agentId": "research" }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `sourcePath` | `string` | Yes | Existing relative path to move |
| `targetDirPath` | `string` | Yes | Existing target directory. An empty string means the workspace root |
| `agentId` | `string` | No | Workspace agent id. Falls back to the `agentId` query parameter, then `main` |

**Response:**

```json
{ "ok": true, "from": "notes/today.md", "to": "archive/today.md" }
```

Moving an item to where it already is succeeds without changing anything. Moving an item out of `.trash` drops its restore record.

**Errors:**

| Status | Code | Body `error` | Condition |
|--------|------|--------------|-----------|
| 400 | none | `Invalid JSON body`, `Missing sourcePath`, `Missing targetDirPath` | Malformed request (`targetDirPath` must be a string, but may be empty) |
| 400 | none | `Invalid agent id: <id>` | `agentId` fails the id rule |
| 400 | `target_not_directory` | `Target must be a directory` | `targetDirPath` is a file |
| 403 | none | `Invalid or excluded path` | Source or target is outside the workspace, excluded, or does not exist |
| 404 | `not_found` | `Path not found` | Source or target disappeared after validation |
| 409 | `conflict` | `A file or folder with this name already exists` | The target directory already has an item with that name |
| 422 | `protected_path` | `This path is protected` or `Cannot target reserved .trash root path` | Source is the `.trash` root, or the destination path would be the `.trash` root |
| 422 | `use_trash_api` | `Use the trash action for deleting items` | Moving into `.trash` (default workspace only; allowed with `FILE_BROWSER_ROOT`) |
| 422 | `invalid_move` | `Cannot move a folder into itself` | Target is the folder or one of its descendants |
| 501 | `REMOTE_WORKSPACE` | `Not supported for remote workspaces` | Remote workspace |
| 500 | none | The error message, or `Operation failed` | Other failure |

### `POST /api/files/trash`

Moves a file or directory into the workspace's `.trash` directory. This is not the operating system trash. Items are renamed to `<name>--<8 hex digits><ext>` (directories: `<name>--<8 hex digits>`), and `.trash/.index.json` records the original path, deletion time and type of each item. Nerve does not empty `.trash` automatically.

If `FILE_BROWSER_ROOT` is set, there is no trash: the path is deleted permanently (recursively, for directories).

**Rate limit:** None

**Request body:**

```json
{ "path": "notes/today.md", "agentId": "research" }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | Existing relative path to trash |
| `agentId` | `string` | No | Workspace agent id. Falls back to the `agentId` query parameter, then `main` |

**Response:**

```json
{ "ok": true, "from": "notes/today.md", "to": ".trash/today--a1b2c3d4.md", "undoTtlMs": 10000 }
```

`undoTtlMs` (10,000) is how long the UI offers an undo. The server does not enforce it; use `to` with `POST /api/files/restore` at any time. With `FILE_BROWSER_ROOT` set the response is `{ "ok": true, "from": "<path as sent>", "to": "" }`.

**Errors:**

| Status | Code | Body `error` | Condition |
|--------|------|--------------|-----------|
| 400 | none | `Invalid JSON body`, `Missing path` | Malformed request |
| 400 | none | `Invalid agent id: <id>` | `agentId` fails the id rule |
| 400 | none | `Deleting workspace root is not allowed` | `FILE_BROWSER_ROOT` mode and `path` is `.`, `./` or resolves to the root |
| 403 | none | `Invalid or excluded path` | `path` is outside the workspace, excluded, or does not exist |
| 404 | `not_found` | `Path not found` | The item disappeared after validation |
| 422 | `protected_path` | `This path is protected` | `path` is the `.trash` root |
| 422 | `already_in_trash` | `Path is already in trash` | `path` is inside `.trash` |
| 422 | `trash_path_conflict` | `Reserved .trash path is not a directory` | A file named `.trash` is in the way |
| 501 | `REMOTE_WORKSPACE` | `Not supported for remote workspaces` | Remote workspace |
| 500 | `trash_index_write_failed` | `Failed to persist trash index` | The index file could not be written |
| 500 | `trash_name_generation_failed` | `Failed to allocate trash path` | No free trash name after 100 attempts |
| 500 | none | The error message, or `Operation failed` | Other failure |

### `POST /api/files/restore`

Restores an item from `.trash` to its original location, creating missing parent directories.

**Rate limit:** None

**Request body:**

```json
{ "path": ".trash/today--a1b2c3d4.md", "agentId": "research" }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | Path inside `.trash`, as returned in `to` by the trash route |
| `agentId` | `string` | No | Workspace agent id. Falls back to the `agentId` query parameter, then `main` |

**Response:**

```json
{ "ok": true, "from": ".trash/today--a1b2c3d4.md", "to": "notes/today.md" }
```

**Errors:**

| Status | Code | Body `error` | Condition |
|--------|------|--------------|-----------|
| 400 | none | `Invalid JSON body`, `Missing path` | Malformed request |
| 400 | none | `Invalid agent id: <id>` | `agentId` fails the id rule |
| 403 | none | `Invalid or excluded path` | `path` is outside the workspace, excluded, or does not exist |
| 403 | `invalid_path` | `Invalid or excluded path` | The original path recorded in the trash index no longer validates |
| 404 | `restore_metadata_missing` | `Restore metadata not found for this item` | The item has no record in `.trash/.index.json` |
| 409 | `conflict` | `A file or folder with this name already exists` | Something already exists at the original path |
| 422 | `not_restorable` | `Only trashed items can be restored` | `path` is outside `.trash`, or is the `.trash` root |
| 422 | `trash_path_conflict` | `Reserved .trash path is not a directory` | A file named `.trash` is in the way |
| 501 | `REMOTE_WORKSPACE` | `Not supported for remote workspaces` | Remote workspace |
| 500 | `trash_index_write_failed` | `Failed to persist trash index` | The index file could not be updated |
| 500 | none | The error message, or `Operation failed` | Other failure |

### `GET /api/files/raw`

Serves an image, PDF, video or audio file from the selected workspace for previews and playback. The response is streamed and is not compressed.

**Rate limit:** None

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | Relative path of the file |
| `agentId` | `string` | No | Workspace agent id. Defaults to `main` |
| `v` | `number` | No | Ignored. The file browser's viewers send the tab's reload count so a file that changed on disk is fetched again, not reused from the browser's memory |

**Supported types and size limits:**

| Extension | `Content-Type` | Maximum size |
|-----------|----------------|--------------|
| `.png` | `image/png` | 10 MB (10,485,760 bytes) |
| `.jpg`, `.jpeg` | `image/jpeg` | 10 MB |
| `.gif` | `image/gif` | 10 MB |
| `.webp` | `image/webp` | 10 MB |
| `.avif` | `image/avif` | 10 MB |
| `.svg` | `image/svg+xml` | 10 MB |
| `.ico` | `image/x-icon` | 10 MB |
| `.pdf` | `application/pdf` | 50 MB (52,428,800 bytes) |
| `.mp4`, `.m4v` | `video/mp4` | None |
| `.mov` | `video/quicktime` | None |
| `.webm` | `video/webm` | None |
| `.ogv` | `video/ogg` | None |
| `.mkv` | `video/x-matroska` | None |
| `.mp3` | `audio/mpeg` | None |
| `.m4a` | `audio/mp4` | None |
| `.aac` | `audio/aac` | None |
| `.wav` | `audio/wav` | None |
| `.flac` | `audio/flac` | None |
| `.ogg`, `.oga`, `.opus` | `audio/ogg` | None |
| `.weba` | `audio/webm` | None |

Video and audio have no size limit: players read them in byte ranges as they play and seek.

**Response:** the file bytes, with `Content-Type`, `Content-Length`, `Accept-Ranges: bytes` and `Cache-Control: no-cache`. SVG responses also carry `Content-Security-Policy: sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:`, which replaces the app-wide policy for that response.

A single `Range` header of the form `bytes=<start>-<end>`, `bytes=<start>-` or `bytes=-<suffix length>` returns `206 Partial Content` with `Content-Range: bytes <start>-<end>/<size>`, for every supported type. An `<end>` at or beyond the file size means the last byte, so `bytes=0-65535` on a 1,000-byte file returns bytes 0 to 999. A range that cannot be served returns `416` with an empty body and `Content-Range: bytes */<size>`: a `<start>` at or beyond the file size, a `<start>` greater than `<end>`, or a suffix length of `0`. A malformed `Range` value is ignored (the whole file is returned).

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Missing path parameter" }` | `path` is missing or empty |
| 400 | `{ "ok": false, "error": "Invalid agent id: <id>" }` | `agentId` fails the id rule |
| 400 | `{ "ok": false, "error": "Not a file" }` | `path` is a directory whose name has a supported extension (the extension check runs first, so other directories get 415) |
| 403 | `{ "ok": false, "error": "Invalid or excluded path" }` | Traversal, excluded name, symlink leaving the workspace, or the path does not exist |
| 404 | `{ "ok": false, "error": "Binary files not available for remote workspaces", "remoteWorkspace": true }` | Remote workspace |
| 413 | `{ "ok": false, "error": "File too large (max 10MB)" }` or `(max 50MB)` for PDFs | An image or PDF exceeds its size limit |
| 415 | `{ "ok": false, "error": "Unsupported file type" }` | Extension is not in the table above |
| 416 | Empty | Unsatisfiable range |
| 500 | `{ "ok": false, "error": "Failed to read file" }` | Read failed |

---

## File serving

### `GET /api/files`

Serves local image files by absolute path, for images that chat messages and memory files reference. Access is limited to image types and a short list of directories. See [SECURITY.md](./SECURITY.md#file-serving) for the full threat model.

**Rate limit:** None

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | Absolute path to the image file. A leading `~` is replaced with the server user's home directory |

```
GET /api/files?path=/tmp/screenshot.png
GET /api/files?path=~/.openclaw/workspace/memory/image.jpg
```

**Allowed file types:**

| Extension | `Content-Type` |
|-----------|----------------|
| `.png` | `image/png` |
| `.jpg`, `.jpeg` | `image/jpeg` |
| `.gif` | `image/gif` |
| `.webp` | `image/webp` |
| `.svg` | `image/svg+xml` |
| `.avif` | `image/avif` |

**Allowed directory prefixes:** `/tmp`, `~/.openclaw`, and the configured `MEMORY_DIR` (default `~/.openclaw/workspace/memory`). The path is resolved first (so `..` cannot escape), checked against the prefixes, then resolved through symlinks and checked again. Each prefix is also accepted in its real-path form (for example `/tmp` is `/private/tmp` on macOS).

**Response:** the raw image bytes with `Content-Type` and `Content-Length`. SVG files are sent with `Content-Disposition: attachment` so a browser downloads them instead of rendering embedded scripts. The handler sets `Cache-Control: private, no-cache`, so a rewritten image at the same path is revalidated instead of being reused. There is no file size limit; the whole file is read into memory.

**Errors:** plain text bodies (`text/plain`), not JSON.

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `Missing path parameter` | `path` is missing or empty |
| 403 | `Not an allowed file type` | Extension is not in the table above (checked before the file is looked up) |
| 403 | `Access denied` | Path is outside the allowed directories, before or after symlink resolution |
| 404 | `Not found` | The file does not exist |
| 500 | `Failed to read file` | Read failure |

---

## Chat media

### `GET /api/chat-media`

Proxies an image that the gateway hosts for a chat reply. When an agent delivers a generated image as an attachment, the gateway stores it and puts an image block in the assistant message whose `url` is a gateway path such as `/api/chat/media/outgoing/<sessionKey>/<id>/full`. That path needs the gateway token, which the browser never holds, so the client loads it through this route and Nerve fetches it with the token.

**Rate limit:** General (60/min)

**Query parameters:**

| Param | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | `string` | Yes | Gateway media path of the form `/api/chat/media/outgoing/<sessionKey>/<mediaId>/<variant>` |

Only that one path shape is accepted: the session key segment may contain `A-Za-z0-9%._~-`, the media id `A-Za-z0-9_-`, and the variant lowercase letters (for example `full`). Query strings, fragments and dot segments (including percent-encoded ones) are refused.

```
GET /api/chat-media?path=%2Fapi%2Fchat%2Fmedia%2Foutgoing%2Fagent%253Amain%253Amain%2Fa1b2c3%2Ffull
```

**Behaviour.** Nerve sends `GET <gateway HTTP origin><path>` with `Authorization: Bearer <gateway token>`. A `ws://` or `wss://` `GATEWAY_URL` is converted to `http://` or `https://`. Redirects are not followed and the request times out after 30 seconds. The token is only used for trusted clients: when Nerve auth is enabled (the auth middleware has already checked the session), or when the client is on a loopback address (`X-Forwarded-For` and `X-Real-IP` are honoured only if the direct connection is loopback).

**Response:** 200 with the image bytes. Only `image/png`, `image/jpeg`, `image/gif`, `image/webp` and `image/avif` are passed through (SVG is refused because it could run script from Nerve's origin). Headers: `Content-Type` (the gateway's type without parameters), `X-Content-Type-Options: nosniff`, `Content-Length` when the gateway sent one, and `Cache-Control: no-cache` from the global API cache middleware.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "ok": false, "error": "Not a chat media path" }` | `path` is missing or does not match the accepted shape |
| 403 | `{ "ok": false, "error": "Chat media is only served to trusted clients" }` | Nerve auth is off and the client is not on loopback |
| 404 | `{ "ok": false, "error": "Media not found" }` | The gateway answered 404 |
| 502 | `{ "ok": false, "error": "Gateway unreachable" }` | The request to the gateway failed or timed out |
| 502 | `{ "ok": false, "error": "Gateway did not return an image" }` | The gateway answered with another non-success status (redirects included) or a `Content-Type` outside the list above |
| 503 | `{ "ok": false, "error": "Gateway token is not configured" }` | Nerve has no gateway token |

Checks run in this order: path shape (400), gateway token (503), trusted client (403), then the gateway request.

---

## Agent avatars

### `GET /api/agent-avatar?path=<gateway avatar path>`

Serves an agent image from OpenClaw without exposing the gateway token. Agent keys read `identity.emoji`, `identity.textAvatar`, `identity.avatar` and `identity.avatarUrl` from the existing `agents.list` refresh. A failed or unsupported image falls back to the configured emoji, then to letters; status colors and accessible names remain independent of the artwork.

**Rate limit:** General (60/min).

`GET /api/agent-avatar/<agentId>` serves the same image where only the id is known. It stands for `/avatar/<agentId>` without a base path, so behind a control-UI base path use `?path=`.

**Accepted paths:** `/avatar/<agentId>`, optionally prefixed by slash-separated control-UI base-path segments containing letters, numbers, `_` or `-`, and optionally followed by `?v=<revision>`. Agent ids follow OpenClaw's 64-character ASCII rule. Other queries, external URLs, encoded paths, traversal and fragments are refused. Nested prefixes follow OpenClaw's [resource URL builder](https://github.com/openclaw/openclaw/blob/main/src/gateway/control-ui-resource-routes.ts) and [base-path normalization](https://github.com/openclaw/openclaw/blob/main/src/gateway/control-ui-shared.ts).

**Trust:** The same trusted-client check as chat media applies. Nerve forwards the gateway token only to its configured gateway HTTP origin, never follows redirects, and bounds the initial fetch to 30 seconds and the body read to 10 seconds. Actual image bytes are capped at OpenClaw's 2 MiB limit, including responses with a missing or dishonest `Content-Length`.

**Response:** 200 with `image/png`, `image/jpeg`, `image/gif`, `image/webp` or `image/avif` bytes, `X-Content-Type-Options: nosniff`, a sandbox CSP and no-cache semantics. SVG and remote third-party avatar URLs are not rendered. Raster data URLs use the same 2 MiB decoded-byte limit and do not need the proxy.

**Errors:** 400 for an invalid path or agent ID, 403 for an untrusted client, 404 for a missing avatar, 502 for an unreachable gateway, redirect, unsupported type, oversized or incomplete body, and 503 when no gateway token is configured.

---

## Uploads

These routes support chat attachments. The client reads the upload policy from `GET /api/upload-config`, and can ask `POST /api/upload-reference/resolve` to turn a workspace file, or an uploaded file, into a canonical file reference. That reference path is for workspace files attached with "Add to chat" and for every file with a Gateway that advertises no attachment limits: with limits, browser uploads (images included) are sent to the Gateway in `chat.send` and never reach these routes. `GET /api/chat-attachment` downloads a file that came with a prompt.

### `GET /api/upload-config`

Returns the attachment policy: which upload modes are on and the limits for inline images. Every value comes from an environment variable and falls back to a default.

**Rate limit:** General (60/min)

**Response:**

```json
{
  "twoModeEnabled": false,
  "inlineEnabled": true,
  "fileReferenceEnabled": false,
  "inlineAttachmentMaxMb": 4
}
```

| Field | Type | Default | Environment variable | Meaning |
|-------|------|---------|----------------------|---------|
| `twoModeEnabled` | `boolean` | `false` | `NERVE_UPLOAD_TWO_MODE_ENABLED` | Lets the file picker accept any file type instead of images only |
| `inlineEnabled` | `boolean` | `true` | `NERVE_UPLOAD_INLINE_ENABLED` | Browser file uploads are enabled |
| `fileReferenceEnabled` | `boolean` | `false` | `NERVE_UPLOAD_FILE_REFERENCE_ENABLED` | Attachments can be sent as workspace file references. Also enables "Add to chat" in the file browser, which attaches a workspace file by its path, and lets the file picker accept any file type |
| `inlineAttachmentMaxMb` | `number` | `4` | `NERVE_UPLOAD_INLINE_ATTACHMENT_MAX_MB` | Size cap in MB for browser upload attachments that are not images. Used only with a Gateway that advertises no attachment limits; otherwise the Gateway's limits apply |

Boolean variables accept `1`, `true`, `yes`, `on`, `0`, `false`, `no` and `off` (case-insensitive, trimmed). Any other value, or an unset variable, gives the default. Number variables must be finite and greater than 0 (fractions are allowed); otherwise the default is used.

**Errors:** none specific to this route.

### `POST /api/upload-reference/resolve`

Turns attachments into canonical workspace file references. It accepts either workspace paths (JSON), which are validated and returned as references to the existing files, or file uploads (multipart), which are staged inside the workspace first. The reference gives the agent a path it can open.

**Rate limit:** General (60/min)

The request mode is chosen by the `Content-Type` header: JSON when it contains `application/json`, otherwise the body is parsed as form data.

**Request body:**

JSON mode:

```json
{ "paths": ["docs/note.md", "images/shot.png"], "agentId": "research" }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `paths` | `string[]` | One of `paths` or `path` | Relative workspace paths. Entries that are not strings, or are blank, are dropped. Takes precedence over `path` when it is an array |
| `path` | `string` | One of `paths` or `path` | A single relative workspace path |
| `agentId` | `string` | No | Workspace agent id for resolving the paths. When omitted, the root is `FILE_BROWSER_ROOT` if set, otherwise the main workspace. When sent, `FILE_BROWSER_ROOT` is not used |

Each path goes through the standard File browser path rules (inside the workspace root, no excluded names, symlinks must not leave the root). The target must exist and be a file.

Multipart mode: `multipart/form-data` with one or more file parts named `files` or `file` (both names are read, `files` first). Other parts are ignored. `agentId` is not read; uploads always go to the main workspace root (or `FILE_BROWSER_ROOT`). Each file is saved to:

```
<workspace root>/.temp/nerve-uploads/<YYYY>/<MM>/<DD>/<name>-<8 hex digits><ext>
```

The date is UTC. The upload directory can be moved with `NERVE_UPLOAD_STAGING_TEMP_DIR` (a leading `~/` is expanded), but it must stay inside the workspace root. `<name>` is the original file name reduced to its basename, with runs of characters outside `A-Za-z0-9._-` replaced by `-` and leading or trailing `-` removed (`upload.bin` if nothing is left). The route has no size limit of its own; the global request body limit applies (about 13 MB, answered with 413 and the plain text `Request body too large`). Files are not removed after staging.

**Response:**

```json
{
  "ok": true,
  "items": [
    {
      "kind": "direct_workspace_reference",
      "canonicalPath": "docs/note.md",
      "absolutePath": "/home/user/.openclaw/workspace/docs/note.md",
      "uri": "file:///home/user/.openclaw/workspace/docs/note.md",
      "mimeType": "text/markdown",
      "sizeBytes": 5,
      "originalName": "note.md"
    }
  ]
}
```

`items` has one entry per input, in input order.

| Field | Type | Description |
|-------|------|-------------|
| `kind` | `string` | `direct_workspace_reference` for JSON paths, `imported_workspace_reference` for uploaded files |
| `canonicalPath` | `string` | Path relative to the workspace root, with `/` separators |
| `absolutePath` | `string` | Real absolute path on the Nerve host (symlinks resolved) |
| `uri` | `string` | `file://` URI of `absolutePath` |
| `mimeType` | `string` | For uploads, the part's content type when set. Otherwise inferred from the file extension: `png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `svg`, `ico`, `txt`, `md`, `json`, `pdf`, `mov` and `mp4` are known, anything else is `application/octet-stream` |
| `sizeBytes` | `number` | File size in bytes |
| `originalName` | `string` | Basename of the path, or the uploaded file's name |

**Errors:** all bodies are `{ "ok": false, "error": "<message>" }`. The request fails as a whole if any one input fails.

| Status | `error` | Condition |
|--------|---------|-----------|
| 400 | `At least one workspace path is required.` | JSON mode without a usable `paths` or `path`, or a body that is not valid JSON |
| 400 | `At least one file is required.` | Form data without any file part |
| 400 | `Invalid agent id: <id>` | `agentId` fails the id rule (see [Workspace files](#workspace-files)) |
| 400 | `Resolved attachment path is not a file.` | A path points to a directory |
| 403 | `Invalid or excluded workspace path.` | Path is outside the workspace, excluded, escapes through a symlink, or does not exist |
| 403 | `Resolved attachment path is outside the workspace root.` | The real path is outside the workspace root, or the staging directory is outside it |
| 500 | The error message, or `Failed to resolve canonical upload reference` | Any other failure, including a request that is neither JSON nor form data (message from the runtime, for example `Content-Type was not one of "multipart/form-data" or "application/x-www-form-urlencoded".`) |

### `GET /api/chat-attachment/status`

Says whether `GET /api/chat-attachment` can serve files from this server, so the chat shows a download link only where it leads somewhere.

**Rate limit:** General (60/min)

**Response:** `{ "available": true }`. It is `true` when `NERVE_INBOUND_MEDIA_DIR` is set and is a directory, or when `GATEWAY_URL` points at this machine (`localhost`, `127.x.x.x`, `::1`) and the Gateway's `media/inbound/` directory exists. Otherwise `false`.

### `GET /api/chat-attachment`

Downloads a file that came with a chat prompt. A prompt sent with files (`chat.send` attachments) is recorded with `media://inbound/<id>` references; the Gateway documents no client call that returns their bytes, so Nerve reads the file from the Gateway's media store itself.

**Rate limit:** General (60/min)

| Query parameter | Required | Description |
|-----------------|----------|-------------|
| `ref` | Yes | The reference: `media://inbound/<id>`, where `<id>` is one file name (no `/`, `\`, leading dot, query or fragment) |
| `name` | No | File name for the download. Control characters, quotes, `/` and `\` are removed. Defaults to the stored name without the id the Gateway adds |
| `view` | No | `image` sends a raster image to be drawn in the chat. Any other value is refused |

Without `view` the response is a download: `Content-Type: application/octet-stream`, `Content-Disposition: attachment` (with an ASCII `filename` and a UTF-8 `filename*`), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, no-store`. An uploaded HTML or SVG file is never rendered from Nerve's origin.

With `view=image` the file is sent as `Content-Disposition: inline` with `nosniff` and `Cache-Control: private, no-cache`, only when its first bytes are those of a PNG, JPEG, GIF, WebP or AVIF image. `Content-Type` comes from those bytes, not from the file's name or recorded type.

**Errors:** all bodies are `{ "ok": false, "error": "<message>" }`.

| Status | Condition |
|--------|-----------|
| 400 | `ref` is missing or not an inbound media reference, or `view` is not `image` |
| 403 | The client is not trusted (auth is off and the request is not from loopback) |
| 404 | Downloads are not available from this server, or the file is not in the media directory, or it is a link or a directory |
| 415 | `view=image` and the file is not one of those image types |

---

## Codex limits

### `GET /api/codex-limits`

Returns the OpenAI plan limits (the ChatGPT or Codex windows). It reads the Gateway's `usage.status` first, which works on any host the Gateway can reach. Only when the Gateway reports no OpenAI windows does it use the local Codex CLI: the ChatGPT usage API (needs the access token in `~/.codex/auth.json`), then the newest local Codex session files (`~/.codex/sessions/**/*.jsonl`, latest 10 files). The Gateway answer is cached for 1 minute; the local fallback for 5 minutes (30 seconds after an unavailable result).

**Rate limit:** None

**Response:**

```json
{
  "available": true,
  "source": "gateway",
  "plan": "plus",
  "plan_type": "plus",
  "windows": [
    { "label": "5h", "used_percent": 20, "left_percent": 80, "resets_at_epoch": 1796068478000 },
    { "label": "Week", "used_percent": 3, "left_percent": 97, "resets_at_epoch": 1796593022000 }
  ],
  "five_hour_limit": {
    "used_percent": 20,
    "left_percent": 80,
    "resets_at": 1796068478,
    "resets_at_formatted": "14:00"
  },
  "weekly_limit": {
    "used_percent": 3,
    "left_percent": 97,
    "resets_at": 1796593022,
    "resets_at_formatted": "Dec 07, 14:00"
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `available` | `boolean` | `false` when no source worked |
| `source` | `"gateway" \| "api" \| "local"` | Where the numbers came from |
| `windows` | `object[]` | Every window in one shape for all sources: the source's `label` (`5h`, `Week`, or a model name), `used_percent`, `left_percent` and `resets_at_epoch` (epoch **milliseconds**, or `null`) |
| `five_hour_limit`, `weekly_limit` | `object` | The two main windows in the older shape. `resets_at` is epoch **seconds** and `resets_at_formatted` a 24-hour time on the server, with day and month for the weekly window |
| `credits.balance` | `number \| null` | Credit balance, when reported (the `api` source) |
| `plan` | `string \| null` | Plan name, when reported. The panel shows it beside the heading, as it does for Claude |
| `plan_type` | `string \| null` | The same plan name, in the field older clients read |
| `reason` | `"no-source" \| "error"` | When `available` is `false`: `no-source` means nothing on this host could report plan limits (the panel hides the section); `error` means a source failed and `error` says why |

When nothing is found the response is `{ "available": false, "reason": "no-source", "error": "No Codex data found" }` with status 200. When the Gateway itself failed, `reason` is `error` and `error` carries its message. An unexpected failure returns 500 with `{ "available": false, "error": "Failed to fetch Codex limits" }`. The Gateway's account email is never forwarded.

---

## Claude Code limits

### `GET /api/claude-code-limits`

Returns the Claude plan limits. It reads the Gateway's `usage.status` first (a Claude plan credential in OpenClaw reports its session and weekly windows there). Only when the Gateway reports no Claude windows does it fall back to the Claude CLI, which Nerve runs in a pseudo-terminal to read its `/usage` screen; the CLI prints reset times in UTC as text and Nerve converts them to epoch milliseconds. The Gateway answer is cached for 1 minute; the CLI result for 5 minutes.

The CLI fallback never starts a CLI that cannot answer, and fails at once with the reason:

- It finds `claude` through `CLAUDE_BIN`, the usual install folders, `PATH`, npm, pnpm, Volta, Bun, Yarn, nvm, fnm, asdf and mise, and finally the user's login shell. Not found is `reason: "no-source"`, not an error.
- It checks that the CLI finished its first-run setup (`hasCompletedOnboarding` in `~/.claude.json`) before spawning anything, because a first start writes onboarding state into `~/.claude`.
- It runs in `${NERVE_DATA_DIR:-~/.nerve}/claude-usage` (owner only), never in `/tmp`. If the CLI asks to trust that folder, Nerve accepts for that folder only.
- A first-run or sign-in screen on the CLI ends the check at once, and so does a CLI that shows no plan usage (a setup token or an API key may not have any).

**Rate limit:** None

**Response:**

```json
{
  "available": true,
  "source": "gateway",
  "plan": "Max (20x)",
  "windows": [
    { "label": "5h", "used_percent": 41, "left_percent": 59, "resets_at_epoch": 1796068478000 },
    { "label": "Week", "used_percent": 12, "left_percent": 88, "resets_at_epoch": 1796593022000 }
  ],
  "session_limit": {
    "used_percent": 41,
    "left_percent": 59,
    "resets_at_epoch": 1796068478000,
    "resets_at_raw": "2026-11-30T19:34:38.000Z"
  },
  "weekly_limit": {
    "used_percent": 12,
    "left_percent": 88,
    "resets_at_epoch": 1796593022000,
    "resets_at_raw": "2026-12-06T21:17:02.000Z"
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `available` | `boolean` | `false` when no source gave limits |
| `source` | `"gateway" \| "claude-cli"` | Where the numbers came from |
| `plan` | `string \| null` | Plan name from the Gateway, such as `Max (20x)` |
| `windows` | `object[]` | Every window in one shape for all sources: the source's `label` (`5h`, `Week`, or a model name), `used_percent`, `left_percent` and `resets_at_epoch` (epoch ms, or `null`) |
| `session_limit`, `weekly_limit` | `object` | The two main windows in the older shape. `resets_at_raw` is the reset text as the CLI printed it (an ISO time from the Gateway) |
| `error` | `string` | When `available` is `false`, why |
| `reason` | `"no-source" \| "error"` | `no-source`: the CLI is not installed and the Gateway has no Claude plan, so the panel hides the section. `error`: a source failed and `error` says why |
| `failure` | `string` | The CLI's failure as a code: `not-installed`, `first-run`, `not-signed-in`, `start-timeout`, `no-data` or `spawn-failed` |

An unexpected failure returns 500 with `{ "available": false, "error": "Failed to fetch Claude Code limits" }`. The Gateway's account email is never forwarded.

---

## Kanban

Task board with configurable columns, agent execution, and a proposal workflow. Tasks, proposals and the board config are stored in `${NERVE_DATA_DIR:-~/.nerve}/kanban/tasks.json`, with an append-only `audit.log` next to it. See [Architecture](./ARCHITECTURE.md#kanban-subsystem) for design details.

Every Kanban route uses the General rate limiter (60/min), except the two lists the app polls, `GET /api/kanban/tasks` and `GET /api/kanban/proposals`, which use the Polling limiter (150/min). The workflow endpoints (execute, approve, reject, abort) record the actor as `operator`; there is no per-actor permission check.

### Task object

All task endpoints return a `KanbanTask` object. Optional fields are left out of the JSON when unset.

`POST /api/kanban/tasks` and versioned `PATCH /api/kanban/tasks/:id` accept `prerequisiteIds`, an optional array of up to 50 distinct task IDs. Omit it to retain existing links on update. Send `[]` to clear them. Older records with no field have no prerequisites. The store checks the current version and validates the graph during the same locked write. Missing IDs, duplicates, self-links and cycles return 400. A stale version returns 409.

When saving a draft, send its original `creationId` on PATCH (`null` for a legacy record). A replacement with the same ID and version returns 409. For newly picked links, include `prerequisiteCreations` as an array of `{id, creationId}` pairs alongside `prerequisiteIds`. Selecting a task that has since been replaced returns 400. These optional checks run under the write lock. They are not stored on the task.

Task lists and board summaries include `unresolvedPrerequisiteCount` for linked tasks. Only `done` resolves a reference. Cancelling, reopening or deleting the prerequisite leaves a warning. A deleted ID stays reserved while referenced. Remove it or replace it in the next link edit. Links are advisory. They never trigger, block or cancel execution, and the disk format remains compatible with older readers.

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Slug derived from the title: lowercased, other characters collapsed to `-`, at most 30 characters (`task` if nothing is left). A clash gets `-2`, `-3` and so on. Never changes |
| `title` | `string` | Task title (1 to 500 chars) |
| `description` | `string` | Optional description (max 10000 chars) |
| `status` | `string` | Column key: a built-in status (`backlog`, `todo`, `in-progress`, `review`, `done`, `cancelled`) or a custom column key from the board config |
| `priority` | `string` | One of: `critical`, `high`, `normal`, `low` |
| `createdBy` | `string` | `"operator"` or `"agent:<name>"`, as sent by the creator (default `"operator"`). For tasks created from a proposal, the proposal's `proposedBy` |
| `createdAt` | `number` | Epoch milliseconds |
| `updatedAt` | `number` | Epoch milliseconds |
| `version` | `number` | CAS version. Starts at 1 and goes up by 1 on every PATCH, reorder, workflow transition (execute, approve, reject, abort, run completion), unconfirmed stop and applied update proposal |
| `sourceSessionKey` | `string` | Optional originating session key |
| `assignee` | `string` | Optional. `"operator"` or `"agent:<id>"`, stored in canonical form (see below) |
| `labels` | `string[]` | Tags (max 50, each max 100 chars) |
| `columnOrder` | `number` | Position within the status column (lowest first) |
| `run` | `object` | Current or last run link (see below) |
| `result` | `string` | Agent result text with Kanban markers stripped (max 50000 chars when set through the API) |
| `resultAt` | `number` | When `result` was set (epoch ms) |
| `completedAt` | `number` | When the task last entered `done` (epoch ms). Set by the server and removed when the task leaves `done` |
| `reviewAt` | `number` | When the task last entered `review`, or got a new `result` while there (epoch ms). Set by the server and removed when the task leaves `review`. Notes, labels and a new place in the column leave it alone. A task in review since before this field existed gets it on its next edit |
| `model` | `string` | Model override for execution |
| `thinking` | `string` | Thinking level: `off`, `low`, `medium`, `high` |
| `dueAt` | `number` | Due date (epoch ms) |
| `estimateMin` | `number` | Estimated minutes |
| `actualMin` | `number` | Actual minutes |
| `feedback` | `array` | Feedback entries `{ at, by, note }`, added by approve (with a note), reject, and abort (with a note). A reject's entry also keeps the result it sent back as `result` (up to 4000 characters) |
| `triageLabels` | `object` | What the triage sweep last did with each duplicate label on this task (`added` or `removed`). Set by the server, so a sweep does not undo a label change the operator made |

**Run link object** (`run`):

| Field | Type | Description |
|-------|------|-------------|
| `sessionKey` | `string` | Run correlation key generated by Nerve at execute time: `kanban-root:kb-<title-slug>-<id>-v<version>-<epoch ms>` (a run an earlier Nerve launched with `sessions_spawn` has `kb-<id>-<epoch ms>`). It is not necessarily a gateway session key |
| `childSessionKey` | `string` | The worker session's real key, attached once the launch reports it |
| `sessionId` | `string` | Same value as `childSessionKey` |
| `runId` | `string` | Gateway run ID, when the launch returned one |
| `startedAt` | `number` | Epoch milliseconds |
| `endedAt` | `number` | Epoch milliseconds |
| `status` | `string` | `running`, `done`, `error`, `aborted` |
| `error` | `string` | Error message when the run failed, for example `Spawn failed: ...` or `Run timed out (polling limit reached)`. On an `aborted` run: the gateway did not confirm that the agent stopped |

The `run` link is owned by the server: `PATCH` ignores it.

**Assignee rules:**
- Accepted values are `"operator"` and `"agent:<id>"`. Anything after the agent ID is dropped, so `agent:designer:main` and `agent:designer:subagent:abc` are both stored as `agent:designer`.
- `agent:main` (with or without a suffix) is rejected with 400 `{ "error": "validation_error", "details": "Invalid Kanban assignee: agent:main" }`.
- The assignee decides how `execute` launches the task. An older task that still has `agent:main` stored is treated as unassigned.

### Statuses and workflow

A status key is lowercase kebab-case, 1 to 64 characters (`^[a-z0-9]+(?:-[a-z0-9]+)*$`). A task's status must be a built-in status or a key in the board config's `columns`; any other value returns 400 with an `allowed` list.

| From | To | Trigger |
|------|----|---------|
| `todo`, `backlog` | `in-progress` | `POST /api/kanban/tasks/:id/execute` |
| `in-progress` (run `running`) | `review` | The run finishes (server poller or `POST .../complete` without `error`) |
| `in-progress` (run `running`) | `todo` | The run fails, times out or cannot be launched (run `error`), or `POST .../abort` (run `aborted`) |
| `review` | `done` | `POST /api/kanban/tasks/:id/approve` |
| `review` | `todo` | `POST /api/kanban/tasks/:id/reject` (clears `run`, `result`, `resultAt`) |
| any status (run `running`) | any other allowed status except `in-progress` | `PATCH` with `status`, reorder, or an applied update proposal. The run ends as `aborted` (with `endedAt`) and the agent session gets a best-effort `chat.abort`, as with `POST .../abort`; the task stays in the column it was moved to. This holds whatever column the task was in, for example `review` to `done` with the run still `running`. A task with no run, or a run that is not `running`, keeps its run as it is |
| any | any allowed status | `PATCH` with `status`, reorder, or an applied update proposal. No workflow checks, and the run is not touched except as the row above says |

No workflow endpoint moves a task to `cancelled`; use `PATCH` or reorder. Every status change through these paths places the task at the end of its new column, except reorder, which places it at `targetIndex`.

### `GET /api/kanban/tasks`

List tasks with optional filters and pagination.

**Rate limit:** Polling (150/min), because the board, the Tasks tab of the side panel and the Desk read this list every few seconds. Creating and changing tasks keeps its own General count.

**Query parameters:**

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `status` | `string` | *(all)* | Filter by status. Repeatable or comma-separated (e.g. `?status=todo,in-progress`). `status[]` also works |
| `priority` | `string` | *(all)* | Filter by priority. Repeatable or comma-separated. `priority[]` also works |
| `assignee` | `string` | *(all)* | Exact match against the stored (canonical) assignee, e.g. `agent:designer` |
| `label` | `string` | *(all)* | Each repeated label must match |
| `view` | `string` | *(full)* | Use `board` for cards with `summary: true`, a description preview, empty feedback and no full description or result. The first page includes board configuration. |
| `q` | `string` | *(none)* | Case-insensitive substring search over title, description, and labels |
| `limit` | `number` | `50` | Page size, clamped to 1 to 200 |
| `offset` | `number` | `0` | Pagination offset |

An unknown status or priority matches nothing. Fetch a full task by ID before
editing it. The tasks and proposals lists share an `X-Kanban-Revision`. Each
URL has its own `ETag`. Sending that tag in `If-None-Match` returns HTTP 304
with no body if the board is unchanged. Restart pagination when the revision
changes between pages.

**Response:**

```json
{
  "items": [
    {
      "id": "refactor-auth-module",
      "title": "Refactor auth module",
      "status": "todo",
      "priority": "high",
      "createdBy": "operator",
      "createdAt": 1708100000000,
      "updatedAt": 1708100500000,
      "version": 3,
      "labels": ["backend"],
      "columnOrder": 0,
      "feedback": []
    }
  ],
  "total": 12,
  "limit": 50,
  "offset": 0,
  "hasMore": false
}
```

Tasks are sorted by the board's column order, then `columnOrder`, then most recently updated first.

### `GET /api/kanban/tasks/:id`

Fetch a single task by ID.

**Rate limit:** General (60/min)

**Response:** The matching `KanbanTask` object.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 404 | `{ "error": "not_found" }` | Task not found (no `details` on this route) |

### `POST /api/kanban/tasks`

Create a new task. It is appended to the end of its column.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "title": "Refactor auth module",
  "description": "Extract session logic into its own service",
  "status": "todo",
  "priority": "high",
  "assignee": "agent:designer",
  "labels": ["backend", "refactor"],
  "model": "anthropic/claude-sonnet-4-20250514",
  "thinking": "medium",
  "dueAt": 1708200000000,
  "estimateMin": 60
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | `string` | Yes | Task title (1 to 500 chars) |
| `description` | `string` | No | Description (max 10000 chars) |
| `status` | `string` | No | Initial status (any allowed status, no workflow check). Defaults to the board's `defaults.status` (`todo` by default) |
| `priority` | `string` | No | Priority. Defaults to the board's `defaults.priority` (`normal` by default) |
| `createdBy` | `string` | No | `"operator"` or `"agent:<name>"`. Default: `"operator"` |
| `sourceSessionKey` | `string` | No | Originating session key (max 500 chars) |
| `assignee` | `string` | No | `"operator"` or `"agent:<id>"`, canonicalized as described under Assignee rules |
| `labels` | `string[]` | No | Tags (max 50 items, each max 100 chars). Default: `[]` |
| `model` | `string` | No | Model for agent execution (max 200 chars) |
| `thinking` | `string` | No | Thinking level: `off`, `low`, `medium`, `high` |
| `dueAt` | `number` | No | Due date (epoch ms) |
| `estimateMin` | `number` | No | Estimated minutes (0 or more) |

**Response (201):** The created `KanbanTask` object, with `version: 1`.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON (`details: "Invalid JSON body"`) or schema failure (`details` lists `<field>: <message>` pairs joined by `; `) |
| 400 | `{ "error": "validation_error", "details": "status: Unknown status \"blocked\"", "allowed": ["backlog", "..."] }` | Well-formed status that is not a built-in status or a configured column |
| 400 | `{ "error": "validation_error", "details": "Invalid Kanban assignee: agent:main" }` | Assignee cannot be canonicalized |

### `PATCH /api/kanban/tasks/:id`

Update a task. Requires the current `version` for optimistic concurrency (CAS). Send `null` for nullable fields to clear them. Omitted fields are left alone.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "version": 3,
  "title": "Updated title",
  "priority": "critical",
  "assignee": null
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `version` | `number` | Yes | Current task version (integer, 1 or more) |
| `title` | `string` | No | New title (1 to 500 chars) |
| `description` | `string \| null` | No | New description (max 10000 chars). `null` clears |
| `status` | `string` | No | New status. No workflow checks; the task moves to the end of the new column. A status change to any status other than `in-progress` while the run is `running` ends the run as `aborted` and asks the gateway to stop the agent session, as `POST .../abort` does (best effort, see there). With no run, or a run that is not `running`, nothing happens to the run |
| `priority` | `string` | No | New priority |
| `assignee` | `string \| null` | No | New assignee (canonicalized). `null` clears |
| `labels` | `string[]` | No | Replaces all labels (max 50, each max 100 chars) |
| `model` | `string \| null` | No | Model override (max 200 chars). `null` clears |
| `thinking` | `string \| null` | No | Thinking level. `null` clears |
| `dueAt` | `number \| null` | No | Due date. `null` clears |
| `estimateMin` | `number \| null` | No | Estimated minutes (0 or more). `null` clears |
| `actualMin` | `number \| null` | No | Actual minutes (0 or more). `null` clears |
| `result` | `string \| null` | No | Result text (max 50000 chars). `null` clears |
| `resultAt` | `number \| null` | No | Result timestamp. `null` clears |
| `feedback` | `array` | No | Replaces the whole feedback list. Each entry: `{ at: number, by: "operator" \| "agent:<name>", note: string }` |
| `run` | `object \| null` | No | Accepted by the schema but ignored: the run link is server-owned |

**Response:** The updated `KanbanTask` object (version incremented).

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON, schema failure, or invalid assignee |
| 400 | `{ "error": "validation_error", "details": "status: Unknown status \"...\"", "allowed": [...] }` | Status not allowed on this board |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Task not found |
| 409 | `{ "error": "version_conflict", "serverVersion": 4, "latest": { ... } }` | Version mismatch. `latest` is the current `KanbanTask`, so you can retry with its `version` |

### `DELETE /api/kanban/tasks/:id`

Delete a task permanently. Works in any status. A run that is under way is stopped, as when its card leaves In progress.

**Rate limit:** General (60/min)

**Query parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `version` | `number` | No | The version of the task you saw. A task that changed since is not deleted. Without it the task is deleted as it is |

**Response:**

```json
{ "ok": true }
```

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | `version` is not a whole number above 0 |
| 409 | `{ "error": "version_conflict", "details": "...", "serverVersion": 5, "latest": { ... } }` | The task changed since `version` |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Task not found |

### `POST /api/kanban/tasks/:id/reorder`

Move a task to a position in its own column or in another column. CAS-versioned. This is a plain move with no workflow checks (moving a task to `in-progress` does not start a run). A status change to any status other than `in-progress` while the run is `running` ends the run as `aborted` (with `endedAt`) and asks the gateway to stop the run's agent session, as `POST .../abort` does; with no run, or a run that is not `running`, nothing happens to the run. The stop request is best effort and skipped when the run has no child session yet (the launch is still in flight; Nerve then sends it when the launch links the child). The task stays in the column it was moved to.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "version": 3,
  "targetStatus": "in-progress",
  "targetIndex": 0
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `version` | `number` | Yes | Current task version |
| `targetStatus` | `string` | Yes | Target column key (any allowed status) |
| `targetIndex` | `number` | Yes | Zero-based position in the target column (integer, 0 or more). Values past the end are clamped to the end |
| `anchor` | `object` | No | In a filtered view, give a neighbouring card’s `id` and `side` of `before` or `after` to locate the move in the full column. This takes precedence over the visible index. |

The target column's tasks are renumbered `0`, `1`, `2` and so on with the moved task inserted at `targetIndex`. Only the moved task's `version` goes up; the renumbered neighbours get a new `columnOrder` and `updatedAt` but keep their `version`.

**Response:** The moved `KanbanTask` object.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON or body (an unknown `targetStatus` also returns `allowed`) |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Task not found |
| 409 | `{ "error": "version_conflict", "serverVersion": 4, "latest": { ... } }` | Version mismatch |

### `POST /api/kanban/tasks/:id/execute`

Start an agent run for a task in `todo` or `backlog` and move it to `in-progress`. The response comes back before the agent is launched; launching and completion tracking run in the background.

**Rate limit:** General (60/min)

**Request body (optional):**

```json
{
  "model": "anthropic/claude-sonnet-4-20250514",
  "thinking": "high"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `model` | `string` | No | Model override (max 200 chars). Saved on the task |
| `version` | `number` | No | Version of the saved instructions. A mismatch returns HTTP 409 and launches nothing. |
| `thinking` | `string` | No | Thinking override: `off`, `low`, `medium`, `high`. Saved on the task |

**Launch settings:**
- Model: request `model`, then the task's `model`, then the board's `defaultModel`. If none is set, no model is sent with the launch.
- Thinking: request `thinking`, then the task's `thinking`, then the board's `defaultThinking`. If the result is empty or `off`, the run is launched with `low`.
- The worker's prompt contains the task title and description (the title again when there is no description) and asks for a clear summary of what was done. For a task that was sent back, it also carries the result that was rejected and the last five feedback notes, so the agent can change that work as asked.

**Execution paths:**
- Every task runs under its assignee’s root session. Unassigned and operator tasks use the default agent from `agents.list`, falling back to `agent:main:main` on legacy gateways without a roster. Nerve checks the parent with `sessions.list`, stores its key on the run, creates a child using `sessions.create`, then sends the prompt with `sessions.send`. If sending fails, Nerve requests deletion of the child.
- After the child finishes, Nerve reads its reply with `sessions.get` and saves it with any proposals. Nerve attempts a single completion report to the original parent after the save.
- The child has the parent agent's tools, `exec` included. Nerve no longer uses the `sessions_spawn` tool on `/tools/invoke` for Kanban: a child spawned that way inherits that endpoint's tool deny list and has no shell.

**Response:** The updated `KanbanTask` object with `status: "in-progress"`, a new `run` (`sessionKey`, `startedAt`, `status: "running"`), and `result`/`resultAt` cleared. `run.childSessionKey` and `run.runId` are attached later.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON or body fields |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Task not found |
| 409 | `{ "error": "duplicate_execution", "details": "Task is already being executed" }` | The task is already `in-progress` (with or without an active run) |
| 409 | `{ "error": "invalid_execution_target", "details": "..." }` | The parent is missing or ambiguous, or the previous run needs result recovery |
| 409 | `{ "error": "version_conflict", "details": "...", "latest": { ... } }` | The saved instructions changed before launch |
| 409 | `{ "error": "invalid_transition", "from": "done", "to": "in-progress", "details": "This task is not waiting to run. It is in Done.", "message": "<same as details>" }` | Task is not in `todo` or `backlog` |
| 500 | `{ "error": "Internal server error" }` | The gateway session lookup for the parent root failed |

**Notes:**
- Pollers check 3 seconds after launch, then every 5 seconds, for up to 720 checks (about 60 minutes). After that the run fails with `Run timed out (polling limit reached)`.
- Pollers live in the server process. When Nerve restarts, it picks up every task that is still `in-progress` with a running run, 3 seconds after start-up, from the identifiers stored on the run. A resumed poller reads the child session before the limit counts the run's age, so a run that finished while Nerve was down completes as below, and a run that is still going has its 720 checks counted from `run.startedAt`. A child that has left the session list is read from its history, and the run completes only when the history ends with the agent's final reply (`__openclaw.runTerminal`, or `stopReason: "stop"`). Otherwise it keeps being polled until the limit.
- On success the task moves to `review` with the agent's last message as `result` (`Completed (no result text)` when there is none). Kanban markers in it become proposals and are stripped from `result`.
- On failure the task moves back to `todo` with `run.status: "error"` and `run.error` set. A launch failure shows as `Spawn failed: <message>`. A child that times out, is interrupted (a gateway restart) or is stopped ends the run at the next check, as `Agent run timed out`, `Agent run was interrupted` or `Agent run was stopped`; a stopped child sends its parent root no report.

### `POST /api/kanban/tasks/:id/retry-result`

When a finished run’s result cannot be read after retries, the task
can carry `run.resultUnavailable: true`. Submit the current task `version` and
the original `run.sessionKey` as `sessionKey`. This reads the original child
and returns the updated task on success. It never launches another worker.
HTTP 409 means the task or run changed. HTTP 503 means the result is still
unavailable, empty, or cannot be attributed to the original run. Refresh the
card before trying again. Deploy the matching browser and server together.
An older browser can use this endpoint until the new action is available.

### `POST /api/kanban/tasks/:id/complete`

Complete the task's active run. Nerve's own pollers update the store directly and do not call this endpoint; use it when you track a run yourself. There is no separate webhook secret: it uses the same authentication as every other API route.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "sessionKey": "kb-refactor-auth-module-1708100000000",
  "result": "Refactored auth module. Extracted SessionService class..."
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `sessionKey` | `string` | Yes | Identifies the active run (1 to 500 chars). Matches the run's `sessionKey`, `childSessionKey`, `sessionId`, or `runId` |
| `result` | `string` | No | Agent output (max 50000 chars). Kanban markers are turned into proposals and stripped |
| `error` | `string` | No | Error message (max 5000 chars). If set, the run fails, the task moves to `todo`, `result` is cleared, and markers are not parsed |

Without `error`: `run.status` becomes `done`, the task moves to `review`, and a non-empty `result` is stored with `resultAt`. Proposals from markers use `proposedBy: "agent:<sessionKey>"` and `sourceSessionKey: <sessionKey>`; a marker that fails validation is skipped.

**Response:** The updated `KanbanTask` object.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON, missing `sessionKey`, or fields over their limits |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Task not found |
| 409 | `{ "error": "invalid_transition", "from": "<status>", "to": "review", "details": "No active run to complete on task \"<id>\"", "message": "<same as details>" }` | The task has no run with `status: "running"` (`to` is `todo` when `error` was sent) |
| 409 | `{ "error": "invalid_transition", "from": "<status>", "to": "review", "details": "Run key mismatch for task \"<id>\": active run is \"<key>\", got \"<sessionKey>\"", "message": "<same as details>" }` | `sessionKey` does not match the active run. Nothing is changed and no proposals are created |

### `POST /api/kanban/tasks/:id/approve`

Approve a task in review. Moves it to `done`.

**Rate limit:** General (60/min)

**Request body (optional):**

```json
{
  "note": "Looks good, nice work"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `note` | `string` | No | Approval note (max 5000 chars). Added to `feedback` as `operator` |
| `version` | `number` | No | The task `version` the operator reviewed. If the task changed since (a worker sent a newer result back to review), it stays in `review` and the request answers 409. Without it, any task in `review` is approved |

**Response:** The updated `KanbanTask` object with `status: "done"`.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON, `note` too long, or `version` not a positive integer |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Task not found |
| 409 | `{ "error": "invalid_transition", "from": "<status>", "to": "done", "details": "This task is not waiting for review. It is in <column title>.", "message": "<same as details>" }` | Task not in `review` |
| 409 | `{ "error": "version_conflict", "details": "...", "serverVersion": 5, "latest": { ... } }` | `version` given and the task changed since; it is left as it is |

### `POST /api/kanban/tasks/:id/reject`

Reject a task in review. Moves it back to `todo` and clears `run`, `result`, and `resultAt` so it can be executed again. The feedback entry keeps the result it sent back as `result`, and the next run's prompt carries it with the note.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "note": "Missing error handling for edge cases"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `note` | `string` | Yes | Rejection reason (1 to 5000 chars). Added to `feedback` as `operator` |
| `version` | `number` | No | The version of the task you reviewed. A task that changed since answers 409 |
| `start` | `boolean` | No | Starts the task's agent on the note in the same request, as `execute` does. Nothing starts for a task that no agent has |

**Response:** The updated `KanbanTask` object, with `status: "todo"`, or `"in-progress"` when `start` started its agent.

When the agent could not start, the note is saved all the same. The answer is still 200, with the task in To do and `startError: { "error": "...", "details": "..." }` beside its fields. The reason is also kept on the task as a run with `status: "error"`, so it is not lost when the window that asked was closed.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Missing body, invalid JSON, or missing or empty `note` |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Task not found |
| 409 | `{ "error": "version_conflict", "details": "...", "serverVersion": 5, "latest": { ... } }` | The task changed since `version` |
| 409 | `{ "error": "invalid_transition", "from": "<status>", "to": "todo", "details": "This task is not waiting for review. It is in <column title>.", "message": "<same as details>" }` | Task not in `review` |

### `POST /api/kanban/tasks/:id/abort`

Abort a running task. Marks the run `aborted` (with `endedAt`) and moves the task back to `todo`. Nerve stops tracking the run and asks the gateway to stop the run's agent session (`chat.abort` on `run.childSessionKey`). That request is best effort: it is skipped when the run has no child session yet (the launch is still in flight; Nerve then sends it when the launch links the child), and a failed or slow gateway does not change the response. When the gateway does not confirm the stop, for example because the agent went on under another run ID, the ended run gets a `run.error` that says the agent may still be working. That warning can arrive after the response and raises the task's `version` again, so read the task before the next versioned request.

**Rate limit:** General (60/min)

**Request body (optional):**

```json
{
  "expectedRunKey": "<run.sessionKey of the run you want to stop>",
  "note": "Taking too long, will retry with a different approach"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `expectedRunKey` | `string` | No | The `run.sessionKey` of the run to stop. If the task has another run by now, nothing is stopped and the response is 409. Without it, the current run is stopped, whichever it is. The Desk always sends the key it shows. The board stops a run by moving its card out of In progress |
| `note` | `string` | No | Abort reason (max 5000 chars). Added to `feedback` as `operator` |

**Response:** The updated `KanbanTask` object with `status: "todo"`.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON, `note` too long or `expectedRunKey` empty |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Task not found |
| 409 | `{ "error": "invalid_transition", "from": "<status>", "to": "todo", "details": "This task is not running. It is in <column title>.", "message": "<same as details>" }` | Task not `in-progress` with a running run |
| 409 | `{ "error": "invalid_transition", "from": "in-progress", "to": "todo", "details": "This task run changed. Refresh before stopping it.", "message": "<same as details>" }` | `expectedRunKey` is not the key of the current run |

### `GET /api/kanban/proposals`

List Kanban proposals (suggested task creations and updates).

**Rate limit:** Polling (150/min), because the board and the Desk read this list every few seconds. Creating a proposal keeps its own General count.

**Query parameters:**

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `status` | `string` | *(all)* | Filter by status: `pending`, `approved`, `rejected` |

**Response:**

```json
{
  "proposals": [
    {
      "id": "f8e7d6c5-1234-4abc-9def-0123456789ab",
      "type": "create",
      "payload": { "title": "Add rate limiting to API", "priority": "high" },
      "proposedBy": "agent:designer",
      "proposedAt": 1708100000000,
      "status": "pending",
      "version": 1
    }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | UUID |
| `type` | `string` | `create` or `update` |
| `payload` | `object` | Proposed task fields (assignee canonicalized) |
| `sourceSessionKey` | `string` | Optional originating session key |
| `proposedBy` | `string` | `"operator"` or `"agent:<name>"` |
| `proposedAt` | `number` | Epoch milliseconds |
| `status` | `string` | `pending`, `approved`, `rejected` |
| `version` | `number` | 1 when created, 2 after it is approved or rejected through the API. Not used for concurrency checks |
| `resolvedAt` | `number` | When it was approved or rejected |
| `resolvedBy` | `string` | `operator` for API approvals and rejections; the proposer itself when applied automatically |
| `reason` | `string` | Rejection reason |
| `resultTaskId` | `string` | ID of the created or updated task |

Proposals are sorted most recent first.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "Invalid status filter" }` | Unknown `status` value |

### `POST /api/kanban/proposals`

Create a proposal. Agents usually create them through Kanban markers in their run result (see notes), but this endpoint creates one directly.

**Rate limit:** General (60/min)

**Request body:**

```json
{
  "type": "create",
  "payload": {
    "title": "Add rate limiting to API",
    "priority": "high",
    "labels": ["backend"]
  },
  "proposedBy": "agent:designer"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | `string` | Yes | `"create"` or `"update"` |
| `payload` | `object` | Yes | Task fields. Schema depends on `type` (see below). Unknown keys are dropped |
| `sourceSessionKey` | `string` | No | Originating session key (max 500 chars) |
| `proposedBy` | `string` | No | `"operator"` or `"agent:<name>"`. Default: `"operator"` |

**Create payload fields:** `title` (required, 1 to 500 chars), `description` (max 10000), `status`, `priority`, `assignee`, `labels` (max 50, each max 100), `model` (max 200), `thinking`, `dueAt`, `estimateMin` (0 or more). The created task gets `createdBy` set to the proposal's `proposedBy`.

**Update payload fields:** `id` (required, must reference an existing task), `title` (1 to 500), `description` (max 10000), `status`, `priority`, `assignee`, `labels` (max 50, each max 100), `result` (max 50000). Applying an update skips the version check and the workflow checks, increments the task's `version`, and moves the task to the end of its column if `status` changes. A status change to any status other than `in-progress` while the run is `running` ends the run as `aborted` and asks the gateway to stop the agent session, as `PATCH` does (best effort, see `POST .../abort`); with no run, or a run that is not `running`, nothing happens to the run. This also holds for an update the board applies at once under `proposalPolicy: "auto"`, including one from a marker in another task's result.

**Response (201):** The created proposal object.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON, invalid body, payload invalid for `type`, or invalid assignee |
| 400 | `{ "error": "validation_error", "details": "status: Unknown status \"...\"", "allowed": [...] }` | Payload `status` not allowed on this board |
| 404 | `{ "error": "not_found", "details": "Referenced task not found: <id>" }` | Update proposal references a task that does not exist |

**Notes:**
- With `proposalPolicy: "confirm"` (default) the proposal stays `pending` until it is approved or rejected.
- With `proposalPolicy: "auto"` it is applied immediately and returned as `approved`, with `resolvedBy` set to the proposer and `resultTaskId` set.
- Kanban markers (`[kanban:create]{...}[/kanban:create]`, `[kanban:update]{...}[/kanban:update]`) in a run's result text are turned into proposals when the run completes: at most 5 per result, each JSON payload at most 2048 bytes and a JSON object with a non-empty `title` (create) or `id` (update). These skip the payload schemas above; only `status` and `assignee` are checked, and a marker that fails is skipped. `proposedBy` is `agent:<run key>` for `POST .../complete` (and for runs an earlier Nerve launched with `sessions_spawn`), and the task's assignee (or `operator` when it has none) for runs the poller completes. See [Agent markers](./AGENT-MARKERS.md).

### `POST /api/kanban/proposals/:id/approve`

Approve a pending proposal. Creates or updates the task based on the proposal type. No request body.

**Rate limit:** General (60/min)

**Response:**

```json
{
  "proposal": { "id": "...", "status": "approved", "resolvedAt": 1708100500000, "resolvedBy": "operator", "resultTaskId": "add-rate-limiting-to-api", "version": 2 },
  "task": { "id": "add-rate-limiting-to-api", "title": "Add rate limiting to API" }
}
```

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "...", "allowed": [...] }` | The proposed `status` is not allowed on this board |
| 404 | `{ "error": "not_found", "details": "Proposal not found: <id>" }` | Proposal not found |
| 404 | `{ "error": "not_found", "details": "Task not found: <id>" }` | Update proposal's task no longer exists |
| 409 | `{ "error": "already_resolved", "proposal": { ... } }` | Proposal already approved or rejected. `proposal` is the stored proposal |

### `POST /api/kanban/proposals/:id/reject`

Reject a pending proposal.

**Rate limit:** General (60/min)

**Request body (optional):**

```json
{
  "reason": "Not a priority right now"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `reason` | `string` | No | Rejection reason (max 5000 chars) |

**Response:**

```json
{
  "proposal": { "id": "...", "status": "rejected", "reason": "Not a priority right now", "resolvedBy": "operator", "version": 2 }
}
```

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON or `reason` too long |
| 404 | `{ "error": "not_found", "details": "Proposal not found: <id>" }` | Proposal not found |
| 409 | `{ "error": "already_resolved", "proposal": { ... } }` | Proposal already approved or rejected |

### `GET /api/kanban/config`

Get the current board configuration.

**Rate limit:** General (60/min)

**Response (defaults):**

```json
{
  "columns": [
    { "key": "backlog", "title": "Backlog", "visible": true },
    { "key": "todo", "title": "To Do", "visible": true },
    { "key": "in-progress", "title": "In Progress", "visible": true },
    { "key": "review", "title": "Review", "visible": true },
    { "key": "done", "title": "Done", "visible": true },
    { "key": "cancelled", "title": "Cancelled", "visible": false }
  ],
  "defaults": {
    "status": "todo",
    "priority": "normal"
  },
  "proposalPolicy": "confirm"
}
```

`defaultModel` and `defaultThinking` are absent until set.

### `PUT /api/kanban/config`

Update the board configuration. Partial: send only the fields you want to change. `columns` replaces the whole list; other fields replace their current value.

**Rate limit:** General (60/min)

**Request body (partial):**

```json
{
  "proposalPolicy": "auto",
  "defaultModel": "anthropic/claude-sonnet-4-20250514",
  "defaults": { "status": "backlog", "priority": "normal" }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `columns` | `array` | *(see above)* | 1 to 10 columns. Must include `backlog`, `todo`, `in-progress`, `review`, and `done` (`cancelled` is optional). A column whose key is still used by a task or by any proposal's `status` cannot be removed |
| `defaults` | `object` | `{ "status": "todo", "priority": "normal" }` | Defaults for new tasks. Both `status` and `priority` are required when sent; `status` must be a built-in status or a configured column |
| `proposalPolicy` | `string` | `"confirm"` | `"confirm"` (proposals wait for approval) or `"auto"` (applied immediately) |
| `defaultModel` | `string` | *(unset)* | Fallback model for execute (max 100 chars) |
| `defaultThinking` | `string` | *(unset)* | Fallback thinking level for execute (any string, max 20 chars). Empty or `off` launches as `low` |

Each column:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `key` | `string` | Yes | Status key, lowercase kebab-case (1 to 64 chars). Custom keys are allowed |
| `title` | `string` | Yes | Display label (1 to 100 chars) |
| `visible` | `boolean` | Yes | Whether the board shows the column |

**Response:** The full updated config object.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid JSON or schema failure |
| 400 | `{ "error": "validation_error", "details": "Missing required board columns: review", "statuses": ["review"] }` | A required column is missing |
| 400 | `{ "error": "validation_error", "details": "Cannot remove columns still in use: blocked", "statuses": ["blocked"] }` | A removed column is still referenced |
| 400 | `{ "error": "validation_error", "details": "status: Unknown status \"...\"", "allowed": [...] }` | `defaults.status` is not allowed |

---

## Workboard

The Workboard plugin is an optional OpenClaw plugin that keeps agent-owned cards
in its own Gateway store. It is separate from the Kanban board above: the Kanban
store is Nerve's own, while Workboard cards live on the Gateway. These routes are
Nerve's native view onto that store, so the dashboard can read cards and set,
reassign, move or comment on them without a second local copy.

Nerve reaches Workboard through the Gateway's WebSocket RPC
(`workboard.cards.list`, `workboard.cards.move`, and so on). When the connected
Gateway does not have the plugin, every route answers with the shared
`gateway_unsupported` body: reads answer **200**, actions answer **501** (see
[Error handling](#error-handling)). The routes never fall back to a local store.

**Gateway failures.** Every route tells a refusal from an outage:

| Status | `code` | Meaning |
|--------|--------|---------|
| 403, 404, 409, 422 | `gateway_refused` | The Gateway refused and nothing changed. `error` is its reason: 404 `card not found: <id>`, 409 the state of the card (`card dependencies are not done.`, `card is scheduled for later.`, a change made at the same time), 422 a value it does not take, 403 a missing scope |
| 502 | `gateway_error` | The Gateway reported some other error. Its text is only in the Nerve log. An action may have gone through |
| 504 | `gateway_unavailable` | The Gateway did not answer (timeout or no connection). An action may have gone through |

The body is `{ "ok": false, "code": "...", "error": "..." }`. After a 502 or 504 on an
action, read the card (or list the cards after a create) before you send it again.

**Rate limit:** `GET /api/workboard/cards` and `GET /api/workboard/boards` use the
Polling limiter (150/min); the rest use the General limiter (60/min).

### `GET /api/workboard/boards`

List the boards the Gateway knows.

**Response (200):** `{ "ok": true, "boards": [ { "id": "default", "name": "Default", ... } ] }`

### `GET /api/workboard/cards`

List cards, newest first, with keyset paging. The Gateway exposes only `boardId`
and cursor paging, so Nerve applies `status`, `agentId`, `includeArchived` and
`limit` locally across Gateway pages (up to 100 cards each).

**Query parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `boardId` | `string` | Only this board |
| `status` | `string` | Only this status (one of `triage`, `backlog`, `todo`, `scheduled`, `ready`, `running`, `review`, `blocked`, `done`) |
| `agentId` | `string` | Only cards owned by this agent |
| `includeArchived` | `"true"` | Include archived cards (default hides them) |
| `limit` | `number` | Page size, 1 to 200 (default 100) |
| `after` | `string` | URL-encoded JSON cursor `{"position":0,"createdAt":123,"id":"card-1"}`, from the previous page's `nextCursor` |

**Response (200):** `{ "ok": true, "cards": [...], "total": <number?>, "nextCursor": <object?>, "revision": <object?> }`. To fetch the next page, encode `nextCursor` as JSON and pass it as the `after` query parameter. `nextCursor` is absent on the last page. A filter that matches few cards can return fewer than `limit`, even none, with a `nextCursor`: go on until it is absent. `total` is included only when it describes the returned result (the Gateway's own total with no local filters); filtered responses omit it.

**Errors:**

| Status | Body | Condition |
|--------|------|-------------|
| 400 | `{ "error": "invalid_request", "details": "...", "allowed": [...] }` | Unknown `status`, `limit` out of range, or invalid `after` cursor |

### `GET /api/workboard/stats`

Read card statistics.

**Response (200):** `{ "ok": true, "stats": { ... } }`

### `POST /api/workboard/cards`

Create a card.

**Request body:**

```json
{
  "title": "Draft the Q1 report",
  "notes": "Use last quarter's template.",
  "status": "todo",
  "priority": "normal",
  "agentId": "nexus",
  "labels": ["reporting"],
  "boardId": "default",
  "parents": ["3f2a..."]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | `string` | Yes | 1 to 180 chars |
| `notes` | `string` | No | Max 4000 chars |
| `status` | `string` | No | One of the nine card statuses |
| `priority` | `string` | No | `low`, `normal`, `high` or `urgent` |
| `agentId` | `string` | No | Owner agent |
| `labels` | `string[]` | No | Up to 12 labels, each max 40 chars |
| `boardId` | `string` | No | Board to create on |
| `parents` | `string[]` | No | Up to 20 parent card ids/prefixes |

**Response (201):** `{ "ok": true, "card": { ... } }`

### `PATCH /api/workboard/cards/:id`

Patch a card. Send only the fields to change.

**Request body:** any subset of `title`, `notes`, `status`, `priority`, `agentId` (null clears the owner) and `labels`.

**Response (200):** `{ "ok": true, "card": { ... } }`

### `POST /api/workboard/cards/:id/move`

Move a card to a status, optionally at a position on its current board.

**Request body:** `{ "status": "ready", "position": 0 }` (`status` required). The
Gateway's move method cannot change boards, so a `boardId` field is rejected
with **400** rather than reporting a move that did not happen.

**Response (200):** `{ "ok": true, "card": { ... } }`

### `POST /api/workboard/cards/:id/reassign`

Set the card's owner agent. This is a patch of `agentId` in one call, so the
dashboard can reassign a Workboard card from the unified view.

**Request body:** `{ "agentId": "nexus" }`, or `{ "agentId": null }` to clear the owner.

**Response (200):** `{ "ok": true, "card": { ... } }`

### `POST /api/workboard/cards/:id/comment`

Add a comment to a card.

**Request body:** `{ "body": "Looks good." }` (1 to 2000 chars).

**Response (200):** `{ "ok": true }`

---

## Scratchpad

The operator's notes. They are stored in `${NERVE_DATA_DIR:-~/.nerve}/scratchpad/notes.json` (mode `600`). A note is its text and its times; Nerve does not record which chat, task or file was open when it was written. Note text is never logged, pushed or shown on the Desk.

Reads use the Polling limiter (150/min) and writes the General one (60/min). Every change is broadcast as a [`scratchpad.changed`](#event-types) event. Agents read and edit these notes through the [Notes (agent API)](#notes-agent-api).

**Note object:**

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | UUID picked by the device that wrote the note |
| `text` | `string` | 1 to 20,000 characters, as written |
| `pinned` | `boolean` | Listed first |
| `archivedAt` | `number \| null` | When it was archived (epoch ms), or `null` |
| `createdAt` | `number` | When it was written, by the device's clock, never later than the server's |
| `updatedAt` | `number` | Last change of any kind |
| `version` | `number` | Goes up by one when the text changes. Pinning and archiving leave it alone |

`revision` in the answers below is a counter for the whole file. It goes up by one with every change, so a client that sees a gap knows to read the list again.

If `notes.json` is not valid, every route answers 503 `{ "error": "store_unreadable" }` and the file is left as it is.

### `GET /api/scratchpad/notes`

Every note, archived ones included, in no particular order. Search happens in the client, which keeps the words out of the request log.

```json
{ "notes": [{ "id": "0b9f6c1e-6f0e-4a55-9d0a-3f2f0f6b7c11", "text": "Renew the domain", "pinned": false, "archivedAt": null, "createdAt": 1797500000000, "updatedAt": 1797500000000, "version": 1 }], "revision": 12 }
```

### `POST /api/scratchpad/notes`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | `string` | Yes | A new UUID |
| `text` | `string` | Yes | 1 to 20,000 characters, not only spaces |
| `createdAt` | `number` | No | When it was written (epoch ms). Defaults to now |

Answers `{ "note": { ... }, "revision": 13 }` with 201. The same `id` again answers 200 with the note as it stands now and changes nothing, so a create whose answer was lost can be sent again. An `id` that was deleted since answers 410.

### `PATCH /api/scratchpad/notes/:id`

| Field | Type | Description |
|-------|------|-------------|
| `text` | `string` | The new text. Needs `version` |
| `version` | `number` | The version the new text was based on |
| `pinned` | `boolean` | Pin or unpin |
| `archived` | `boolean` | Archive or restore |

Send at least one of `text`, `pinned` and `archived`. Answers `{ "note": { ... }, "revision": 14, "changed": true }`. `changed` is `false` when the note already matched the request. As with a repeated POST (200), that revision belongs to the whole file, not necessarily this note. If it is ahead of the client, read the list again.

### `DELETE /api/scratchpad/notes/:id?version=<version>`

Deletes the note for good if its text is still at `version`. Answers `{ "ok": true }`, also when it was already deleted.

**Errors:**

| Status | Body | Condition |
|--------|------|-----------|
| 400 | `{ "error": "validation_error", "details": "..." }` | Invalid body or missing `version` |
| 404 | `{ "error": "not_found" }` | No such note |
| 409 | `{ "error": "version_conflict", "latest": { ... }, "revision": 14 }` | The text changed since `version`. `latest` is the note as it stands |
| 410 | `{ "error": "deleted" }` | The note was deleted |
| 500 | `{ "error": "Internal server error" }` | A write could not be confirmed, including a disk sync failure. Retry with the same note ID. |
| 503 | `{ "error": "store_unreadable" }` | `notes.json` is damaged, was written by a newer Nerve, or a write would overflow a counter |

---

## Notes (agent API)

The operator's notes — the same notes as the [Scratchpad](#scratchpad), in one store — for agents to read and work with. The OpenClaw plugin that wraps this API lives at `integrations/openclaw-nerve-notes` and is built separately.

**Callers.** These routes serve the signed-in operator and an agent holding `Authorization: Bearer $NERVE_NOTES_TOKEN` (see [Agent notes](CONFIGURATION.md#agent-notes)). The token opens only `/api/notes`: it cannot open the Scratchpad UI routes, `/api/calls` or anything else, and the calls token cannot open these routes. A request with a bearer token is judged on the token alone: a wrong token is `401 { "error": "Invalid notes token", "code": "unauthorized" }` even with auth off, and never falls back to the session cookie. With `NERVE_AUTH=false`, a caller without a bearer is the operator. Deleting is operator-only; an agent gets `403 { "error": "operator_only" }` and should archive the note instead.

**Privacy.** Turning `NERVE_NOTES_TOKEN` on lets an agent read and search every note, so note text enters the agent's context and can be sent to the model provider that serves it. On the server, note text and search words are never logged and never quoted in a validation or server error, and search is a `POST` so the words never appear in a URL or the request log. A `409 version_conflict` returns the current note on purpose, so the caller can merge. Every answer from the auth check onward carries `Cache-Control: no-store`, refusals included; a body over the size limit is refused earlier with a plain `413` that holds no note.

**Note object:** the same as in [Scratchpad](#scratchpad): `id`, `text`, `pinned`, `archivedAt`, `createdAt`, `updatedAt`, `version`. `revision` is the whole-file counter described there.

`GET /api/notes` and `GET /api/notes/:id` use the Polling limiter (150/min); search and the writes use the General limiter (60/min). Every write, and any read that notices an announced change, broadcasts [`scratchpad.changed`](#event-types), so open Nerve tabs update live.

### `GET /api/notes`

| Parameter | Values | Default | Description |
|-----------|--------|---------|-------------|
| `archived` | `exclude`, `include`, `only` | `exclude` | Archived notes left out, included, or shown alone |
| `pinned` | `true`, `false` | — | Only pinned, or only unpinned notes |
| `limit` | `1` to `500` | `100` | Page size |
| `offset` | `0` or more | `0` | Notes to skip after filtering |

Notes are ordered pinned first, then `updatedAt` newest first, then `id` ascending. `total` is the number of notes after filtering and before paging.

```json
{ "notes": [ ... ], "total": 12, "revision": 34, "limit": 100, "offset": 0 }
```

Bad parameters answer `400 { "error": "validation_error", "details": "..." }` without touching the store.

### `POST /api/notes/search`

```json
{ "query": "renew domain", "archived": "exclude", "limit": 20 }
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `query` | `string` | Yes | 1 to 500 characters after trimming; split on whitespace into terms |
| `archived` | `string` | No | `exclude` (default), `include` or `only` |
| `limit` | `number` | No | 1 to 100, default 20 |

Matching ignores case and accents (NFKD, combining marks removed, lower-cased, final `ς` read as `σ` and `ß` as `ss`) and every term must appear somewhere in the note. Results are ranked by total term occurrences, then pinned, then `updatedAt` newest first (then `id`). `total` counts every match before `limit`.

```json
{ "results": [{ "note": { ... }, "snippet": "…the text around the first match…" }], "total": 1, "revision": 35 }
```

`snippet` is up to 160 characters of the original note text around the first match, newlines turned into spaces, with `…` where it was cut.

### `GET /api/notes/:id`

`{ "note": { ... }, "revision": 35 }`. `404 { "error": "not_found" }` for an unknown id; `410 { "error": "deleted" }` for a deleted note.

### `POST /api/notes`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `text` | `string` | Yes | 1 to 20,000 characters, not only spaces |
| `id` | `string` | No | A UUID; the server picks one when it is missing |

`201 { "note": { ... }, "revision": 36 }` when the note is new. The same `id` again answers `200` with the note as it stands, so a create whose answer was lost can be sent again; the text of a retry is ignored. Only a caller that sends its own `id` gets this: without one, every request makes a new note, so a retry makes a duplicate. An `id` that was deleted answers `410`.

### `PATCH /api/notes/:id`

Same body and answers as [`PATCH /api/scratchpad/notes/:id`](#scratchpad): `text` with its `version`, and/or `pinned`, and/or `archived`. `200 { "note": { ... }, "revision": 37, "changed": true }`; `changed` is `false` when the note already matched. A stale `version` answers `409 { "error": "version_conflict", "latest": { ... }, "revision": 37 }`.

### `DELETE /api/notes/:id?version=<version>`

Operator only. Deletes the note for good if its text is still at `version` and answers `{ "ok": true }`, also when it was already deleted. An agent bearer gets `403 { "error": "operator_only" }` before the store is touched. Other errors match the Scratchpad delete and PATCH (`400`, `404`, `409`, `410`, `503`).

---

## Web push

Device subscriptions for the service worker's push notifications. Subscriptions are stored in `${NERVE_DATA_DIR:-~/.nerve}/push/subscriptions.json` (mode `600`). All routes require a session when `NERVE_AUTH=true`. Server code sends notifications through `sendPush` (`server/lib/push/send.ts`); there is no HTTP route that sends arbitrary content. The payload format and click behaviour are in [PWA](./PWA.md#web-push).

### `GET /api/push/public-key`

Returns the VAPID public key a browser passes to `pushManager.subscribe`. The key is generated on first use unless `NERVE_VAPID_PUBLIC_KEY` and `NERVE_VAPID_PRIVATE_KEY` are set.

```json
{ "publicKey": "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U" }
```

Returns `503` with `{ "error": "Push is not configured: ..." }` when the VAPID environment is invalid.

### `POST /api/push/subscribe`

Registers or refreshes this device. Deduped by `endpoint`.

```json
{
  "subscription": {
    "endpoint": "https://fcm.googleapis.com/fcm/send/...",
    "expirationTime": null,
    "keys": { "p256dh": "...", "auth": "..." }
  },
  "applicationServerKey": "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
  "oldEndpoint": "https://fcm.googleapis.com/fcm/send/..."
}
```

`subscription` is the output of `PushSubscription.toJSON()`. `applicationServerKey` is optional: the key the browser subscribed with (it is not part of `toJSON()`). When present it must equal the server's current VAPID public key, otherwise the server answers `409` and stores nothing. The app and the worker always send it. `oldEndpoint` is optional; the worker sets it on `pushsubscriptionchange` to retire the replaced endpoint.

| Status | Body |
|--------|------|
| `201` | `{ "ok": true, "created": true }` |
| `200` | `{ "ok": true, "created": false }` (already known; record refreshed) |
| `400` | `{ "error": "Invalid subscription..." }` |
| `409` | `applicationServerKey` is not the server's current key; fetch `/api/push/public-key` and subscribe again |
| `503` | Push is not configured |

The endpoint must be an `https://` URL on the default port with a public hostname (no IP literals, `localhost`, `.local`, `.internal` or credentials), because the server later POSTs to it. At most 50 subscriptions are kept; the least recently refreshed one is dropped when a new one arrives.

### `POST /api/push/unsubscribe`

```json
{ "endpoint": "https://fcm.googleapis.com/fcm/send/..." }
```

Returns `{ "ok": true, "removed": true }`, or `"removed": false` if the server did not know the endpoint (idempotent). `400` for a body without `endpoint`.

### `POST /api/push/test`

Sends a test `notice` ("Nerve notifications are on"). Rate limited to 5 per minute.

```json
{ "endpoint": "https://fcm.googleapis.com/fcm/send/..." }
```

`endpoint` is optional: with it, only that device is notified (`404` if the server does not know it); without it, every subscribed device is. Notifying every device takes an explicit `{}`: an empty, truncated or non-object body (`null`, an array) is rejected with `400` rather than treated as a broadcast.

```json
{ "ok": true, "attempted": 1, "delivered": 1, "pruned": 0, "failed": 0, "failures": [] }
```

`ok` is `true` when at least one device accepted the notification. `failures` lists the push service host and status for failed sends (never the endpoint path). A `pruned` count means the push service reported the subscription gone (404/410) and the server removed it. `storeError` appears only when the notifications went out but the subscription store could not be updated afterwards (for example a full disk); the counts are still accurate, but pruning and the per-device delivery record were not saved.

## Voice calls

Proxies OpenClaw browser realtime Talk sessions (WebRTC) so provider credentials never reach the browser. The Gateway creates the realtime provider session and returns a short-lived `clientSecret` and `offerUrl`, which Nerve holds in memory under a single-use `callToken` (60 second TTL, up to 64 pending offers). The browser posts its WebRTC SDP offer to Nerve with that `callToken`, and Nerve exchanges it with the voice provider on the server.

All 8 routes sit behind the standard `/api/*` session cookie authentication when `NERVE_AUTH=true` and use the general rate limit (`60/min` per client, method and path). Every `sessionKey` must be agent-scoped (`agent:<id>:<rest>`, for example `agent:main:main`). Every `voiceSessionId`, and the transcript `entryId`, must match `[A-Za-z0-9_-]{1,128}`; anything else is `400` (`code: "invalid_request"`).

What each route does with credentials:
- `create` keeps the provider `clientSecret`, `offerUrl` and `offerHeaders` in server memory and returns only the fields shown below; `offer` uses them on the server.
- `catalog` runs `stripSecretFields` recursively on the Gateway response, removing only object keys matching the case-insensitive names `api[_-]?key`, `access[_-]?token`, `refresh[_-]?token`, `client[_-]?secret`, `secret`, `password`, or `authorization`. Filtering is strictly key-name based; other fields (such as `token`) and credential-like values under other keys remain in the response.
- `wait` returns only `status`, `error` and `terminalReply` (`disposition`, `text`).
- `tool-call`, `steer`, `transcript` and `close` return the Gateway result unchanged, without `stripSecretFields`.
- Gateway RPC errors on every route except `offer` pass through `redactCredentialText`, which masks `sk-`, `ek-` and `rk-` keys and bearer tokens in the message. `offer` makes no Gateway call: its errors carry Nerve's own message or, when the provider cannot be reached, the fetch error text, without redaction.

| Method | Path | Gateway RPC | Purpose |
|--------|------|-------------|---------|
| `POST` | `/api/voice-call/catalog` | `talk.catalog` | Check provider readiness and available models/voices for a session |
| `POST` | `/api/voice-call/create` | `talk.client.create` | Start a client-owned WebRTC realtime session and return a single-use `callToken` |
| `POST` | `/api/voice-call/offer` | *(provider fetch)* | Exchange the browser's SDP offer for the provider's SDP answer using `callToken` |
| `POST` | `/api/voice-call/tool-call` | `talk.client.toolCall` | Forward an agent consult tool call from the live voice session |
| `POST` | `/api/voice-call/wait` | `agent.wait` | Wait for a consult agent run (`runId`) to finish |
| `POST` | `/api/voice-call/steer` | `talk.client.steer` | Send spoken status, steer, cancel or followup input to an active run |
| `POST` | `/api/voice-call/transcript` | `talk.client.transcript` | Save a finalized `user` or `assistant` speech turn into the agent session |
| `POST` | `/api/voice-call/close` | `talk.client.close` | Close the voice session and discard any unused pending `callToken` |

### `POST /api/voice-call/catalog`

**Request body:** `{ "sessionKey": "agent:main:main", "provider?": "openai", "model?": "..." }`

Returns the Gateway `talk.catalog` payload after `stripSecretFields` removes object keys matching the case-insensitive names `api[_-]?key`, `access[_-]?token`, `refresh[_-]?token`, `client[_-]?secret`, `secret`, `password`, or `authorization`. Other keys (such as `token`) are left unchanged.

### `POST /api/voice-call/create`

**Request body:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `sessionKey` | `string` | Yes | Agent-scoped session key (`agent:<id>:<rest>`) |
| `provider` | `string` | No | Voice provider (defaults to `"openai"`, max 80 chars) |
| `model` | `string` | No | Realtime model id (max 160 chars) |
| `voice` | `string` | No | Voice id (max 80 chars) |
| `vadThreshold` | `number` | No | Voice activity detection threshold (`0` to `1`) |
| `silenceDurationMs` | `integer` | No | Trailing silence duration in ms (`>= 1`) |
| `prefixPaddingMs` | `integer` | No | Prefix padding in ms (`>= 0`) |
| `reasoningEffort` | `string` | No | Optional reasoning effort (max 40 chars) |

**Response (200):**

```json
{
  "provider": "openai",
  "transport": "webrtc",
  "voiceSessionId": "vs_abc123",
  "callToken": "<opaque-single-use-token>",
  "model": "gpt-realtime",
  "voice": "marin",
  "expiresAt": 1764360060000
}
```

Returns `502` (`code: "provider_not_ready"`) if the Gateway does not return `transport: "webrtc"`, `voiceSessionId` and `clientSecret`.

### `POST /api/voice-call/offer`

**Request body:** `{ "callToken": "<token>", "sdp": "v=0..." }` (`sdp` max 256 KiB).

Consumes the single-use `callToken` immediately (even if the provider rejects the offer), verifies the stored `offerUrl` targets either the configured Gateway origin or `api.openai.com`, posts the SDP with `Content-Type: application/sdp` and `Authorization: Bearer <clientSecret>`, and returns `{ "sdp": "<answer-sdp>" }` (max 512 KiB).

Returns `400` (`code: "invalid_request"`) if `callToken` is missing or not 16 to 128 chars, `410` (`code: "offer_expired"`) if the token is unknown or expired, or `502` (`code: "connection_failed"`) on untrusted URLs, provider errors, or invalid SDP answers.

### `POST /api/voice-call/tool-call`

**Request body:** `{ "sessionKey": "agent:main:main", "voiceSessionId?": "vs_abc123", "callId": "...", "name": "...", "args?": {} }`

Forwards `talk.client.toolCall` to the Gateway and returns its JSON result.

### `POST /api/voice-call/wait`

**Request body:** `{ "runId": "...", "timeoutMs?": 120000 }` (`timeoutMs` integer `0` to `120000`, default `120000`).

Calls `agent.wait` and returns `{ "status": "...", "error?": "...", "terminalReply?": { "disposition?": "...", "text?": "..." } }`.

### `POST /api/voice-call/steer`

**Request body:** `{ "sessionKey": "agent:main:main", "text": "...", "mode?": "status" | "steer" | "cancel" | "followup" }` (`text` 1 to 8,000 chars).

Forwards `talk.client.steer` to the Gateway and returns its JSON result.

### `POST /api/voice-call/transcript`

**Request body:** `{ "sessionKey": "agent:main:main", "voiceSessionId": "vs_abc123", "entryId": "...", "role": "user" | "assistant", "text": "...", "timestamp?": 1764360000000 }` (`voiceSessionId` and `entryId` must match `[A-Za-z0-9_-]{1,128}`, else `400`; `text` 1 to 20,000 chars; `timestamp` defaults to `Date.now()`).

Forwards `talk.client.transcript` to the Gateway and returns its JSON result.

### `POST /api/voice-call/close`

**Request body:** `{ "sessionKey": "agent:main:main", "voiceSessionId": "vs_abc123", "callToken?": "<token>" }`

Clears any unused pending offer for `callToken`, forwards `talk.client.close` to the Gateway, and returns its JSON result.

**Voice call errors:**

| Status | `code` | Condition |
|--------|--------|-----------|
| `400` | `invalid_request` | Missing or invalid JSON body or schema violation, including an `offer` without a `callToken` |
| `410` | `offer_expired` | `callToken` is unknown, already consumed or cleared by `close`, or past its 60 s TTL |
| `502` | `provider_not_ready`, `gateway_limit`, `connection_failed`, `gateway_error` | Provider not configured, Gateway session capacity reached, SDP/provider failure, or other Gateway RPC error |
| `504` | `gateway_unavailable` | Gateway unreachable or RPC timeout |

---

## Agent calls

An agent rings the operator through the `call_operator` OpenClaw tool ([plugin](../integrations/openclaw-call-operator/README.md)). A request rings for `NERVE_CALLS_RING_SECONDS` (45 s), then becomes `missed`. Policy and environment variables: [Configuration, Agent calls](CONFIGURATION.md#agent-calls).

**Callers.** Operator routes need the normal session cookie (or nothing when `NERVE_AUTH` is off). Agent routes also accept `Authorization: Bearer $NERVE_CALLS_TOKEN`. A request that sends a bearer token is judged on the token alone: a wrong token is `401` even with auth off. A token on an operator-only route is `403`.

**Call request**

```json
{
  "id": "call_V1StGXR8_Z5jdHi6B",
  "agentId": "linus",
  "sessionKey": "agent:linus:main",
  "reason": "The deploy is blocked on a go/no-go from you.",
  "urgency": "normal",
  "createdAt": 1764360000000,
  "ringUntil": 1764360045000,
  "state": "ringing",
  "updatedAt": 1764360000000
}
```

`state` is `ringing`, `answered`, `declined`, `missed` (the window passed), `cancelled` (the agent hung up) or `expired` (it was ringing when Nerve stopped and the window passed meanwhile). While a request rings it has none of `endedAt`, `resolvedBy`, `seenAt` and `dismissedAt`; each appears once set (an answered request adds, for example, `"endedAt": 1764360012000` and `"resolvedBy": "op_3f2a9c1e"`). `resolvedBy` is the `clientId` the operator window sent when it answered or declined, so a window can recognise its own action even if it never received the response. A request still ringing after its `ringUntil` is treated as `missed` the moment it is read or acted on, even if the ring timer has not fired yet.

| Method | Path | Caller | Result |
|--------|------|--------|--------|
| `POST` | `/api/calls` | agent, operator | Place a call. Body `{ sessionKey, reason, urgency?, agentId? }`; `sessionKey` must be `agent:<id>:…` and `agentId`, when sent, must match it. `201 { request }`. Refusals: `409 { code: "busy", active: { id, agentId } }`, `409 { code: "quiet_hours" }`, `429 { code: "rate_limited", retryAfterSeconds }` with `Retry-After`. |
| `GET` | `/api/calls/:id?waitMs=N` | agent, operator | `{ request }`. With `waitMs` (up to 55000) a ringing request long-polls until it leaves `ringing` or the wait ends. |
| `POST` | `/api/calls/:id/cancel` | agent, operator | `ringing` → `cancelled`. |
| `GET` | `/api/calls` | operator | `{ active, missed, unseenMissed }`: the ringing request (or `null`) and missed/expired calls from the last 7 days that were not dismissed, newest first. |
| `POST` | `/api/calls/:id/answer` | operator | `ringing` → `answered`. Optional body `{ clientId }` (8 to 64 characters of `A-Za-z0-9_-`) is stored as `resolvedBy`. |
| `POST` | `/api/calls/:id/decline` | operator | `ringing` → `declined`. Optional body `{ clientId }`, as for answer. |
| `POST` | `/api/calls/seen` | operator | Mark every missed call seen: `{ ok, changed, unseenMissed }`. |
| `POST` | `/api/calls/:id/dismiss` | operator | Remove a missed call from the list. `409 still_ringing` while it rings. |

A transition on a request that is no longer ringing returns `409 { code: "not_ringing", request }`; an unknown id is `404`.

**Deep links.** `/?call=<id>&action=answer|decline` answers or declines on load and is removed from the URL. An open window also accepts the push worker's `postMessage({ type: "nerve:push-action", callId, action, ... })` (the older `{ type: "nerve:call-action", callId, action }` shape is still read). A body click posts `action: "default"` and opens the call without answering; the app shows its own Answer / Decline.

**Server hooks.** Delivery is pluggable through `addCallRequestNotifier({ onIncomingCall, onCallRequestEnded, onCallRequestUpdated })` in `server/lib/call-requests.ts`; Nerve registers the SSE stream, Web Push (`server/lib/push/call-notifier.ts`) and native FCM as notifiers. `onIncomingCall` fires once when a request starts ringing and `onCallRequestEnded` once when it leaves `ringing`. `buildCallDeepLink(id, action)` builds the link a notification should open.

---

## Native app push

Device registration for the Nerve Android app, which rings like a phone call when an agent calls (see [ANDROID-APP.md](./ANDROID-APP.md)). Native push is off unless `NERVE_NATIVE_PUSH=fcm`. All routes need the session cookie when auth is on; the app sends the cookie of its own WebView login. With `NERVE_AUTH=false` they need nothing, and the app registers without a cookie. Agent calls (`POST /api/calls`) ring the registered phones, and the call's end stops them.

Calls are pushed by the call-request notifier, not through an HTTP route: each registered device gets an FCM high-priority data message sealed with its own AES-256-GCM key, so Firebase sees no call details.

### `GET /api/native/config`

Provider status and the Firebase client settings the app starts Firebase with. The settings are public identifiers; the service-account key never leaves the server.

```json
{
  "enabled": true,
  "provider": "fcm",
  "fcm": {
    "projectId": "nerve-calls",
    "applicationId": "1:123456789012:android:abcdef0123456789",
    "apiKey": "AIza…",
    "senderId": "123456789012"
  }
}
```

When off or misconfigured: `{ "enabled": false, "reason": "…" }` (still `200`).

### `GET /api/native/devices`

```json
{
  "devices": [
    {
      "id": "dev_…",
      "platform": "android",
      "provider": "fcm",
      "name": "Google Pixel 9",
      "appVersion": "0.1.0",
      "createdAt": 1795900000000,
      "updatedAt": 1795900000000,
      "lastDeliveredAt": 1795900100000
    }
  ]
}
```

Tokens, payload keys and installation ids are never returned. A failed delivery adds `lastError` and `lastErrorAt`.

### `POST /api/native/devices`

Register this installation, or refresh it (same `installationId`).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `installationId` | `string` | Yes | The app's random install id, 8–64 of `A-Z a-z 0-9 _ -` |
| `platform` | `"android"` | Yes | |
| `provider` | `"fcm"` | Yes | |
| `token` | `string` | Yes | FCM registration token |
| `key` | `string` | Yes | 32-byte payload key, base64 or base64url |
| `name` | `string` | No | Device name, up to 80 characters |
| `appVersion` | `string` | No | Up to 40 characters |

**Response:** `201 { "device": {…}, "created": true }` for a new device, `200` with `created: false` for a refresh. A token held by another installation moves to this one. At most 10 devices are kept; the least recently updated is dropped.

| Status | Condition |
|--------|-----------|
| 400 | Invalid body or key |
| 503 | Native push is off or misconfigured (`code: "native_push_disabled"`) |

### `DELETE /api/native/devices/:id`

Unregister a device. Idempotent: `{ "ok": true, "removed": false }` for an unknown id.

### `POST /api/native/devices/:id/test`

Ring that device with a 20-second test call through FCM. Limited to 5 requests per minute.

| Status | Body | Condition |
|--------|------|-----------|
| 200 | `{ "ok": true }` | FCM accepted the message |
| 404 | `{ "code": "not_found" }` | Unknown device |
| 502 | `{ "ok": false, "error": "…", "removed": true }` | FCM refused it; `removed` when the token is dead and the device was dropped |
| 503 | `{ "code": "native_push_disabled" }` | Native push is off |

---

## WebSocket proxy

Browsers do not talk to the gateway directly. They connect to Nerve at `/ws?target=<gateway-ws-url>` (for example `ws://127.0.0.1:18789/ws`), and Nerve relays the traffic, injecting its device identity and, for trusted clients connecting to the gateway in `GATEWAY_URL`, the gateway token during the connect handshake (see [Connect defaults](#connect-defaults)).

| Check | Failure |
|-------|---------|
| `Origin` must be a loopback host or listed in `ALLOWED_ORIGINS` (a request with no `Origin` is accepted only when Nerve binds to a loopback host) | HTTP 403 `Origin not allowed` on the upgrade |
| With `NERVE_AUTH=true`, a valid session cookie | HTTP 401 `Authentication required` on the upgrade |
| `target` must be present and a valid URL | Close code 1008, `Missing ?target= param` or `Invalid target URL` |
| `target` must use `ws:` or `wss:` and be the gateway in `GATEWAY_URL` or a host in the allowlist (`localhost`, `127.0.0.1`, `::1`, plus `WS_ALLOWED_HOSTS`) | Close code 1008, `Target not allowed` |
| `target` port must be 1 to 65535 | Close code 1008, `Invalid target port` |

Nerve pings both sides every 30 seconds and closes a connection whose peer stops answering.

---

## Error handling

An unhandled error in a route returns:

```
HTTP 500
Content-Type: application/json

{ "error": "Internal server error" }
```

Outside `/api/*` the same 500 is plain text (`Internal server error`). The error message and stack trace are logged to the server console (the stack unless `NODE_ENV=production`) and never sent to clients.

Other errors you may see on any route:

| Status | Body | Cause |
|--------|------|-------|
| 400 | `{ "error": "..." }` or `{ "ok": false, "error": "..." }` | A request body or parameter failed validation. Most routes return the message of the first failing schema issue. Each endpoint lists its own error bodies. A body that is not valid JSON returns 400 on some routes and 500 (`{ "error": "Internal server error" }`) on others |
| 401 | `{ "error": "Authentication required" }` or `{ "error": "Invalid or expired session" }` | `NERVE_AUTH=true` and the session cookie is missing, invalid or expired |
| 413 | plain text `Request body too large` | Body larger than the global limit (about 13 MB) |
| 429 | plain text `Too many requests. Please try again later.` | Rate limit exceeded (see below) |

### Not available on this gateway

A gateway lists the methods it takes in its connect reply. When a route needs a gateway method or tool that the connected gateway listed itself without, or a local OpenClaw file or CLI that is not on the Nerve host, it gives one typed answer: the route's usual fields (an empty list, a `source`), then

```json
{ "ok": false, "code": "gateway_unsupported", "error": "Not available on this gateway.", "missing": "cron.list" }
```

`missing` names what is not there: a gateway method, `tool:<name>` (only from a gateway that lists its methods without `tools.invoke`, that is, one with no tools at all), or `openclaw-cli`. Tell this answer apart by `code`, not by the status, because the status depends on the request:

- **200** for a read the page makes on its own: `GET /api/crons`, `GET /api/crons/:id/runs`, `GET /api/gateway/models`, `GET /api/tokens`, `GET /api/memories/text`, `GET /api/workspace/:key`, `GET /api/skills`, `POST /api/attention/summaries` and `POST /api/attention/day-summary`. "This gateway does not offer that" is a complete answer to a read, and a browser logs every non-2xx response as a console error.
- **501** for a request that carries out something the operator asked for: cron changes and runs, `POST /api/gateway/session-patch`, `POST /api/model-settings`, `POST /api/gateway/restart`, `PUT /api/workspace/:key`, `POST /api/memories`, `PUT /api/memories/text`, `POST /api/kanban/tasks/:id/execute` and the voice-call routes. The action did not happen, and a client must not read that as success.
- `GET /api/sessions/media` also answers **501**, though the page reads it on its own: a 200 from it is image bytes.

A gateway that lists every method Nerve uses, `tools.invoke` included (current OpenClaw does), or sends no list (an older OpenClaw), never gets this answer. On such a gateway a tool it does not offer for a session is an ordinary failure, as it always was.

---

## Rate limiting

Rate limiting is applied per route, not globally: each endpoint above states its limit, and endpoints marked "Rate limit: None" have no limiter. Limits are per client IP, request method and request path (so `/api/crons/a/run` and `/api/crons/b/run` count separately, and so do `GET` and `POST` on one path, which keeps a poll from using up a write's allowance), using an in-memory sliding window.

| Preset | Routes | Limit |
|--------|--------|-------|
| **Auth** | `POST /api/auth/login` | 5 requests / 60 seconds |
| **TTS** | `POST /api/tts` | 10 requests / 60 seconds |
| **Transcribe** | `POST /api/transcribe` | 30 requests / 60 seconds |
| **General** | Most other `/api/*` routes, including `POST /api/notes/search` and the notes writes | 60 requests / 60 seconds |
| **Polling** | `GET /api/system/resources`, `GET /api/kanban/tasks`, `GET /api/kanban/proposals`, `GET /api/scratchpad/notes`, `GET /api/notes`, `GET /api/notes/:id` | 150 requests / 60 seconds |
| **Restart** | `POST /api/gateway/restart` | 3 requests / 60 seconds |

**Rate limit headers** are included on every response from a limited route:

```
X-RateLimit-Limit: 60
X-RateLimit-Remaining: 58
```

When exceeded the response is plain text `Too many requests. Please try again later.` with:

```
HTTP 429
Retry-After: 45
X-RateLimit-Limit: 60
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1708100060
```

`X-RateLimit-Reset` is in epoch seconds.

**Client identification:** Uses the real TCP socket address (not spoofable headers). `X-Forwarded-For` and `X-Real-IP` are only trusted when the direct connection comes from a trusted proxy (loopback by default; extend via the `TRUSTED_PROXIES` env var). `TRUSTED_PROXY_HEADER` selects the header the proxy owns. With the default `x-forwarded-for`, `X-Forwarded-For` is read from the right, the first address that is not a trusted proxy is the client, and `X-Real-IP` is the fallback. With `x-real-ip`, only `X-Real-IP` is read and `X-Forwarded-For` is ignored.

---

## Global middleware

Applied to all requests in order:

1. **Error handler**: catches unhandled exceptions (see above)
2. **Logger**: request/response logging (Hono built-in)
3. **CORS**: an origin is allowed when it is a loopback host or listed in `ALLOWED_ORIGINS`; credentials are allowed (see [CONFIGURATION.md](./CONFIGURATION.md))
4. **Security headers**: CSP, HSTS (production only), X-Frame-Options and others (see [SECURITY.md](./SECURITY.md))
5. **Body limit**: about 13 MB (12 MiB plus 1 MiB) maximum body on `/api/*` routes, enforced before authentication
6. **Authentication**: with `NERVE_AUTH=true`, requires a valid session cookie on `/api/*` except the public routes (`/api/auth/login`, `/api/auth/logout`, `/api/auth/status`, `/api/version`) and `/health`. On `/api/calls` and `/api/notes`, a bearer token scoped to that API (`NERVE_CALLS_TOKEN`, `NERVE_NOTES_TOKEN`) is accepted instead and judged on the token alone; each token opens only its own API
7. **Compression**: gzip/deflate on all routes except `/api/events` (SSE), `/api/files/raw` and `/api/chat-attachment`
8. **Cache headers**: `no-cache` for API routes and `/health`, immutable for hashed assets

---

## Static files & SPA

- `/assets/*` and other non-API paths are served from the Vite build in `dist/`.
- A path that does not start with `/api/`, has no file extension and matches no file falls back to `dist/index.html`, so client-side routes work.
- A missing path under `/assets/` or ending in a file extension returns 404 instead of `index.html`. This keeps a stale page from loading HTML as JavaScript after an upgrade.
- Hashed assets (for example `index-Pbmes8jg.js`) get `Cache-Control: public, max-age=31536000, immutable`.
- Other static files (paths with a dot, such as `/favicon.svg`) get `Cache-Control: public, max-age=0, must-revalidate`.
- Static responses with status 400 or above get `Cache-Control: no-store`.
