# AI agent setup

An AI agent that can read files and run shell commands can install, configure, repair and validate Nerve on macOS or Linux.

The agent follows [`INSTALL.md`](./INSTALL.md), the install contract. This page is for you: the prompt to paste, what the agent does on its own, where it stops to ask, and how you know it worked.

- Contract: [`INSTALL.md`](./INSTALL.md)
- Raw URL: `https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md`

## Copy-paste prompt

```text
Use this guide to install Nerve here. Keep it on localhost.
Verify the OpenClaw connection and give me the local URL.

https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md
```

For a remote gateway, Tailscale or a repair, use one of the [example prompts](#example-prompts) instead. They carry the details the agent would otherwise have to ask for.

## What to expect

Unless you say otherwise, the agent works local-first:

1. Inspects the machine: Node.js, git, build tools, OpenClaw, an existing `~/nerve`, systemd or launchd.
2. Installs missing prerequisites (Node.js, git, build tools).
3. Runs `install.sh --non-interactive --access-mode local`. It clones the latest release into `~/nerve`, builds it (3 to 10 minutes), writes `.env`, pairs Nerve with the local gateway and restarts the gateway.
4. Starts Nerve: as a systemd or launchd service where one runs, otherwise as a background process.
5. Validates: `/health`, `npm run setup -- --check`, a gateway call through Nerve (`/api/crons`), and one message to the gateway's agent.
6. Reports the URL, how Nerve runs, what it changed, and anything left for you.

The agent never starts a step that waits for input, so it does not hang on a prompt. Nerve stays on `http://localhost:3080`.

Nerve is not standalone. It needs an OpenClaw gateway. If there is none, the agent explains this and asks before installing OpenClaw.

## What the agent does without asking

- inspects the machine, an existing `~/nerve`, and the local OpenClaw install
- installs Node.js (24 when OpenClaw runs on the same machine, since OpenClaw needs 24.16 or later), npm, git and build tools
- runs the installer and setup in their non-interactive modes
- lets setup change the local gateway: device pairing and scopes, then a gateway restart
- starts or restarts Nerve and the local gateway
- repairs an existing install in place: a missing `.env`, a changed gateway token, a missing build, a stopped service
- runs the checks

## What needs your approval

The agent stops and asks before anything that changes exposure, trust or ownership:
- installing OpenClaw (it also asks which model provider and API key to use, unless your prompt says)
- exposing Nerve beyond localhost: LAN, Tailscale, a reverse proxy, public DNS or TLS
- any Tailscale change, such as `tailscale up` or `tailscale serve`
- reinstalling, replacing, deleting or resetting an existing install, including re-running the installer over it, or updating it
- changing a gateway on another machine: setup never touches one, so the agent gives you the exact steps to run there

Some steps only you can do: logging in to Tailscale (`tailscale up` prints a URL to open), accepting the Xcode Command Line Tools dialog on a Mac, and entering a sudo password when the agent has no passwordless sudo.

## How you know it worked

The agent reports success only when all of these pass, and its report lists each one. The commands use port 3080; with another port (`PORT` in `.env`), the agent uses that one:
- `curl http://127.0.0.1:3080/health` returns `"status":"ok"` and `"gateway":"ok"`
- `npm run setup -- --check` ends with `Configuration looks good!`
- `curl http://127.0.0.1:3080/api/crons` returns `{"ok":true,...}`, so Nerve's own gateway connection is paired. With authentication on (Tailscale, LAN), the agent logs in from the shell first and sends the session cookie
- the web UI answers on its URL
- the gateway's agent answers one message (`openclaw agent`), on a local gateway with no main chat session yet. When that session exists the agent skips this check, so nothing lands in your chat, and says so

Then check the part the agent cannot see: open the URL, wait for **Connected**, and send a message. If a step fails, the report names it, what the agent checked and changed, and what still needs you.

If Nerve runs as a background process (a container or a host without systemd), it stops at reboot. The report says so and gives the start command.

## Choose your setup

Local is the recommended default.

- **Local, same machine:** [DEPLOYMENT-A.md](./DEPLOYMENT-A.md)
- **Hybrid, local Nerve with a remote gateway:** [DEPLOYMENT-B.md](./DEPLOYMENT-B.md)
- **Cloud, remote Nerve:** [DEPLOYMENT-C.md](./DEPLOYMENT-C.md)
- **Add Tailscale to an existing install:** [TAILSCALE.md](./TAILSCALE.md)

To see exactly what the installer does, read [INSTALLER-STEPS.md](./INSTALLER-STEPS.md). To update a running install, see [UPDATING.md](./UPDATING.md).

## Example prompts

Replace the parts in angle brackets.

### Default local install

```text
Install, configure, and validate Nerve on this machine.
Use the safest local-first path and keep it localhost-only unless you need my approval.

Fetch and follow instructions from:
https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md
```

### Fresh machine without OpenClaw

```text
Install, configure, and validate Nerve on this machine.
Keep it localhost-only. You may install OpenClaw if it is missing.
For its model, use <provider and model, e.g. opencode-go/glm-5.3>; the API key is in <file path or environment variable>.

Fetch and follow instructions from:
https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md
```

### Local Nerve with an existing remote gateway

```text
Install Nerve on this machine and connect it to my existing remote OpenClaw gateway.
Gateway URL: <http://gateway-host:18789>
Gateway token: in <file path or environment variable>
Do not expose Nerve beyond localhost unless I approve it.
If remote gateway config needs changing, tell me the exact steps instead of doing it.

Fetch and follow instructions from:
https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md
```

The agent stops once Nerve is installed and gives you three steps to run on the gateway host: allow Nerve's origins, restart the gateway, and approve Nerve's device. Tell it when they are done and it finishes the checks.

### Tailscale setup

```text
Install Nerve and make it reachable over Tailscale.
Install it localhost-only first. Ask before exposing it or adding its Tailscale origin to the gateway allowlist.
Use the repo's Tailscale guidance instead of inventing a new flow.

Fetch and follow instructions from:
https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md
```

The agent installs Nerve localhost-only first, checks Tailscale, then asks you once with the exact plan (Tailscale Serve is the recommended choice). Add `I approve Tailscale Serve.` to the prompt to skip that question.

### Existing install repair

```text
Inspect my existing Nerve install, repair it if needed, and validate it.
Do not reinstall or delete anything unless you ask first.

Fetch and follow instructions from:
https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALL.md
```
