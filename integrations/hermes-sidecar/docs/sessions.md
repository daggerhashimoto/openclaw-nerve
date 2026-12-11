# Sessions lifecycle

Written by the sessions group, which owns this file (see [extending.md](extending.md)). The README links every group's file.

## What it adds

Everything Nerve does to a session besides chatting in it: start a new chat, rename, delete, reset, pick a model and an effort, and the calls Nerve's server makes to run Kanban tasks and subagents.

| Method | What it does on Hermes |
|---|---|
| `sessions.create` | `POST /api/sessions` under the key Nerve chose, mapped before anything is sent to it. `label` becomes the Hermes title. |
| `sessions.patch` | `label` → title, `pinned`, `archived`, `unread` → `PATCH /api/sessions/{id}`. `model` and `thinkingLevel` are kept by the sidecar and sent with every run. |
| `sessions.delete` | `DELETE /api/sessions/{id}`; the key is forgotten. |
| `sessions.reset` | A new Hermes session under the same key. The old one is not deleted. |
| `sessions.get` | The newest transcript entries, read as `chat.history` reads them, whole: `{messages}`. |
| `sessions.send` | `chat.send` by session key. |
| `sessions.list` | Each row also carries the session's model, effort and effort levels; a session made with `sessions.create` also says how its latest run ended. |

No new event. `sessions.reset` sends the existing `sessions.changed` (phase `message`).

## Settings

None.

## Behaviour

### New chats, Kanban runs and subagents

- Nerve chooses the key of a new conversation (`agent:hermes:subagent:<uuid>` for a Kanban run, a subagent, or a new chat on another model). The sidecar creates a Hermes session for it and maps the key, so the first `sessions.send` or `chat.send` finds it. A key that already has a Hermes session is taken as it is, as OpenClaw adopts an existing key. With no key, the new conversation gets `agent:hermes:direct:<Hermes id>`.
- `parentSessionKey` is kept: the row carries `parentSessionKey` and `spawnedBy`, and `sessions.list` with `spawnedBy` lists the sessions made with that parent. There is no other subagent tree.
- The row of a session made with `sessions.create` says how its latest run ended (kept with the conversation, so it stays on the row after the sidecar's send map has let the send go), as an OpenClaw row does: `status` `running`, then `done`, `failed` (with `lastRunError`, Hermes' own error text), `killed` (stopped, `abortedLastRun`), or `interrupted` (Hermes restarted), with `endedAt`. Nerve's Kanban poller and its subagent completion monitor wait for exactly this. It is also right when the sidecar learned the end by polling the run's status rather than from its event stream. Rows of the main conversation and of sessions from Hermes' own apps carry no run outcome, as before.
- Rows carry Hermes' cumulative `inputTokens` and `outputTokens` for the session (Nerve's session panel shows them as "In / out"), but no `totalTokens` and no `contextTokens`: Nerve reads `totalTokens` as how full the model's context is, and Hermes' API reports no such figure. **Nerve's context meter therefore has no data on Hermes**: the status bar's meter stays empty, the session list and the Desk show no context percentage.
- `sessions.get` answers `{messages}` with the newest entries, as OpenClaw reads them for Kanban results: 200 by default, 1000 at most, text whole up to 100 000 characters a field, and at most 4 MiB of entries in all (counted as `JSON.stringify` of the list, as `chat.history` counts its page budget). The budget limits the entries after the newest: the newest entry is always read, so one larger than 4 MiB (an assistant turn with many tool calls, each capped on its own) makes an answer larger than that. When the entries asked for do not fit, the answer holds the newest that do and fewer than asked; there is no cursor to read the rest (use `chat.history` to page). `includeTools: false` leaves out tool calls and their results after the entries are read, and reads none in their place: with `limit: 1`, a newest entry that is a tool result leaves the answer empty.

### Model and effort

