# Security hardening

Written by the security hardening group, which owns this file (see [extending.md](extending.md)). The README links every group's file.

The sidecar holds a Hermes API key, and that key can run shell commands as the user Hermes runs as, read and change every session, and schedule jobs. Hermes has one key for everything: no scopes, no device pairing. This card makes the sidecar's own door as strong as it honestly can be, and says what it does not protect.

## What it adds

The hardening adds no gateway methods or events. It fills the hooks the endpoint and the HTTP server ask at each door (`src/protocol/hardening.ts`), with the rules in `src/protocol/peers.ts` (peers, origins, Host headers), `src/protocol/throttle.ts` (lockout and rates), `src/protocol/device.ts` (device signatures) and `src/protocol/scopes.ts` (operator scopes). It also hardens log redaction (`src/log.ts`) and the bind rule (`src/config.ts`).

| Door | What is checked, in order |
|---|---|
| WebSocket upgrade | Peer, origin and Host; the lockout of the client and of its peer; the client's unfinished handshakes. The endpoint then applies the connection cap. |
| `connect` | The token (the core's, constant time); then the role, the device block, and the device allow-list when it is on. |
| Each request | The connection's request rate; the scope of a method OpenClaw decides per call. The core then checks the method's scope and the requests in flight. |
| `GET /health`, `POST /tools/invoke` | Peer, origin and Host; the client's lockout; a request rate per peer. `/tools/invoke` then caps its body and checks the token itself; a 401 there counts toward the lockout. |

### Device blocks

Nerve's server signs every connect it makes with its ed25519 device identity, both the browser's (through its `/ws` proxy) and its own RPC connection. The signed text is OpenClaw's v2 device-auth payload:

```
v2|<device id>|<client.id>|<client.mode>|<role>|<scopes, comma-joined>|<signedAt ms>|<auth.token>|<nonce>
```

The sidecar checks it the way an OpenClaw gateway does: the device id is the SHA-256 of the public key, `signedAt` is within 2 minutes of the sidecar's clock, the nonce is the one this connection's `connect.challenge` sent, and the signature holds. It uses Node's `crypto` only.

- **No device block.** The token alone connects, as the core promises, unless the allow-list is on.
- **A block that does not verify** (malformed, forged, stale, signed for another connection's nonce, another key under this id):
  - With the allow-list on, it is refused: `INVALID_REQUEST device signature invalid`, and the socket closes (1008, `refused`). The log says which check failed; the client is not told. The close reason is not one on which Nerve's proxy connects again without its block, since that connect would only be refused too, and the refusal counts toward the client's lockout.
  - With the allow-list off, the token is the credential. The block is recorded on the connection as `rejected` with the check that failed, a warning is logged (at most every 10 s), and the client connects on its token, as it would have without a block. It is not refused, because a refusal would lock a stock Nerve out: Nerve's proxy passes the refusal's error reply to the browser before its close handler can retry without the block, so the browser gives up, and Nerve's own RPC connection (`server/lib/gateway-rpc.ts`) has no such retry at all. A clock more than 2 minutes off, or a signature format the sidecar does not check, would then stop Nerve with nothing gained: without the allow-list the token alone gets in anyway.
- **The allow-list** (`HERMES_SIDECAR_ALLOWED_DEVICES`). When it lists any device, a connect needs a verified block from a listed device: `FORBIDDEN device identity required` without one, `FORBIDDEN device not allowed` for another device. With it on, the token alone no longer opens the WebSocket: whoever has the token also needs the device's private key. `POST /tools/invoke` stays token-only by design (see "Left out"): there the token still reads every transcript, lists the sessions and changes a session's model. When the allow-list is off, the sidecar logs each device that connects once, so you can copy its id.
- Only v2 is checked. OpenClaw also accepts a v3 payload, which adds `client.platform` and `client.deviceFamily`; Nerve signs v2.
- The signature is checked over the `scopes` list exactly as the client sent it, duplicates and scopes the sidecar does not know included, as OpenClaw does; only the known ones are granted. A list the sidecar cannot keep to check (more than 64 entries, an entry over 256 characters or not a string) makes the block not verify.

Nerve's device id is the `deviceId` in `device-identity.json` in Nerve's data directory (`~/.nerve` unless `NERVE_DATA_DIR` says otherwise), or in the sidecar's log line `client device verified`.

### Peers, origins and Host headers

- **Peers.** Loopback peers connect. Any other peer must be in `HERMES_SIDECAR_ALLOWED_PEERS` (addresses or CIDR blocks), even when the sidecar is bound beyond loopback. A request carrying `Forwarded`, `X-Forwarded-*` or `X-Real-IP` came through a reverse proxy: its socket peer is the proxy, so it is let in only when the proxy's address is listed, loopback included.
- **Browsers.** A browser sends fetch metadata (`Sec-Fetch-Site`, `Sec-Fetch-Dest`) with its requests, WebSocket upgrades included, but only to a potentially trustworthy URL: `https://`, or a loopback address or `localhost` over `http://`. A browser request with fetch metadata is let in only from a page on a loopback origin reached from loopback (`http://localhost:…`, `http://127.0.0.1:…`), or from an origin listed in `HERMES_SIDECAR_ALLOWED_ORIGINS`. So when the sidecar is reached at a loopback address, as by default, a web page in the operator's browser whose origin is not a loopback name or address is refused (403) before it can send a frame, on the WebSocket and on `/health` and `/tools/invoke`; its CORS preflight is refused too, and the sidecar never sends CORS headers. A page on a loopback origin (`http://localhost:3000`, a `*.localhost` name, `http://127.0.0.1:…`), such as another local web server's, is let in like a local script: on the WebSocket and `/tools/invoke` it is held by the token and the authentication lockout, and `/health` answers it without a token.
- **Browsers, other targets.** A page that reaches the sidecar over `http://` at a LAN or tailnet address sends no fetch metadata, so it cannot be told from Nerve's server by that. With `HERMES_SIDECAR_ALLOWED_ORIGINS` unset its Origin is not checked: it gets as far as the token, and is held by the token and the authentication lockout. Set `HERMES_SIDECAR_ALLOWED_ORIGINS` (Nerve's public origin) when the sidecar is reachable beyond loopback, so that every Origin is checked.
- **Nerve's server** sends the page's origin on its connections (its proxy forwards the browser's Origin; its RPC client sends `NERVE_PUBLIC_ORIGIN`), but no fetch metadata: Node's `fetch` sends only `Sec-Fetch-Mode`, and the `ws` client none. Such a request is let in whatever its Origin, so Nerve opened from a tailnet or LAN name works with no setting. Once `HERMES_SIDECAR_ALLOWED_ORIGINS` is set, every request that sends an Origin must send a listed one (or a loopback one from loopback): list Nerve's public origin then.
- **DNS rebinding.** A page that points a DNS name of its own at the sidecar's port sends that name as its Host. A request with fetch metadata, or whose Origin names the Host it was sent to, must have an IP address or a loopback name as its Host (or the host of a listed origin), or it is refused. That covers the WebSocket (an upgrade always carries an Origin) and `POST /tools/invoke` (a browser sends the Origin on a POST). A same-origin `GET /health` from such a page carries neither, so it is answered: it learns whether Hermes is reachable, its version and the probes' checks, and nothing more.

### Limits

Every limit fails closed with the protocol's errors:

| Limit | Default | What the client gets |
|---|---|---|
| Authentication failures per client | 10 within 60 s, then locked out for 5 min; each lockout of the same client doubles, up to 40 min. A client whose handshake completes (hello-ok sent) has its count cleared, and its next lockout starts short again | Upgrade and HTTP: `429` "too many failed attempts; try again in N s", with `Retry-After` the lockout's remaining time |
| Authentication failures per peer, of clients that never got in | 100 within 60 s (10 times the per-client limit), then all such clients of the peer are locked out the same way; a client that got in before is not | Upgrade and HTTP: `429`, with `Retry-After` the lockout's remaining time |
| Unfinished handshakes per client | 16; a connection whose handshake completed holds none, also while it closes | Upgrade: `429` with `Retry-After: 1`. `503` instead when the sidecar already tracks as many clients as it keeps (4096) and none can be dropped |
| Connections | 64 (the endpoint's cap, set by the hardening) | The socket closes (1013, "too many connections") |
| Frame size | 8 MiB, advertised as `policy.maxPayload` | The socket closes with 1009 |
| Requests per connection | a burst of 200, then 50 per second | `UNAVAILABLE` "rate limit exceeded; retry shortly", `retryable: true`, `retryAfterMs` the time until the next request is allowed; the connection stays |
| Requests in flight per connection | 64 | `UNAVAILABLE` "too many requests in flight" (the core) |
| `/health` and `/tools/invoke` per peer | a burst of 60, then 10 per second | `429`, with `Retry-After` the time until the rate allows the next request |
| `/tools/invoke` body | 256 KiB (the [tools facade](tools.md)) | `413` `too_large` |
| Handshake time | 10 s (the core) | The socket closes (1008, "connect timeout") |
| A frame before `connect` | 64 KiB (the core), as on OpenClaw | The socket closes (1009) |
| Outbound backlog per connection | 16 MiB (the core) | The socket closes (1013) |

An HTTP `429` has the error type `rate_limited`. Every `429`, on HTTP and on a WebSocket upgrade, has a `Retry-After` header in whole seconds, rounded up: the remaining time of a lockout or of a rate, as the table says, and 1 s for the cap on unfinished handshakes.

A *peer* is its address: every loopback address counts as one peer (a local process can connect from any of 127.0.0.0/8), and an IPv6 peer counts by its /64. A *client* is a peer together with the Origin it sent, if any. An *authentication failure* is a wrong or missing token, on `connect` or on `/tools/invoke`, or a device the allow-list refuses. Nothing else counts: not a socket that closes before its connect got through (a reload, a tab closed mid-handshake, a timeout), not a device block that does not verify while the allow-list is off (the client gets in on its token), not junk or a wrong protocol version. Those only hold a handshake slot while they last, and the slots are capped per client.

A web page that guesses tokens therefore locks out only its own origin; Nerve's server, which sends its page's origin, is counted apart from a local script that sends none. Since any process can send any Origin, a client that changes its Origin to get fresh guesses runs into the per-peer limit, which holds every client of that peer that has never got in, and not one that has (Nerve's, once it has connected). Loopback is not exempt.

The endpoint checks the token on `connect` before the hardening sees the request, and `/tools/invoke` checks it after the hardening; both tell the hardening of a failure (`noteConnectAuthFailure`, `noteHttpAuthFailure`), so guesses on either count toward the same lockout.

### Scopes

Scopes follow OpenClaw 2026.12.2: `operator.admin` covers everything, `operator.write` covers `operator.read`, `operator.talk`, `operator.cron` and the session scopes, and `operator.approvals`, `operator.questions` and `operator.pairing` are covered only by themselves or admin. The four methods whose scope OpenClaw decides per call are decided the same way here before dispatch: `sessions.create` (admin for incognito, `execNode`, `toolOverrides` or `permissionMode: "full"`), `sessions.patch` (admin for any field outside OpenClaw's write list, `sandboxMode` or `permissionMode: "full"`), `sessions.delete` (write only for an `archivedOnly` delete) and `agent` (admin for `/new` and `/reset`). A connection that asked for no scope that covers a method gets `FORBIDDEN missing scope: <scope>`. Only the `operator` role connects; any other gets `FORBIDDEN role not supported`.

### Logs

The logger replaces the Hermes key and the sidecar token wherever they appear, also URL-encoded; blanks fields named as credentials (`authorization`, `cookie`, `token`, `apiKey`, `x-api-key`, `password`, `secret`, `signature`, `privateKey`, and their usual spellings); replaces, after `Bearer` or `Basic` in a log line, the run of characters from `A-Z a-z 0-9 . _ ~ + / = -` that follows, when that run is 16 characters or more (a shorter run is left as it is, and so is whatever comes after the run: `Bearer abcdefghijklmnop!suffix` becomes `Bearer [redacted]!suffix`); and escapes control characters in the message, so text from a client or from Hermes cannot forge a line. `scrubSecrets` replaces the two secrets in text going to a client, without cutting it.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_ALLOWED_DEVICES` | empty (off) | Comma-separated device ids (64 hex characters). When set, only these devices connect, each with a verified block. |
| `HERMES_SIDECAR_ALLOWED_PEERS` | empty | Comma-separated addresses or CIDR blocks (`10.0.0.5`, `100.64.0.0/10`, `fd00::/8`) that may connect besides loopback, and the reverse proxies whose forwarded requests are let in. |
| `HERMES_SIDECAR_ALLOWED_ORIGINS` | empty | Comma-separated origins (`https://nerve.example`). Lets a browser page of these origins in; once set, every request that sends an Origin must send a listed or loopback one. |
| `HERMES_SIDECAR_MAX_CONNECTIONS` | `64` | Open connections (1 to 1024). |
| `HERMES_SIDECAR_MAX_FRAME_BYTES` | `8388608` | Largest inbound frame (64 KiB to 64 MiB), advertised in hello-ok. |
| `HERMES_SIDECAR_MAX_IN_FLIGHT` | `64` | Requests one connection may have open (1 to 1024). |
| `HERMES_SIDECAR_REQUEST_BURST` | `200` | Requests one connection may send at once (1 to 100000). |
| `HERMES_SIDECAR_REQUEST_RATE` | `50` | Requests per second one connection may keep up after the burst (1 to 10000). |
| `HERMES_SIDECAR_AUTH_MAX_FAILURES` | `10` | Authentication failures of one client within 60 s that lock it out (1 to 10000); ten times as many from one peer's clients that never got in lock those out. |
| `HERMES_SIDECAR_AUTH_LOCKOUT_MS` | `300000` | The first lockout (1000 to 86400000); a repeated one doubles, up to 8 times as long. |

The core's settings that matter here: `HERMES_SIDECAR_HOST` (loopback by default; anything else needs `HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1`, and peers then still need `HERMES_SIDECAR_ALLOWED_PEERS`), `HERMES_SIDECAR_TOKEN` (16 characters at least; use `openssl rand -hex 32`), and `HERMES_URL` (plain http only to a loopback Hermes unless `HERMES_SIDECAR_ALLOW_INSECURE_HERMES=1`).

## Behaviour

| Case | What happens |
|---|---|
| Stock Nerve on the same host, opened from any origin | Works with no setting: its proxy's and its RPC client's connects come from loopback, with no fetch metadata, and their device blocks verify. |
| Nerve's token is wrong | Each connect is refused; after 10 in a minute, Nerve's client is locked out for 5 minutes, then 10, 20, 40. Fix the token and wait out the lockout (or restart the sidecar). |
| Nerve's clock is more than 2 minutes off the sidecar's, with `HERMES_SIDECAR_ALLOWED_DEVICES` set | Its device blocks are stale and refused, as with OpenClaw. Keep clocks in sync. (With the allow-list off, see the next row.) |
| Nerve's device block does not verify, allow-list off (its clock is off, a signature version the sidecar does not check) | Nerve connects on its token, browser and server connections alike, on the first socket; the log warns that the block did not verify. Nothing counts toward a lockout. |
| Nerve's device block does not verify, or Nerve is not listed, allow-list on | Refused, closed with `refused`: Nerve's proxy does not retry without the block, and the browser's own reconnects each count as a failure. |
| Reloads, closed tabs, a tab frozen mid-handshake | Not counted. Each holds one of the client's 16 handshake slots until its socket closes (10 s at most without a connect). |
| Allow-list on, Nerve on another device id (a new data directory) | `device not allowed`; the log names the id to add. |
| A browser page of a non-loopback origin (`https://evil.example`) opens `ws://127.0.0.1:18791` | `403` before the upgrade. |
| The same page fetches `http://127.0.0.1:18791/health` | `403`. |
| A browser page of a loopback origin (`http://localhost:3000`) opens `ws://127.0.0.1:18791` | Let in, as a local script is: its `connect` reaches the token check, and wrong tokens count toward the lockout. |
| The same page fetches `/health` | Answered, with no token: `/health` needs none. It is still held by the lockout and the per-peer rate. |
| A page of another origin opens the sidecar at a LAN address over `http://` (bound beyond loopback) | No fetch metadata: let in up to the token, unless `HERMES_SIDECAR_ALLOWED_ORIGINS` is set (then `403`). |
| A page that renamed itself to this port (DNS rebinding) | Its WebSocket and its `POST /tools/invoke`: `403`. Its same-origin `GET /health`: answered (reachability, version, probe checks). |
| Sidecar bound to `0.0.0.0` with `HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1` but no peers listed | Only loopback peers get in; others get `403`, and the log says to list them. |
| A reverse proxy on the same host in front of the sidecar | `403` until the proxy's address (`127.0.0.1`) is in `HERMES_SIDECAR_ALLOWED_PEERS`. |
| `/health` from an allowed peer, without a token | Answers whether Hermes is reachable, its version, and the probes' checks. No secrets; nothing from other doors. |

## Left out

- **TLS.** The sidecar speaks plain `ws://` and `http://`. Beyond loopback, the token crosses the network in the clear unless the network is encrypted (WireGuard, Tailscale) or a TLS proxy fronts the sidecar.
- **Telling local users apart.** Every process on the host reaches the loopback port the same way; the token (and, with the allow-list, the device key) is all that tells them apart.
- **Per-client permissions.** Scopes are what a client asks for; anyone with the token may ask for `operator.admin`. The device allow-list decides who connects, not what they may do.
- **The device allow-list on `POST /tools/invoke`.** This is a deliberate limit. Nerve's server calls the tools facade with `Authorization: Bearer <GATEWAY_TOKEN>` and nothing else (`server/lib/gateway-client.ts`), as it does against an OpenClaw gateway, so there is no device signature to check, and requiring one would break Nerve's Kanban runs and its model fallback. With the [tools facade](tools.md), the token alone reads every transcript (`sessions_history`), lists the sessions and their run state (`sessions_list`, `subagents`) and changes a session's model (`session_status`); it runs no turn and answers no approval. What a deployer should do then: treat the token as a secret that reads conversations even with the allow-list on; keep the sidecar on loopback, or limit `HERMES_SIDECAR_ALLOWED_PEERS` to Nerve's host; use an encrypted network beyond loopback; and rotate the token (on the sidecar and in Nerve's `GATEWAY_TOKEN`) if it may have leaked. Wrong tokens there count toward the same lockout as on the WebSocket.
- **v3 device signatures**, and device pairing or revocation flows: the allow-list is a static setting.

## Threat model

### What is protected

| Asset | Where it lives | Why it matters |
|---|---|---|
| The Hermes API key | The sidecar's environment and memory. The sidecar puts it only in the `Authorization` header of its requests to Hermes; its log lines, the error texts it passes on from Hermes, and the frame log have it replaced, and the state never holds it. It does not scrub what Hermes answers successfully: if Hermes itself returns the key in a transcript row, tool output or session field (an agent that printed its environment, say), the client gets it as Hermes sent it. | Runs agent turns with tools, so shell commands as the Hermes user; reads and changes every session; creates jobs. |
| The sidecar token | The sidecar's environment; Nerve's `GATEWAY_TOKEN`. The browser has it only if someone types it in. | Grants everything the advertised methods do (below). |
| Nerve's device key | `device-identity.json` in Nerve's data directory (mode 0600). | With the allow-list on, the second half of the credential. |
| Conversations | Hermes; the sidecar passes transcripts, tool output, approval commands and questions through. The state file (`state.json`, mode 0600) keeps session keys, ids, run ids and short scrubbed error texts, and also the text of a message sent with `chat.send` until Hermes has taken it: from the send until Hermes accepts the run or the send fails or is cancelled. A send whose post got no answer (`lost`) keeps its text so it can be sent again; such records are dropped only when the state holds more than its limit of sends (5000 by default), oldest first. The opt-in frame log keeps whole frames. | Private content, and the commands an approval would run. |

### The trust boundary

The sidecar trusts its own configuration and nothing that reaches it: every inbound frame, HTTP request and Hermes response is untrusted. Inside the boundary are the Hermes key and the sidecar's state. A client that presents the token (and, with the allow-list on, a listed device's signature) is an operator with every scope it asks for.

### Who attacks, and what stops them

| Attacker | What they can do | What stops them | What remains |
|---|---|---|---|
| Another local user on the host | Open the loopback port, from any 127/8 address and with any Origin; read world-readable files. | The token (constant-time compare); the lockout per client and per peer, on the WebSocket and `/tools/invoke` alike: each client (peer and Origin) has 10 failures per 60 s, and rotating Origins or loopback addresses buys at most the peer's limit, 100 failures per 60 s at the defaults (10 times the per-client limit), for clients that never got in; caps on handshakes and connections; state directory 0700, files 0600. | Denial of service: they can fill the connection slots, run up the per-peer limit so that a Nerve that has not connected yet since the sidecar started is held off, or send Nerve's Origin with wrong tokens to lock Nerve's client out. The sidecar cannot tell local users apart. (The state directory is made 0700 and the state file and frame log 0600 at every start, also when they existed with wider modes; the sidecar does not start when it cannot.) |
| A web page in the operator's browser | Open WebSockets to loopback ports, send simple requests, rebind a DNS name to 127.0.0.1. | Cross-origin browser requests to a loopback sidecar refused before the upgrade (fetch metadata and Origin); Host check against rebinding on the WebSocket and `/tools/invoke`; no CORS headers; its failures counted under its own origin and its peer. | A page served from a loopback origin (another local web server) is let in like a local script and can try tokens, rate-limited. A browser that sends no fetch metadata (older than 2023, or a page reaching a sidecar bound beyond loopback over `http://`) is treated as a server unless `HERMES_SIDECAR_ALLOWED_ORIGINS` is set. A rebinding page can read `/health` (reachability, version, probe checks). |
| A network peer, when bound beyond loopback | Reach the port, sniff plain traffic. | The bind needs `HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1`; peers need `HERMES_SIDECAR_ALLOWED_PEERS`; lockout per address (/64 for IPv6); reverse proxies are not taken for loopback. | No TLS: on an unencrypted network the token can be sniffed and replayed. With the allow-list on, a sniffed connect cannot be replayed on the WebSocket (the signature is bound to that connection's nonce), but the sniffed token still works on `/tools/invoke` (transcripts, session list, a session's model). |
| A hostile Hermes response (a compromised Hermes, or a man in the middle on plain http) | Return any content, shapes or sizes. | Responses are parsed and checked for shape; sizes and counts are capped; errors are scrubbed and cut; Hermes URLs are built only by the client's helpers; a remote Hermes must be https unless told otherwise. | Hermes is the agent: whatever it returns reaches Nerve's UI, including text from web pages and files the agent read (prompt injection). A hostile Hermes can present a fake approval or question. The sidecar does not filter content. |
| A hostile client holding the token | Everything the advertised methods do. | Rate, in-flight, frame and connection limits bound what it costs; scopes keep a client to what it asked for. | Everything else: the token is the key to the agent (below). With the allow-list on, the WebSocket also needs a listed device's private key; `/tools/invoke` does not. |
| Text injected into a conversation Nerve summarises (`agent`) | A web page, file or tool output the agent once read, now in a thread Nerve's Desk sends to `agent` for a summary, tells the model to call a tool. | `agent` is off unless its setting turns it on ([models and status](models-and-status.md)); while off, it is not advertised and answers `unknown method`. When on: a no-tools preface; the run is stopped at the first tool, subagent, approval or clarify sign on the stream, a reopened stream or the polled status; no prompt is ever answered; the transcript is checked before a reply is returned; each run is on a hidden throwaway session that is deleted. | A mitigation, not a guarantee. Hermes has no bare model call: the run has the API platform's whole toolset (by default web, browser, terminal, files, code execution, memory, skills, cron jobs and delegation, `test/fixtures/toolsets.json`), and the stop lands after Hermes has started the tool. One model turn can start a batch of up to 8 read-only tools at once (`agent/tool_dispatch_helpers.py:36-47`, `agent/tool_executor.py:141`), so a batch is under way before the first `tool.started` is seen. What runs without an approval (a `web_extract` of a URL carrying text from the thread, a `memory`, `skill_manage` or `cronjob_manage` call that outlives the run) is not undone by the stop. |

### What the token grants

Whoever holds the sidecar token (and a listed device, with the allow-list on) can, through the methods the sidecar advertises:

- through the chat core: start agent turns with tools on any session (`chat.send`), which can run shell commands as the Hermes user, subject to Hermes' own approval policy; stop them; read every transcript; list the sessions;
- send to a session and delete it (`sessions.send`, `sessions.delete`, [sessions](sessions.md)); run hidden one-shot turns (`agent`, [models and status](models-and-status.md), when its setting is on); schedule jobs (`cron.add`, [crons](crons.md)), which run turns later with nobody watching; answer pending approvals (`exec.approval.resolve`, [approvals](approvals.md)), approving a command Hermes asked about.

The sidecar cannot narrow this: Hermes has one key with no scopes.

### What Hermes' own settings decide

The sidecar shows Hermes' approval prompts in Nerve's Attention queue ([approvals](approvals.md)), but only the prompts Hermes sends. A prompt nobody answers fails closed once `approvals.timeout` has passed (300 s by default, `hermes_cli/config_defaults.py:1606-1607`, `:1621`); the turn goes on without that command. Hermes decides which commands need a prompt:

- **Only flagged commands ask.** Hermes asks about a terminal command only when its dangerous-command detector flags it (`approval/gate.py:836-838`); other commands run at once in every mode. Other tools (web, browser, memory, skills, cron jobs, delegation) never ask; file writes ask only for paths Hermes guards (`tools/file_tools_write_guards.py`). Nerve's Attention queue is a gate on flagged commands, not on everything the agent does.
- **`approvals.mode` is `smart` by default** (`hermes_cli/config_defaults.py:1601-1620`): an auxiliary model approves flagged commands it judges low-risk, with no prompt. In a capture an `rm -r` of a directory was approved that way and no `approval.request` reached the API (`test/fixtures/security-approvals-smartmode-autoapproved.sse`). Anyone who expects Nerve to gate flagged commands should set `approvals.mode: manual`.
- **"Always" is durable.** Hermes' `always` choice adds the command pattern to `command_allowlist` in Hermes' `config.yaml` (`approval/gate.py:492`), for every session from then on. The sidecar maps Nerve's "Allow always" to Hermes' session-wide grant by default; see [approvals](approvals.md) for the setting that changes that.
- **Unattended turns.** Hermes denies dangerous commands in jobs and other unattended turns by default (`approvals.cron_mode` and `approvals.unattended_mode: deny`, `hermes_cli/config_defaults.py:1623`, `:1625`). Keep them so.
- **The terminal backend is `local` by default** (`terminal.backend`, `hermes_cli/config_defaults.py:286`): commands run on the host as the Hermes user. A container backend (`docker`, with `docker_network: false` where the work allows, and without `docker_mount_cwd_to_workspace`, `:357-358`) contains what an approved or auto-approved command can reach. The trade-off: with `docker` and no host paths mounted, or `modal`, `daytona` or `vercel_sandbox`, Hermes skips the dangerous-command prompts altogether (`approval/gate.py:1350-1356`), so Nerve shows no approvals; `approvals.deny` still applies.
- **Hard blocks.** `approvals.deny` takes command globs that are blocked even when approvals are off (`:1632-1634`).

### Recommended setup

One list for the whole sidecar:

- Keep the sidecar and Hermes' API server on loopback (Hermes' `API_SERVER_HOST` defaults to `127.0.0.1`, `gateway/platforms/api_server.py:171`). Use long random secrets for both (`openssl rand -hex 32`); Hermes refuses an `API_SERVER_KEY` under 16 characters (`gateway/platforms/api_server.py:3841-3866`), the sidecar a token under 16.
- In Hermes' `config.yaml`: `approvals.mode: manual`; leave `cron_mode` and `unattended_mode` at `deny`; `approvals.deny` for commands that must never run. Choose between a container terminal backend (commands contained, no prompts) and `local` with manual approvals (prompts in Nerve, commands on the host).
- Give the API platform only the toolsets you use over the API (`platform_toolsets.api_server`); this applies to every API run, chats included.
- Leave `agent` off (its setting, in [models and status](models-and-status.md), unset) unless you want Desk summaries enough to accept the risk above; if you turn it on, narrow the API platform's toolset first.
- Leave Nerve's "Allow always" mapped to Hermes' session grant (the default).
- Turn on the device allow-list with Nerve's device id, so a leaked token is not enough to open the WebSocket, where turns run (it still reads transcripts through `/tools/invoke`).
- Run the sidecar as a user whose home others cannot read, and keep the state directory and any frame log private (0700 and 0600). The frame log holds whole conversations: turn it off when not debugging.
- If Nerve runs on another host, prefer an encrypted network (a tailnet) and list Nerve's address in `HERMES_SIDECAR_ALLOWED_PEERS`; keep both clocks in sync.
