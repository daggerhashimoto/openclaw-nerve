# Configuration

Nerve reads its configuration from a `.env` file in the project root when the server starts. Variables already set in the process environment take precedence over `.env`. Restart the server after editing `.env`.

Only `GATEWAY_TOKEN` is required. Everything else has a default.

---

## Setup wizard

The setup wizard is the recommended way to write `.env`:

```bash
npm run setup                                            # Interactive setup (6 steps)
npm run setup -- --check                                 # Validate the existing .env and test the gateway
npm run setup -- --defaults                              # Non-interactive, auto-detected values
npm run setup -- --defaults --access-mode tailscale-serve
npm run setup -- --help                                  # Show help
```

### Wizard steps

#### 1. Gateway connection

Setup asks for the gateway URL (default: the URL `install.sh --gateway-url` passed, when the installer runs setup, then the existing `.env` value, then the port in the local OpenClaw config, then `http://127.0.0.1:18789`) and the gateway token. It uses the first token it finds in this order:

1. The token `install.sh --gateway-token` passed, when the installer runs setup. It replaces any `GATEWAY_TOKEN` already in `.env`, and the wizard asks `Use the token from --gateway-token?` without printing it again.
2. `GATEWAY_TOKEN` in the existing `.env`
3. The local gateway config: `OPENCLAW_GATEWAY_TOKEN` in the systemd unit (`~/.config/systemd/user/openclaw-gateway.service` or `/etc/systemd/system/openclaw-gateway.service`), then `gateway.auth.token` in `~/.openclaw/openclaw.json`
4. The `OPENCLAW_GATEWAY_TOKEN` environment variable

The systemd unit wins over `openclaw.json` because the gateway process uses the unit's value when the two differ. A `gateway.auth.token` stored as a secret reference is resolved when possible; otherwise setup asks for the token.

Setup then tests the connection. If the test fails, setup exits so you can fix the gateway or token first.

#### 2. Agent identity

Sets `AGENT_NAME`, the name shown in the UI.

#### 3. Access mode

Decides how browsers reach Nerve and writes `HOST`, `ALLOWED_ORIGINS`, `CSP_CONNECT_EXTRA` and `WS_ALLOWED_HOSTS` to match. Existing `WS_ALLOWED_HOSTS` entries are kept, and the host of a non-loopback `GATEWAY_URL` is added.

| Mode | `HOST` | Description |
|------|--------|-------------|
| **Localhost** | `127.0.0.1` | Only this machine can connect. Safest option. |
| **Tailscale IP** | `0.0.0.0` | Reachable from your tailnet at this machine's Tailscale IPv4 address. Requires Tailscale to be installed and connected. |
| **Tailscale Serve** | `127.0.0.1` | Nerve stays on loopback and is published through a Tailscale Serve HTTPS hostname. Setup offers to run `tailscale serve --bg http://127.0.0.1:<port>`; if no Serve hostname can be confirmed, it offers to fall back to Tailscale IP mode. |
| **Network (LAN)** | `0.0.0.0` | Reachable from your local network. Prompts for your LAN IPv4 address. |
| **Custom** | as entered | Manual port and bind address. |

For Network mode, for Custom mode with a non-loopback bind address, and for Tailscale IP mode, setup offers to generate a self-signed certificate with `openssl` and asks for `SSL_PORT`. When HTTPS is on, setup also adds the `https://<host>:<SSL_PORT>` origin after the HTTP origin in `ALLOWED_ORIGINS`, `CSP_CONNECT_EXTRA` (with its `wss://` form) and the gateway's allowed origins. Tailscale Serve keeps Nerve on loopback and terminates TLS itself, so setup does not offer its own HTTPS for that mode. Browsers need HTTPS for microphone access away from localhost.

#### Gateway config changes

After the access mode, setup brings the gateway's config in line with Nerve. What it does depends on where `GATEWAY_URL` points.

**Gateway on this machine.** Setup lists the changes it needs and asks "Apply these changes?" (with `--defaults` it applies them without asking). Possible changes:

- Fix the gateway device's scopes, bootstrapping `devices/paired.json` and `identity/device-auth.json` with full operator scopes on a fresh install
- Pre-pair Nerve's device identity, so it connects without a manual `openclaw devices approve`
- Add the access mode's browser origins to `gateway.controlUi.allowedOrigins`

When a change needs it, setup restarts the gateway (`openclaw gateway restart`) and approves Nerve's pending device request. If you decline, setup prints how to make each change by hand.

