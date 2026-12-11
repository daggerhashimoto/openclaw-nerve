# Skills

`skills.status` reports Hermes' skills in the shape of OpenClaw's skill status, for Nerve's Skills tab (the workspace config panel). It is read-only.

## Two modes

Hermes' API lists the skills it offers (`GET /v1/skills`, `gateway/platforms/api_server.py:2383-2392`), with a name, a description and a category, and nothing else: not the skills it leaves out, not whether one is turned off, not where one came from. The rest is in Hermes' home directory. So `skills.status` works in one of two modes, chosen once at startup:

- **From Hermes' listing alone** (`HERMES_SIDECAR_HERMES_HOME` unset). Works wherever the sidecar runs. Every skill Hermes offers, each eligible and on, with `source: "hermes"` (where it came from is not known) and `bundled: false`. Nothing about the skills Hermes does not offer: the Skills tab has no "Unavailable" section. A skill turned off only for the API server (`skills.platform_disabled.api_server`) shows as on, since Hermes' listing leaves that list out.
- **The full picture** (`HERMES_SIDECAR_HERMES_HOME` set to a usable Hermes home). Needs the sidecar on the same machine as Hermes, as the same user or one that can read Hermes' home. Adds the skills Hermes does not offer and why, where each came from, and what the config turns off (below).

