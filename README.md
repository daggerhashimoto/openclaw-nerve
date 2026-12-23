<p align="center">
  <a href="https://y7qrgowhkj.ufs.sh/f/WxqUPjL9oRPTYRGPM0Bw7zxagUFfP5YktiZyJGpbTEHmo4Dv">
    <picture>
      <source media="(max-width: 600px)" srcset="docs/screenshots/1.7/switchboard-mobile.webp">
      <img src="docs/screenshots/1.7/switchboard.webp" width="100%" alt="Nerve 1.7.0 · See what your agents are up to. Watch the launch film (1 minute 34 seconds).">
    </picture>
  </a>
</p>

<p align="center">
  <a href="#install-nerve">Install</a> ·
  <a href="https://github.com/daggerhashimoto/openclaw-nerve/releases/tag/v1.7.0">New in 1.7</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="https://discord.gg/Sh9ZGtctva">Discord</a>
</p>

<p align="center">
  <strong>Nerve</strong> is a self-hosted workspace for <a href="https://github.com/openclaw/openclaw">OpenClaw</a>. Open the Desk to see what finished overnight, what’s still running and which agents need an answer.
</p>

## Install Nerve

```bash
curl -fsSL https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/install.sh | bash
```

You’ll need macOS or Linux, Git, npm, Node.js 22+ and an OpenClaw gateway. If the gateway runs on the same machine, use Node.js 24.16+ and the `openclaw` CLI.

[Prerequisites](docs/INSTALLER-STEPS.md#1-stage-1-of-5-prerequisites) · [Remote gateway](docs/DEPLOYMENT-B.md#2-install-nerve-and-run-setup) · **[Upgrading from 1.6.0](docs/UPDATING.md#updating-from-160)**

## Your agents at work

When an agent splits up a job, the Desk groups its subagents together. Answer questions there or open the full chat to see files, sessions and memory alongside the conversation.

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="docs/screenshots/1.7/team-mobile.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/1.7/team.webp">
  <source media="(max-width: 600px)" srcset="docs/screenshots/1.7/team-mobile-loop.webp">
  <img src="docs/screenshots/1.7/team-loop.webp" width="100%" alt="The Desk groups six search tests under Kit. Opening the Chrome plan shows which steps are complete and which one is running.">
</picture>

## Rich replies in chat

Your agent can reply with interactive charts, Google Maps, photos and diagrams.

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="docs/screenshots/1.7/rich-replies-mobile.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/1.7/rich-replies.webp">
  <source media="(max-width: 600px)" srcset="docs/screenshots/1.7/rich-replies-mobile-loop.webp">
  <img src="docs/screenshots/1.7/rich-replies-loop.webp" width="100%" alt="Kit’s chart compares 30 mobile searches on two versions of a site. A second reply shows a Google map of Seven Dials and a photo of the café.">
</picture>

## Agent Canvas

Open your agent’s HTML artifacts beside chat. Try a prototype, inspect the code or ask for changes.

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="docs/screenshots/1.7/agent-canvas-mobile.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/1.7/agent-canvas.webp">
  <source media="(max-width: 600px)" srcset="docs/screenshots/1.7/agent-canvas-mobile-loop.webp">
  <img src="docs/screenshots/1.7/agent-canvas-loop.webp" width="100%" alt="Kit adds a walking time filter to an HTML guide in Agent Canvas. Selecting Under 5 min narrows the list to two cafés.">
</picture>

## Hand off a task

Assign a card to an agent. When it moves to Review, read the result, open the conversation or approve the work right on the board.

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="docs/screenshots/1.7/tasks-mobile.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/1.7/tasks.webp">
  <source media="(max-width: 600px)" srcset="docs/screenshots/1.7/tasks-mobile-loop.webp">
  <img src="docs/screenshots/1.7/tasks-loop.webp" width="100%" alt="Nova finds a direct train to Leeds for £32. The card moves from In progress to Review, then to Done after approval.">
</picture>

## Away from your desk

“Give me a call when Maya replies.” With voice calls set up, an agent watching your inbox can ring you in the browser or on Android.

<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="docs/screenshots/1.7/phone-mobile.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/1.7/phone.webp">
  <source media="(max-width: 600px)" srcset="docs/screenshots/1.7/phone-mobile-loop.webp">
  <img src="docs/screenshots/1.7/phone-loop.webp" width="100%" alt="Jules calls when Maya replies. The phone shows the reason for the call before you answer.">
</picture>

<p align="center">
  <a href="docs/PWA.md">Install the web app</a> ·
  <a href="integrations/openclaw-call-operator/README.md">Set up calls</a> ·
  <a href="docs/ANDROID-APP.md">Build for Android</a>
</p>

---

<p align="center">
  <a href="docs/DEPLOYMENT-A.md">Local setup</a> ·
  <a href="docs/DEPLOYMENT-C.md">Cloud setup</a> ·
  <a href="docs/TAILSCALE.md">Tailscale</a> ·
  <a href="docs/AI_SETUP.md">Install with an agent</a> ·
  <a href="docs/UPDATING.md">Updating</a>
</p>
<p align="center">
  <a href="https://nerve.zone">Website</a> ·
  <a href="docs/CONFIGURATION.md">Configuration</a> ·
  <a href="docs/SECURITY.md">Security</a> ·
  <a href="docs/HERMES.md">Hermes preview</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="CONTRIBUTING.md">Contribute</a> ·
  <a href="LICENSE">MIT</a>
</p>
