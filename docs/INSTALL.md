# Nerve agent install contract

You are an AI agent installing, configuring, repairing or validating Nerve. Follow this file in order. It is meant to be fetched on its own, so every link is an absolute URL. Every command here runs without a terminal and never waits for input.

## Hard gate

Stop and say so if any of these is true:
- you cannot read files or run shell commands
- the machine is not macOS or Linux (Windows: only inside WSL2, which counts as Linux)

Do not claim success without the checks in [step 8](#8-validate).

## Rules for agents

- **Never start a command that asks questions.** Run the installer with `--non-interactive`. Run setup only as `npm run setup -- --defaults ...` or `npm run setup -- --check`. Plain `npm run setup` is the interactive wizard: it is for people at a terminal, and without one it stops with `The setup wizard needs an interactive terminal`.
- **Never run a server in the foreground.** `npm start`, `npm run prod` and `openclaw gateway run` never return. Start them fully detached with `setsid -f`, as shown in steps 4 and 5. A plain `nohup ... &` or `( ... &)` keeps your shell call open until your tool's timeout, and some tools kill the process then.
- **Never `pkill -f` a pattern that appears in your own command line**, such as `pkill -f 'node server-dist/index.js'` in a one-line command: it matches the shell running that command and kills it. Stop processes by the PID files written below.
- **Give long steps time.** The installer takes 3 to 10 minutes (`npm ci` and the build print a dot per second). Allow it at least 20 minutes before you treat it as stuck.
- **Never print secrets.** The gateway token is in `~/.openclaw/openclaw.json` and in Nerve's `.env`. Read it into a variable when you need it; do not echo it or paste it into your report.
- **Ask only at the approval points below.** Do everything else without asking.
- Commands use `sudo -n`, which fails instead of prompting. If it fails, you have no root: give the printed command to the user.

## Defaults

Unless the user asks for something else:
- install path: `~/nerve`
- topology: Nerve and the OpenClaw gateway on this machine
- access: localhost only (`http://127.0.0.1:3080`)
- gateway: `http://127.0.0.1:18789` (or the `gateway.port` in `~/.openclaw/openclaw.json`)

## Approval points

Ask the user before any of these, and only these:
- installing OpenClaw (the gateway), or installing only its CLI
- exposing Nerve beyond localhost: LAN, Tailscale, a reverse proxy, public DNS or TLS
- any Tailscale change (`tailscale up`, `tailscale serve`)
- reinstalling, replacing, deleting or resetting an existing install, including re-running the installer over it
- changing a gateway on another machine (setup never does it; it prints the steps)

What you may need from the user, and only when the request does not already say it:
- remote gateway: its URL and token
- installing OpenClaw: their approval, and which model provider and API key OpenClaw should use

You may do these without asking: inspect the machine, install Node.js, npm, git and build tools, run the installer and setup as shown here, let setup change the **local** gateway (device pairing and scopes, then a gateway restart), start and restart Nerve and the local gateway, and run the checks.

The localhost-only install is never an approval point, even when the user asked you to ask before exposure or allowlist changes. Setup adding `http://localhost:3080` and `http://127.0.0.1:3080` to the local gateway's allowed origins exposes nothing. Such a request covers the steps that reach beyond this machine: the Tailscale, LAN or proxy origin, and the exposure itself.

## 1. Inspect

Run this and keep the output:

```bash
uname -s; id -un
command -v node && node -v; command -v npm && npm -v; command -v git
command -v make && command -v g++ || command -v cc
command -v openclaw && openclaw --version
ls -la ~/nerve/.env ~/nerve/server-dist/index.js 2>&1
curl -fsS --max-time 5 http://127.0.0.1:18789/health; echo " gateway-exit=$?"
curl -fsS --max-time 5 http://127.0.0.1:3080/health; echo " nerve-exit=$?"
[ -d /run/systemd/system ] && echo systemd-running || echo no-systemd
sudo -n true 2>/dev/null && echo root-ok || echo no-root
```

Then pick the path:

| You found | Go to |
|---|---|
| `~/nerve` exists | [Existing install](#existing-install-repair-or-re-run) |
| The user named a gateway on another machine | [Remote gateway](#remote-gateway) |
| No `openclaw` command | [No OpenClaw yet](#no-openclaw-yet) |
| `openclaw` installed, but no gateway answering | Start it as in [step 4](#4-check-the-gateway-after-setup) (no approval needed), then [2. Prerequisites](#2-prerequisites) |
| Otherwise | [2. Prerequisites](#2-prerequisites) |

A gateway that answers `/health` (`{"ok":true,"status":"live"}`) is usable. If `openclaw.json` sets `gateway.port`, use that port instead of 18789 everywhere below.

## 2. Prerequisites

Nerve needs Node.js 22 or later, npm, git, and `make` with `g++` (or Xcode Command Line Tools on macOS). OpenClaw itself needs Node.js 24.16 or later, so on a machine that runs both, use Node.js 24. Install what is missing:

```bash
# Debian, Ubuntu
sudo -n apt-get update && sudo -n apt-get install -y curl ca-certificates git build-essential
curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource_setup.sh && sudo -n bash /tmp/nodesource_setup.sh && sudo -n apt-get install -y nodejs

# Fedora, RHEL
sudo -n dnf install -y git make gcc-c++ nodejs npm

# macOS (Homebrew). node@24 is keg-only: link it, or node and npm stay off the PATH
brew install node@24 git && brew link --overwrite --force node@24
```

Without root, install Node.js in your home directory with nvm (git and build tools still need root, so ask the user to install them):

```bash
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
. ~/.nvm/nvm.sh && nvm install 24
```

On macOS without Xcode Command Line Tools, the install is a dialog only someone at the Mac can confirm. Ask the user to run `xcode-select --install` and accept it. The installer stops with `Xcode Command Line Tools are missing` in that case.

Check: `node -v` prints v22 or later (v24 or later if OpenClaw runs here).

## 3. Install Nerve

```bash
curl -fsSL https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/install.sh \
  | bash -s -- --non-interactive --access-mode local; echo "installer-exit=$?"
```

The installer checks prerequisites, clones the latest release into `~/nerve`, runs `npm ci` and the build, writes `.env` with setup (`npm run setup -- --defaults --access-mode local`), lets setup pair Nerve with the local gateway and restart it, then installs and starts a service where it can. Read the last 30 lines of its output, then act on the exit code:

| Exit | Output to look for | Do this |
|---|---|---|
| 0 | `✅ Nerve installed!` | Nerve is running as a service. Go to [4](#4-check-the-gateway-after-setup). |
| 0 | `systemd is not running on this host` and `Nerve is installed but not running yet.` | No service manager (a container, WSL, some VPS images). Go to [4](#4-check-the-gateway-after-setup), then [5](#5-start-nerve-without-a-service-manager). |
| 2 | `Start it with:` and a list of commands | Nerve is built and configured but not running. With `root-ok`, run the listed commands. Without, give them to the user. Then go to [4](#4-check-the-gateway-after-setup). |
| 1 | a line starting with `✗` | Find it in [Installer failures](#installer-failures). |

Useful flags: `--dir <path>` (default `~/nerve`), `--version vX.Y.Z`, `--dry-run`, `--skip-setup`, `--gateway-url <url>`, `--gateway-token <token>`. The full list and every branch are in [INSTALLER-STEPS.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALLER-STEPS.md).

### Installer failures

| Output | Cause | Fix |
|---|---|---|
| `Node.js not found` or `Node.js vX — version 22+ is required` | Node.js missing or too old | [Step 2](#2-prerequisites), then rerun step 3. |
| `npm not found`, `git not found` | Missing tool | [Step 2](#2-prerequisites), then rerun step 3. |
| `Build tools can be auto-installed only when running as root` | No `make`/`g++` | `sudo -n apt-get install -y build-essential`, then rerun step 3. |
| `Xcode Command Line Tools are missing` | macOS without CLT | Ask the user to accept the `xcode-select --install` dialog, then rerun step 3. |
| `OpenClaw not found` | No `openclaw` CLI | [No OpenClaw yet](#no-openclaw-yet), or for a remote gateway the [manual install](#manual-install). |
| `Setup failed for --access-mode local` | Setup could not verify the gateway token, so it wrote no `.env`. The lines above it say why (`Refusing to write .env because gateway auth could not be verified`) | Make sure the gateway answers `/health` ([step 4](#4-check-the-gateway-after-setup)), then run `cd ~/nerve && npm run setup -- --defaults --access-mode local`. The installer stopped before its service stage, so nothing runs Nerve yet. Once setup passes, rerun step 3 with `--skip-setup` in place of `--access-mode local`: it keeps the new `.env`, rebuilds (about 2 minutes) and sets up the service, then act on its exit code as in step 3. With `Cannot reach gateway: fetch failed` on a machine with 2 GB or less, the kernel may have killed the gateway during the build: see the out-of-memory row below. |
| `Port 3080 is already in use` | Another program listens on 3080 | See which (`ss -ltnp 'sport = :3080'` or `lsof -iTCP:3080 -sTCP:LISTEN`). If it is an old Nerve, stop it. Otherwise ask the user which port to use, then rerun with that port (see [Change the port](#change-the-port)). |
| `Refusing to overwrite a dirty install in non-interactive mode` | `~/nerve` has local changes | This is an existing install: go to [Existing install](#existing-install-repair-or-re-run). |
| `npm ci failed` or `Build failed` with `Killed` (exit 137) in the log, or a gateway that stopped answering during the install | Out of memory. A running gateway takes about 1 GB, and `npm ci` needs about 1 GB more. On a machine with about 2.5 GB or less and no swap, the kernel kills `npm ci` or the gateway (`Killed process` in `sudo -n dmesg` or `journalctl -k`) | Add swap or free memory. Or stop a hand-started gateway for the build and start it again before setup. Then rerun step 3 if the build failed, or start the gateway ([step 4](#4-check-the-gateway-after-setup)) and rerun setup if only the gateway died. |
| `npm ci failed` or `Build failed`, other causes | Shown in the last 10 log lines | Fix what the log names (usually build tools or disk space), then rerun step 3. |

## 4. Check the gateway after setup

Setup may restart the local gateway so it loads Nerve's pairing. A gateway that runs as a service comes back by itself. One started by hand (`openclaw gateway run`) is only stopped: setup prints `Gateway configuration updated` (Nerve 1.6.0) or `Stopped the gateway process because openclaw gateway restart failed` (later releases), and nothing starts it again. Check:

```bash
for i in $(seq 1 15); do curl -fsS --max-time 3 http://127.0.0.1:18789/health && break; sleep 2; done   # up to 30 s
```

If it never answers:

```bash
openclaw gateway status            # "No supported service manager detected" means it is not a service
openclaw gateway start             # a service: start it and wait for it
```

Not a service: start it detached, in your home directory, with a log and a PID file:

```bash
mkdir -p ~/.openclaw/logs && cd ~ && setsid -f sh -c 'echo $$ > ~/.openclaw/logs/gateway-run.pid; exec openclaw gateway run' >> ~/.openclaw/logs/gateway-run.log 2>&1 < /dev/null
```

On macOS, which has no `setsid`, the gateway normally runs as a LaunchAgent: use `openclaw gateway start`.

Then rerun the loop above. If it still does not answer, read the last 40 lines of the log and report them.

Nerve 1.6.0 exits when its gateway goes away while it is running (its log ends with `Gateway connection closed before connect completed`). systemd and launchd restart it. A background Nerve stays down: after any gateway restart, check `curl -fsS http://127.0.0.1:3080/health` and start Nerve again ([step 5](#5-start-nerve-without-a-service-manager)) if it does not answer.

## 5. Start Nerve without a service manager

Only when the installer said `systemd is not running on this host`, or after a manual install:

```bash
cd ~/nerve
NODE_ENV=production setsid -f sh -c 'echo $$ > nerve.pid; exec node server-dist/index.js' >> nerve.log 2>&1 < /dev/null
for i in $(seq 1 30); do curl -fsS --max-time 5 http://127.0.0.1:3080/health && break; sleep 1; done
```

macOS has no `setsid`. There, or anywhere `setsid` is missing, let Node detach the server (the same effect: a new session, no terminal, output to `nerve.log`):

```bash
cd ~/nerve
NODE_ENV=production node -e 'const fs=require("fs"),out=fs.openSync("nerve.log","a");const c=require("child_process").spawn(process.execPath,["server-dist/index.js"],{detached:true,stdio:["ignore",out,out]});fs.writeFileSync("nerve.pid",String(c.pid));c.unref()'
for i in $(seq 1 30); do curl -fsS --max-time 5 http://127.0.0.1:3080/health && break; sleep 1; done
```

Either command returns at once. Stop Nerve with `kill "$(cat ~/nerve/nerve.pid)"`. This process does not survive a reboot. Tell the user so, and that the installer sets up a service on a host where systemd or launchd runs. (On macOS the installer always sets up the launchd agent, so there this step is only for a [manual install](#manual-install).)

Restart Nerve after any change to `.env`:

| How Nerve runs | Restart |
|---|---|
| systemd | `sudo -n systemctl restart nerve.service` |
| launchd (macOS) | `launchctl kickstart -k gui/$(id -u)/com.nerve.server` |
| background process | `kill "$(cat ~/nerve/nerve.pid)"`, then the start commands above |

## 6. Pair Nerve with the gateway

Nerve's server connects to the gateway with its own device identity. A local gateway pairs it without help: current OpenClaw approves a local Nerve by itself, and for older OpenClaw setup pre-pairs it. Check:

```bash
curl -sS http://127.0.0.1:3080/api/crons | head -c 300; echo
```

- `{"ok":true,...}`: paired. Go on.
- `{"ok":false,"error":"pairing required: ..."}` (HTTP 502): the device waits for approval. Nerve's device id is on the Nerve host:

```bash
node -p 'require(require("os").homedir() + "/.nerve/device-identity.json").deviceId'
```

On the gateway host, find the pending request with that `deviceId` (Nerve shows up as platform `web`, mode `webchat`) and approve it by its `requestId`:

```bash
openclaw devices list --json
openclaw devices approve <requestId>
```

- `{"ok":false,"error":"origin not allowed ..."}`: the gateway does not allow Nerve's origin yet. It sends no pairing request until it does. On a local gateway, rerun `npm run setup -- --defaults`; for a remote one, see [Remote gateway](#remote-gateway).

Approve without asking on this machine's own gateway. For a gateway on another machine, give the user the device id and these commands. Then call `/api/crons` again.

With authentication on (`NERVE_AUTH=true` in `.env`), `/api/*` answers 401 until you log in. See [Log in from the shell](#log-in-from-the-shell).

## 7. Other topologies

Install locally first (steps 1 to 6). Then:
- **Tailscale:** [Tailscale](#tailscale)
- **LAN or a reverse proxy:** approval point. Then follow [DEPLOYMENT-C.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/DEPLOYMENT-C.md) and run `npm run setup -- --defaults --access-mode network` (all interfaces, with authentication on).
- **Nerve on another machine than the gateway:** [Remote gateway](#remote-gateway)

## 8. Validate

Run all of these. Every one must pass before you report success. They use port 3080; with another `PORT` in `.env`, use that. With `NERVE_AUTH=true`, log in first ([Log in from the shell](#log-in-from-the-shell)) and add `-b ~/.nerve-cookie` to the `/api/crons` call, which otherwise answers 401.

```bash
cd ~/nerve
curl -fsS http://127.0.0.1:3080/health; echo           # "status":"ok" and "gateway":"ok"
npm run setup -- --check; echo "check-exit=$?"         # ends with "Configuration looks good!", exit 0
curl -sS http://127.0.0.1:3080/api/crons | head -c 120; echo   # starts with {"ok":true
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/   # 200: the web UI is served
```

`"gateway":"unreachable"` in `/health` means Nerve cannot reach `GATEWAY_URL`: go back to [step 4](#4-check-the-gateway-after-setup). A `--check` failure names the bad setting. `/health` and `--check` pass even while the device waits for approval, which is why `/api/crons` is on the list.

Then check that the gateway's agent answers. On a local gateway, run this once; it creates the main chat session if the gateway has none yet:

```bash
# timeout bounds the wait; macOS has it only as gtimeout (Homebrew coreutils), if at all
bounded() { if command -v timeout >/dev/null; then timeout 210 "$@"; elif command -v gtimeout >/dev/null; then gtimeout 210 "$@"; else "$@"; fi; }
openclaw sessions --json --limit all | grep -q '"key": *"agent:main:main"' \
  || bounded openclaw agent --agent main --timeout 180 --message "Nerve setup check. Reply with OK."
```

`--timeout 180` is the gateway's budget for the turn; `timeout 210` also bounds your wait for it. Ending the wait does not stop a run the gateway accepted.

When the main session already exists, the command sends nothing: that session shows the agent has worked before, and a test message would land in the user's own chat. Say in your report that the model check was skipped for that reason.

A reply (usually `OK`) means the gateway's model works. An error names what is missing, usually the model provider or its key: report it, since Nerve can chat only through a working agent. The session matters for Nerve 1.6.0, the latest release when this was written: on a gateway with no session yet, its first message fails with `Send error: session mutation target is unavailable`. For a remote gateway, give the user the same command to run on the gateway host.

You cannot open a browser, so the last check is the user's: open the URL, see **Connected**, and send one message. Say so in your report.

## 9. Report

Report in this shape:
- **Result:** installed and validated, or which step failed.
- **Open:** the URL (`http://localhost:3080` unless another mode was set up).
- **Log in:** none for localhost. With authentication on, the password the user set, or the gateway token when setup turned authentication on without a password.
- **Runs as:** `nerve.service` (systemd), `com.nerve.server` (launchd), or a background process that stops at reboot. Include the restart command and the log location (`sudo journalctl -u nerve.service -n 50`, `~/nerve/nerve.log`).
- **Checks:** each check from step 8 and its result.
- **Changed:** what you installed or changed, including the gateway restart.
- **Needs you:** every approval or action still open, with the exact commands.

## Existing install: repair or re-run

Do not rerun the installer over an existing install without approval: it force-checks out the latest release and discards edits to tracked files. To update to a newer release, ask, then follow [UPDATING.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/UPDATING.md) (`npm run update -- --yes`, with rollback).

Inspect:

```bash
cd ~/nerve
git describe --tags --always; git status --porcelain | head
ls -la .env server-dist/index.js node_modules/.package-lock.json 2>&1
npm run setup -- --check; echo "check-exit=$?"
curl -fsS --max-time 5 http://127.0.0.1:3080/health; echo " nerve-exit=$?"
systemctl is-active nerve.service 2>/dev/null; launchctl print gui/$(id -u)/com.nerve.server 2>/dev/null | head -3
pgrep -af '[s]erver-dist/index.js'    # the [s] keeps pgrep from matching this command itself
```

Fix what you find, then run [step 8](#8-validate):

| Symptom | Fix |
|---|---|
| Everything passes, and so does [step 8](#8-validate) | Nothing to repair. Report it as healthy, with the checks. Do not reinstall or update. |
| Nerve not running (its log may end with `Gateway connection closed before connect completed` or `gateway token mismatch`: Nerve 1.6.0 exits on those) | Fix the gateway or token first (rows below), then start it: `sudo -n systemctl restart nerve.service`, the launchd command, or [step 5](#5-start-nerve-without-a-service-manager) when there is no service. If it exits at once, read the log (`sudo -n journalctl -u nerve.service -n 50 --no-pager` or `tail -50 ~/nerve/nerve.log`). |
| `.env` missing | `npm run setup -- --defaults --access-mode local`, then restart Nerve. |
| `--check`: the gateway rejects the token | The gateway token changed. `cp .env .env.before-token-fix && sed -i.bak '/^GATEWAY_TOKEN=/d' .env`, then `npm run setup -- --defaults` reads the local gateway's token again, tests it and rewrites `.env`. Restart Nerve. For a remote gateway, ask the user for the new token instead. |
| `--check`: gateway unreachable | [Step 4](#4-check-the-gateway-after-setup). |
| `server-dist/index.js` or `node_modules` missing, or Nerve crashes with `Cannot find module` | `npm ci && npm run build`, then restart Nerve. |
| `EADDRINUSE` in the log | Something else holds the port. See [Change the port](#change-the-port). |
| `/api/crons` answers 502 | [Step 6](#6-pair-nerve-with-the-gateway). |

`npm run setup -- --defaults` keeps the settings in `.env` that it does not manage, backs the old file up to `.env.backup`, and without `--access-mode` leaves `HOST` and the allowed origins alone.

## No OpenClaw yet

Nerve is a web UI for an OpenClaw gateway and does nothing without one. Tell the user that, and ask before installing OpenClaw (an approval point). You also need a model provider and its API key for OpenClaw; ask for them if the request does not say.

With approval, on Node.js 24.16 or later ([step 2](#2-prerequisites)):

```bash
sudo -n npm install -g openclaw@latest || npm install -g openclaw@latest   # the second form for nvm installs
openclaw onboard --non-interactive --accept-risk --mode local --skip-health \
  --auth-choice <provider-choice> --secret-input-mode plaintext \
  --skip-daemon --skip-channels --skip-search --skip-skills --skip-ui --skip-hooks
```

npm 11.21 and later may print `install scripts not yet covered by allowScripts` with a list of packages. That is a notice, not a failure: the scripts ran. Check `openclaw --version` and go on.

`<provider-choice>` and the key flag depend on the provider. Find them with `openclaw onboard --help | grep -i <provider>`, and see OpenClaw's [non-interactive onboarding](https://docs.openclaw.ai/cli/onboard). For OpenCode Go with the key in a file, add `--auth-choice opencode-go --opencode-go-api-key "$(cat <key-file>)"`. Never paste a key into your report. Then set the model the user named and check it:

```bash
openclaw models set <provider>/<model>
openclaw models status | head -5     # "Default" shows the model
```

Then start the gateway:
- systemd or launchd present: `openclaw gateway install && openclaw gateway start`
- otherwise: the detached start in [step 4](#4-check-the-gateway-after-setup)

Wait for `curl -fsS http://127.0.0.1:18789/health`, then continue with [step 3](#3-install-nerve).

## Remote gateway

Nerve on this machine, the gateway on another. You need the gateway's URL and token. Check that this machine reaches it:

```bash
curl -fsS --max-time 5 <gateway-url>/health; echo " exit=$?"
```

Install with the URL and token, and let the installer write them to `.env`, then run setup to verify them:

```bash
GW_TOKEN='<gateway-token>'   # or read it from a file the user named
curl -fsSL https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/install.sh \
  | bash -s -- --non-interactive --skip-setup --gateway-url <gateway-url> --gateway-token "$GW_TOKEN"; echo "installer-exit=$?"
cd ~/nerve && NERVE_GATEWAY_LOCATION=remote npm run setup -- --defaults --access-mode local; echo "setup-exit=$?"
echo 'NERVE_WORKSPACE_REMOTE=true' >> ~/nerve/.env
```

- `--skip-setup` matters: it makes the installer write the URL and token into `.env`, and setup then tests them. Setup exits 1 with `Refusing to write .env because gateway auth could not be verified` when the gateway is unreachable or rejects the token: ask the user to check the token.
- The installer needs the `openclaw` CLI even here. Without it, use the [manual install](#manual-install) instead of asking to install OpenClaw.
- `NERVE_WORKSPACE_REMOTE=true` keeps Nerve's file browser on the gateway's workspace.

Start or restart Nerve ([step 5](#5-start-nerve-without-a-service-manager)), check `curl -fsS http://127.0.0.1:3080/health` shows `"gateway":"ok"`, and read Nerve's device id ([step 6](#6-pair-nerve-with-the-gateway)). `/api/crons` answers 502 until the gateway side is done.

Setup printed the gateway-side steps after the line `Make these changes on <host>:` (or `... where the gateway runs:`). They are an approval point: give them to the user exactly as printed, and do not try to apply them yourself. They are:
1. add `http://localhost:3080` and `http://127.0.0.1:3080` to `gateway.controlUi.allowedOrigins` in the gateway's `~/.openclaw/openclaw.json` (some releases also list a `gateway.tools.allow` entry). `openclaw config set gateway.controlUi.allowedOrigins '["http://localhost:3080","http://127.0.0.1:3080"]' --strict-json` does it, but it replaces the list, so merge in any origins already there.
2. run `openclaw gateway restart` there (current OpenClaw applies the origin change without one, and says so)
3. after that, run `curl -sS http://127.0.0.1:3080/api/crons` here once more so Nerve asks for pairing, then on the gateway host `openclaw devices list --json` and `openclaw devices approve <requestId>` for the request whose `deviceId` is Nerve's (step 6 shows how to read it). Give the user that device id.
4. on the gateway host, the agent check from [step 8](#8-validate) (`openclaw sessions --json --limit all ...`, then `openclaw agent ...`). It is required, not optional: Nerve 1.6.0 cannot send its first message to a gateway that has no session yet.

Until step 1 is done, `/api/crons` answers `origin not allowed`, and the gateway shows no pending request.

When the user says it is done, run [step 8](#8-validate). Details and limits of this topology: [DEPLOYMENT-B.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/DEPLOYMENT-B.md).

## Tailscale

Install Nerve localhost-only first (steps 1 to 8), without asking: that part exposes nothing. Then check Tailscale:

```bash
command -v tailscale && tailscale status --json 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const s=JSON.parse(d);console.log(s.BackendState, s.Self && s.Self.DNSName)})'
```

`Running <name>.ts.net.` means the machine is on a tailnet. Anything else (`NeedsLogin`, `Stopped`, no output) means Tailscale has to be installed or logged in first, both approval points:
- install: `curl -fsSL https://tailscale.com/install.sh | sh` on Linux; on macOS the user installs the Tailscale app
- log in: do not run plain `tailscale up` yourself. It waits until someone opens the login URL it prints, so your command hangs. Ask the user to run `sudo tailscale up` in a terminal, or, if they give you an auth key, run `sudo -n tailscale up --auth-key="$(cat <key-file>)"`. Check again with the command above.

Everything from here is an approval point. Ask once, with this plan, and recommend Tailscale Serve:
- **Tailscale Serve** (HTTPS on `https://<name>.ts.net`, Nerve stays on `127.0.0.1`): turn on authentication and restart Nerve first, because Serve publishes Nerve to the whole tailnet as soon as it starts, and Nerve reads `NERVE_AUTH` only at startup. Then start Serve and run setup:

  ```bash
  cd ~/nerve
  grep -q '^NERVE_AUTH=' .env && sed -i.bak 's/^NERVE_AUTH=.*/NERVE_AUTH=true/' .env || echo 'NERVE_AUTH=true' >> .env
  # restart Nerve (step 5 table), then go on only if the API is closed:
  code="$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3080/api/crons)"; echo "api=$code"
  [ "$code" = 401 ] && tailscale serve --bg http://127.0.0.1:3080 && npm run setup -- --defaults --access-mode tailscale-serve
  ```

  Anything but `api=401` means Nerve is not enforcing authentication: the restart failed, or the service sets `NERVE_AUTH=false` in its own environment (for example an `Environment=` line in the systemd unit), which wins over `.env`. Stop, fix that, restart and check again. Do not start Serve before you see `api=401`.

  Then, before you restart Nerve, run `grep '^HOST=' .env`. Serve needs `HOST=127.0.0.1`. When setup cannot confirm Serve but finds a tailnet IP, it falls back to the tailnet IP mode and writes `HOST=0.0.0.0`, which listens on every interface: that was not approved. Set it back (`sed -i.bak 's/^HOST=.*/HOST=127.0.0.1/' .env`), tell the user, and treat Serve as not confirmed (see below).

  If setup fails, turn Serve off again (`tailscale serve --https=443 off`) rather than leave it published.
- **Tailnet IP** (`http://<100.x.y.z>:3080`, Nerve listens on all interfaces): `npm run setup -- --defaults --access-mode tailscale-ip`.
- Both turn on Nerve's authentication. In defaults mode the login password is the gateway token, unless `.env` already has a password hash. The user can set their own password later by running `npm run setup` in a terminal.
- Both add the new origin to the local gateway's `gateway.controlUi.allowedOrigins` and restart the gateway.

After approval, run the commands, restart Nerve ([step 5](#5-start-nerve-without-a-service-manager)) and the [step 4](#4-check-the-gateway-after-setup) check, then validate. Authentication is on now, so the `/api/crons` check in [step 8](#8-validate) needs the cookie from [Log in from the shell](#log-in-from-the-shell):

```bash
grep -E '^(HOST|ALLOWED_ORIGINS|NERVE_AUTH)=' ~/nerve/.env
curl -fsS https://<name>.ts.net/health        # Serve
curl -fsS http://<tailnet-ip>:3080/health     # tailnet IP
```

If setup printed `Additional follow-up is required`, it could not confirm the Serve name or Tailscale was not connected. It kept localhost-only access unless it fell back to the tailnet IP (`HOST=0.0.0.0`, handled above). Do the listed steps (or have the user do them), then run the setup command again. More: [TAILSCALE.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/TAILSCALE.md).

## Manual install

When the installer cannot run (no `openclaw` CLI on a Nerve-only machine):

```bash
git clone https://github.com/daggerhashimoto/openclaw-nerve.git ~/nerve
cd ~/nerve
git checkout "$(git tag --sort=-v:refname | head -1)"   # the latest release
npm ci && npm run build
```

Then write `.env` with setup. For a local gateway: `npm run setup -- --defaults --access-mode local`. For a remote one, first write the URL and token, then let setup test them:

```bash
umask 077; printf 'GATEWAY_URL=%s\nGATEWAY_TOKEN=%s\n' '<gateway-url>' "$GW_TOKEN" > .env
NERVE_GATEWAY_LOCATION=remote npm run setup -- --defaults --access-mode local
grep -q '^NERVE_WORKSPACE_REMOTE=' .env || echo 'NERVE_WORKSPACE_REMOTE=true' >> .env
```

`NERVE_WORKSPACE_REMOTE=true` makes Nerve read and save workspace files on the gateway, as in [Remote gateway](#remote-gateway). `NERVE_GATEWAY_LOCATION=remote` only tells setup where the gateway is.

A manual install sets up no service: start Nerve as in [step 5](#5-start-nerve-without-a-service-manager).

## Change the port

Write the port before setup runs, or change it after:

```bash
cd ~/nerve
grep -q '^PORT=' .env && sed -i.bak 's/^PORT=.*/PORT=3081/' .env || echo 'PORT=3081' >> .env
npm run setup -- --defaults --access-mode local
```

Restart Nerve and use the new port in every URL above.

## Log in from the shell

With `NERVE_AUTH=true`, log in once and reuse the cookie. When `.env` has no `NERVE_PASSWORD_HASH`, the password is the gateway token. When it has one, the password is the one the user chose, and only they know it: ask them to write it to `~/.nerve-pw` themselves, as a new file only they can read: `rm -f ~/.nerve-pw; (umask 077; cat > ~/.nerve-pw)`. It never appears in your output. If they would rather not, skip the authenticated `/api/crons` check and say so in your report.

```bash
cd ~/nerve
rm -f ~/.nerve-cookie   # the cookie is a credential: a new jar, created private below
# reads .env with the server's own parser (dotenv); the password goes through stdin, never onto a command line
node -e 'const fs=require("fs"),env=require("dotenv").parse(fs.readFileSync(".env"));
const pw=env.NERVE_PASSWORD_HASH ? fs.readFileSync(require("os").homedir()+"/.nerve-pw","utf8").replace(/\r?\n$/,"") : (env.GATEWAY_TOKEN||"");
process.stdout.write(JSON.stringify({password:pw}))' \
  | (umask 077; curl -sS -c ~/.nerve-cookie -H 'content-type: application/json' --data-binary @- http://127.0.0.1:3080/api/auth/login); echo
curl -sS -b ~/.nerve-cookie http://127.0.0.1:3080/api/crons | head -c 120; echo
```

`{"ok":true}` from the login means it works. With another `PORT` in `.env`, use it in both URLs. A service can set `NERVE_PASSWORD_HASH` or `GATEWAY_TOKEN` in its own environment (`Environment=` lines in `systemctl cat nerve.service`), and those win over `.env`. If the login answers `Invalid password`, check there and use the password that matches them. Delete `~/.nerve-cookie` (and `~/.nerve-pw`) when you are done.

## Reference

- What the installer does, step by step: [INSTALLER-STEPS.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/INSTALLER-STEPS.md)
- Topologies: [DEPLOYMENT-A.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/DEPLOYMENT-A.md) (local), [DEPLOYMENT-B.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/DEPLOYMENT-B.md) (remote gateway), [DEPLOYMENT-C.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/DEPLOYMENT-C.md) (cloud)
- Settings: [CONFIGURATION.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/CONFIGURATION.md)
- Failures: [TROUBLESHOOTING.md](https://raw.githubusercontent.com/daggerhashimoto/openclaw-nerve/master/docs/TROUBLESHOOTING.md)