| Setting | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_HERMES_HOME` | unset | Hermes' home directory (declared once, in `src/hermes/home.ts`), as an absolute path: `~/.hermes` written out by default, or the profile's own directory when you use Hermes profiles (one sidecar fronts one profile). Set, `skills.status` gives the full picture; unset, Hermes' listing alone. The [workspace files](workspace.md) use the same setting. |
| `HERMES_SIDECAR_SKILLS_STATUS` | `true` | Set to `false` to leave `skills.status` out altogether. See [Nerve and `skills.status`](#nerve-and-skillsstatus). |

When the home is set, the sidecar checks it at startup: it must exist, be readable, and hold `config.yaml` or `skills/`. Otherwise `skills.status` falls back to Hermes' listing alone, and the log says why, without the path. Nothing needs changing in Hermes' own config for either mode.

## Nerve and `skills.status`

Nerve's Skills tab reads `GET /api/skills` (`server/routes/skills.ts`). At the foundation's base that route runs the OpenClaw CLI on Nerve's own host (`openclaw skills list --json --agent <id>`) and does not call `skills.status`; Nerve's partial-gateway support (#584) makes it ask the gateway for `skills.status` when the gateway lists it and either the host has no OpenClaw CLI of its own or the gateway is a loopback one on another port than the host's OpenClaw. The answer is in the form the route reads, since the CLI prints the same report: `test/conformance/skills.conformance.test.ts` runs Nerve's real route with the CLI swapped for a call to `skills.status` through Nerve's own RPC client, in both modes, and checks what the tab would show; it holds for the route before #584 and with it.

A Nerve without that change, with no OpenClaw CLI on its host, shows the CLI's error ("openclaw CLI not found in PATH") once `skills.status` is listed, where it would otherwise say the tab is not available on this gateway. `HERMES_SIDECAR_SKILLS_STATUS=false` is for that case.

## What it reports (the full picture)

`skills.status` takes `agentId`, `sessionKey` and `refresh` (`SkillsStatusParams`). Another agent's id or session key is refused (`unknown agent id "<id>"`), as is any other parameter. `main` is taken as this agent: Nerve sends it when it names no agent (`server/lib/agent-workspace.ts` `normalizeAgentId`). Every request reads afresh (requests that arrive together share one read), so `refresh` asks for nothing more. If Hermes cannot list its skills, the answer is `UNAVAILABLE`. The answer is `{ agentId, skills }`, one entry per skill; from Hermes' listing alone the fields are as described in [Two modes](#two-modes), and with the home:

| Field | From |
|---|---|
| `name`, `skillKey` | For a skill Hermes offers, the name it lists it under: the declared name, or the path under its skills directory when two skills there share a name (`agent/skill_utils.py:473-514`). For another skill, its declared name (else its directory's), or its path when two share a name. |
| `description` | Hermes' own listing for a skill it offers; otherwise the SKILL.md front matter's `description`, else its first body line that is not a heading (`tools/skills_tool.py:352-358`). |
| `source` | `hermes-bundled` when `skills/.bundled_manifest` names it (Hermes' bundled skills are copied there, `tools/skills_sync.py:1-7`); `hermes-hub` when `skills/.hub/lock.json` lists it as installed; `hermes-user` for any other skill in `skills/` (made by you or the agent); `hermes` for a skill Hermes offers from somewhere else (`skills.external_dirs`, a trusted project's skills, or through a link the sidecar does not follow). |
| `bundled` | `source` is `hermes-bundled`. |
| `eligible` | Hermes offers it to runs through its API: it is in Hermes' listing and not turned off for the API server. |
| `disabled` | The config turns it off: `skills.disabled`, or `skills.platform_disabled.api_server` (`agent/skill_utils.py:281-293`). `hermes-agent` is never off. False when the config could not be read: unknown, not claimed. |
| `missing.os` | The skill's `platforms:` when they leave this host out (`agent/skill_utils.py:94-118`). |
| `missing.bins`, `anyBins`, `env`, `config` | Always empty. Hermes checks a skill's required environment variables only when it loads it, against its `.env`, which the sidecar never reads (`tools/skills_tool.py:590-604`, `tools/skills_tool_setup.py:46-128`); it does not check `prerequisites.commands`. An empty list here means "not known", not "nothing missing". |
| `emoji` | Empty: Hermes skills have none. |
| `blockedByAllowlist` | False: Hermes has no allow-list of bundled skills. |

The skills Hermes offers come first, in its order (category, then name); then the ones it does not, by path. A skill Hermes does not offer, without a reason the sidecar can see, shows as not eligible and nothing else: Hermes hides skills whose `environments:` or `requires_apps:` it does not meet, and skills it cannot load. A copy that another skill of the same name shadows is not listed.

Why the API server's own list: Hermes' listing applies `skills.disabled` but not `skills.platform_disabled.api_server` (a listing request carries no platform, `agent/skill_utils.py:288`), while a run through the API server is bound to the `api_server` platform (`gateway/platforms/api_server.py:3506-3520`) and applies both. So a skill turned off for the API server only is shown off here, though Hermes' listing still has it. `hermes skills` cannot set the API server's list (`hermes_cli/skills_config.py:7-9` leaves `api_server` out); it is written by hand.

## What it reads, and what it never does

- From Hermes' API: `GET /v1/skills`, through the client's helpers. That is all in the listing-alone mode.
- From Hermes' home (the full picture only): `skills/**/SKILL.md` (the first 16 KiB of each; Hermes itself reads 4000 characters), `skills/.bundled_manifest`, `skills/.hub/lock.json`, and `config.yaml`, of which only the `skills:` block is parsed. Nothing else of `config.yaml` is kept, logged or sent; only skill names the sidecar found are reported.
- Never `.env`, `auth.json` or anything else in the home. No path from a client reaches the file system: everything read is fixed.
- Every path is resolved to its real path and must stay inside the home (inside `skills/` for skill files). A link that leads out is not followed, though Hermes follows links in its skills directory: such a skill is still listed when Hermes offers it, with source `hermes`. The walk skips the directories Hermes skips (`.git`, `.hub`, `node_modules` and the rest, `agent/skill_utils.py:28-32`) and a skill's own `references`, `templates`, `assets` and `scripts`.
- Caps: 5000 directories, depth 8 and 1000 skills per walk (sorted, so a cut keeps the same skills), 1 MiB for `config.yaml` and each provenance file (a larger file is not read), 2000 rows from Hermes' listing, 1000 skills per answer. A cut, a link not followed, or a config that could not be read is logged once.
- The sidecar has no YAML parser, so it reads the `skills:` block with a narrow reader. It takes the block lists Hermes writes, flow lists, JSON-array strings (`hermes config set` writes those), single names and null. For anything else (anchors, flow mappings, a key twice) it treats the config as unreadable and reports `disabled: false`, never a guess.

## What is not offered, and why

- `skills.update` (enable, disable, API keys) and `skills.install`: Nerve's Skills tab has no such actions (`src/features/workspace/tabs/SkillsTab.tsx` only lists skills). Hermes turns a skill on or off by rewriting `config.yaml` through its config backend (`hermes_cli/skills_config.py:42-53`, `hermes_cli/config_backend.py:1-18`), and a second writer that is not that backend could break the file or lose a concurrent change. Installs run Hermes' hub installer, which the sidecar never runs.
- The rest of OpenClaw's skills API (`skills.search`, `skills.detail`, the library, proposals and so on): Nerve does not call it.

## Known limits

- Hermes can keep its config elsewhere (`HERMES_CONFIG_BACKEND`), and a managed config can be layered over it; the sidecar reads only the file `config.yaml`. Hermes' listing still decides what is eligible, so only the `disabled` mark can be off.
- An offered skill outside `skills/` has no detail but its name and description.
- A skill Hermes offers on one platform setting but not another (`platform_disabled` for a platform other than `api_server`) is shown as Hermes' API runs see it.
