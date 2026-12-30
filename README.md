<div align="center">

<img src="docs/nerve-logo-animated.svg" alt="Nerve" width="200" />

# Nerve

**The cockpit OpenClaw deserves.**

*OpenClaw is powerful. Nerve is the interface that makes people say "oh, now I get it."*

[![Star Nerve on GitHub](https://img.shields.io/github/stars/daggerhashimoto/openclaw-nerve?style=for-the-badge&logo=github&label=Star%20Nerve%20on%20GitHub&color=0f172a)](https://github.com/daggerhashimoto/openclaw-nerve)
[![MIT License](https://img.shields.io/badge/license-MIT-blue?style=for-the-badge)](LICENSE)
[![Discord](https://img.shields.io/discord/1474924531683688478?style=for-the-badge&color=5865F2&logo=discord&logoColor=white&label=Discord)](https://discord.gg/Sh9ZGtctva)

[Website](https://nerve.zone) · [Docs](docs/README.md) · [Discord](https://discord.gg/Sh9ZGtctva) · [Changelog](CHANGELOG.md)

</div>

**Let your AI agent set it up.** Paste this prompt into an agent with terminal access on macOS or Linux.

```text
Use this guide to install Nerve here. Keep it on localhost.
Verify the OpenClaw connection and give me the local URL.

https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md
```

**Or run this in your terminal.**

```bash
curl -fsSL https://nerve.zone/i | bash
```

[What the agent does](docs/AI_SETUP.md) · [Setup requirements](#get-started) · [Hermes Agent preview](docs/HERMES.md) · [macOS desktop app](integrations/desktop/README.md)

<div align="center">

<!-- demo-video:start -->
<a href="https://y7qrgowhkj.ufs.sh/f/WxqUPjL9oRPTYRGPM0Bw7zxagUFfP5YktiZyJGpbTEHmo4Dv">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/screenshots/launch-film-mobile.webp">
    <img src="docs/screenshots/launch-film.webp" width="100%" alt="Watch the Nerve 1.7.0 launch film (1:34). Jules uses a Quick Note to update a call brief.">
  </picture>
</a>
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

## Why Nerve exists

Chat is great for talking to agents.
It is not enough for operating them.

The moment you care about visibility, control and coordination over your agents, the thread gets too small. You want the workspace, sessions, taskboard, editor, usage, and agent context in one place.

*Nerve is that place.*

## Why it feels different

### A Desk that shows what needs you
Nerve opens on the Desk: the questions, approvals, failures and reviews that wait on you, next to everything your agents are running right now. Answer, approve or hand out the next piece of work from there, without digging through chats.

### Fleet control, not just chat
Run multiple agents from one place. Each agent can have its own workspace, subagents, memory, identity, soul, and skills, while Nerve gives you a single control plane to switch context, inspect state, and operate the whole fleet.

### Voice that feels built in
Push-to-talk, wake word flows, explicit language selection, local Whisper transcription, multilingual stop and cancel phrases, and multiple TTS providers. Voice is part of the product, not an afterthought.

### Full agent operating context
Inspect, edit, and manage each agent's context live, without guessing what it knows, where it works, or how it is configured.

### A real operating layer
Crons, session trees, kanban workflows, review loops, proposal inboxes, and model overrides. Nerve gives agent work an operating surface instead of leaving it trapped inside chat history.

### Rich live output
Charts, diffs, previews, syntax-highlighted code, structured tool rendering, and streaming UI that makes agent responses easier to inspect.

<details>
<summary><strong>What you can do with it</strong></summary>

- **Talk to your agent by voice** and hear it answer back naturally
- **Browse and edit the workspace live** while the conversation is still happening
- **Watch cron runs as separate sessions** instead of treating automation like a black box
- **Follow Workboard tasks** in the full Tasks view or the side panel. Both open Workboard by default when available. Pick a board to see unfinished work, live status and assigned agents' avatars. Turn on **Done** to include finished tasks
- **Delegate work on the local Nerve board** and review what came back. Choose **Nerve** in Tasks to use this editable board separately from the read-only Workboard view
- **Ask for a chart** and get a real chart, not a code block pretending to be one
- **View Google Maps inline** when an agent sends a Maps embed link
- **Get diagrams, math and collapsible sections** in replies, and clickable workspace file paths
- **Teach every agent all of it** with the bundled `nerve-rich-output` skill, which the installer puts in OpenClaw's shared skills directory (see [Agent markers](docs/AGENT-MARKERS.md))
- **Answer an agent's question in the message box:** when an agent needs you to choose, it asks with OpenClaw's `ask_user`, its recommended option marked, and the bundled `nerve-questions` skill teaches every agent to ask that way instead of in prose
- **Let an agent read and add to your notes**: Nerve notes (the scratchpad) are reachable through the optional `nerve-notes` OpenClaw plugin, and the bundled `nerve-notes` skill teaches every agent to search them, append to a note and archive it instead of deleting it
- **Track token usage, costs, and context pressure** while long tasks run
- **Inspect subagent activity** without losing the main thread
- **Switch between per-agent workspaces and memory** without losing context
- **Inspect each agent's identity, soul, and skills** from the UI
- **Delegate subagent work inside a larger agent fleet** instead of treating everything as one thread

</details>

## Capability snapshot

| Area | Highlights |
|---|---|
| **Agent fleet** | Run multiple agents from one control plane, each with its own workspace, subagents, memory, identity, soul, and skills |
| **Scratchpad** | Press ⌘J (Ctrl+J) in any view to write or dictate a note. Notes sync live across your devices, and one written offline is sent when Nerve is back |
| **Interaction** | Streaming chat, markdown, syntax highlighting, diff views, image paste, file previews, voice input, TTS, live transcription preview |
| **Workspace** | Per-agent file browser with search, tabbed editor, memory editing, config editing, skills browser |
| **Operations** | Session tree, subagents, cron scheduling, kanban task board, review flow, proposal inbox, model overrides |
| **Observability** | Token usage, cost tracking, context meter, Claude Code and Codex plan limits |
| **Polish** | Command palette, responsive UI, 18 built-in themes, searchable gallery, VS Code and tweakcn theme imports, font family and 10px to 24px font size controls, mobile-safe input sizing, hot-reloadable settings, updater with rollback |

## A closer look

<table>
<tr>
<td width="50%"><img src="docs/screenshots/launch-chart.webp" alt="A reply with thinking, tool calls and a bar chart built from the agent's data" /><br /><sub>Thinking, tool calls and charts built from your data</sub></td>
<td width="50%"><img src="docs/screenshots/paper.webp" alt="A table, a math formula and an embedded map in the Workbench Paper theme" /><br /><sub>Tables, math and maps, here in Workbench Paper</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/tasks.webp" alt="The Kanban board with a task running on an agent" /><br /><sub>A Kanban board agents work from, with live runs</sub></td>
<td><img src="docs/screenshots/review.webp" alt="A task in review with its result and approve and reject buttons" /><br /><sub>Results land in review for you to approve or send back</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/editor.webp" alt="A Python file open in the workspace code editor" /><br /><sub>Each agent's workspace in a full code editor</sub></td>
<td><img src="docs/screenshots/config.webp" alt="An agent's SOUL.md open in the Config tab" /><br /><sub>Edit an agent's soul, identity and tools live</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/crons.webp" alt="The cron list next to a morning brief cron run" /><br /><sub>Crons you can see, every run its own session</sub></td>
<td><img src="docs/screenshots/usage.webp" alt="The usage panel with spend by provider and plan limits" /><br /><sub>Spend by provider, plan limits and context pressure</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/audio.webp" alt="Voice settings with language, wake word and TTS providers" /><br /><sub>Voice settings: language, wake word, four TTS providers</sub></td>
<td><img src="docs/screenshots/proposals.webp" alt="The proposals inbox with a task an agent suggested" /><br /><sub>Agents propose tasks; you approve them onto the board</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/palette.webp" alt="The command palette searching sessions" /><br /><sub>Jump anywhere from the command palette</sub></td>
<td><img src="docs/screenshots/themes.webp" alt="The same chat in two dark and two light themes" /><br /><sub>A sample of the built-in themes</sub></td>
</tr>
</table>

## Get started

### Let an agent do it

Give your agent the [setup prompt](docs/AI_SETUP.md#copy-paste-prompt). It installs Nerve, pairs it with your local OpenClaw gateway and restarts the gateway. It checks the connection before giving you the local URL.

The agent asks before installing OpenClaw, replacing an existing install or making Nerve accessible from other devices. See [example prompts for remote gateways, Tailscale and repairs](docs/AI_SETUP.md#example-prompts).

### One command

```bash
curl -fsSL https://nerve.zone/i | bash
```

The installer looks up the latest GitHub release. If that lookup fails, it warns you and builds `master`, which can include unreleased changes.

On a fresh install, the wizard lets you choose localhost, LAN, a Tailscale tailnet IP or Tailscale Serve. If you already have a `.env` file, press Enter to keep your settings or type `y` to run the wizard again.

**Requires:** Node.js 22+ (OpenClaw itself needs 24.16+, so use Node.js 24 where both run), git and the `openclaw` CLI on this machine, plus an [OpenClaw](https://github.com/openclaw/openclaw) gateway, on macOS or Linux. If this machine has no `openclaw` CLI, for example because the gateway runs elsewhere, use the manual install below.

### Pick your setup

- **[Local](docs/DEPLOYMENT-A.md):** run Nerve and the gateway on one machine. *The recommended default, for reliability and simplicity.*
- **[Hybrid](docs/DEPLOYMENT-B.md):** keep Nerve local, run the gateway in the cloud.
- **[Cloud](docs/DEPLOYMENT-C.md):** run Nerve and the gateway in the cloud.
- **[Tailscale](docs/TAILSCALE.md):** reach any of them privately from your other devices.

<details><summary><strong>Manual install</strong></summary>

```bash
git clone https://github.com/daggerhashimoto/openclaw-nerve.git
cd openclaw-nerve
npm ci
npm run setup
npm run prod
```

`npm run setup` is the interactive wizard. Without a terminal (a script or an agent), run `npm run setup -- --defaults --access-mode local` instead.

</details>

<details><summary><strong>Updating</strong></summary>

```bash
npm run update -- --yes
```

Fetches the latest release, rebuilds, restarts, verifies health, and tries to roll back if the build, restart or health check fails. If the rollback fails too (exit 70), recover by hand as described in [Updating](docs/UPDATING.md). When a release is out, the status bar shows an **Update** button with the command for your install.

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

## How it fits into OpenClaw

Nerve sits in front of the gateway and gives you a richer operating surface in the browser.

```text
Browser ─── Nerve (:3080) ─── OpenClaw Gateway (:18789)
 │           │
 ├─ WS ──────┤ proxied to gateway
 ├─ SSE ─────┤ file watchers, real-time sync
 └─ REST ────┘ files, memories, crons, kanban, TTS, usage
```

OpenClaw remains the engine. Nerve gives it a cockpit.

**Frontend:** React 19 · Tailwind CSS 4 · shadcn/ui · Vite 7
**Backend:** Hono 4 on Node.js

## Security

Nerve binds to `127.0.0.1` by default, so it stays local unless you choose to expose it.

Before you put it on the network, turn on the built-in password authentication (`NERVE_AUTH=true`). It protects the UI, the API and the WebSocket. Setup offers it for every mode that listens on `0.0.0.0`, and Nerve refuses to listen on `0.0.0.0` with auth off unless you explicitly allow it. A bind to one specific address with auth off only logs a warning, so enable auth yourself there. Sessions use signed cookies, passwords are stored as hashes, and the gateway token stays on the server.

For the full threat model and hardening details, see **[docs/SECURITY.md](docs/SECURITY.md)**.

## Documentation

- **[Architecture](docs/ARCHITECTURE.md):** codebase structure and system design
- **[Configuration](docs/CONFIGURATION.md):** `.env` variables and setup behavior
- **[Deployment guides](docs/README.md):** local, hybrid, and cloud setups
- **[Agent markers](docs/AGENT-MARKERS.md):** the index of everything an agent can render in chat (charts, flow diagrams, math, maps, images, path links, `<details>`, TTS and kanban markers) and the `nerve-rich-output` skill that teaches it
- **[API](docs/API.md):** every server endpoint
- **[Troubleshooting](docs/TROUBLESHOOTING.md):** common issues and fixes
- **[Tailscale guide](docs/TAILSCALE.md):** private remote access via tailnet IP or Tailscale Serve
- **[Contributing](CONTRIBUTING.md):** development workflow and pull requests
- **[Changelog](CHANGELOG.md):** release notes and shipped changes

## Community

If this is the kind of interface you want around your OpenClaw setup, give the repo a star, contribute and keep an eye on it.

Join the **[Nerve Discord](https://discord.gg/Sh9ZGtctva)** to get help, discuss, share your setup, and follow development.

### People building Nerve

[![Contributors](https://contrib.rocks/image?repo=daggerhashimoto/openclaw-nerve)](https://github.com/daggerhashimoto/openclaw-nerve/graphs/contributors)

## License

[MIT](LICENSE)
