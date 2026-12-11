# Workspace files (SOUL.md and memory)

Written by the workspace files group, which owns this file (see [extending.md](extending.md)).

## What it adds

Nerve's config panel, Memory panel and file browser on Hermes' own files. Three methods, for the one agent the sidecar fronts:

| Method | Scope | What it does |
|---|---|---|
| `agents.files.list` | read | Lists `SOUL.md`, `MEMORY.md` and `USER.md`, each with `missing`, and its size, time and hash when it exists |
| `agents.files.get` | read | One of them with its content, or `missing: true` |
| `agents.files.set` | admin | Replaces one of them; `expectedHash` and `expectedMissing` as on OpenClaw |

The names map to Hermes' files, the ones Hermes reads into its prompt from its home:

| Nerve name | Hermes file | Hermes source |
|---|---|---|
| `SOUL.md` | `<HERMES_HOME>/SOUL.md`, the persona | `agent/prompt_builder.py:1526-1575` |
| `MEMORY.md` | `<HERMES_HOME>/memories/MEMORY.md`, the agent's notes | `tools/memory_tool.py:37-39`, `tools/memory_tool_store.py:305-308` |
| `USER.md` | `<HERMES_HOME>/memories/USER.md`, the user profile | same |

Hermes' API has no route for these files, so the sidecar reads and writes them on disk. **This works only when the sidecar runs on the same machine as Hermes**, as an OS user that can read and write Hermes' home (normally the same user Hermes runs as).

The `memory_store` tool Nerve calls after adding a memory is written (`src/workspace/memoryStoreTool.ts`) but not wired into `POST /tools/invoke` yet: see "Left out".

## Turning it on

1. On the sidecar, set `HERMES_SIDECAR_HERMES_HOME` to Hermes' home: the directory Hermes uses as `HERMES_HOME`, `~/.hermes` by default, or a profile's own directory. An absolute path.
2. Make sure `python3` runs for the sidecar's user (or set `HERMES_SIDECAR_WORKSPACE_PYTHON`). The sidecar takes Hermes' memory lock through it; without it, memory reads and `SOUL.md` work and memory writes are refused.
3. If you changed Hermes' memory limits (`memory.memory_char_limit`, `memory.user_char_limit` in Hermes' `config.yaml`), set the same numbers here.
4. On Nerve, set `NERVE_WORKSPACE_REMOTE=true`. Nerve otherwise uses a local OpenClaw workspace when it finds one, and its file browser writes to the local disk unless this is set.

When the home is unset or cannot be read, the three methods are not advertised (Nerve shows its "not available on this gateway" notices, or its sandboxed-workspace note), and the startup log says why: `workspace files are off`, with the reason. The log never names the path.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `HERMES_SIDECAR_HERMES_HOME` | unset | Hermes' home on this machine. Unset: these methods are off. Shared with the skills group. |
| `HERMES_SIDECAR_WORKSPACE_PYTHON` | `python3` | The Python that holds Hermes' memory lock: a program name on `PATH` or an absolute path. |
| `HERMES_SIDECAR_WORKSPACE_MEMORY_CHAR_LIMIT` | `2200` | Hermes' `memory.memory_char_limit`. |
| `HERMES_SIDECAR_WORKSPACE_USER_CHAR_LIMIT` | `1375` | Hermes' `memory.user_char_limit`. |
| `HERMES_SIDECAR_WORKSPACE_LOCK_TIMEOUT_MS` | `10000` | How long a memory write waits for Hermes' lock before it answers "try again". |

## How memory is shown and written

Hermes keeps each memory file as a list of entries joined by a line holding only `§`, each entry stripped, empty ones and duplicates dropped. Nerve reads `MEMORY.md` as markdown: `## ` lines are sections and `- ` lines are memories, and it changes the file a line at a time. So:

