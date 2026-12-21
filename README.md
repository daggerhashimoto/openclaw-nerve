<div align="center">

<img src="docs/nerve-logo-animated.svg" alt="Nerve" width="200" />

# Nerve

**The cockpit OpenClaw deserves.**

*OpenClaw is powerful. Nerve is the interface that makes people say "oh, now I get it."*

[![Star Nerve on GitHub](https://img.shields.io/github/stars/daggerhashimoto/openclaw-nerve?style=for-the-badge&logo=github&label=Star%20Nerve%20on%20GitHub&color=0f172a)](https://github.com/daggerhashimoto/openclaw-nerve)
[![Latest release](https://img.shields.io/github/v/release/daggerhashimoto/openclaw-nerve?style=for-the-badge&color=0f172a&label=release)](https://github.com/daggerhashimoto/openclaw-nerve/releases/latest)
[![MIT License](https://img.shields.io/badge/license-MIT-blue?style=for-the-badge)](LICENSE)
[![Discord](https://img.shields.io/discord/1474924531683688478?style=for-the-badge&color=5865F2&logo=discord&logoColor=white&label=Discord)](https://discord.gg/Sh9ZGtctva)

[Website](https://nerve.zone) · [Docs](docs/README.md) · [Discord](https://discord.gg/Sh9ZGtctva) · [Changelog](CHANGELOG.md)

</div>

```bash
curl -fsSL https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/install.sh | bash
```
> *Installs the latest release and walks you through setup.*

**New in 1.7.0:** the Desk, two-way voice calls, quick notes (⌘J), button answers for agent questions, an installable app, an Android app, and about 190 fixes. [Release notes](https://github.com/daggerhashimoto/openclaw-nerve/releases/tag/v1.7.0) · Updating from 1.6.0? [Read this first](#updating-from-160).

Using Hermes Agent instead of OpenClaw? See [Hermes support (preview)](#hermes-support-preview).

<div align="center">

<!-- demo-video:start -->
https://github.com/user-attachments/assets/e5cd9150-4f3f-4050-a63c-190e6947e3a2
<!-- demo-video:end -->

<table>
<tr>
<td align="center"><img src="docs/screenshots/phone-chat.webp" alt="A live TradingView chart in chat on a phone" width="190" /></td>
<td align="center"><img src="docs/screenshots/phone-map.webp" alt="An embedded Google Map in chat on a phone" width="190" /></td>
<td align="center"><img src="docs/screenshots/phone-memory.webp" alt="An agent's memories on a phone" width="190" /></td>
<td align="center"><img src="docs/screenshots/phone-agents.webp" alt="The agent and session tree on a phone" width="190" /></td>
</tr>
</table>

</div>

## Why Nerve

Chat is great for talking to an agent. It is not enough for running agent work.

Once agents handle real tasks, a single thread gets too small. You need your pending decisions, live runs, files, task board, usage, and agent context in one place.

*Nerve is that place.*

## What you get

### Start on the Desk
Nerve opens on the Desk so you see what needs you first. Pending questions, approvals, failures, reviews, and proposals sit on the left; answer in place, or hit Later, Dismiss, or Undo. Active tasks, subagents, cron runs, and chats sit on the right, grouped by agent with each agent's plan. On a phone, it becomes one scroll organized by work.

### Steer work while it runs
Stop a reply in flight, steer a running turn with a queued message (or send it immediately), and stop background processes one by one. Track live progress above the composer and scroll back through full chat history. When an agent needs a decision, options appear as buttons above the composer with the recommended pick marked and room to write your own.

### Voice and two-way calls
Use push-to-talk or a wake word with local or OpenAI Whisper transcription, language selection, and four TTS providers. Call an agent in realtime from the chat header, or let agents call you when something needs you. Calls ring in the browser, over web push on other devices, and like a phone call in the Nerve Android app.

### Quick notes for you and your agents
Press ⌘J (Ctrl+J) anywhere to type or dictate a note and get back to work. Notes sync live across devices, and offline notes send once you reconnect. Optionally let agents search, read, add to, and archive your notes.

### Run multiple agents and edit workspaces live
Run multiple agents from one place, each with its own workspace, memory, subagents, identity, soul, and skills. Edit code, memory, and agent config in a tabbed editor while chats run, browse skills, and play workspace video and audio files. Attach any file to send it to the agent's workspace (even on a remote gateway), and follow subagent trees without losing the main thread.

### Delegate tasks, track crons, and review results
Move work onto a Kanban board with prerequisites, approve or reject results in review, and triage tasks agents propose. Watch cron jobs run in separate sessions with receipts separating whether a job ran, how it finished, and whether its result was delivered. Override models whenever a job needs it.

### Rich output beside the chat
Ask for a chart and get a real chart, not a code block pretending to be one. Nerve renders charts, flow diagrams, bar lists, math, inline Google Maps, image galleries, diffs, collapsible sections, and sandboxed HTML previews beside the chat. A bundled skill teaches your agents what Nerve can draw.

### Plan limits, spend, and host health
Watch Claude and OpenAI plan limits, token usage, spend (counted the way OpenClaw counts it), and context pressure during long runs. Check host CPU, memory, disk, and network in the Host tab.

### Runs like an app
Install Nerve from your browser or Settings to open it in its own window, with web push and a clear message when the connection is down. New versions wait until you reload instead of changing under you. Includes a command palette, four themes (two dark, two light), and an updater with rollback.

## A closer look

<table>
<tr>
<td width="50%"><img src="docs/screenshots/launch-chart.webp" alt="A reply with thinking, tool calls and a bar chart built from the agent's data" /><br /><sub>Thinking, tool calls, and charts built from your data</sub></td>
<td width="50%"><img src="docs/screenshots/paper.webp" alt="A table, a math formula and an embedded map in the Workbench Paper theme" /><br /><sub>Tables, math, and embedded maps (Workbench Paper theme)</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/tasks.webp" alt="The Kanban board with a task running on an agent" /><br /><sub>A Kanban board agents work from, with live runs</sub></td>
<td><img src="docs/screenshots/review.webp" alt="A task in review with its result and approve and reject buttons" /><br /><sub>Approve or reject finished work in review</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/editor.webp" alt="A Python file open in the workspace code editor" /><br /><sub>Browse and edit each agent's workspace live</sub></td>
<td><img src="docs/screenshots/config.webp" alt="An agent's SOUL.md open in the Config tab" /><br /><sub>Edit an agent's identity, soul, and tools live</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/crons.webp" alt="The cron list next to a morning brief cron run" /><br /><sub>Scheduled crons, each run in its own session</sub></td>
<td><img src="docs/screenshots/usage.webp" alt="The usage panel with spend by provider and plan limits" /><br /><sub>Spend by provider, plan limits, and context pressure</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/audio.webp" alt="Voice settings with language, wake word and TTS providers" /><br /><sub>Voice settings: language, wake word, four TTS providers</sub></td>
<td><img src="docs/screenshots/proposals.webp" alt="The proposals inbox with a task an agent suggested" /><br /><sub>Agents propose tasks; you approve them onto the board</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/palette.webp" alt="The command palette searching sessions" /><br /><sub>Jump anywhere from the command palette</sub></td>
<td><img src="docs/screenshots/themes.webp" alt="The same chat in the four themes" /><br /><sub>Four themes, two dark and two light</sub></td>
</tr>
</table>

## Get started

### One command

```bash
curl -fsSL https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/install.sh | bash
```

> *Installs the latest release, dependencies, and bundled skills, builds Nerve, and runs setup when needed (localhost, LAN, Tailscale tailnet IP, or Tailscale Serve).*

**Requires:** macOS or Linux, git, Node.js 22+ (where OpenClaw also runs, use Node.js 24, version 24.16 or later), an [OpenClaw](https://github.com/openclaw/openclaw) gateway, and the `openclaw` CLI. If the gateway runs on another machine, you don't need the CLI here: pass the installer `--gateway-url`, as shown in the [Hybrid setup](docs/DEPLOYMENT-B.md#2-install-nerve-and-run-setup).

To pin a specific release: `curl -fsSL https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/install.sh | bash -s -- --version v1.7.0`

### Let an agent do it

Paste this into any agent with shell access on the target machine:

```text
Install, configure, and validate Nerve on this machine.

Fetch and follow instructions from:
https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md
```

Runs without prompts, keeps Nerve on localhost, and asks before exposing it. Prompts for a remote gateway, Tailscale, and repairs are in [AI agent setup](docs/AI_SETUP.md).

### Pick your setup

- **[Local](docs/DEPLOYMENT-A.md):** Nerve and the gateway on one machine (recommended default).
- **[Hybrid](docs/DEPLOYMENT-B.md):** Nerve local, gateway in the cloud.
- **[Cloud](docs/DEPLOYMENT-C.md):** Nerve and the gateway in the cloud.
- **[Tailscale](docs/TAILSCALE.md):** private access to any of the above from your other devices.

<details><summary><strong>Manual install</strong></summary>

```bash
git clone https://github.com/daggerhashimoto/openclaw-nerve.git
cd openclaw-nerve
npm ci
npm run setup
npm run prod
```

For headless installs (scripts or agents), run `npm run setup -- --defaults --access-mode local`. Run `npm run skills:install` on the gateway host to install the bundled agent skills.

</details>

<details><summary><strong>Development</strong></summary>

```bash
PORT=3081 npm run dev          # frontend: Vite on :3080, proxies /api and /ws to :3081
PORT=3081 npm run dev:server   # backend, with reload
npm test -- --run
npm run lint
```

Read [Contributing](CONTRIBUTING.md) before opening a pull request.

</details>

## Updating

```bash
npm run update -- --yes
```

Fetches the latest release, rebuilds, restarts, verifies health, refreshes bundled agent skills, and tries to roll back if the build, restart, or health check fails. If rollback fails too, follow the manual recovery steps in [Updating](docs/UPDATING.md). When a new release is out, the status bar shows an **Update** button with the command for your install.

### Updating from 1.6.0

Because an update runs the updater you already have, updating from 1.6.0 runs without 1.7.0's updater fixes. For this one update:

- **Linux, installer's system service, non-root:** update without restarting and restart the service yourself (the plain command ends in "Rollback failed"):

  ```bash
  npm run update -- --yes --no-restart && sudo systemctl restart nerve.service
  ```

- **Every install updated with `npm run update`:** run `npm run skills:install` once afterwards to install the new `nerve-questions`, `nerve-rich-output`, and `nerve-notes` skills. Run it on the gateway host, with the gateway's `OPENCLAW_STATE_DIR` or `OPENCLAW_PROFILE` if set. If the gateway host has no Nerve checkout, copy the skills by hand and delete the old `nerve-kanban` copy.
- **Hermes sidecar with a relative `HERMES_SIDECAR_STATE_DIR`:** change it to the absolute path of your existing store before restarting, or the sidecar will start a new store. See [Keep existing state when upgrading](docs/HERMES.md#keep-existing-state-when-upgrading).
- **Copied the Agent Guidance pointer** (`skills/nerve-rich-output/agent-guidance/nerve-rendering.md`)? Copy it again.

Details: [Updating from 1.6.0](docs/UPDATING.md#updating-from-160).

## Optional add-ons

None of these are required for core Nerve. Turn on only what you want.

| Add-on | What it adds | What it needs |
|---|---|---|
| **Calls with an agent** | Realtime voice calls from the chat header | OpenClaw realtime Talk with the OpenAI provider on the gateway |
| **Agents call you** | Agents ring Nerve with a reason; unanswered calls wait under Missed calls | `call_operator` OpenClaw plugin (`integrations/openclaw-call-operator`) and `NERVE_CALLS_TOKEN` |
| **Web push** | Notifications and incoming calls even when Nerve is closed | Enable per device in Settings → App → Notifications ([PWA](docs/PWA.md)) |
| **Nerve Android app** | Phone-style ringing for agent calls, including on the lock screen | Build the APK from `android/` and set `NERVE_NATIVE_PUSH=fcm` with Firebase ([Android app](docs/ANDROID-APP.md)) |
| **Agent access to notes** | Agents search, read, add to, and archive your notes | `NERVE_NOTES_TOKEN`, plus the `nerve_notes` OpenClaw plugin (`integrations/openclaw-nerve-notes`) or `/api/notes` |
| **Better** | Composer button that deepens a draft before you send | `better-prompt` OpenClaw plugin |

## Hermes support (preview)

Nerve can also drive a [Hermes Agent](https://github.com/NousResearch/hermes-agent) v1.0.0 through the opt-in sidecar in `integrations/hermes-sidecar`. OpenClaw installs are unaffected unless you start the sidecar.

- **Works:** chat, sessions, crons, approvals, questions, usage, Kanban runs, and skills (plus Memory, `SOUL.md`, and `USER.md` when the sidecar runs on Hermes' machine).
- **Not supported yet:** voice, attachments, Better, and creating agents. Turns started in Hermes' own apps appear row by row rather than streamed, and Desk summaries are off by default.

Treat access to Nerve as access to the Hermes account. Setup, security, and full compatibility: [Hermes guide](docs/HERMES.md) and [sidecar README](integrations/hermes-sidecar/README.md).

## How it fits into OpenClaw

Nerve sits in front of the OpenClaw gateway. OpenClaw remains the engine; Nerve gives it a cockpit.

```text
Browser ─── Nerve (:3080) ─── OpenClaw Gateway (:18789)
 │           │
 ├─ WS ──────┤ proxied to gateway
 ├─ SSE ─────┤ file watchers, real-time sync
 └─ REST ────┘ files, memories, crons, kanban, notes, calls, push, TTS, usage
```

## Security

- **Local by default:** Nerve binds to `127.0.0.1` unless you choose to expose it.
- **Built-in auth:** Before exposing Nerve on a network, turn on password auth (`NERVE_AUTH=true`), which protects the UI, API, and WebSocket. Setup offers it for every mode that listens on `0.0.0.0`, and Nerve refuses to bind to `0.0.0.0` with auth off unless you explicitly allow it. Binding to a specific non-loopback address with auth off only logs a warning, so enable auth yourself there.
- **Sessions and credentials:** Sessions use signed cookies, passwords are stored as hashes, and the gateway token stays on the server.
- **Scoped add-on tokens:** `NERVE_NOTES_TOKEN` opens only `/api/notes`, and `NERVE_CALLS_TOKEN` opens only the agent side of `/api/calls`. Enabling agent access to notes sends note text into agent context and therefore to your model providers.

Full threat model and hardening: **[docs/SECURITY.md](docs/SECURITY.md)**.

## Known limitations

- **Hermes support** is a preview, with the limits listed [above](#hermes-support-preview).
- **Nerve Android app** is a first build. You build and install the APK yourself; it is not in an app store.
- **Older gateways:** agent plans on the Desk, background processes in chat, attachments through the gateway, and gateway plan limits require a current OpenClaw gateway and stay hidden or fall back on older ones.
- **Remote gateway downloads:** attached files still reach the agent, but download links appear only when the gateway runs on the same machine, or when its media folder is mounted locally and `NERVE_INBOUND_MEDIA_DIR` points to it.

## Documentation

- **[Updating](docs/UPDATING.md):** updater, rollback, and upgrade notes
- **[Configuration](docs/CONFIGURATION.md):** `.env` variables, auth, access modes, TTS and STT providers
- **[Deployment guides](docs/README.md):** local, hybrid, and cloud setups
- **[Tailscale guide](docs/TAILSCALE.md):** private remote access via tailnet IP or Tailscale Serve
- **[AI agent setup](docs/AI_SETUP.md):** let an agent install and configure Nerve
- **[Hermes Agent (preview)](docs/HERMES.md):** sidecar installation, service, and compatibility
- **[PWA](docs/PWA.md):** installing Nerve as an app, offline behavior, and web push
- **[Android app](docs/ANDROID-APP.md):** the Nerve Android app and call ringing
- **[Agent markers](docs/AGENT-MARKERS.md):** everything an agent can render in chat and the `nerve-rich-output` skill that teaches it
- **[API](docs/API.md):** every server endpoint
- **[Security](docs/SECURITY.md):** threat model and hardening
- **[Troubleshooting](docs/TROUBLESHOOTING.md):** common issues and fixes
- **[Architecture](docs/ARCHITECTURE.md):** codebase structure and system design
- **[Contributing](CONTRIBUTING.md):** development workflow and pull requests
- **[Changelog](CHANGELOG.md):** release notes and shipped changes

## Community

If Nerve fits how you run OpenClaw, star the repo, contribute, and follow along.

Join the **[Nerve Discord](https://discord.gg/Sh9ZGtctva)** to get help, share your setup, and discuss development.

### People building Nerve

[![Contributors](https://contrib.rocks/image?repo=daggerhashimoto/openclaw-nerve)](https://github.com/daggerhashimoto/openclaw-nerve/graphs/contributors)

## License

[MIT](LICENSE)
