# Troubleshooting

Common problems and fixes for Nerve.

---

## Setup and startup

### Server refuses to start: "HOST=0.0.0.0 with authentication disabled"

**Symptom:** The server exits with `Refusing to start: HOST=0.0.0.0 with authentication disabled.`

**Cause:** Binding to every interface without a password would expose all endpoints to the network.

**Fix:** Pick one:

- Run `npm run setup` and set a password (or accept the gateway token as the password).
- Bind locally: `HOST=127.0.0.1` in `.env`.
- Override with `NERVE_ALLOW_INSECURE=true` in `.env`. Not recommended.

### Setup leaves a remote gateway unconfigured

**Symptom:** Setup prints "The gateway at ... is on another machine, so setup did not change any OpenClaw config." (or the same for a tunnelled gateway, or "NERVE_GATEWAY_LOCATION=remote is set, ..."), followed by a list of steps. Afterwards the browser cannot connect, or connects with missing scopes.

**Cause:** Setup only patches a gateway that runs on the same machine. For any other gateway it prints what to change on the gateway host instead. A `GATEWAY_URL` on loopback also counts as remote when this machine runs no OpenClaw, as with an SSH tunnel or a container port.

**Fix:** On the gateway host, do what setup printed:

1. Add the listed origins to `gateway.controlUi.allowedOrigins` in `~/.openclaw/openclaw.json`.
2. Run `openclaw gateway restart`.
3. Start Nerve and open it in a browser, then run `openclaw devices list` and `openclaw devices approve <requestId>` for Nerve's request. Without a browser, `curl -sS http://127.0.0.1:3080/api/crons` on the Nerve host makes Nerve ask for pairing too (use Nerve's `PORT` from `.env` if it is not 3080, here and in the login). With `NERVE_AUTH=true` it needs a session cookie, or it gets a 401: log in first ([Log in from the shell](INSTALL.md#log-in-from-the-shell)) and add `-b ~/.nerve-cookie`.

If setup guessed wrong, override it: `NERVE_GATEWAY_LOCATION=remote npm run setup` for a tunnel on a machine that also runs OpenClaw, or `NERVE_GATEWAY_LOCATION=local npm run setup` for a DNS alias of this machine. See [Configuration](CONFIGURATION.md#gateway-config-changes).

### Setup says "The setup wizard needs an interactive terminal"

**Symptom:** `npm run setup` exits 1 with `The setup wizard needs an interactive terminal, and this one has none.`

**Cause:** The wizard asks questions, and it was started without a terminal: by an agent, a script, CI or `ssh host 'npm run setup'`.

**Fix:** Run it non-interactively: `npm run setup -- --defaults --access-mode local` (or `network`, `custom`, `tailscale-ip`, `tailscale-serve`). From SSH, `ssh -t` gives it a terminal.

### The gateway stops after setup or an install

**Symptom:** Setup prints `Stopped the gateway process because openclaw gateway restart failed`, and afterwards the gateway does not answer `curl http://127.0.0.1:18789/health`. Nerve's `/health` reports `"gateway":"unreachable"`.

**Cause:** Setup restarts a local gateway so it loads Nerve's device pairing. OpenClaw refuses `openclaw gateway restart` for a gateway that no service manager owns, for example one started with `openclaw gateway run` in a terminal, a container or tmux. Setup then stops the process, and nothing starts it again.

**Fix:** Start the gateway the way you normally do, for example `openclaw gateway run` (in the background: `nohup openclaw gateway run >> ~/.openclaw/logs/gateway-run.log 2>&1 &`). For a lasting setup, install it as a service: `openclaw gateway install`.

### Settings changed or disappeared after re-running setup

**Symptom:** After `npm run setup`, a value you set by hand in `.env` is gone or different.

**Cause:** Setup keeps the keys it does not manage, such as `MIMO_API_KEY`, `NERVE_PUBLIC_ORIGIN`, `TRUSTED_PROXIES`, `NERVE_LANGUAGE` or `NERVE_UPLOAD_*`, under a `# Preserved from your previous .env (not managed by setup)` heading. They are dropped when you choose **Start fresh**. Setup rewrites the keys it does manage (listed in [Configuration](CONFIGURATION.md#what-setup-writes)), for example `ALLOWED_ORIGINS` and `CSP_CONNECT_EXTRA`, which follow the access mode you pick. Comments and blank lines are not carried over, except a comment directly above a kept key.

**Fix:** Copy the lines you need back from `.env.backup` (or the dated `.env.backup.YYYY-MM-DD`), then restart Nerve.

### Port already in use

**Symptom:** `Port 3080 is already in use. Is another instance running?`

**Fix:**

```bash
# Find what is using the port
lsof -i :3080
# Stop it, or use another port:
PORT=3090 npm start
```

---

## Authentication

### Login page rejects the password

**Symptom:** The login page shows "Invalid password".

**Causes:**

1. The password does not match `NERVE_PASSWORD_HASH`.
2. You entered the gateway token, but a password hash is set. The gateway token works as the password only while `NERVE_PASSWORD_HASH` is empty.
3. Neither a password hash nor `GATEWAY_TOKEN` is set. The server logs `NERVE_AUTH is enabled but no password or gateway token is configured.` at startup.

**Fix:**

- Re-run `npm run setup` to set a new password.
- Or remove `NERVE_PASSWORD_HASH` from `.env`, keep `NERVE_AUTH=true` and a valid `GATEWAY_TOKEN`, restart, and sign in with the gateway token.

### Login page says "Too many attempts"

**Symptom:** After a few sign-in attempts, the login page shows "Too many attempts. Try again in 42 seconds." The number is the wait the server asked for. When the server gives no usable wait, the page says "Too many attempts. Wait a minute and try again."

**Cause:** Login is limited to 5 requests per minute per client.

**Fix:** Wait for the time shown, then sign in again.

### Login page says "Unable to connect to server"

**Symptom:** The login page shows "Nerve does not answer. Try again in a moment."

**Cause:** The browser could not reach Nerve, or a proxy in front of Nerve answered with a 5xx error. A 4xx reply that is not JSON shows "You could not be signed in." instead.

**Fix:** Check that Nerve is running and reachable at the address in the browser, then check the proxy's error log.

### Session expired or redirected to login

**Symptom:** You were signed in, then got the login page again.

**Cause:** The session cookie expired (30 days by default, `NERVE_SESSION_TTL`; a session in use renews once half of that has passed, so it ends only when no signed-in API request reaches Nerve in its second half), you signed out in another tab, or `NERVE_SESSION_SECRET` changed. Without a secret in `.env`, the server generates a new one at every start, which signs everyone out.

A tab that is open when this happens shows "Signal lost. Reconnecting." for a few seconds, then the login page: after the second failed reconnect it asks `/api/auth/status` whether the session is still good.

**Fix:**

- Sign in again.
- If sessions do not survive restarts, set `NERVE_SESSION_SECRET` in `.env` (setup generates one).

### API returns 401 but auth seems disabled

**Symptom:** API calls fail with `Authentication required` although `.env` does not enable auth.

**Cause:** `NERVE_AUTH=true` is set in the environment the server runs in, for example exported in your shell profile. Process environment variables win over `.env`.

**Fix:**

```bash
# Check both places
grep NERVE_AUTH .env
echo "$NERVE_AUTH"

# Remove the shell export, then restart Nerve from that shell
unset NERVE_AUTH
```

### WebSocket upgrade fails with 401

**Symptom:** The browser console shows the `/ws` upgrade failing with 401.

**Cause:** With auth on, WebSocket upgrades need the session cookie. If it is missing or expired, the upgrade is refused.

**Fix:** Reload the page and sign in again. The browser sends the cookie with the upgrade automatically.

---

## Gateway connection

### "Auth failed: protocol mismatch"

**Symptom:** The connect dialog shows `Auth failed: protocol mismatch`, or the server logs `[gateway-rpc] Gateway connect rejected: protocol mismatch`.

**Cause:** Nerve and the gateway do not share a connect protocol version. Nerve negotiates protocol v4 only, which current OpenClaw gateways require. Nerve 1.5.3 and earlier fail against current gateways this way, and current Nerve fails the same way against a gateway too old for v4. (The text after `Auth failed:` is the gateway's own message.)

**Fix:** Upgrade whichever side is older: Nerve with `npm run update`, or OpenClaw on the gateway host.

### "Auth failed" in the connect dialog

**Symptom:** The "Connect to your OpenClaw gateway" dialog shows `Auth failed: <reason>`. `Auth failed: unknown` means the gateway gave no reason.

**Causes:**

1. Wrong gateway token
2. Gateway not running
3. The token in Nerve's `.env` differs from the gateway's

**Fix:**

- Check the gateway is running: `openclaw gateway status`
- The server uses `GATEWAY_TOKEN`, falling back to `OPENCLAW_GATEWAY_TOKEN`.
- For trusted clients (loopback, or signed in with auth on) on the official gateway URL, `/api/connect-defaults` returns `serverSideAuth: true`; the dialog hides the token field and Nerve injects the token itself.
- For a custom gateway URL or an untrusted client, enter the token in the window's **Token** field.

### "Signal lost. Reconnecting." notice

**Symptom:** A small notice under the top bar reads "Signal lost. Reconnecting." (later "Signal lost. Reconnecting, attempt N.").

**Cause:** The WebSocket to the gateway dropped. Nerve reconnects automatically, waiting 1 second at first and up to 30 seconds between attempts. It also tries at once when the browser comes back online, when you return to the page and when a gateway restart from Settings succeeds. If the gateway moved or its token changed, correct the URL or token in Settings > Connection and press **Reconnect**, which works while Nerve is still retrying.

**Diagnosis:**

```bash
# Gateway health
curl http://127.0.0.1:18789/health

# Nerve health (includes a gateway probe; no login needed)
curl http://127.0.0.1:3080/health
# {"status":"ok","uptime":...,"gateway":"ok"}   or "gateway":"unreachable"
```

**Fix:**

- If the gateway is unreachable, restart it: `openclaw gateway restart`
- If it keeps happening, check firewall rules and the network path.
- If a stale manual token is saved in the browser, remove `localStorage` key `oc-config` (or clear site data) and reload.

### "Gateway unreachable at ..." in the connect dialog

**Symptom:** The "Connect to your OpenClaw gateway" dialog shows `Gateway unreachable at ws://...`, or the reason the connection closed with, such as `Target not allowed`.

**Cause:** Nerve opened its WebSocket but the gateway did not answer: it is down or restarting (Nerve started first at boot, `openclaw update` is running), or the URL points at a host Nerve may not reach (see "Target not allowed" below).

**Fix:** Start the gateway (`openclaw gateway start`; `openclaw gateway status` shows whether it is running). When the dialog came up by itself (server-side auth, official gateway URL), Nerve keeps trying in the background, waiting 1 second at first and up to 30 seconds between attempts, and connects as soon as the gateway answers. It stops trying when you press **Connect to gateway**, edit the URL or token, or close the page. A connection you start by hand, to a URL you typed, is tried once.

### Auto-connect does not happen

**Symptom:** The connect dialog appears although the gateway is running.

**Cause:** On load, the browser fetches `/api/connect-defaults` and auto-connects only when:

- `serverSideAuth` is `true` (the client is trusted and a gateway token is configured)
- the saved gateway URL is empty or matches the server's gateway URL
- that first connection succeeds (until then Nerve shows its loading mark, not the form; if the connection fails, the dialog opens with the error and Nerve retries, see above)

**Fix:**

- For the managed path, clear the stale browser config (`localStorage` key `oc-config`) and reload.
- With a custom gateway URL, entering the token is expected.
- From another machine with auth off, the client is not trusted, so the dialog asks for the token. Enable auth to get server-side injection after sign-in.

### Gateway does not connect from a new hostname

**Symptom:** Opening Nerve through a new hostname, IP or port (a reverse proxy, a tailnet name, the HTTPS port) loads the page, but the gateway never connects, and the connect form says "Could not connect to Nerve from" that address. The `/ws` upgrade fails with 403 `Origin not allowed`. (The browser hides the status from the page, so the form shows the same message when the sign-in has expired and `/ws` answers 401. If the address is already on the list, reload the page and sign in again.)

**Cause:** WebSocket upgrades and CORS accept only localhost origins and those in `ALLOWED_ORIGINS`.

**Fix:** Add the exact browser origin to `.env`, plus the WebSocket form to the CSP, then restart:

```bash
ALLOWED_ORIGINS=https://nerve.example.com
CSP_CONNECT_EXTRA=https://nerve.example.com wss://nerve.example.com
```

Setup writes these for its Tailscale, Network and Custom access modes, but not for a reverse-proxy domain. When HTTPS is on in Tailscale IP, Network or Custom mode, setup also adds the `https://<host>:<SSL_PORT>` origin. In Tailscale IP mode the wizard offers HTTPS on every run; `--defaults --access-mode tailscale-ip` uses `SSL_PORT` when `.env` already has it.

---

## WebSocket proxy

### WebSocket connects but no events arrive

**Symptom:** The UI shows connected, but sessions and messages do not update.

**Cause:** The gateway did not grant `operator.read` and `operator.write`, usually because Nerve's device identity is not paired.

**Diagnosis:** Check the server log for `[ws-proxy] Injected device identity: ...`, and for a `Device rejected (...)` line, which means the proxy fell back to a connection without device identity.

**Fix:** Pair the device again: re-run `npm run setup` on the gateway machine, or approve it with `openclaw devices list` and `openclaw devices approve <requestId>`. If `~/.nerve/device-identity.json` is corrupted, delete it and restart Nerve; the new identity also needs pairing.

### "Target not allowed" WebSocket error

**Symptom:** The browser console shows the WebSocket closing with code 1008 and reason `Target not allowed`, and the connect dialog shows `Target not allowed`.

**Cause:** The browser asked for a gateway other than `GATEWAY_URL` whose hostname is not in `WS_ALLOWED_HOSTS`, or its scheme is not `ws:` or `wss:`.

**Fix:** The gateway in `GATEWAY_URL`, `localhost`, `127.0.0.1` and `::1` are allowed by default. If you connect to a different gateway on purpose, add its host to `.env` and restart:

```bash
WS_ALLOWED_HOSTS=mygateway.local
```

### Crons, Kanban runs or workspace panels fail with `origin not allowed`

**Symptom:** Chat works, but the Crons tab, Kanban runs, sub-agent spawns, or remote workspace panels (Files, Config, Skills) fail with `origin not allowed`. The server log shows `[gateway-rpc] Gateway connect rejected: origin not allowed`.

**Cause:** Those features use the server's own WebSocket to the gateway. It sends `NERVE_PUBLIC_ORIGIN` as its `Origin`, or else the first non-loopback `ALLOWED_ORIGINS` entry, or else `http://127.0.0.1:<PORT>`. The gateway must allow that origin.

**Fix:** Set the exact browser origin in `.env` and allow the same origin on the gateway:

```bash
NERVE_PUBLIC_ORIGIN=https://nerve.example.com
```

Add `https://nerve.example.com` to `gateway.controlUi.allowedOrigins`, then restart Nerve and the gateway.

### "device token mismatch" on connect

**Symptom:** The server log shows `[ws-proxy:<id>] Gateway closed: code=1008, reason=unauthorized: device token mismatch`.

**Causes:**

1. **Stale browser config.** The browser still holds an old manually entered token in `localStorage` (`oc-config`).
2. **Token mismatch between config files.** `openclaw onboard` can write different tokens to the systemd unit and `openclaw.json`. The gateway uses the systemd value; Nerve reads `.env`.

**Fix (stale browser config):** Clear site data or remove `localStorage` key `oc-config`, then reload so the managed path reconnects with an empty token.

**Fix (token mismatch):** Re-run setup on the gateway machine. It reads the systemd token first:

```bash
npm run setup
```

To compare by hand:

```bash
# The token the gateway process uses (systemd installs)
grep OPENCLAW_GATEWAY_TOKEN ~/.config/systemd/user/openclaw-gateway.service /etc/systemd/system/openclaw-gateway.service 2>/dev/null

# gateway.auth.token in the OpenClaw config (look for the "token" under "auth")
grep -n '"token"' ~/.openclaw/openclaw.json

# Nerve's copy
grep '^GATEWAY_TOKEN=' .env
```

### Missing-scope errors after connecting

**Symptom:** Chat sends, but replies or tool calls fail with a missing-scope error.

**Cause:** The gateway did not grant `operator.read` and `operator.write`, because Nerve's device is not approved yet or was rejected after a gateway reset.

**Fix:** For a gateway on this machine, re-run `npm run setup`; it repairs device scopes and pre-pairs Nerve. Otherwise, on the gateway host:

```bash
openclaw devices list
openclaw devices approve <requestId>
```

Then reload the page.

### Crons tab shows an error

**Symptom:** The Crons tab says “The crons did not load” with a reason, or a run does not start.

**Cause:** Cron jobs are managed through the gateway's `cron.*` RPC methods over the server's own gateway connection. The line under the headline is that connection's error, a timeout in plain words:

| Error | Meaning and fix |
|-------|-----------------|
| `origin not allowed` | See [the `origin not allowed` entry](#crons-kanban-runs-or-workspace-panels-fail-with-origin-not-allowed) |
| `Gateway connection not ready` | `GATEWAY_TOKEN` is not set; Nerve's server cannot connect |
| `Gateway RPC timeout after 10000ms calling cron.list` | The gateway is unreachable or slow; check `curl http://127.0.0.1:3080/health` |
| `unknown method: ...` | The gateway does not offer the cron RPC methods; upgrade OpenClaw |
| A pairing or scope error | Approve Nerve's device (see above) |

**Run now** uses the same connection (`cron.run`), so it fails with the errors above. When a run of the job is still in progress, the gateway skips the request and the tab says the job is already running.

The server log has the details under `[crons]` and `[gateway-rpc]`.

### "Too many pending messages"

**Symptom:** The browser is disconnected with close code 1008 and reason `Too many pending messages` right after connecting.

**Cause:** While the gateway connection opens, the proxy buffers at most 100 messages or 1 MB from the browser. A larger burst closes the connection.

**Fix:** Reconnect. If it repeats, look for something sending many messages at connect time.

---

## TTS

### No audio plays

**Symptom:** Replies are not spoken.

**Check in order:**

1. **Sound on?** Settings, Audio, **Sounds and spoken replies** must be on. It is off by default and controls the chimes too. (**Volume of sounds** affects only the chimes, not spoken replies.)
2. **Provider:** Settings, Audio, **Read by**.
3. **API key present?**
   - OpenAI: `OPENAI_API_KEY`
   - Replicate: `REPLICATE_API_TOKEN`
   - Xiaomi MiMo: `MIMO_API_KEY`
   - Edge: no key needed
4. **Server-side check** (with auth off, or add your session cookie):

   ```bash
   curl -X POST http://127.0.0.1:3080/api/tts \
     -H "Content-Type: application/json" \
     -d '{"text": "hello", "provider": "edge"}' \
     --output tts-test.mp3
   ```

   A playable `tts-test.mp3` means the server side works.

   The endpoint accepts at most 5,000 characters per request. Nerve's browser
   splits longer spoken replies into smaller clips automatically; callers using
   the endpoint directly must split their own requests.

**Desktop media controls:** While a reply is playing, look for **Spoken reply** by **Nerve** in your system media controls. You can pause or resume without focusing Nerve. Where available, Stop cancels the rest of the reply, not just the current clip. Nerve never puts the reply text in Now Playing. The controls available depend on your OS and browser; some systems omit short clips.

**Automatic provider:** a request without a provider uses OpenAI if its key is set, then Replicate if its key is set, then Edge. The browser always sends its selected provider. Xiaomi MiMo is used only when selected.

**Caching:** TTS audio is cached in memory (1 hour by default, `TTS_CACHE_TTL_MS`). The cache key includes the resolved provider, model, voice (including Qwen voice/language settings for Replicate), style/instructions, and text, so changing the voice or style in Settings takes effect immediately without replaying stale audio.

### Edge TTS fails silently

**Symptom:** Edge is selected but nothing plays and the UI shows no error.

**Cause:** Edge TTS uses Microsoft's speech service over WebSocket. Token generation or the connection can fail.

**Diagnosis:** Check the server log for `[edge-tts]` errors.

**Fix:** Edge TTS needs no key but needs outbound WebSocket access to `speech.platform.bing.com`. Make sure your network allows it.

---

## Voice input and wake word

### Microphone not working

**Symptom:** The voice input button does nothing, or the browser denies permission.

**Cause:** The microphone needs a **secure context**: HTTPS, or `localhost`.

**Fix:**

- `http://127.0.0.1:3080` and `http://localhost:3080` work.
- For remote access, use HTTPS:

  ```bash
  mkdir -p certs
  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout certs/key.pem -out certs/cert.pem -days 365 \
    -subj "/CN=localhost"
  # Set SSL_PORT=3443 in .env and restart Nerve; it starts HTTPS on SSL_PORT
  ```

### Transcription fails

**Symptom:** Voice input records, but transcription returns an error.

**Causes and fixes:**

- **Local STT:** `Speech model not found at <path>. Re-run the installer or set STT_PROVIDER=openai with an OPENAI_API_KEY.` The model file is missing. Pick the model in Settings, Audio, **Speech to text** to download it, or re-run the installer. Check with `ls ~/.nerve/models/` (the default `base` model is `ggml-base.bin`).
- **Local STT:** `ffmpeg not found. ...` Install `ffmpeg` (`apt install ffmpeg` or `brew install ffmpeg`).
- **OpenAI STT:** set `STT_PROVIDER=openai` and `OPENAI_API_KEY` in `.env`.

**Both providers:**

- Maximum upload: 12 MB
- Accepted types: `audio/webm`, `audio/mp3`, `audio/mpeg`, `audio/mp4`, `audio/m4a`, `audio/wav`, `audio/x-wav`, `audio/ogg`, `audio/flac`, `audio/x-flac`

### Non-English transcription is inaccurate

**Symptom:** STT works, but non-English speech is transcribed badly, or stop and cancel phrases are unreliable.

**Causes:**

- The language is set wrong.
- A small local model is selected.
- An English-only model (`*.en`) is selected for non-English speech.

**Fix:**

1. Set the language in Settings, Audio, **You speak**. There is no auto-detect mode.
2. For local STT, use `base` or `small` instead of `tiny`.
3. Use a multilingual model (`tiny`, `base`, `small`).
4. The language is saved as `NERVE_LANGUAGE` in `.env` (legacy `LANGUAGE` is still read but deprecated).

### Voice phrase changes do not persist

**Symptom:** Custom stop, cancel or wake phrases disappear after a reload or restart.

**Cause:** Phrase overrides are saved at `~/.nerve/voice-phrases.json` (or `NERVE_VOICE_PHRASES_PATH`). Write failures usually come from the path or permissions.

**Fix:**

- Check the file:

  ```bash
  ls -l ~/.nerve/voice-phrases.json
  ```

- With a custom path, make sure `NERVE_VOICE_PHRASES_PATH` points somewhere writable.
- Save the phrases again in Settings, Audio, **Voice phrases** and watch the server log for `/api/voice-phrases` errors.

### Wake word does not trigger

**Symptom:** Wake word is on, but saying it does nothing.

**Cause:** Wake word detection uses the browser's speech recognition, which needs microphone permission and browser support.

**Fix:**

- Grant microphone permission.
- Toggle it off and on in Settings, Audio, **Wake word**, or with "Wake word, on or off" in the command palette (Cmd+K).
- Check the browser console for speech recognition errors.

---

## Memory

### Memory changes do not appear

**Symptom:** Added or deleted memories do not show in the Memory tab.

**Cause:** Nerve edits `MEMORY.md` (or the daily file) directly, through gateway RPC when the workspace is remote. Adding a memory also stores it in the gateway's memory index through the `memory_store` tool, on a best-effort basis. The file watcher then notifies the UI over the `/api/events` stream.

**Diagnosis:**

1. Check that the `POST` to `/api/memories`, or the `PUT` to `/api/memories/text`, returned `{ "ok": true, ... }`.
2. Check the server log for `[memories]` and `[file-watcher]` lines.
3. Watch the event stream: `curl -N http://127.0.0.1:3080/api/events` (add your session cookie with auth on).

**Fix:**

- If the watcher does not fire, the memory path may be wrong (see below).
- Open the Memory tab again, or run "Refresh memory" in the command palette (Cmd+K). The tab also reads by itself once a minute while it is in view.

### Memory file path is wrong

**Symptom:** The Memory tab is empty although `MEMORY.md` exists.

**Cause:** The main agent's memory file is `MEMORY_PATH` (default `~/.openclaw/workspace/MEMORY.md`), and its directory is the main workspace. Other agents use the workspaces in the OpenClaw config.

**Fix:** Point `MEMORY_PATH` at the right file in `.env` and restart:

```bash
MEMORY_PATH=/path/to/.openclaw/workspace/MEMORY.md
```

---

## Uploads

### A photo or file "is too large to upload"

**Symptom:** A file picked in the composer is not attached and the message reads `"<name>" is too large to upload (about 13 MB per file).` The other files of the same pick are attached as usual.

**Cause:** Each file goes to the server in its own request, which is capped at about 13 MB. One file over the cap is refused; the others are not affected.

**Fix:** Pick a smaller file, or shrink it first. With a Gateway that advertises no attachment limits, non-image files are also capped at `NERVE_UPLOAD_INLINE_ATTACHMENT_MAX_MB` (4 MB by default), with their own error message. A current Gateway's limits replace that cap, and its browser uploads do not go through this request.

A file that fails for another reason is named in the message too, as `"<name>" was not uploaded: <reason>`. With an older Nerve, a pick that was too large together failed as a group with "Failed to import browser uploads."

### "Resolved attachment path is outside the workspace root."

**Symptom:** Every browser upload fails with this message.

**Cause:** `NERVE_UPLOAD_STAGING_TEMP_DIR` points outside the main workspace root (the directory of `MEMORY_PATH`, or `FILE_BROWSER_ROOT`).

**Fix:** Move the staging directory inside the workspace, or remove the variable to use `<workspace>/.temp/nerve-uploads`.

---

## Sessions

### Chats missing from the Agents list

**Symptom:** The Agents tab is empty, clearly incomplete, or older top-level chats are missing.

**Expected since 1.5.0:** older top-level chats stay in the list; they no longer drop out after a period of inactivity.

**Likely causes:**

- Gateway connection or auth problems stopped the list from refreshing.
- The browser shows stale state after a reconnect or upgrade.
- A session fetch failed and has not recovered yet.

**Fix:**

- Check the gateway connection first; sessions come from the gateway.
- Refresh with the refresh button or "Refresh Sessions" in the command palette (Cmd+K).
- Reload the page after upgrades or repeated reconnects.
- If it persists, check the browser console and server log for session-list or WebSocket errors.

### "Timed out waiting for the new subagent session to appear"

**Symptom:** Spawning a sub-agent fails with this error.

**Cause:** Nerve first asks the gateway to create the child session directly (`sessions.create` and `sessions.send`). On gateways that do not support that, it asks the parent root agent to spawn the child and waits up to 60 seconds for the new session to appear. This error means the parent did not spawn it in time.

**Fix:**

- Make sure the parent root agent exists, is healthy, and is not busy with another task.
- Check the gateway log for `sessions.create`, `sessions.send` or spawn failures.
- Refresh sessions and retry once the gateway connection is stable.

### Kanban task cannot start or attach to a worker

**Symptom:** Running a Kanban task fails, or the task enters `in-progress` but no worker session links up, the task never reaches `review`, or the parent root never gets the completion update.

**Cause:** Every task creates a child session under an agent root through gateway RPC (`sessions.create`, then `sessions.send`): the assignee's root, or the main agent's root `agent:main:main` for an unassigned or `operator` task. If that root does not exist, the run fails with `Parent agent session not found: <session key>`.

Runs that never finish end with `Run timed out (polling limit reached)`. A run that was still going when Nerve restarted is picked up again at start-up, so a restart does not leave the task in `in-progress`. If the agent finished while Nerve was down, the task moves to `review` with its final reply, also when the session has since left the session list. If the history does not end with a final reply, the run keeps being polled until it is 60 minutes old, counted from when the run started. If the gateway cannot give the history at all, the run is polled for 60 minutes after Nerve started. It then fails with the timeout above.

**Fix:**

- Make sure the root session exists and is healthy: the assignee's, or for an unassigned task the main agent's (send it a message once if it has none).
- If the worker never appears, check the gateway connection, the `origin not allowed` entry above, and recent session events.

### Session stays busy

**Symptom:** A session keeps showing as working long after the reply finished.

**Cause:** Session status moves from `THINKING` to `STREAMING` to `DONE`, then back to `IDLE` 3 seconds later. A missed lifecycle event can leave it stuck.

**Fix:**

- Use Stop or Escape while a reply is generating to abort. On macOS, Ctrl+C also aborts; on Windows and Linux, Ctrl+C only copies.
- Refresh sessions to resync from the gateway.

---

## Model switching

### Model dropdown is empty or short

**Symptom:** The model selector is empty or lists only the current model.

**Cause:** `GET /api/gateway/models` asks the gateway's `models.list` first. When the gateway cannot answer (unreachable, too old for the method, or no usable models listed), it falls back to the OpenClaw config: `agents.defaults.model.primary`, `agents.defaults.model.fallbacks` and the `agents.defaults.models` allowlist. It reports `Could not read OpenClaw config.` or `No models configured in OpenClaw config.` when it finds none there.

**Fix:**

- Make sure the gateway is connected and lists models. The server log says `[gateway/models] models.list unavailable, falling back to config` when it could not answer.
- Configure the models in OpenClaw.
- Make sure Nerve can read the config file (`~/.openclaw/openclaw.json`, or `OPENCLAW_CONFIG_PATH`).
- Check the server log for `[gateway/models]` errors.
- Reopen the dialog or reload the page after fixing the config.

### Model change does not take effect

**Symptom:** You switched models, but replies still come from the old one.

**Cause:** Model and thinking changes go through the WebSocket RPC `sessions.patch`. Model changes fall back to `POST /api/gateway/session-patch` when that fails; thinking changes have no fallback.

- The HTTP fallback returns **501** for a thinking-only change.
- It returns **409** (`No active root session available. Provide sessionKey explicitly.`) when it cannot find a session and none was given.

**Fix:**

- For model changes, check that the fallback returned `{ "ok": true }`.
- For thinking changes, retry once the WebSocket has reconnected.
- On a 409, pass `sessionKey` or make sure a root session exists.
- Some models may not be available for the current session type.

---

## Usage and limits

### The usage panel says it could not read usage, or shows $0

**Symptom:** The panel shows "Usage could not be read: ..." above an empty list.

**Cause:** Spend comes from the Gateway's `sessions.usage`, over the same connection Nerve uses for everything else. If that fails, the panel says why instead of reading as $0. The message is the Gateway's own, for example `Gateway connection not ready` (Nerve is not connected; check `GATEWAY_URL` and `GATEWAY_TOKEN`) or a timeout (a very large history can take longer than the Gateway's 15 second budget). Nerve no longer reads `~/.openclaw/agents/*/sessions/*.jsonl` for spend: current OpenClaw keeps transcripts in a per-agent SQLite database. It scans those files only when the Gateway answers `unknown method` for `sessions.usage`, which an older OpenClaw does.

**Fix:**

- Check that the Gateway is reachable, then reload. `openclaw gateway call sessions.usage --params '{"agentScope":"all","range":"30d","projection":"overview"}' --json` on the Gateway host shows what Nerve receives.
- A total far below what you expect is usually correct: providers on a plan (a Claude Code CLI, ChatGPT Plus) show tokens, and their API-price estimate stays out of the total. See [Token usage](./API.md#token-usage).

### The totals say "Totals may be short"

**Cause:** Either OpenClaw is still refreshing its usage cache (it does after a restart or an upgrade, and a fresh install builds it from the whole history), or some messages have no price, for example a model without pricing configured. OpenClaw counts those as $0.

**Fix:** Reload in a minute for the first case. For the second, configure pricing for the model in OpenClaw.

### Plan limits are missing or say "Unavailable"

**Symptom:** Under a provider in the usage panel, "Plan limits" is missing, or shows a reason, and `GET /api/codex-limits` or `GET /api/claude-code-limits` returns `"available": false`.

**Cause:** Plan windows come from the Gateway's `usage.status`, so OpenAI's 5 hour and weekly windows show on any host once OpenClaw is signed in to ChatGPT. The panel hides the section when nothing on the host could report limits, and says the reason when a source failed. For Claude, the Gateway reports windows only for a plan credential it can read. Otherwise Nerve falls back to the `claude` CLI, and the `error` says which step failed:

- `Claude Code is not installed for the user that runs Nerve`: no CLI was found. The panel hides the section in this case. Nerve looks in `~/.local/bin`, `~/.claude/local`, `/usr/local/bin`, `/opt/homebrew/bin`, the `PATH` of the server, the global folders of npm, pnpm, Volta, Bun and Yarn, nvm, fnm, asdf and mise, and finally asks your login shell. If the CLI lives elsewhere, set `CLAUDE_BIN` to its path.
- `CLAUDE_BIN points to ..., which is not an executable file`: fix the path.
- `Claude Code has not finished its first-run setup`: the CLI never completed its first start for this user. Nerve does not start it, because a first start writes onboarding state into `~/.claude`. Run `claude` once as the user that runs Nerve.
- `Claude Code is not signed in`: run `claude` and sign in with `/login`.
- `Claude Code did not reach its prompt within 10 seconds`: the CLI started but showed no prompt. Run `claude` in `~/.nerve/claude-usage` to see why.
- `Claude Code printed no plan usage`: the CLI is up but has no usage screen. Plan limits need a full Claude login; a setup token (`CLAUDE_CODE_OAUTH_TOKEN`) or an API key may not show them. This result is kept for 5 minutes.
- `posix_spawnp failed.`: node-pty's `spawn-helper` is not executable. node-pty 1.1.0 installs it on macOS without the execute bit. Nerve adds the bit before its first spawn; when it cannot, the server log shows `[pty] node-pty's spawn-helper is not executable and could not be fixed`, followed by the `chmod +x` command to run.

**Fix:** Follow the line above that matches. The CLI runs in `${NERVE_DATA_DIR:-~/.nerve}/claude-usage`, a folder only Nerve uses. The CLI asks once whether to trust it, and Nerve accepts for that folder only. A failed check is retried after 30 seconds, so the panel updates shortly after you fix it.

## Rate limiting

### "Too many requests" errors

**Symptom:** The API returns 429 with `Too many requests. Please try again later.`

**Cause:** Per-client, per-method, per-path limits per minute: 5 for login, 3 for gateway restart, 10 for TTS, 30 for transcription, 150 for the lists the app polls (Host readout, task list, proposal list), and 60 for most other API routes.

**Fix:**

- Wait for the window to pass (see the `Retry-After` and `X-RateLimit-Reset` headers).
- Behind a reverse proxy on another host, add its IP to `TRUSTED_PROXIES` so clients are told apart by `X-Forwarded-For`; otherwise they all share the proxy's limit. With a chain of proxies, list every hop. If the proxy sets only `X-Real-IP` and passes a client-sent `X-Forwarded-For` through, set `TRUSTED_PROXY_HEADER=x-real-ip` so clients cannot pick their own rate-limit bucket.

---

## HTTPS

### Certificate errors

**Symptom:** The browser warns about the certificate or refuses to connect on port 3443.

**Fix:** Self-signed certificates always warn once; accept the warning in the browser. To create one:

```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/key.pem -out certs/cert.pem -days 365 \
  -subj "/CN=localhost"
```

Nerve starts HTTPS on `SSL_PORT` (default 3443) when `certs/cert.pem` and `certs/key.pem` exist and `SSL_PORT` is not empty. An older `.env` without an `SSL_PORT` line starts on the default, whatever the bind address, and `SSL_PORT=` disables HTTPS. Restart after changing either.

### SSE not working over HTTPS

**Symptom:** Live updates (memory changes, token usage) do not arrive over HTTPS.

**Cause:** The HTTPS listener runs on the same adapter as the HTTP one, so it streams every response (`text/event-stream` and large media files included) instead of buffering it, and compression skips `/api/events`.

**Fix:** This should work without changes. If it does not, check:

- the response content type is `text/event-stream`
- no reverse proxy in between buffers the response

---

## Build and development

### `tsc -b` fails with path alias errors

**Symptom:** `Cannot find module '@/...'` during the TypeScript build.

**Cause:** The `@/` alias is defined in the root `tsconfig.json` and in `config/tsconfig.app.json`.

**Fix:** Make sure the root `tsconfig.json` still has:

```json
{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": { "@/*": ["./src/*"] }
  }
}
```

### `npm start` fails with "Cannot find module"

**Symptom:** `server-dist/` is empty or missing, and `npm start` fails.

**Cause:** The server is compiled separately from the frontend.

**Fix:**

```bash
npm run build:server   # compiles server/ to server-dist/
npm start              # runs node server-dist/index.js
```

`npm run build` builds both.

### Chunk size warnings during `vite build`

**Symptom:** Vite warns about large chunks.

**Info:** The build splits vendor code into chunks (`react-vendor`, `markdown`, `charts-vendor`, `lightweight-charts`, `editor-vendor`, `ui-vendor`, `utils`) and warns above 600 kB (`chunkSizeWarningLimit` in `vite.config.ts`). A new warning usually means an import pulled in a large library.

### `npm run dev` proxy errors

**Symptom:** API requests fail with 502 in development.

**Cause:** Vite proxies `/api` and `/ws` to `http://localhost:${PORT}`, with `PORT` defaulting to `3081` in `vite.config.ts`. A `PORT` your shell exports changes that target too. If no backend listens there, every proxied request fails. `npm run dev:server` uses `PORT` from `.env` (usually 3080) unless you set it.

**Fix:** Stop any running `npm run dev` process first, because it keeps port 3080 and its old proxy target. Then run both, with the backend on 3081:

```bash
# Terminal 1
PORT=3081 npm run dev:server   # backend on 3081

# Terminal 2
PORT=3081 npm run dev          # frontend on 3080, proxies to 3081
```

### Tests fail with "Cannot find module"

**Symptom:** Vitest cannot resolve `@/` imports.

**Fix:** `vitest.config.ts` needs the same alias:

```ts
resolve: {
  alias: {
    '@': path.resolve(__dirname, './src'),
  },
},
```

It also excludes compiled output and worktrees from test discovery:

```ts
test: {
  exclude: ['node_modules/**', 'server-dist/**', '.worktrees/**'],
}
```

---

## Update and rollback

See [UPDATING.md](UPDATING.md) for the full updater reference.

### "No published release or semver tags found" (exit 20)

**Symptom:** `npm run update` fails while resolving the version.

**Cause:** The updater could not find a published GitHub release or a `vX.Y.Z` tag, often because git cannot reach `origin`.

**Fix:**

```bash
git remote -v              # check origin
git fetch --tags origin    # fetch tags
git tag -l 'v*'            # confirm tags exist locally
```

### "Restarting the Nerve service needs a password" (exit 10)

**Symptom:** The updater stops right after it resolves the target version, before it changes anything. A dry run prints the same message as a warning and carries on.

**Cause:** Nerve runs as a systemd system service, which only root may restart, and sudo would ask for a password that the updater cannot enter.

**Fix:** Update without the restart, then restart the service with sudo:

```bash
npm run update -- --yes --no-restart && sudo systemctl restart nerve.service
```

### "Another update is already running" (exit 80)

**Symptom:** The updater refuses to start: `Another update is already running (PID <pid>)`.

**Cause:** The lock file `~/.nerve/updater/update.lock` names a process that is still alive. A lock left by a dead process is removed automatically.

**Fix:**

```bash
cat ~/.nerve/updater/update.lock   # shows the PID
ps -p <pid>                         # is it still running?
```

Wait for that update to finish, or stop it. Remove the lock by hand only if the PID belongs to an unrelated process.

### Health check fails after update (exit 60)

**Symptom:** The update builds and restarts, but the health check fails or reports the wrong version.

**Cause:** The old server process kept the port, or the service has not fully restarted.

The updater then rolls back. If the rollback succeeds, the previous version is back on disk and the service has been restarted on it, so restarting the service again serves the previous version, not the update.

**Fix:** Check which version answers:

```bash
curl http://127.0.0.1:3080/api/version
```

Fix the cause, then run the update again. If the run ended with exit 70, see the next entry.

### Rollback failed (exit 70)

**Symptom:** Both the update and the automatic rollback failed. This includes a service restart command that fails both times.

**Fix:** Recover by hand:

```bash
cat ~/.nerve/updater/last-good.json       # note the "ref"
git checkout --force <ref>
npm install && npm run build
# then restart the service
sudo systemctl restart nerve.service                        # Linux
launchctl kickstart -k gui/$(id -u)/com.nerve.server       # macOS
```

---

## Known limitations

None currently tracked.
