# Nerve Call Operator (OpenClaw plugin)

Adds one agent tool, `call_operator({ reason, urgency })`, that rings the operator in Nerve for a live voice call. The operator sees who is calling and why, with a ringtone, and can answer or decline. An answered call opens the realtime voice call in the calling agent's session, and the agent speaks first with its reason.

The tool tells the model to call only when talking is genuinely better than a message.

## How it works

1. The tool reads the calling agent's `agentId` and `sessionKey` from OpenClaw's trusted tool context. The model cannot choose another session. Subagent sessions do not get the tool.
2. It sends `POST /api/calls` to Nerve with `Authorization: Bearer <token>`. Nerve applies its safety policy: one ringing call at a time, a per-agent hourly limit and quiet hours (`critical` rings anyway).
3. It long-polls `GET /api/calls/:id?waitMs=…` until the call is answered, declined or missed (45 s by default), then returns. It does not wait for the voice call itself. If the voice line then fails to open (microphone denied, realtime Talk not ready on the Gateway, the Gateway's concurrent-call limit) and the operator closes the call screen, Nerve sends a note into the agent's session saying so and asking for the details as a message. If the agent run is cancelled while the phone rings, the tool hangs up (`POST /api/calls/:id/cancel`).

The result's `details` are `{ ok: true, outcome, callId?, code?, retryAfterSeconds?, message }`:

| `outcome` | Meaning | What the agent is told |
|-----------|---------|------------------------|
| `answered` | The operator picked up | End the turn with one short line; the voice call opens with the reason and consults the agent as needed |
| `declined` | The operator declined | Send the essentials as a message; do not call again about this |
| `missed` | Nobody answered in time | Send a message; call again only if it becomes truly urgent |
| `cancelled` | Hung up before an answer | Send a message if it still matters |
| `expired` | Nerve restarted while it rang | Send a message |
| `not_placed` | Refused: `code` is `busy`, `quiet_hours` or `rate_limited` | Send a message |

Configuration, network and auth failures throw, so they show up as a failed tool call.

## Install

You need Nerve with this feature, OpenClaw `2026.5.17` or newer, and Node 24.16+ on the Gateway host. Answering a call opens Nerve's realtime voice call, so the Gateway also needs realtime Talk enabled with the OpenAI provider, the same setup as the Call button in Nerve's chat header. Without it the operator can answer, but the voice line fails to open.

1. **Give Nerve a calls token.** Add a random token to Nerve's `.env` and restart Nerve:

   ```bash
   echo "NERVE_CALLS_TOKEN=$(openssl rand -hex 32)" >> .env
   ```

   Optional policy settings (`NERVE_CALLS_RING_SECONDS`, `NERVE_CALLS_MAX_PER_HOUR`, `NERVE_CALLS_QUIET_HOURS`, `NERVE_CALLS_TZ`) are described in [docs/CONFIGURATION.md](../../docs/CONFIGURATION.md#agent-calls).

2. **Build the plugin** on the Gateway host, from this directory:

   ```bash
   npm install
   npm run build
   ```

3. **Install it into the Gateway:**

   ```bash
   openclaw plugins install .
   ```

   Use `--link` instead to load it from this checkout while you develop.

4. **Configure it.** Point it at Nerve and give it the same token. The values live in the Gateway config under `plugins.entries.nerve-call-operator.config`:

   ```bash
   openclaw config set plugins.entries.nerve-call-operator.config.nerveUrl http://127.0.0.1:3080
   openclaw config set plugins.entries.nerve-call-operator.config.token "<NERVE_CALLS_TOKEN>"
   ```

   Both are optional when the Gateway process has `NERVE_URL` and `NERVE_CALLS_TOKEN` in its environment. Use Nerve's plain HTTP port on loopback when the Gateway runs on the same host; a self-signed HTTPS port fails certificate checks.

5. **Check it:**

   ```bash
   openclaw plugins inspect nerve-call-operator --runtime
   ```

   Then ask an agent in its main session to call you. With Nerve open, the incoming call sheet should ring.

## Configuration

| Key | Default | Description |
|-----|---------|-------------|
| `nerveUrl` | `NERVE_URL`, else `http://127.0.0.1:3080` | Nerve origin reachable from the Gateway host |
| `token` | `NERVE_CALLS_TOKEN` | Must equal `NERVE_CALLS_TOKEN` in Nerve's `.env` |

The token only opens the agent side of `/api/calls` (place, read, wait, cancel). It cannot answer or decline calls or reach any other Nerve API.

## Develop

`src/call-operator.ts` holds the request/response logic without OpenClaw imports; Nerve's test suite covers it (`npx vitest run integrations/`). `src/index.ts` registers it as an OpenClaw tool factory through `definePluginEntry` (`openclaw/plugin-sdk/plugin-entry`). The plugin does not use `defineToolPlugin`: OpenClaw 2026.11 demotes `openclaw/plugin-sdk/tool-plugin` and Doctor reports plugins that import it as using older APIs. As a result `openclaw plugins build` cannot generate the manifest, so `openclaw.plugin.json` is kept by hand: when you rename the tool or change the config schema, update `contracts.tools` or `configSchema` there to match `src/index.ts`. `openclaw plugins inspect nerve-call-operator --runtime --json` should list `call_operator` with an empty `compatibility` array.