- A model is the reference Nerve shows, `<provider>/<model>` ([models and status](models-and-status.md) lists them that way). The sidecar sends it as separate `provider` and `model` in the body of every run of that session: `/v1/runs` takes the model from the run body only and ignores a model stored on the session. `model: null` goes back to Hermes' configured model.
- The effort picker offers Hermes' own levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. The chosen level goes in each run body as `model_options.reasoning` (`off` turns reasoning off). Hermes passes it to the provider, which uses it when the model reasons. `thinkingLevel: null` goes back to Hermes' own default, which the sidecar cannot read, so Nerve shows its plain "Default".
- `sessions.send` with `thinking` gives that send's run its effort, also when the send waits in the queue behind another run, and makes it the session's effort from then on. A duplicate of a send (the same idempotency key) and a send that is refused change nothing. Nor does the effort given with a message sent again after its first answer was lost: it runs as it was first sent, with the effort it had then. Nerve sends `thinking` only with a new child's first task.
- A queued send otherwise uses the session's model and effort as they are when it is posted: a patch in between applies to it.
- The sidecar does not write a Hermes model lock. `/v1/runs` ignores one, the API cannot lift one again, and a confirmed lock turns off Hermes' fallback providers for Hermes' own apps. So Hermes' own apps keep their own choice of model for a session that Nerve set a model on.
- The choices are kept in the state file (`ext.sessions`), so they survive a restart. The sidecar keeps them for 2 000 sessions; past that, the session whose choices changed longest ago loses them and runs on Hermes' defaults again. What identifies and reports on a conversation made here (that it was made with `sessions.create`, its parent, its run outcome, its label) is kept apart (`ext.sessions-life`) and is never lost that way: an entry whose conversation is gone makes room. A conversation made without a key (under its direct key) counts as gone only once Hermes says it no longer has it: the session map can let its mapping go while it lives, and a create that finds the table full asks Hermes about up to 32 such conversations, going on from where the last create stopped. The table holds 4 000 entries, of which the last 16 are kept for the main conversation and entries being updated, so with 3 984 conversations made here that still exist, `sessions.create` is refused (`UNAVAILABLE`, with or without a key, before Hermes makes anything) until some are deleted. The session map has its own, lower limit (2 000 conversations other than main by default, `state/store.ts`), which refuses a new conversation first.

### Names