**Gateway on another machine.** Setup changes no OpenClaw config. It prints the steps to run on the gateway host instead: the origins to add to `gateway.controlUi.allowedOrigins` (the access mode's origins plus `http://localhost:<port>` and `http://127.0.0.1:<port>`), `openclaw gateway restart`, and approving Nerve's device with `openclaw devices list` and `openclaw devices approve <requestId>`.

How setup decides:

- The gateway is local when the URL host is loopback, `0.0.0.0` or `::`, a `*.localhost` name, one of this machine's interface addresses, or this machine's hostname, short name, `.local` name or Tailscale MagicDNS name. Any other host is remote.
- A local-looking URL still counts as remote when this machine runs no OpenClaw (no `openclaw.json`, `identity/device.json` or `devices/paired.json` in the OpenClaw home). This covers an SSH tunnel or a container port.
- `NERVE_GATEWAY_LOCATION=remote` or `NERVE_GATEWAY_LOCATION=local` overrides the decision. Use `remote` for a tunnel on a machine that also runs OpenClaw, and `local` for a DNS alias of this machine:

  ```bash
  NERVE_GATEWAY_LOCATION=remote npm run setup
  ```

The OpenClaw home is `~/.openclaw`, or the directory of `OPENCLAW_CONFIG_PATH` when that is set.

#### 4. Authentication

Runs when the chosen mode or detected configuration exposes Nerve beyond localhost: a non-loopback `HOST` (Tailscale IP, Network, or Custom with `0.0.0.0`), a non-loopback `ALLOWED_ORIGINS` entry, Tailscale Serve forwarding to Nerve, or a Serve TCP forward to Nerve. Setup offers to set a password (at least 4 characters), stored as a scrypt hash in `NERVE_PASSWORD_HASH`. If you skip the password, setup still enables auth, using an existing password hash when present, otherwise the gateway token.

Other modes skip this step and keep any existing auth settings. Setup always generates `NERVE_SESSION_SECRET` if it is missing.

#### 5. Text-to-speech (optional)

Prompts for optional API keys:

- `OPENAI_API_KEY`: OpenAI TTS and Whisper transcription
- `REPLICATE_API_TOKEN`: Qwen TTS via Replicate (warns if `ffmpeg` is missing)

Edge TTS works without a key. Xiaomi MiMo is enabled by saving `MIMO_API_KEY` in Settings, Audio, or in `.env`.

#### 6. Advanced settings (optional)

Custom `MEMORY_PATH`, `MEMORY_DIR` and `SESSIONS_DIR`. Most users skip this.

Setup also installs the bundled agent skills (`nerve-kanban`, `nerve-notes`, `nerve-rich-output`, `nerve-questions` and `nerve-workboard`) into OpenClaw's shared skills directory, `<state dir>/skills`, so every agent of a gateway on the same machine sees them. When `GATEWAY_URL` points at a gateway on another host, copy the folders under `skills/` into that host's `<state dir>/skills` yourself; until then its agents do not have them. The state dir is `OPENCLAW_STATE_DIR`, else `~/.openclaw-<name>` for `OPENCLAW_PROFILE=<name>`, else `~/.openclaw`; `OPENCLAW_CONFIG_PATH` does not move it. `npm run skills:install` does the same step on its own, and `install.sh` and `npm run update` run it, so a rerun or an update refreshes the skills. A copy that an earlier version left in `<state dir>/workspace/skills` is removed, because a workspace skill outranks a shared one.

### Modes summary

| Flag | Behaviour |
|------|-----------|
| *(none)* | Full interactive wizard. If `.env` has a gateway token, asks whether to update it, start fresh or cancel. |
| `--check` | Validates the config, tests the gateway connection, and exits. Changes nothing. |
| `--defaults` | No prompts. Keeps existing `.env` values and fills in defaults, with one exception: when `install.sh` runs it, the installer's `--gateway-token` replaces `GATEWAY_TOKEN` and `--gateway-url` replaces `GATEWAY_URL`. Otherwise it auto-detects the gateway token (or fails if none is found), and the gateway URL comes from `.env`, then the local OpenClaw config (port included). Writes `.env` only after the gateway check passes. Enables auth when the access mode or existing configuration exposes Nerve beyond localhost and a password hash or gateway token is available. |
| `--access-mode <mode>` | Choose `local`, `network`, `custom`, `tailscale-ip` (alias `tailscale`) or `tailscale-serve` with `--defaults`. If the selected Tailscale mode is unavailable, setup keeps Nerve on `127.0.0.1` and prints follow-up steps. |

### What setup writes

- Before overwriting, setup copies the existing `.env` to `.env.backup`, or to `.env.backup.YYYY-MM-DD` when `.env.backup` already exists.
- Setup writes `.env` and each backup to a fresh private file (mode `600` on Unix) in the same directory, then renames it into place. It never reuses a leftover temporary file.
- Setup manages these keys: `GATEWAY_URL`, `GATEWAY_TOKEN`, `AGENT_NAME`, `PORT`, `HOST`, `SSL_PORT`, `OPENAI_API_KEY`, `REPLICATE_API_TOKEN`, the `NERVE_AUTH`, `NERVE_PASSWORD_HASH`, `NERVE_SESSION_SECRET` and `NERVE_SESSION_TTL` auth keys, `ALLOWED_ORIGINS`, `CSP_CONNECT_EXTRA`, `WS_ALLOWED_HOSTS`, `MEMORY_PATH`, `MEMORY_DIR`, `SESSIONS_DIR` and `FILE_BROWSER_ROOT`. Every run rewrites these. Any other variable is kept as written, for example `MIMO_API_KEY`, `NERVE_PUBLIC_ORIGIN`, `TRUSTED_PROXIES`, `NERVE_WORKSPACE_REMOTE`, `NERVE_LANGUAGE` or the `NERVE_UPLOAD_*` flags. Setup appends them after its own block under `# Preserved from your previous .env (not managed by setup)`, with the comment lines directly above each. A repeated variable keeps its last value, and other comments and blank lines are not carried over. Choose **Start fresh** in the wizard to drop them; they stay in the backup.

---

## Environment variables

### Server

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3080` | HTTP port. Also names the session cookie (`nerve_session_<PORT>`). |
| `SSL_PORT` | `3443` | HTTPS port. HTTPS starts when the certificate pair exists and `SSL_PORT` is not empty. An older `.env` with no `SSL_PORT` line uses the default, whatever the bind address. Set `SSL_PORT=` (empty) to keep HTTPS off. |
| `HOST` | `127.0.0.1` | Bind address. See the warning below. |

> **Network exposure:** with `HOST=0.0.0.0` every endpoint is reachable from the network. Enable authentication (`NERVE_AUTH=true`) and set a password with the setup wizard first. Without auth, anyone who can reach the port can read and write agent memory, edit workspace files, save API keys, and control sessions. The server refuses to start with `HOST=0.0.0.0` and auth off (see [`NERVE_ALLOW_INSECURE`](#nerve_allow_insecure)). Other non-loopback bind addresses only log a warning. See [Security](SECURITY.md).

```bash
PORT=3080
SSL_PORT=3443
HOST=127.0.0.1
```

### Gateway (required)

| Variable | Default | Required | Description |
|----------|---------|----------|-------------|
| `GATEWAY_TOKEN` | *(none)* | **Yes** | Token for the OpenClaw gateway. The setup wizard detects it. `OPENCLAW_GATEWAY_TOKEN` is read as a fallback. |
| `GATEWAY_URL` | `http://127.0.0.1:18789` | No | Gateway HTTP URL. Nerve derives the WebSocket URL from it. |
| `NERVE_PUBLIC_ORIGIN` | *(empty)* | No | The browser-facing Nerve origin. Nerve's server opens its own WebSocket to the gateway (for crons, Kanban runs, sub-agent spawns, and workspace files, memory and config when the workspace is remote) and sends this as its `Origin`. Without it, Nerve uses the first non-loopback `ALLOWED_ORIGINS` entry, then the first entry, then `http://127.0.0.1:<PORT>`. |

```bash
GATEWAY_TOKEN=your-token-here
GATEWAY_URL=http://127.0.0.1:18789

# Optional for reverse-proxy, cloud and split-host installs
NERVE_PUBLIC_ORIGIN=https://nerve.example.com
```

For a non-interactive install against a remote gateway, pass the URL and token to the installer:

```bash
curl -fsSL https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/install.sh \
  | bash -s -- --gateway-url https://gw.example.com --gateway-token <gateway-token> --skip-setup
```

If chat works but crons, Kanban runs or remote workspace panels fail with `origin not allowed`, set `NERVE_PUBLIC_ORIGIN` to the exact browser origin and add that origin to `gateway.controlUi.allowedOrigins` on the gateway.

### Token injection

Nerve injects `GATEWAY_TOKEN` on the server side, so the injection never sends it to the browser. The browser has it only if a user types it in, as the login password (when no password hash is set) or in the connect dialog. When the browser opens the WebSocket proxy (`/ws`) and its connect request carries no token, the proxy adds `GATEWAY_TOKEN` if the client is **trusted** and the target is the gateway in `GATEWAY_URL` (same host, port and TLS; `localhost`, `127.0.0.1` and `::1` count as one host). A client is trusted when:

1. Auth is on (`NERVE_AUTH=true`), so the upgrade already carried a valid session cookie, **or**
2. The client is on loopback (`127.0.0.1`, `::1` or `::ffff:127.x`). When the socket itself is loopback, Nerve reads the header selected by `TRUSTED_PROXY_HEADER`. With the default `x-forwarded-for`, it reads `X-Forwarded-For` from the right and takes the first address that is not loopback, falling back to `X-Real-IP` when that header is missing or lists only loopback addresses. With `x-real-ip`, it reads only `X-Real-IP` and ignores `X-Forwarded-For`. A same-host reverse proxy must therefore send the real client address in the header or headers the current mode reads. If none of them carries a client address, Nerve falls back to the socket address, so every proxied client looks local. `TRUSTED_PROXIES` does not affect this check.

`GET /api/connect-defaults` tells the browser whether this applies (`serverSideAuth`). If it does, the connect dialog hides the token field for the official gateway URL. Untrusted clients and custom gateway URLs need the token typed in the dialog, and a token entered that way is kept in the browser's `localStorage` (`oc-config`) until it is cleared.

### Agent identity

| Variable | Default | Description |
|----------|---------|-------------|
| `AGENT_NAME` | `Agent` | Display name shown in the UI and server info |
| `NERVE_ATTENTION_SUMMARY_MODEL` | *(empty)* | `provider/model` for the Desk's "What happened" summaries and the Today paragraph, e.g. `opencode-go/deepseek-v4.1-flash`. Each summary is a one-shot model run that adds nothing to the summarized thread. Empty uses the thread agent's default model (the main agent's for Today). |

```bash
AGENT_NAME=Friday
```

### API keys (optional)

| Variable | Description |
|----------|-------------|
| `OPENAI_API_KEY` | OpenAI TTS (several voices) and Whisper transcription |
| `REPLICATE_API_TOKEN` | Replicate-hosted TTS (Qwen TTS). Needs `ffmpeg` for WAV to MP3 conversion. |
| `MIMO_API_KEY` | Xiaomi MiMo TTS, used when Xiaomi is selected in Settings, Audio |

Keys saved in Settings are written to `.env` by the server.

```bash
OPENAI_API_KEY=sk-...
REPLICATE_API_TOKEN=r8_...
MIMO_API_KEY=sk-mimo-...
```

When a TTS request names no provider, the server picks:

1. **OpenAI**, if `OPENAI_API_KEY` is set
2. **Replicate**, if `REPLICATE_API_TOKEN` is set
3. **Edge TTS**, always available without a key

The browser sends its selected provider (Edge for new browsers), so this order applies to API callers that omit it. Xiaomi MiMo is used only when selected explicitly.

### Speech-to-text (STT)

| Variable | Default | Description |
|----------|---------|-------------|
| `STT_PROVIDER` | `local` | `local` (whisper.cpp, no API key) or `openai` (needs `OPENAI_API_KEY`) |
| `WHISPER_MODEL` | `base` | Local model: `tiny` (75 MB), `base` (142 MB) or `small` (466 MB), all multilingual, or the English-only `tiny.en`, `base.en`, `small.en` |
| `WHISPER_MODEL_DIR` | `~/.nerve/models` | Directory for downloaded model files |
| `NERVE_LANGUAGE` | `en` | Voice language (ISO 639-1). Unsupported values fall back to `en`. Legacy `LANGUAGE` is still read but deprecated. |
| `EDGE_VOICE_GENDER` | `female` | Edge TTS voice gender, `female` or `male`. It picks the language's default voice only when no Edge voice saved in Settings applies (see below); there is no Settings control for it |

```bash
STT_PROVIDER=local
WHISPER_MODEL=base
NERVE_LANGUAGE=en
```

Language is always chosen explicitly; there is no auto-detect mode. Changing the language, STT provider or STT model in Settings writes `NERVE_LANGUAGE`, `STT_PROVIDER` or `WHISPER_MODEL` to `.env`, so the change survives a restart. A model that has to download first is written once the download finishes and the server switches to it.

The Edge voice gender is set in `.env` (`EDGE_VOICE_GENDER`), or with `PUT /api/language`, which writes it there. Settings, Audio, Voice (shown while the TTS provider is Edge) picks a specific Edge voice instead and saves it to `tts-config.json`, and that voice takes priority: in English any picked voice other than the gender's default (`en-US-AriaNeural` for female, `en-US-GuyNeural` for male) wins, and in another language the picked voice wins when it belongs to that language. The gender only chooses the language's default voice when no picked voice applies. The saved voice starts as `en-US-AriaNeural`, so for a male English voice pick Guy or Ryan in Settings; `EDGE_VOICE_GENDER=male` alone leaves Aria speaking.

Local STT needs `ffmpeg` to convert recordings to 16 kHz mono WAV; the installer installs it. The installer also downloads the configured model from Hugging Face. Picking a model in Settings, Audio downloads it in the background if it is missing. If the model file is missing when you dictate, transcription fails with "Speech model not found at ...".

Voice phrase overrides (stop, cancel and wake phrases) are saved to `~/.nerve/voice-phrases.json` the first time you save them from the UI.

### Network and security

| Variable | Default | Description |
|----------|---------|-------------|
| `ALLOWED_ORIGINS` | *(none)* | Extra browser origins for CORS and the WebSocket proxy, comma-separated. Each is normalised with `new URL()`; malformed entries and `null` are ignored. Origins on `localhost`, `127.0.0.1` or `::1` (any port) are always allowed. |
| `CSP_CONNECT_EXTRA` | *(none)* | Extra CSP `connect-src` sources, space-separated. Only `http://`, `https://`, `ws://` and `wss://` entries are kept; semicolons and newlines are stripped. |
| `WS_ALLOWED_HOSTS` | `localhost,127.0.0.1,::1` | Extra hostnames the WebSocket proxy may connect to, comma-separated. The gateway in `GATEWAY_URL` is always allowed, so list only other hosts. Nerve injects `GATEWAY_TOKEN` only when the target is the gateway in `GATEWAY_URL` (same host, port and TLS; `localhost`, `127.0.0.1` and `::1` count as one host). For any other host in this list the browser's own token is used. List only gateways you trust. |
| `TRUSTED_PROXIES` | `127.0.0.1,::1,::ffff:127.0.0.1` | Extra proxy IPs whose `X-Forwarded-For` or `X-Real-IP` the rate limiter honours, comma-separated. By default the rate limiter reads `X-Forwarded-For` from the right and takes the first address not listed here, so list every proxy hop; set `TRUSTED_PROXY_HEADER` to use `X-Real-IP` instead. Used only for rate limiting. |
| `TRUSTED_PROXY_HEADER` | `x-forwarded-for` | Which forwarding header a trusted proxy owns: `x-forwarded-for` (default; walks `X-Forwarded-For` from the right past trusted hops and falls back to `X-Real-IP`) or `x-real-ip` (reads only `X-Real-IP` and ignores `X-Forwarded-For`, for proxies that set only `X-Real-IP` and pass a client-sent `X-Forwarded-For` through). |

```bash
# Tailscale IP example
ALLOWED_ORIGINS=http://100.64.0.5:3080
CSP_CONNECT_EXTRA=http://100.64.0.5:3080 ws://100.64.0.5:3080
WS_ALLOWED_HOSTS=100.64.0.5

# Behind a reverse proxy on another host
TRUSTED_PROXIES=10.0.0.1
```

To add Tailscale to an existing install, see [Add Tailscale to an existing Nerve install](TAILSCALE.md).

### Authentication

Nerve has an optional password login. When enabled, every `/api/*` route except the public ones needs a valid session cookie, and so do WebSocket upgrades. Setup offers it when the access mode or detected configuration exposes Nerve beyond localhost, including Tailscale Serve.

| Variable | Default | Description |
|----------|---------|-------------|
| `NERVE_AUTH` | `false` | Set to `true` to require a password |
| `NERVE_PASSWORD_HASH` | *(empty)* | scrypt hash of the password, written by the setup wizard |
| `NERVE_SESSION_SECRET` | *(empty)* | Secret for HMAC-SHA256 cookie signing (32 random bytes as hex from setup). If unset while auth is on, the server generates an ephemeral secret at startup and sessions do not survive a restart. |
| `NERVE_SESSION_TTL` | `2592000000` (30 days) | Session lifetime in milliseconds. A session in use renews itself: once more than half of it has passed, the next API request gets a fresh cookie, so a session ends only when no signed-in API request reaches Nerve in its second half. |

```bash
NERVE_AUTH=true
NERVE_PASSWORD_HASH=<generated-by-setup>
NERVE_SESSION_SECRET=<generated-by-setup>
```

#### `NERVE_ALLOW_INSECURE`

With `HOST=0.0.0.0` and `NERVE_AUTH` off, the server **refuses to start**. Set `NERVE_ALLOW_INSECURE=true` to start anyway with a warning. Not recommended.

```bash
NERVE_ALLOW_INSECURE=true
```

**Quick enable with the gateway token as password:**

```bash
NERVE_AUTH=true
NERVE_SESSION_SECRET=<output of: openssl rand -hex 32>
# No NERVE_PASSWORD_HASH: GATEWAY_TOKEN works as the password
```

`.env` values are not run through a shell, so paste the generated value rather than a `$(...)` command.

**Behaviour:**

- `NERVE_AUTH=false` (default): no login; every endpoint is open to anyone who can reach the port.
- `NERVE_AUTH=true`: every `/api/*` route needs a session cookie except `/api/auth/login`, `/api/auth/logout`, `/api/auth/status` and `/api/version`. `/health`, static files and the login page load without a cookie.
- The cookie is `nerve_session_<PORT>`, `HttpOnly`, `SameSite=Strict`, and `Secure` when the request reached Nerve over HTTPS.
- The gateway token is accepted as the password only while `NERVE_PASSWORD_HASH` is empty.
- `POST /api/auth/login` is limited to 5 requests per minute per client.

### Push notifications

Web push lets Nerve notify a device when an agent needs the operator, even with the app closed. It works without any configuration: Nerve generates a VAPID keypair on first use and keeps it in `${NERVE_DATA_DIR:-~/.nerve}/push/vapid.json` (mode `600`, directory `700`) next to the device subscriptions in `push/subscriptions.json`. Each device opts in from **Settings → App → Notifications**. Push needs HTTPS (or `localhost`); on iPhone and iPad the app must first be added to the Home Screen. See [PWA](./PWA.md#web-push).

| Variable | Default | Description |
|----------|---------|-------------|
| `NERVE_VAPID_PUBLIC_KEY` | *(generated)* | VAPID public key, base64url (65 bytes). Set together with `NERVE_VAPID_PRIVATE_KEY` to manage the keypair yourself (for example to share it across hosts). Setting only one of the two is an error, never a fallback to a generated key. |
| `NERVE_VAPID_PRIVATE_KEY` | *(generated)* | VAPID private key, base64url (32 bytes). Treat it like a password: with it anyone can send notifications to your subscribed devices. |
| `NERVE_VAPID_SUBJECT` | `NERVE_PUBLIC_ORIGIN` if it is `https://`, else `https://github.com/daggerhashimoto/openclaw-nerve` | The `sub` claim push services use to contact the sender about abuse. An `https:` URL or a `mailto:` address. Nerve never invents an email address; set your own if you want push services to be able to reach you. |

Generate a keypair with `npx web-push generate-vapid-keys`.

**Changing the key.** A subscription is bound to the key it was created with. When the key changes, the server drops subscriptions made under the old key the next time it sends, and each device repairs itself the next time Nerve opens (no prompt). Until then those devices receive nothing.

```bash
# NERVE_VAPID_PUBLIC_KEY=BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U
# NERVE_VAPID_PRIVATE_KEY=<private-key>
# NERVE_VAPID_SUBJECT=mailto:you@example.com
```

### Agent calls

Agents can ring the operator in Nerve with the `call_operator` tool (see [`integrations/openclaw-call-operator`](../integrations/openclaw-call-operator/README.md)). The ring, the missed-call list and the per-agent rate limit live in `${NERVE_DATA_DIR:-~/.nerve}/calls/requests.json`.

| Variable | Default | Description |
|----------|---------|-------------|
| `NERVE_CALLS_TOKEN` | *(empty)* | Bearer token the `call_operator` plugin sends. It opens only the agent side of `/api/calls` (place, read, wait, cancel), never answer/decline or the rest of the API. Unset: only token calls are disabled, so agents cannot place calls; the operator's own session still works, including answering, declining and the missed-call list. Generate one with `openssl rand -hex 32`. |
| `NERVE_CALLS_RING_SECONDS` | `45` | How long a call rings before it is missed (10 to 120). |
| `NERVE_CALLS_MAX_PER_HOUR` | `3` | Calls one agent may place per rolling hour, all urgencies. |
| `NERVE_CALLS_QUIET_HOURS` | `23:00-08:00` | Local window (`HH:MM-HH:MM`, may wrap midnight) in which normal calls are refused. `critical` calls still ring. `off` disables it. |
| `NERVE_CALLS_TZ` | `TZ`, else the server zone | IANA time zone for quiet hours, for example `Europe/Berlin`. |

Only one call rings at a time; a second caller gets `busy`. That is fixed, not configurable.

### Agent notes

Agents can read and work with the operator's notes (the same notes as the Scratchpad) with the `nerve_notes` tool (see `integrations/openclaw-nerve-notes`, built separately from Nerve).

| Variable | Default | Description |
|----------|---------|-------------|
| `NERVE_NOTES_TOKEN` | *(empty)* | Bearer token the `nerve_notes` plugin sends. It opens only `/api/notes`: list, search, read, create and edit notes, and it never opens `/api/calls`, the Scratchpad UI routes or any other API. Deleting a note stays operator-only; an agent archives instead. Unset: bearer callers are refused, so agents cannot reach the API; the operator's own session still works. Setting it lets agents read every note, so note text enters agent context and can reach the model provider serving that agent (see [SECURITY.md](./SECURITY.md)). Generate one with `openssl rand -hex 32`. |

### API base URLs

Override these for proxies, self-hosted endpoints or compatible APIs.

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible API base URL. TTS, Whisper and the Realtime TTS socket (`wss://.../realtime`) are derived from it. |
| `REPLICATE_BASE_URL` | `https://api.replicate.com/v1` | Replicate API base URL |

```bash
OPENAI_BASE_URL=https://api.openai.com/v1
REPLICATE_BASE_URL=https://api.replicate.com/v1
```

### OpenClaw and tool paths

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENCLAW_CONFIG_PATH` | `~/.openclaw/openclaw.json` | OpenClaw config file. Nerve reads it for the model list, agent workspaces and skills; setup also patches it and treats its directory as the OpenClaw home. |
| `OPENCLAW_BIN` | auto-detected | Path to the `openclaw` binary, used for gateway restart and skills. Without it, Nerve checks next to the running Node binary, Homebrew and system paths, then falls back to `openclaw` on `PATH`. |
| `CODEX_DIR` | `.codex` | Codex CLI directory, relative to your home directory. Nerve reads `auth.json` and `sessions/` from it for the OpenAI plan limits, only when the Gateway reports none. |
| `CLAUDE_BIN` | auto-detected | Path to the `claude` CLI, used only for the Claude plan limits when the Gateway reports none. Without it, Nerve checks `~/.local/bin`, `~/.claude/local`, `/usr/local/bin`, `/opt/homebrew/bin`, the `PATH` of the server, the global folders of npm, pnpm, Volta, Bun and Yarn, nvm, fnm, asdf and mise, and finally asks your login shell (`command -v claude`). A `CLAUDE_BIN` that points nowhere is reported, not searched past. |
| `BD_BIN` | auto-detected | Path to the Beads `bd` binary used to show bead details. Without it, Nerve checks `~/.local/bin`, `~/.npm-global/bin`, `~/.volta/bin` and `~/.bun/bin`, then falls back to `bd` on `PATH`. |
| `NERVE_DATA_DIR` | `~/.nerve` | Where Nerve keeps its device identity (`device-identity.json`), Kanban data (`kanban/`), the scratchpad notes (`scratchpad/`), the working folder of the Claude plan-limits fallback (`claude-usage/`), web push state (`push/`: the generated VAPID keypair and device subscriptions), and the Desk's thread summaries (`attention/summaries.json`), Today paragraphs (`attention/day-summary.json`), Later list (`attention/later.json`) and seen marks (`attention/seen.json`). Setup reads (or creates) the device identity here when pre-pairing. Model files, voice phrases and updater state stay under `~/.nerve` regardless. |
| `NERVE_WORKSPACE_REMOTE` | `false` | Set to `true` to treat agent workspaces as remote: the file and config panels go through gateway RPC instead of the local disk, the Memory panel shows a "Sandboxed workspace" notice instead of its list (manage memories on the gateway host), file watching is off, and binary previews and file mutations (rename, move, trash) are unavailable. Without it, Nerve treats a workspace as remote when its directory does not exist locally. |

### File paths

| Variable | Default | Description |
|---------|---------|-------------|
| `FILE_BROWSER_ROOT` | *(empty)* | When set, the file browser shows this directory for every agent. Per-agent workspace scoping and the default exclusions (`node_modules`, `.git`, `.env*` and so on) are off, and deletes are permanent (no `.trash`). |
| `FILE_BROWSER_MAX_TREE_ENTRIES` | `5000` | Most entries one file tree response returns across all expanded directories. Larger directories page. Invalid values fall back to the default. |
| `MEMORY_PATH` | `~/.openclaw/workspace/MEMORY.md` | Main agent's long-term memory file. Its directory is the main workspace root. |
| `MEMORY_DIR` | `~/.openclaw/workspace/memory` | Main agent's daily memory files (`YYYY-MM-DD.md`) |
| `SESSIONS_DIR` | `~/.openclaw/agents/main/sessions` | Main agent's session transcript directory, read for session lookups. Token usage reads it only from a Gateway without `sessions.usage` |
| `NERVE_VOICE_PHRASES_PATH` | `~/.nerve/voice-phrases.json` | Location of the per-language voice phrase overrides |
| `NERVE_WATCH_WORKSPACE_RECURSIVE` | `true` | Live workspace `file.changed` events outside `MEMORY.md` and `memory/`. On Linux each folder gets its own watch, skipping excluded and dot folders, up to 4,000 folders per workspace. Set to `false` if Linux runs out of inotify watchers (`ENOSPC`). Memory watchers stay on. |

```bash
FILE_BROWSER_ROOT=/home/user
MEMORY_PATH=/custom/path/MEMORY.md
MEMORY_DIR=/custom/path/memory/
SESSIONS_DIR=/custom/path/sessions/
NERVE_VOICE_PHRASES_PATH=/custom/path/voice-phrases.json
NERVE_WATCH_WORKSPACE_RECURSIVE=false
```

### Uploads

Any file can be attached in the chat composer (paperclip, drag and drop, paste). How it reaches the agent depends on the Gateway:

- **A Gateway that advertises attachment limits** (`policy.attachments` in its connect reply, current OpenClaw) takes every browser upload in `chat.send` itself, images included. The Gateway stores the file where the agent reads it, so this works when Nerve runs on another host, for sandboxed agents, and wherever the agent's workspace is. Its limits apply: a non-image file up to `agents.defaults.mediaMaxMb` (20 MB by default), an image up to the Gateway's image limit (6 MB by default, OpenClaw's agent-hydration cap), and the whole request within the Gateway's frame limit (25 MB by default, with files about a third larger as base64). Nerve refuses a file over a limit in the composer, before sending, and names the limit. Nothing on the Nerve side caps the size. To allow bigger files, raise `agents.defaults.mediaMaxMb` in OpenClaw's configuration; the frame limit also has to allow them.
- **Workspace files attached with "Add to chat"** keep going through the server as before: saved in the main workspace and sent to the agent as a file reference.
- **An older Gateway** that advertises no limits keeps the old way for every file: uploaded to the server, saved in the main workspace, and sent as a file reference. The flags below then decide what the picker offers, and the inline cap applies.

The browser reads these flags from `GET /api/upload-config`. Boolean flags accept `true`, `false`, `1`, `0`, `yes`, `no`, `on` and `off`; invalid values fall back to the default.

| Variable | Default | Description |
|----------|---------|-------------|
| `NERVE_UPLOAD_INLINE_ENABLED` | `true` | Allow attaching files from the browser (paperclip, drag and drop, pasted files). `false` turns browser uploads off entirely, whatever the Gateway allows. |
| `NERVE_UPLOAD_FILE_REFERENCE_ENABLED` | `false` | Allow attaching existing workspace files with the file browser's "Add to chat" action. With browser uploads off, that is the only way to attach a file. Also widens the picker to all file types on a Gateway without attachment limits. |
| `NERVE_UPLOAD_TWO_MODE_ENABLED` | `false` | Only for a Gateway without attachment limits: widens the file picker from images to all file types. A current Gateway needs no flag, since its picker always offers every type. |
| `NERVE_UPLOAD_INLINE_ATTACHMENT_MAX_MB` | `4` | Only for a Gateway without attachment limits: size cap for non-image browser uploads, in MB. A current Gateway's limits replace it. Images are not capped by this. |
| `NERVE_UPLOAD_STAGING_TEMP_DIR` | `<workspace>/.temp/nerve-uploads` | Where browser uploads that go as file references (every file with an older Gateway) are saved, in dated subfolders. Must be inside the main workspace root, or uploads fail. `~` is expanded. |
| `NERVE_INBOUND_MEDIA_DIR` | `<OpenClaw state dir>/media/inbound` | Where the Gateway keeps the files that came with chat prompts, for the download links in the chat. Set it only when that directory is mounted on this server at another path. |

A message can carry up to 4 attachments. Each browser upload that goes as a file reference (every file with an older Gateway) goes to the server in its own request, so the request body limit (about 13 MB) applies to each file, not to the pick; a file over it is refused with a message naming it, and the others of the pick are still attached. Workspace files attached with "Add to chat" are sent by path, not uploaded, so the limit does not apply to them. Files that go as attachments are sent to the Gateway directly and are not bound by it.

#### Downloading attached files from the chat

A file attached to a prompt is listed in the chat with its name, size and type. The Gateway records it as a `media://inbound/<id>` reference and documents no call that returns its bytes to a client, so Nerve serves the download itself, from the Gateway's media store (`media/inbound/` in OpenClaw's state directory: `OPENCLAW_STATE_DIR`, else `~/.openclaw-<profile>` when `OPENCLAW_PROFILE` names a profile other than `default`, else `~/.openclaw`, with `OPENCLAW_HOME` taking the place of the home directory; the state directory does not follow `OPENCLAW_CONFIG_PATH`, which can point outside it). That works when `GATEWAY_URL` points at this machine (`localhost`, `127.x.x.x` or `::1`) and the directory exists, or when `NERVE_INBOUND_MEDIA_DIR` is set. When the Gateway runs on another host, the chat still lists the file but offers no download link.

### TTS cache

| Variable | Default | Description |
|----------|---------|-------------|
| `TTS_CACHE_TTL_MS` | `3600000` (1 hour) | Lifetime of cached TTS audio in milliseconds |
| `TTS_CACHE_MAX` | `200` | Maximum cached entries (in-memory LRU, also capped at 100 MB) |

```bash
TTS_CACHE_TTL_MS=7200000
TTS_CACHE_MAX=500
```

### Updates

| Variable | Description |
|----------|-------------|
| `GITHUB_TOKEN` or `GH_TOKEN` | Optional GitHub token sent when the updater and the in-app update check look up the latest release, to avoid anonymous API rate limits |

The updater keeps its state in `~/.nerve/updater/`. These paths are not configurable; `npm run update` manages them.

| Path | Purpose |
|------|---------|
| `~/.nerve/updater/last-good.json` | Snapshot taken before the last update (git ref, version, `.env` hash) |
| `~/.nerve/updater/last-run.json` | Result of the most recent update attempt |
| `~/.nerve/updater/snapshots/<timestamp>/.env` | `.env` backups (mode `600`) |
| `~/.nerve/updater/update.lock` | PID lock that prevents concurrent updates |

### Native app push (Android)

Rings the Nerve Android app like a phone call when an agent calls (see [ANDROID-APP.md](ANDROID-APP.md)). Off by default. Needs a free Firebase project; Nerve sends with the FCM HTTP v1 API.

| Variable | Default | Description |
|----------|---------|-------------|
| `NERVE_NATIVE_PUSH` | *(off)* | `fcm` turns the native push channel on |
| `NERVE_FCM_SERVICE_ACCOUNT` | *(empty)* | Path to the Firebase service-account key (JSON). A secret: keep it outside the repository with mode `600` |
| `NERVE_FCM_CLIENT_CONFIG` | *(empty)* | Path to the Android app's `google-services.json`; Nerve reads the app id, API key and sender id from it |
| `NERVE_FCM_APP_ID`, `NERVE_FCM_API_KEY`, `NERVE_FCM_SENDER_ID` | *(empty)* | The same three values, instead of `NERVE_FCM_CLIENT_CONFIG` |
| `NERVE_ANDROID_PACKAGE` | `io.github.daggerhashimoto.nerve` | Package name to pick from `google-services.json` |

Registered phones are stored in `${NERVE_DATA_DIR:-~/.nerve}/native/devices.json` (mode `600`). With `NERVE_NATIVE_PUSH` set, Nerve checks the settings at startup and logs a misconfiguration once (also reported by `GET /api/native/config`). Agent calls ring the registered phones; nothing is sent while the variable is unset.

```bash
NERVE_NATIVE_PUSH=fcm
NERVE_FCM_SERVICE_ACCOUNT=/home/me/.nerve/native/fcm-service-account.json
NERVE_FCM_CLIENT_CONFIG=/home/me/.nerve/native/google-services.json
```

### Development

| Variable | Description |
|----------|-------------|
| `NODE_ENV` | `production` (set by the installer's systemd unit and launchd wrapper) turns on the `Strict-Transport-Security` header and stops stack traces in error logs. `development` enables the `POST /api/events/test` debug endpoint. |
| `VITE_PORT` | Vite dev server port (default `3080`) |
| `VITE_HOST` | Vite dev server bind address (default `127.0.0.1`) |
| `VITE_DISABLE_HTTPS` | Set to `true` to keep the Vite dev server on HTTP when `certs/` exists |

`vite.config.ts` reads these from the shell environment, not from `.env`. In dev, Vite proxies `/api` and `/ws` to `http://localhost:${PORT}`, with `PORT` defaulting to `3081` there:

```bash
PORT=3081 npm run dev:server   # backend
PORT=3081 npm run dev          # frontend on :3080, proxies to :3081
```

---

## In-app settings

The Settings drawer has five sections: **Connection**, **Audio**, **Appearance**, **App** and **Host** (a readout of the machine Nerve runs on, see [Host tab](#host-tab)). Most settings live in the browser's `localStorage`, so they apply per browser.

| Setting | Where | Stored |
|---------|-------|--------|
| Address and token of the gateway | Connection | Browser (`oc-config`) |
| Language (**You speak**) | Audio | Server, `NERVE_LANGUAGE` in `.env` |
| Voice phrases | Audio | Server, voice phrases file |
| Sounds and spoken replies (one switch for the chimes and for reading replies aloud) | Audio | Browser, off by default |
| Volume of sounds (the chimes and the ping when a reply ends; spoken replies keep theirs) | Audio | Browser, 100% by default |
| Who reads replies aloud (**Read by**) and its model | Audio | Browser |
| TTS voice settings | Audio | Server, `tts-config.json` in the project root |
| API keys (OpenAI, Replicate, Xiaomi) | Audio | Server, `.env` |
| Wake word, who writes the final text, live preview | Audio | Browser |
| Who transcribes (**Transcribed by**) and the Whisper model | Audio | Server, `STT_PROVIDER` and `WHISPER_MODEL` in `.env`. One choice for every browser; each browser shows the server's choice when it loads |
| Performance mode (freezes cosmetic live visuals, slows shell timers) | Appearance | Browser |
| 18 built-in themes: Workbench Night (default), Workbench Paper, Night, Daylight, Nord, Dracula, Catppuccin Mocha, Tokyo Night, GitHub Light, Solarized Light, Ayu Dark, Ayu Mirage, Ayu Light, Aura, Gruvbox Dark, Gruvbox Light, Rosé Pine and One Dark. A pick of theme, font or text size applies at once, with Undo for 6 seconds | Appearance | Browser (`oc-theme`) |
| Search the gallery to add a theme or download it as VS Code JSON. Import VS Code theme JSON or tweakcn registry JSON with `cssVars.light` or `cssVars.dark`. No extensions run. Remove added themes in Appearance | Appearance | Browser |
| Font: System default, Instrument Sans, Space Grotesk, Atkinson Hyperlegible, Inter, DM Sans, IBM Plex Sans, Source Sans 3, Lora, Source Serif 4, JetBrains Mono, Fira Code or IBM Plex Mono. A pick changes interface text and headings; times and code keep their monospace face. Saved named font choices stay unchanged | Appearance | Browser |
| Text size, and text size in the editor (13 by default, both) | Appearance | Browser |
| Every model and effort in the fleet: defaults, each agent, its subagents and crons | Models | The gateway's config, chats and crons |
| Tasks, Commands in the message box, hidden files | Appearance | Browser |
| Next-message suggestions: on gateways that support `chat.predict`, set `gateway.controlUi.experimental.composerPredictions.enabled` to `true` to opt in. Nerve requests a suggestion after the agent replies, not on each keystroke. Suggestions may use additional model tokens and are never sent automatically | Gateway | Gateway config |
| Host in the status bar (`CPU 23% · RAM 61% · Disk 48%`, off by default; a click opens the Host tab) | Appearance | Browser (`nerve:showSystemResources`), synced across tabs |
| Install app (where the browser offers it) | App | Browser |
| Notifications on this device, and a test notification | App | Browser push subscription, plus the server's `push/subscriptions.json` |

Pinned sessions are also stored per browser.

### Host tab

The **Host** tab shows the machine Nerve runs on, not the browser's. It opens with the host's name, OS and uptime, then four vitals: CPU, memory, the main disk (the root, or the Data volume on a Mac) and network traffic in, each with its figure, about 15 minutes of history as a line (a meter for the disk) and one fact. The vitals are also tabs: picking one shows its detail underneath. A vital's state counts what is inside it: another mount or inodes for the disk, swap and RAM-backed mounts for memory, temperatures for CPU. A reading worse than the vital's own figure takes the cell's fact line in its colour (`/boot 96% critical`), and the tab opens on the vital in the worst state, so a full disk is what you see first. The detail covers CPU (total, per core, load average, iowait and steal where the platform has them), memory (used, available, buffers and cache, swap, RAM-backed mounts such as `/tmp`, and out-of-memory kills since boot on Linux), disks (each local filesystem with inodes, plus read and write rates; network mounts such as NFS, SMB and sshfs are left out, because reading one whose server has stopped answering would hold up Nerve), network rates per interface, Nerve's own process and the OpenClaw gateway with the busiest processes under CPU and the largest under memory (names and PIDs only), and temperatures under CPU. The kernel and Node versions close the tab.

- It reads only while Settings is open on Host and the browser tab is visible, and it keeps still under performance mode and reduced motion. With the status bar toggle off and Settings not on Host, nothing is requested.
- Nerve's own server answers it, so the tab stays open while the gateway is down.
- Colour only: a figure turns the operator colour at 85% or more and red at 95% or more, with the state in words ("high", "critical") beside it. Nothing alerts, notifies or raises a Desk item.
- The numbers are for the signed-in operator. No agent can read them (see [`GET /api/system/resources`](./API.md#system-resources)).
- A field the platform cannot provide is hidden. A VPS has no temperatures; a Mac has no iowait, steal or out-of-memory count, and its swap shows as a size without a percentage because macOS grows swap on demand.
- On a Mac, memory used is app memory plus wired plus compressed, the way Activity Monitor counts it, so it reads lower than `top`'s PhysMem line, which counts cached files as used. The status bar's Disk is the root filesystem (the Data volume on a Mac).

---

## Optional Gateway plugins

Nerve reads the Gateway's `features.methods` list from its connect reply. A feature whose method is missing stays hidden, with no request made for it. The list is a snapshot of the connection: it is read again on every reconnect.

### Better

With the OpenClaw `better-prompt` plugin installed and enabled, the chat composer shows a **Better** button beside Send. It deepens the draft on a read-only copy of the chat, shows the helper's tools while it works, and puts the rewrite in the composer for you to review. It never sends: the message goes out only when you press Send. A run belongs to the browser that started it (another device cannot see or collect it), and disabling the plugin leaves the button until the page reconnects. The button is the Control UI half of [pi-better](https://github.com/nicobailon/pi-better) (MIT, Nico Bailon).

---

## Kanban

Both the full Tasks view and the side panel open **Workboard** by default when available. This view reads tasks directly from Workboard. Pick a board and turn on **Done** to include finished tasks. The settings below apply only to the separate, editable **Nerve** board, not to Workboard.

Local board configuration lives in the runtime data file `${NERVE_DATA_DIR:-~/.nerve}/kanban/tasks.json`, not in `.env`. Manage it with the REST API:

```bash
# Read the current config
curl http://localhost:3080/api/kanban/config

# Update part of it
curl -X PUT http://localhost:3080/api/kanban/config \
  -H 'Content-Type: application/json' \
  -d '{"proposalPolicy":"auto","defaultThinking":"medium"}'
```

With auth on, these calls need the session cookie.

### Automatic launch retries

`NERVE_KANBAN_AUTO_SINCE` is unset by default. Set it to a positive Unix timestamp in milliseconds to enable retries for qualifying operator-created, agent-assigned To Do cards created at or after that time (older cards also need the `auto-run` label). This does not start unlaunched cards. It applies only to the local Nerve board with a single Nerve server writing its data.

A retry requires a recorded `sessions.create` transport failure that occurred before Nerve called `sessions.send`. Nerve may leave an empty child session if a create reply was lost. It never retries an ambiguous send, a stopped or held card, a worker failure, or a legacy error without proof of the launch phase. It waits for a free board slot, all prerequisites to be done, and a gateway that reports `ready: true` at `/readyz`. Gateways without that readiness endpoint leave the card unchanged.

Nerve makes at most two automatic retries, waiting at least 60 seconds after the first failure and 120 seconds after the next. The schedule and attempt count persist across restarts. Editing or moving the card before a retry is claimed cancels its pending automatic retry. If a server restarts with a claim already written, it reconciles the existing run rather than sending the task again.

### Board configuration

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `columns` | `array` | *(see below)* | 1 to 10 column definitions. Each: `{ key, title, visible }` |
| `defaults.status` | `string` | `"todo"` | Status for new tasks. Must be a configured column. |
| `defaults.priority` | `string` | `"normal"` | Priority for new tasks: `critical`, `high`, `normal` or `low` |
| `proposalPolicy` | `string` | `"confirm"` | Agent proposals: `"confirm"` waits for review, `"auto"` applies them immediately |
| `defaultModel` | `string` | *(none)* | Model for task runs when neither the run request nor the task sets one (max 100 chars). Unset means OpenClaw's default model. |
| `defaultThinking` | `string` | *(none)* | Thinking level for task runs when neither the run request nor the task sets one (max 20 chars). Unset, empty or `off` runs with `low`. |

### Column schema

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `key` | `string` | Yes | Status key in lowercase kebab case (for example `in-progress` or `blocked`), up to 64 chars |
| `title` | `string` | Yes | Display label, 1 to 100 chars |
| `visible` | `boolean` | Yes | Whether the column shows on the board |

A board must keep the `backlog`, `todo`, `in-progress`, `review` and `done` columns; `cancelled` is optional, and custom keys can be added. A column that tasks or proposals still use cannot be removed.

### Default columns

```json
[
  { "key": "backlog",     "title": "Backlog",     "visible": true },
  { "key": "todo",        "title": "To Do",       "visible": true },
  { "key": "in-progress", "title": "In Progress", "visible": true },
  { "key": "review",      "title": "Review",      "visible": true },
  { "key": "done",        "title": "Done",        "visible": true },
  { "key": "cancelled",   "title": "Cancelled",   "visible": false }
]
```

---

## HTTPS

Nerve also starts an HTTPS server on `SSL_PORT` when both certificate files exist and `SSL_PORT` is not empty:

```
certs/cert.pem    # Certificate
certs/key.pem     # Private key
```

An older `.env` without an `SSL_PORT` line uses the default port `3443` when the pair exists, whatever the bind address. Setup writes `SSL_PORT=3443` when HTTPS is on and an empty `SSL_PORT=` when HTTPS is off, so leaving `certs/` in place does not reopen the listener. To disable HTTPS by hand, set `SSL_PORT=`.

Generate a self-signed certificate:

```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 \
  -keyout certs/key.pem -out certs/cert.pem \
  -days 365 -nodes -subj '/CN=localhost'
```

The setup wizard generates one for you in Network mode, or in Custom mode with a non-loopback bind address, when `openssl` is available.

> **Why HTTPS?** Browser microphone access (`getUserMedia`) needs a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts). `localhost` counts as secure over HTTP; any other address needs HTTPS.

---

## Minimal `.env` example

```bash
GATEWAY_TOKEN=<gateway-token>
```

Everything else uses defaults. This is enough for local-only use.

## Full `.env` example

```bash
# Gateway (required)
GATEWAY_TOKEN=<gateway-token>
GATEWAY_URL=http://127.0.0.1:18789

# Server
PORT=3080
SSL_PORT=3443
HOST=0.0.0.0
AGENT_NAME=Friday

# Authentication (required when HOST=0.0.0.0)
NERVE_AUTH=true
NERVE_PASSWORD_HASH=<generated-by-setup>
NERVE_SESSION_SECRET=<generated-by-setup>
NERVE_SESSION_TTL=2592000000

# API keys
OPENAI_API_KEY=sk-...
REPLICATE_API_TOKEN=r8_...
MIMO_API_KEY=sk-mimo-...

# Speech and language
STT_PROVIDER=local
WHISPER_MODEL=base
NERVE_LANGUAGE=en
EDGE_VOICE_GENDER=female

# Network (Tailscale IP example)
ALLOWED_ORIGINS=http://100.64.0.5:3080
CSP_CONNECT_EXTRA=http://100.64.0.5:3080 ws://100.64.0.5:3080
WS_ALLOWED_HOSTS=100.64.0.5

# TTS cache
TTS_CACHE_TTL_MS=3600000
TTS_CACHE_MAX=200

# Custom paths (optional)
MEMORY_PATH=/home/user/.openclaw/workspace/MEMORY.md
MEMORY_DIR=/home/user/.openclaw/workspace/memory
SESSIONS_DIR=/home/user/.openclaw/agents/main/sessions
```