- **Shown:** one `- ` line per entry. `MEMORY.md`'s lines sit under one `## General` section (the section Nerve adds a memory to by default); `USER.md` has no heading. An entry that spans lines is shown on one line, with ` ↵ ` where its line breaks are, so deleting it in Nerve deletes all of it.
- **Written back:** a line that reads exactly as an entry was shown becomes that entry again, character for character, so an entry Nerve did not touch is never changed. A line Nerve added or edited becomes a new entry (` ↵ ` turned back into line breaks; an indented line under it continues it). `#` headings are dropped: Hermes has no sections, so a memory added under another section is stored like any other and shows under `General` on the next read.
- **Merged:** Nerve rewrites the whole file after reading it. The sidecar merges each write against what the same connection last read: an entry Hermes added since then is kept (at the end), an entry Hermes removed since then is not brought back, and the writer's own additions, edits and removals are applied. If Nerve and Hermes changed the same entry, both texts are kept. A write from a connection that read nothing is taken as the whole list. With `expectedHash`, a write is refused instead if the file changed.
- **Locked:** every memory write takes Hermes' own exclusive lock on `MEMORY.md.lock` (or `USER.md.lock`) beside the file, reads the file again under it, and replaces it atomically, as Hermes' memory tool does (`tools/memory_tool_store.py:260-303`, `:355-403`), so neither side loses the other's entries.
- **Checked as Hermes checks:** each new entry goes through Hermes' content scan (ported from `approval/threat_patterns.py`, scope `strict`; the refusal names the pattern as Hermes does) and must fit the char limit on its own; a write that adds or changes entries must keep the file within the limit, while one that only removes entries is always allowed; a file that exists but cannot be read (not UTF-8, say) is never written over; an entry longer than the whole limit (text written into the file without `§` lines) is not removed from here, since Hermes keeps a backup before it drops one.

Hermes' `write_approval` gate applies to writes its agent makes through its memory tool (`approval/write_approval.py`); a write from Nerve is the operator's, like an edit by hand, and is not gated.

`SOUL.md` is a plain file: shown and written as it is, replaced atomically, its mode kept (a new one is made 0600). Hermes reads it without a lock.

## When Hermes uses a change

Hermes builds a session's system prompt (persona, memory snapshot, user profile) when the session starts, and replays it unchanged on every later turn of that session (`agent/conversation_loop.py:898`; `tools/memory_tool.py:2-3`: memory is a frozen snapshot). So:

- An edit to `SOUL.md`, `MEMORY.md` or `USER.md` from Nerve reaches the model on the **first turn of a new session** (a new chat or a reset in Nerve), not in a conversation already going. `hermes sessions refresh-prompts` on the Hermes host makes going sessions take it on their next turn (`agent/prompt_refresh.py`).
- Within a session, Hermes' memory tool reads the file live, so an entry added from Nerve is there when the agent next reads or changes its memory, and the agent's own additions show in Nerve on the next read of the panel.

## Limits and safety

- Only the three files above. A name from a client only selects one of them; nothing in it reaches a path. Any other name answers `unsupported file "<name>"`, as OpenClaw does; `auth.json`, `.env`, `config.yaml` and everything else under the home are never opened.
- Each file's real path must stay under the home: a link that leads outside it, a broken link, a hard-linked file or anything but a regular file is refused (`unsafe workspace file "<name>"`), and listed as missing. A link that stays inside the home is followed, and a write replaces the file it leads to. A memory file's path is checked again under the lock, and files are opened without following links.
- At most 1 MiB is read or written per file.
- `agents.files.set` needs the admin scope, `list` and `get` the read scope, as on OpenClaw.
- `agentId` must be this sidecar's agent, or `main` (Nerve's default agent).

## Left out

- **`memory_store` on `POST /tools/invoke`.** The handler exists and is tested (`WORKSPACE_TOOL_HANDLERS` in `src/workspace/memoryStoreTool.ts`: Hermes' memory `add`, a duplicate left alone), but listing it needs a line in `TOOL_HANDLERS` in `src/tools/invoke.ts`, which belongs to the tools facade, and the manifest's `memory_store` line flipped with it. Until then Nerve's call gets "unsupported tool", which it already treats as a skipped extra: the memory itself is written through `agents.files.set`, and the tool would only find it there already.
- **OpenClaw's other workspace files** (`TOOLS.md`, `IDENTITY.md`, `AGENTS.md`, `HEARTBEAT.md`, `CHAT_PATH_LINKS.json`): Hermes does not read them from its home. They show as missing; creating one fails.
- **Project context files** (`AGENTS.md`, `.hermes.md`, `CLAUDE.md`, `.cursorrules`): Hermes reads them from the session's working directory, not from its home (`agent/prompt_builder.py:1777-1800`).
- **Daily memory files** (`memory/YYYY-MM-DD.md`): Hermes has none, and Nerve reads them only from a local workspace.
- **Sections in MEMORY.md**: Hermes has none (above).
- **A Hermes on another machine**: there is no API for these files.
- **Windows**: Hermes' lock there is `msvcrt`, which the sidecar does not take.