- The main conversation is named after the agent, as on OpenClaw: its row carries no `label` of its own, so Nerve names it from `agents.list` ("<agent name> (hermes)"). A label the operator gives it with Rename (or as `sessions.create`'s `label`) is its `label`, kept by the sidecar: a rename made in Hermes' own apps does not change the name Nerve shows for the main conversation. A title Hermes gave it (Hermes names an untitled session after its first turn, from the prompt, later by a model) is not a label: it shows as the row's `displayName` only, which Nerve uses for sorting and search.
- Every other session is named by its Hermes title; one made here without a Hermes title (a reset whose title move failed) by the label it was given; an untitled one by the start of its first prompt, or by Nerve's own fallback for its kind of key.

### Rename, pin, archive

- `label` is the Hermes title. Hermes keeps a title on one session only, and at most 100 characters of it; it refuses another, and so does the sidecar, with Hermes' reason ("Title 'X' is already in use by session Y", "Title too long"). `label: null` clears the title. The label the row shows is the title Hermes stored: Hermes cleans a title (drops control and invisible characters, collapses spaces), and a label it cleans away entirely is no label.
- `pinned`, `archived` and `unread` go to Hermes as they are. An archived session leaves the list.

### Delete

| Case | Behaviour |
|---|---|
| The main conversation | Refused: `Cannot delete the main session (agent:hermes:main).`, OpenClaw's words. Nerve refuses it before asking. |
| Any other session | Deleted in Hermes with its transcript and its compression lineage; the key and its choices are forgotten. Hermes never lets the id be used again, so a later send to the key is `NOT_FOUND`. |
| A key with no session | `{deleted: false}`, also with `expectedSessionId`: a session another client deleted already is not "changed". |
| A run going in it | `UNAVAILABLE`: stop it first. A turn Hermes runs for its own apps holds the session too (Hermes answers 409). |
| `deleteTranscript: false` | Refused: Hermes deletes a session with its transcript. |
| `expectedSessionId` on a key that has another session | Refused, "changed". |

### Reset

- Only the main conversation and conversations made with `sessions.create` under a key Nerve chose can be reset. A direct key (`agent:hermes:direct:<id>`, a session from Hermes' own apps, or one made without a key) names that one Hermes session, so it cannot start over under the same key: the reset is refused (`INVALID_REQUEST`); start a new chat instead.
- The key gets a new, empty Hermes session. The old one stays in Hermes and shows in the list under its own key (`agent:hermes:direct:<old id>`), so nothing is lost.
- `chat.history` then names the new session, so every Nerve tab drops what it held: Nerve starts over when the session id changes. A tab paging back with a cursor from before gets `windowReset`. The sidecar also sends `sessions.changed` (phase `message`, `reason: 'reset'`) to every connection that may read sessions (the scope of `chat.history`), so tabs showing the conversation read it again at once.
- A run going is stopped and anything queued is dropped first (see "Sends and lifecycle changes" for a send that comes during the reset).
- A reset that would move its key more than 25 seconds after it was asked (a slow stop, a slow Hermes) is refused instead (`UNAVAILABLE`, retryable: "the reset took too long and was not done"), and the session it made is removed: Nerve stops waiting after 30 seconds and shows the reset as failed, so the conversation must not change after that. The refusal comes at that point whatever the reset is waiting for (its turn behind another change of the same key, a stopped run to end, Hermes), and what the reset does after it can no longer move the key: it stops nothing once its time is up, and a session Hermes makes for it later is removed.
- The model and effort choices stay, and so does a label the operator gave the conversation in Nerve: it is the conversation's name, so it moves to the new session and the old one keeps no title. The move is up to three Hermes calls made after the reset answered (its row shows the label already); a rename asked meanwhile wins, and the move then leaves the title where it was. When Hermes does not take the title on the new session, the session that held it keeps it, the row still shows the label, and the next reset moves it from there. A title Hermes made up for the old session (from its first prompt) describes that conversation and stays with it; the new session gets its own from its first prompt. A session's run outcome starts over.

### Sends and lifecycle changes

What happens when a send and a change of the same session overlap. One place in `src/methods/sessions.ts` decides all of it.

| Overlap | Behaviour |
|---|---|
| `sessions.send` during a create, patch, reset or delete of its key | It waits for that change, then goes to whatever the key names after it (the new session after a reset; `NOT_FOUND` after a delete). These calls on one key run one at a time. |
| `chat.send` (Nerve's chat box) during a reset | The reset stops what was going and queued when it began, and moves the key to the new session only at a moment when nothing is going or queued. A message sent while the reset is under way stays in the conversation it was sent to and runs there; the reset is then refused (`UNAVAILABLE`, retryable: "Reset again") and the session it made is removed. No turn is ever posted to a session its key has left. |
| A reset while sends are queued | The run going is stopped and every queued send ends with an `aborted` frame. Nothing of them is posted to the new session. |
| `chat.send` during a delete | Delete is refused while a run goes or waits. A message sent while the delete is under way either fails with `NOT_FOUND` (Hermes deleted the session first) or keeps the session alive: Hermes refuses the delete while the run's turn holds the session, and the delete answers `UNAVAILABLE`. |
| A send's outcome after its session was reset, or deleted and created again | It is the earlier conversation's: the row of the conversation under the key now reports only runs sent to it. |
| A message whose POST got no answer, sent again under the same idempotency key after its conversation was reset or deleted and created again | It belongs to the conversation it was posted to, which may hold it, and moves to that conversation's own key (`agent:hermes:direct:<old id>`). A resend under the reset key, by `chat.send` or `sessions.send`, is refused, `INVALID_REQUEST` and not retryable, and nothing is posted: "this message was first sent before this conversation was reset; send it again as a new message" (the run manager's words). Sent again before any such change, it is posted again where it was, as before. Both hold also after the sidecar's send map has let the send go, before the reset or after it: the sidecar remembers a pruned send's key, its conversation, and that its POST got no answer, for 24 hours, as long as Hermes keeps an Idempotency-Key (`gateway/platforms/api_server_run_idempotency.py:62-63`). |
| A new session while it is being made | The sidecar names it itself and lists it only once it is bound to its key, so it never shows under a second key; a key another listing gave it meanwhile is taken back. One made for a create or reset that was then refused is deleted after the refusal goes out, and stays out of the list until Hermes confirms it is gone; a failed delete is tried again three times (after 1, 5 and 30 seconds), then the session is let go and lists as a conversation of its own. |

Why a refusal and not `ok` for that resend. Nerve itself never sends a message twice under one key: every send gets a new idempotency key (`src/features/chat/operations/sendMessage.ts:97`, used as the send key at `src/contexts/ChatContext.tsx:1362`; the Desk's inline replies make one per send too, `src/features/attention/useInlineReplies.ts:288`), so only another client reaches this case. Were Nerve to reach it, a refusal is what shows the truth: on a `chat.send` error Nerve first looks in the conversation's history for the message (`ChatContext.tsx:1421`), finds it is not in the new conversation, marks it failed (`ChatContext.tsx:1479`), shows "Not sent" on it (`src/features/chat/MessageBubble.tsx:354`) and the error as a notice (`ChatContext.tsx:1485`). The operator then sends it again, under a new key, into the new conversation. Nerve has no automatic resend, so the refusal starts no retry loop and no duplicate. An `ok` would show the message as sent while it may never have reached Hermes, and the Desk's inline reply would wait for a run that never comes (`useInlineReplies.ts:308`).

### Refusals

A method answers `INVALID_REQUEST` and changes nothing when it is asked for something Hermes cannot do, and names it:

- `sessions.patch` with any setting but `label`, `model`, `thinkingLevel`, `pinned`, `archived`, `unread` (for example the native-permissions patch, `fastMode`, `contextWindow`): "the Hermes sidecar cannot set agentRuntime, nativeRuntimeConsent, …". A setting sent as `null` asks to clear something Hermes never had, and is let through. Besides the settings, a patch takes `key`, `agentId` and `expectedSessionId`; with `expectedSessionId`, a patch to a conversation whose Hermes session is no longer that one is refused ("changed") and changes nothing.
- An effort Hermes has no level for (`adaptive`), and a model that is not `<provider>/<model>`.
- `sessions.create` with `fork`, a first `message` or `task`, a worktree, a project, and the other OpenClaw-only fields.
- `sessions.send` with attachments, mentions or `timeoutMs`.
- A key of another agent.

A patch, reset or send to a key with no Hermes session is `NOT_FOUND` (the main conversation gets one made on demand); a delete of one answers `deleted: false`.

### Compaction and rotation

What Hermes v1.0.0 does (captures in `test/fixtures/hs-01-compression-*.json`):

- **In place, the default.** The session keeps its id, and the whole active transcript is written again under new row ids (the old rows are archived, shown only with `include_compacted=true`).
- **Rotation** (`compression.in_place: false`). The conversation moves to a new session id, possibly twice in one turn; the messages endpoint answers with the live id and reads the whole lineage, old rows under their old ids.

How Nerve's view stays right, with no signal of the sidecar's own:

- In place: a tail read shares no entry with what Nerve holds, so Nerve walks back until it joins or reaches the start, then replaces what it held (`absorbTail` in `src/features/chat/operations/historyPaging.ts`). A cursor from before the compaction gets `windowReset`.
- Rotation: `chat.history` reports the new session id, so Nerve replaces what it held, and a cursor from before gets `windowReset`.
- Nothing is doubled: the archived rows are never read, and every entry has one id. The conformance test runs both through Nerve's own paging code.

A history hook could only add an id change for in-place compaction when a read reaches the start of the conversation, which is exactly when Nerve already replaces at once; on a partial read it cannot tell a compaction from a conversation that grew. So there is none.

## Hermes configuration

Nothing is required. Worth knowing:

- Pick models that Hermes' configured providers serve. The sidecar checks a model reference's form, not that Hermes has the model: a model Hermes cannot route fails the next run with Hermes' error, which Nerve shows in the chat.
- Whether an effort changes anything depends on the provider and model.

## Left out

- **Fork.** Nerve never forks; Hermes' fork also ends the source session.
- **A Hermes model lock.** See above.
- **Per-message effort in the chat.** A `chat.send` (Nerve's chat box) runs at the session's effort. Only `sessions.send` takes an effort for its own run (`thinking`, see "Model and effort"), which then becomes the session's.
- **Effort `adaptive`.** Hermes has no such level.
- **The default effort level.** Hermes reads it from its config per model; the API does not report it.
- **Labels longer than 100 characters, and two sessions with one label.** Hermes refuses both.
- **`sessions.create` that starts a first turn** (`message`, `task`), and every OpenClaw-only create field (worktrees, projects, devices, permission modes).
- **Keeping a transcript on delete** (`deleteTranscript: false`).
- **A run outcome on the main conversation's row**, and on rows of sessions from Hermes' own apps: the foundation's rows never had one, and nothing in Nerve waits for it there.
