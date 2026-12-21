# Connect Nerve to Hermes Agent (preview)

Instead of an OpenClaw gateway, Nerve can talk to a local `nerve-hermes-sidecar`. The sidecar speaks gateway protocol v4 to Nerve and HTTP to one [Hermes Agent](https://github.com/NousResearch/hermes-agent) profile. Neither Nerve nor its installer starts it. Use a separate Nerve checkout and data directory if you want to keep using OpenClaw at the same time.

> **Treat access to Nerve as access to the Hermes account.** The Hermes API key can run shell commands as the Hermes user and change sessions and cron jobs. Hermes has no per-client scopes or device pairing. Keep the key out of Nerve, browsers, command lines and logs. Protect the separate sidecar token too: it lets Nerve drive the agent. Keep both services on loopback. If anyone else can reach Nerve, require authentication and use a private, encrypted connection. See the [threat model](../integrations/hermes-sidecar/docs/security.md).

## Keep existing state when upgrading

The default `~/.nerve/hermes-sidecar` is unchanged. If you set `HERMES_SIDECAR_STATE_DIR`, use an absolute directory or a path starting with `~/` (the sidecar user's home). The bin, npm command and service reject relative paths before opening a store.

If you used a relative path, stop the old sidecar and locate its `state.json` **relative to the old process's working directory**. For example, if you started it in `/srv/nerve` with `./data/hermes`, verify that `/srv/nerve/data/hermes/state.json` exists. Set `HERMES_SIDECAR_STATE_DIR=/srv/nerve/data/hermes` in the sidecar's environment, including the service environment file if switching to systemd. Use the same account and directory for every launch. Do not unset the variable or point it at an empty directory: that would start a new store instead of resuming sessions and queued sends. No files are moved automatically.

## Install from a checkout

1. Use Node.js 22 or later. From the Nerve repository root, run `npm ci --include=dev`. Keep the dev dependencies: `npm run build` needs them, and so does a checkout that has not been built, where the bin loads the TypeScript source with `tsx`. Once the checkout is built, the bin runs the compiled sidecar.
2. [Enable the Hermes API server](../integrations/hermes-sidecar/README.md#1-turn-on-hermes-api-server-with-manual-approvals) on loopback with a random `API_SERVER_KEY`. Start Hermes and check `curl -fsS http://127.0.0.1:8642/health`. This public check does **not** verify a key.
3. Generate a **different** token with `openssl rand -hex 32` and save it in a password manager. In a dedicated Bash terminal, enter the two secrets at the prompts. Keep this process running, or use the [user service](#systemd-user-service) instead.

   ```bash
   read -rsp 'Hermes API_SERVER_KEY: ' HERMES_API_KEY; echo
   read -rsp 'Separate sidecar token: ' HERMES_SIDECAR_TOKEN; echo
   export HERMES_API_KEY HERMES_SIDECAR_TOKEN
   exec ./bin/nerve-hermes-sidecar
   ```

   The bin is also available as `npm run hermes-sidecar`. If Hermes is not at its default address, set `HERMES_URL` in the sidecar environment. Check `curl -fsS http://127.0.0.1:18791/health` and the startup log for version and feature warnings.

4. In **another** terminal without the Hermes key, run `npm run setup` from the checkout. Select **Hermes Agent via the sidecar (preview)**. Accept `http://127.0.0.1:18791` and enter only the sidecar token. The wizard checks `/health` and an authenticated `sessions_list` before writing anything to `.env`. It skips OpenClaw discovery, gateway configuration, pairing and skills installation. Choose **This machine only** unless you have secured network access. The installer and `--defaults` are for OpenClaw.
5. Set `NERVE_WORKSPACE_REMOTE=true` in Nerve's `.env` to avoid using a local OpenClaw workspace, especially if OpenClaw is also installed. For Hermes memory and persona files, follow the [co-hosted workspace steps](../integrations/hermes-sidecar/README.md#soulmd-and-memory-in-nerve-sidecar-on-hermes-machine). Run `npm run prod` for a new checkout or restart your existing Nerve service. Open Nerve and check the session list.

For a manual connection, set `GATEWAY_URL=http://127.0.0.1:18791` and `GATEWAY_TOKEN` to the sidecar token in Nerve's `.env`. Keep this file and backups private. Check with `npm run setup -- --check`. If the check fails, confirm that you used the **sidecar** port, not Hermes' API port, and that the two credentials are distinct. For a remote sidecar, use a [trusted proxy and peer allow-list](../integrations/hermes-sidecar/README.md#nerve-on-another-host); the wizard requires HTTPS off loopback.

## systemd user service

The [example user unit](../integrations/hermes-sidecar/nerve-hermes-sidecar.service) assumes `~/openclaw-nerve` and `/usr/bin/node`. Edit the installed copy before starting it if your checkout or Node location differs (`command -v node`). Stop any foreground sidecar first: use only one process per state directory.

```bash
mkdir -p ~/.config/nerve ~/.config/systemd/user
(umask 077; touch ~/.config/nerve/hermes-sidecar.env)
chmod 600 ~/.config/nerve/hermes-sidecar.env
cp integrations/hermes-sidecar/nerve-hermes-sidecar.service ~/.config/systemd/user/
```

Use a text editor to put these assignments in `~/.config/nerve/hermes-sidecar.env`, replacing the placeholders. Do not use `export`, shell expansion or Nerve's own `.env`.

```dotenv
HERMES_API_KEY=<Hermes API_SERVER_KEY>
HERMES_SIDECAR_TOKEN=<separate random token>
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now nerve-hermes-sidecar.service
systemctl --user status nerve-hermes-sidecar.service
```

This starts the sidecar at user login; run Hermes separately. After editing its environment, restart with `systemctl --user restart nerve-hermes-sidecar.service`. After updating the checkout, run `npm ci --include=dev && npm run build` first: a built checkout keeps running the compiled sidecar until it is built again. To stop and disable it, use `systemctl --user disable --now nerve-hermes-sidecar.service`. To return to OpenClaw, restore your previous Nerve settings and restart Nerve.

## Compatibility

Tested against Hermes Agent **v1.0.0**. Other versions may differ; see [route probes](../integrations/hermes-sidecar/docs/conformance.md). The [operator guide](../integrations/hermes-sidecar/README.md#what-it-does) lists the exact gateway calls, settings and limits.

| Feature | Support | What to expect |
|---|---|---|
| Text chat, streamed replies, stop, history | Supported | Runs started through Nerve stream over the sidecar. Hermes compaction can replace older history. |
| Sessions, model and effort, Nerve subagents and Kanban runs | Supported | Nerve uses Hermes sessions. Its board stays in Nerve; it does not sync Hermes' Kanban database. |
| Cron jobs | Supported | Hermes schedules and stores them. Run now queues work for its scheduler. |
| CLI, app and cron turns | Partial | Polling shows stored rows, not live deltas or pending prompts. |
| Approvals and questions | Partial | Only sidecar runs. Enable `clarify` in Hermes for questions. See the warning below. |
| Usage and context | Partial | Hermes reports session totals, not per-call models or reliable prices for every provider. The context meter reads zero. |
| Skills and workspace | Partial | Skills are read-only. Full skill details and editing `SOUL.md`, `MEMORY.md` and `USER.md` need local access to Hermes' home. No arbitrary remote files. |
| Desk summaries and day brief | Partial | Off by default: Hermes has no bare model call. Opting in allows a full turn that can use tools. |
| Voice calls, chat attachments and artifact downloads | Not supported | Hermes reports no realtime voice; the sidecar maps text input only and has no artifact store. |
| Better, agent creation/deletion and gateway restart | Not supported | Better is an OpenClaw plugin. Manage profiles with Hermes' CLI and services with the host service manager. |

**Approvals are not a sandbox.** Hermes' default `smart` mode can auto-approve flagged commands. Use `approvals.mode: manual` for prompts on flagged commands; ordinary commands and many other tools still run without asking. Nerve's **Allow always** defaults to Hermes' session choice, not a permanent rule. Read [approval behavior](../integrations/hermes-sidecar/docs/approvals.md) before changing it.
