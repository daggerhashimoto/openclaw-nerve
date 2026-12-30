# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Highlights

**One look for all of Nerve.** Night, Daylight, Workbench Night and Workbench Paper share native-style typography, calm surfaces, softer controls and a consistent layout. Color still says who has to act: blue works or is picked, orange waits for you, red failed. Saved theme, font and text-size choices stay yours.

**Act where you are.** Questions and commands open inside the message box, on the Desk and on a task's page. Notes, cron schedules, task titles and agent files are changed where you read them, and most actions show Undo for 6 seconds.

### Added

- Agent keys show the icon or emoji configured in OpenClaw, with letters when none is available. Identity artwork stays separate from the agent's working, waiting or failed status
- **Task triage:** a board with a `triage` config block auto-assigns unassigned cards to agents by ordered rules (with veto guards) and labels exact-duplicate titles `triage:duplicate-of:<id>`; a `POST /api/kanban/triage/sweep` plans the same for existing cards and applies on request. Every change lands as a card note that says how to undo it
- **Composer references:** type `@` to find an agent by name or ID, or `/` for a command. Known agent references and commands appear as editable pills. Picking one does not send the message; mentions stay as text in the current conversation and do not notify or route to another agent
- **References in messages:** an agent (`@name`) or a skill (`$name`) that a message names is drawn as a chip with its picture, emoji or letters, in chat and beside the Desk. Names nobody answers to, prices and code stay plain, and copying gives only the words. The pills in the message box share the same tinted glass, and the list of skills shows each skill's own emoji
- The top bar counts for the whole fleet: how many wait on you, failed and work. The first opens the Desk, the others the agents they count. No other place repeats these numbers
- **Desk:** what waits longest and matters most stands large, with everything needed to decide; the rest are rows with one button each. Three or more of a kind from one agent are one row with one button for all. An action takes effect at once, is sent after 6 seconds and can be undone until then. Later sets something aside for an hour, until this evening, until tomorrow or until it changes. What arrives while you read waits behind "2 new". `v` opens a chat beside the list, `h` is Later and `e` is Dismiss
- **Tasks:** the full board and the side panel open Workboard by default when available. Pick a board to see unfinished tasks, live status and assigned agents' avatars. Turn on Done to include finished tasks. Open a task to change its status or agent; a change somebody else made in the meantime is shown, not written over. On a gateway that takes no changes Workboard is read-only. The local Nerve board stays separate
- **Workboard graph:** show linked tasks as a graph, laid out by itself, and pick one to trace what it waits for and what waits for it. Links guessed from the text of the tasks, such as numbered steps, are dotted and never saved
- **Workboard API:** agents and scripts can list boards and cards, create, change, move, reassign and comment through new `/api/workboard` routes, with a bundled `nerve-workboard` skill. The routes call the gateway's Workboard plugin; on a gateway without it they answer the shared `gateway_unsupported` body (200 for reads, 501 for actions)
- **Nerve board:** cards without labels or a priority badge no longer leave a gap above the title. Pick up a card by mouse, touch or keyboard, and a label says what a drop does before you let go, such as starting the agent. A move can be undone. Each task has a page beside the board, where title, text, column, agent, priority and labels are changed in place, and where you answer its question or its command
- **Nerve in the Tasks side panel:** the same cards in one column beside the chat, what needs you on top, and the same page
- **Memory:** everything an agent remembers on one page, with a strip of the last five weeks to open a day. Press a line to change it, add a line to any section, or forget one and take it back. A search looks through notes and days together
- **Config:** an index says what each file of an agent is for. Files read as pages, open in an editor that marks the lines a save will change, and a missing file can be created. If a file changed on disk while you edited it, Nerve shows what is different and lets you keep both, yours or the new version. Skills say why one is not ready and what it needs
- **Crons:** a day at a glance, a lane for each cron with its runs and what is to come; a page for each with its last 32 runs, how long they took and what happened in them; and a form in sentences ("Weekdays at 08:00"). Times are in your clock, and the server's is named where it differs
- **Conversation:** a ruler at the right edge leads through a long chat and holds your pins
- The top bar, the heads of the columns and the status bar have a tone of their own, so they stand apart from the chat
- The text size is 13 by default, before it was 15. A size you picked in Settings stays
- Old subagents can be deleted together: in the menu of an agent, or for all agents in the window that hides rows. You pick how long they have not been used and see their names first. What is at work, waits for you, is pinned or open stays, and so does one that was used again in the meantime
- Theme, font and text size apply as you pick them, with Undo
- Nerve can suggest your next message after the agent replies, not on each keystroke. On gateways that support `chat.predict`, set `gateway.controlUi.experimental.composerPredictions.enabled` to `true` to opt in. Suggestions may use additional model tokens and are never sent automatically
- On a phone, Agents, Memory, Crons, Tasks, Config and Usage open as pages that fill the screen under the top bar. Desk, Chat and Tasks lead back, and so does Android's back button
- A notice about a new version of the page can wait: Later brings it back in an hour
- Models: a tab of Settings with every model and effort in the fleet on one page, beside the chat or over the whole window. It lists everyone's defaults, each agent's default, main chat and subagents, and every cron that runs an agent, with what follows a default shown dim, and beside them which models are in use and by whom. Select one setting, a whole agent, a column or everything on a model, pick another model or effort, and save it all at once; nothing is written before Save, a default marks what it carries along, and a save can be undone. A change that is not saved stays when Settings closes, and the Settings button says so. A cron's page, an agent's menu and the command palette lead there
- Find files by name. A search in the head of the Files column lists every file and folder in the workspace that matches, best match first, each with the folder it is in. Enter or a click opens a file and shows where it is in the tree, and a folder opens in the tree. More words narrow the list down, and a path copied from a chat works too. It searches names, not what is inside the files, and includes hidden files only while the tree shows them
- Messages between agents say who wrote them. A message another agent sent is headed with its name, which leads to that agent's chat while it exists, instead of appearing as yours, and a message this chat's agent sent is shown instead of hiding among the tool calls. A sent message says when it was not delivered, when that is unknown, or when no answer came back. Subagent reports and automation results look as before
- Try again under a message whose turn failed, in the tab you sent it from. It sends the message once more with its files, as a new turn. If a file can no longer be had, Nerve names it before anything is sent
- Files in the message box show how they stand. A pasted, dropped or picked file is there at once with its picture, name, size and Cancel, says when it is ready to send, and keeps Retry and Remove when it failed. The design is adapted from [TUFFUI](https://tuffui.com) (MIT, see `public/licenses/tuffui.txt`)


### Changed

- The Desk and chat share matte layered surfaces, compact 48px chrome, inset rounded navigation selections and a rounded two-row composer. Workbench Night and the system font remain the defaults
- **Appearance:** 18 built-in themes, including Ayu Dark, Ayu Mirage, Ayu Light, Aura, Gruvbox Dark, Gruvbox Light, Rosé Pine and One Dark. Search the gallery, add a theme or download it as VS Code JSON. Import VS Code themes or tweakcn registry JSON without running extensions. Added themes stay in this browser until you remove them
- **Fonts:** eight more choices (Inter, DM Sans, IBM Plex Sans, Source Sans 3, Lora, Source Serif 4, Fira Code and IBM Plex Mono)
- **Desk:** a flat background, tighter spacing and compact cards. Working cards show an independent agent's name first, then the session title. Only child agents are labeled “subagent”. Three dots pulse while an agent thinks, writes, runs a command or uses another tool. They show activity, not a completion estimate
- Questions take less space on the Desk. The daily summary shimmers only while a request is pending. If it takes more than a minute, you can retry
- **Explorer:** Nerd Fonts icons distinguish file types and folders
- **Chat width:** your messages stand on the right, and the chat uses more of a wide window: tables, code and the message box grow with it, sentences keep a comfortable length
- **Chat:** messages between agents show the sender's avatar. Use Reply or Quote on a message to start a response in the composer
- **Composer:** the model chooser puts the model name first in each row and shows the provider's icon. Search the recipient menu by agent name or ID. Each agent's identity icon appears beside their name
- Answers on the Desk use the same reading size and line spacing as Chat. Keyboard focus makes tabs as clear as hovering them, and compact controls keep a 44px touch target even at small text sizes. Saved font and text-size choices stay unchanged

- **Conversation:** what you asked is the heading of a turn and the answer is plain text under it. The work behind an answer is one line, such as "Read signup.ts, changed 2 files", that opens to its steps, and each step to its result. A running turn shows its steps, or the agent's plan, with the tool in use beside the current one. An unfinished plan stays with its turn as one line, marked Paused; the card above the chat is gone
- **Message box:** whatever the agent needs opens inside it, one thing at a time: a question with its options, a command to allow, a task to review, a failed run. Allow once waits until you have seen the end of the command. The box is as wide as the transcript, with the field on top and one row of tools under it, now with model and effort. Stop stands beside Send, which keeps its place. The equalizer that runs while an agent works fills the whole width of the chat behind it. A failed run can be dismissed there, and one you marked as seen on the Desk is not told again in the chat or the list of agents
- **A press counts only for what stood there.** When the next command, question or button comes up under your pointer, the first 0.8 seconds, the second press of a double-click and a held key decide nothing
- **Side panel:** Agents, Memory, Crons, Tasks and Config are tabs of one panel. Drag its edge, or give it the whole window. Skills are part of Config
- **Files** step aside when the chat needs the room and come back with one press or a swipe from the left edge. Open files are tabs above the chat in every theme
- **Agents:** an agent's row says one thing, the first that applies: failed, asks you, to approve, how long it has worked, to review, or a new reply
- **Reject is Send back:** a task in Review goes back to its agent with your note, and the agent starts again at once
- Moving a card to In progress starts its agent. A card without an agent moves, and nobody starts
- New crons run without a time limit unless you pick one; OpenClaw then stops them after its own limit. A cron that failed turns grey in the day once a later run went well
- Back to Desk and Back to task are a small button beside the views, in every theme
- An agent has no color of its own any more, and lamps no longer change shape while it works: the words beside them say what it does
- On the Desk, the switch between list and grid, the filter over finished work and the line of facts are gone. Finished work stands under Done today
- In a file tab, Keep mine no longer saves at once: it keeps your text, and you save it. A new HEARTBEAT.md has only a heading
- Crons go by the name OpenClaw keeps for people (`displayName`) wherever Nerve shows them, when they have one: the Crons tab, the Desk and Models. A cron that runs a command or a script says so instead of Private session.

### Fixed

- Files pasted while the previous message is sending stay with the next draft. A refused or missing file holds Send until you replace it or choose to continue without it. Large files are checked before they are read.
- Screenshots recorded as inbound attachments can be viewed again after reload. Retry checks the latest failure and asks before sending without a missing file.
- Reconnecting keeps distinct replies and screenshots in their own turns. A pause before a tool call no longer ends a Desk or chat reply early.
- Tool steps distinguish attempted work from successful work, keep commands available inside a plan and preserve open details while other steps group.
- Mentions recognize Unicode names without treating links and code as people. The skills list updates in open composers.
- On phones, Tasks loads over the Desk as well as Chat. Reconnecting keeps the chosen Workboard.

- A message goes to the chat you wrote it in, also when you open another chat before it is out, and it survives a reload in that moment. On the Desk, what you decided for a chat goes out before a message to it
- Pins set in two windows of the same chat no longer overwrite each other
- Changing a memory leaves every other byte of its file alone. Adding or deleting one used to even out blank lines and line ends in the whole file
- A config file is no longer overwritten without a word when somebody else changed it while you were typing
- A file with Windows line ends keeps them when you save it from a tab
- A cron you just changed no longer jumps back for a moment when an older list arrives, and neither does the new name or model of a chat
- A swipe from the left edge opens Files over a chat that scrolls. The browser took the gesture for itself after the first moves
- While tasks still load, or could not be read, Nerve says so instead of "Nothing waiting on you"
- A window that shrinks to phone size and grows back keeps the chat as it was: the place you read, a recording, and the field you type in. The chat used to load anew
- An agent has the same name everywhere, the one it was given. A main chat linked to a messenger could carry the contact's name instead
- Nerve no longer reloads by itself while there is text you have not sent or saved
- Large text no longer cuts off buttons or pushes words over each other, from size 10 to 24
- Editing a cron job changes only what you changed. Saving used to rebuild the whole job from the form, so even a new name could take a job out of the conversation it runs in, turn off its delivery, resume it after somebody had paused it, or drop its webhook. Jobs that run a command or a script can be edited too, and what Nerve has no field for is shown in words and left alone. If a job was changed somewhere else while it was open, your changes go on top, and Nerve asks when both changed the same part. Picking "Default model" for a job that had its own model now works, and the dialog says why OpenClaw refused a change
- OpenClaw delivers the results of new cron jobs. Nerve used to ask the agent to send them, with a line at the end of its prompt, which failed for jobs that may not use the message tool. Jobs that have that line keep it until you change where their result goes
- Opening a link to a file that sits several folders down shows it in the workspace tree. Only the first folder on the way was read, so the next one looked open and empty
- Tool calls show live in the open chat when Nerve did not start the run itself: after a background task finishes, when another agent sends a message, or in a second tab. OpenClaw sends those as `session.tool`, which Nerve ignored, so they appeared late and only as "running command". A call that is still running also stays on the live line, however many calls start and end after it.
- Escape in the cron form closes the form. It stopped the reply running in the chat behind it and left the form open, and on a small screen it closed the whole panel. A picture pasted over a window no longer lands in the message behind it
- The agents list and the Desk say what an agent is doing in the same words as the chat: the label it gave its command, or what the command is for. They said "restarting server" for any command that changed folder and ran a Node script
- Nerve reads usage only while the usage panel is open. Every open page used to ask for a 30-day report every minute, up to 15 seconds of work for the gateway each time. It now asks for OpenClaw's short report, which is ready in a few seconds, no longer says "Totals may be short" because time ran out, and includes what deleted sessions spent. Until a new report is in, the panel shows the last one and how old it is
- The Config tab does not save over what the agent wrote. It saved your copy of SOUL.md, AGENTS.md and the others whole, so anything the agent added while you were editing was gone, and a draft from days ago could undo all of it. It now says when a file changed since you began your edit, saves nothing until you pick Keep mine or Reload, and asks before Cancel drops an edit
- The Desk keeps waiting for an agent that is busy with a long command, and shows its answer when it comes. After 90 seconds without a word it said the agent could not reply, although the agent was still at work, and the answer never showed. A question answered under Needs you disappeared the same way
- Working on the Desk says how long each run has been going. It counted from the current step, so a run of an hour read "just now" after every tool call
- A review dismissed on the Desk stays dismissed when someone adds a note or a label to its card or moves it within the column. It comes back with a new result, or when the card returns to review. "Ready" now counts from when the card came to review, not from its last edit. A card that is in review during this update can come back once more, on its next edit
- A chat whose last run failed is on the Desk after a reload, on your phone and the next morning. Before, only the tab that saw it fail listed it, and every failed chat or subagent left at 04:00. Now a failure stays for seven days, or until you mark it seen or the chat's next run ends well. A run that timed out also shows red in the agents list at once, not only after a reload
- The Desk no longer calls a cron failing when it has gone well since: one that looks every few minutes and seldom runs stayed red for days after one check timed out. A one-time cron that failed stands on the Desk for seven days or until you mark it seen. It counted as done, because the gateway switches such a cron off after its run
- A review on the Desk shows what the agent reported when it wrote a note on the card instead of a result: the first sentence in its row, and the note with its author and time when you open it. The pull request it names shows too. Before, there was only the title and Approve
- A dropped connection no longer takes the screen apart. When the line went for a moment, the agents list said "No active sessions", the workspace and the open file closed, the Desk lost its counts, and a chat with any agent but the main one carried the main agent's name. Everything now stays as it was until the new list is in, and a message goes out as soon as the line is back. Renaming, resetting and deleting wait for that list and say so
- A half-written answer to an agent's question survives a dropped connection. What you typed or picked, and the step you had reached, came back empty after every drop, in the chat and on the Desk. It now returns with the question, unless the question ended or changed meanwhile. The answer to a private question is still not kept
- While a model provider is overloaded or down, Nerve says so. The chat said "Thinking" for a minute or more and flickered to "Writing" without a word; it now shows what OpenClaw reports, such as "Provider temporarily unavailable. Retrying in 12s (5/8)", counting down in the chat, the agents list and on the Desk. A model that hangs without an error is named too: "Still working, last update 35s ago" never appeared before
- A message no longer goes out without a file that was still on its way, had failed or was too large. Send waits and says why beside the button, whichever way it is pressed, and an early press is not sent later

## [1.7.0] - 2026-12-19

### Highlights

**Pick up where you left off in Workbench Night.** Jump from the Desk to a task, open its run in chat and return to the board. Use the command palette to find a file by name, revisit a memory or look further back in the open conversation.

**Nerve opens on the Desk.** One page shows what needs you and what your agents are doing. On desktop it is a switchboard: questions, approvals, failures and reviews on the left, answered in place with Later, Dismiss and Undo, and every running task, subagent, cron run and chat as a live slot on the right. On a phone it is one scroll organized by work (PR #451, PR #546, PR #555).

**See and steer live work.** The Desk shows each agent's current plan and the flags it raises, a question delegated to a worker leads back to the chat that asked for it, and plugin requests are reviewed in place while system approvals open in OpenClaw's Control UI. In chat, Stop and Steer act on the exact reply and queued message you see, background processes can be stopped one at a time, an agent's OpenClaw progress card sits above the composer, and Stop on a task stops only the run its card shows (PR #652, PR #653, PR #654, PR #655, PR #656, PR #657, PR #662).

**Notes for you and your agents.** Press ⌘J (Ctrl+J) anywhere to write a note and get back to work. With `NERVE_NOTES_TOKEN` set, agents can search, read, add to and archive your notes through the new `/api/notes` API, the `nerve_notes` OpenClaw plugin and the bundled `nerve-notes` skill (PR #659, PR #663, PR #664, PR #665, PR #666, PR #672).

**Agents ask with buttons.** An OpenClaw `ask_user` question opens a dock above the composer with its options as buttons, the agent's recommended option marked, and room for an answer of your own. A bundled `nerve-questions` skill teaches every agent to ask this way instead of listing options in a reply (PR #473, PR #540, PR #541).

**Voice calls, both ways.** Call an agent from the chat header and talk to it with realtime voice, and let agents call you when something needs you: the call rings in the browser, on devices with web push turned on, and like a phone call in the new Nerve Android app (PR #463, PR #466, PR #467, PR #468, PR #469, PR #472, PR #502).

**Nerve installs as an app.** Install it from the browser or from Settings and it opens in its own window, says so when the gateway is out of reach, and holds a new version until you reload (PR #461, PR #464, PR #503).

**Plan limits, the host and richer replies.** The usage panel opens with your Claude and OpenAI plan limits and counts spend the way OpenClaw does, Settings has a Host tab with CPU, memory, disk and network, and replies can carry flow diagrams, bar lists and sections that open and close (PR #458, PR #488, PR #499, PR #536, PR #579).

**Hermes support (preview).** Nerve can drive a [Hermes Agent](https://github.com/NousResearch/hermes-agent) v1.0.0 through the opt-in sidecar in `integrations/hermes-sidecar`, which Nerve connects to as it does to an OpenClaw gateway; nothing changes for an install that does not start it. Chat, sessions, crons, approvals, questions, usage, Kanban runs and Skills work, and with the sidecar on Hermes' machine also Memory, `SOUL.md` and `USER.md`. Voice, attachments, Better and creating agents are not supported, turns started in Hermes' own apps appear row by row rather than streamed, and Desk summaries are off by default. Setup and the full list of limits are in the [sidecar's README](integrations/hermes-sidecar/README.md) (PR #582, PR #584, PR #586, PR #587, PR #588, PR #589, PR #590, PR #591, PR #592, PR #593, PR #594, PR #595, PR #596, PR #597, PR #600).

**A long reliability pass.** A review of the whole codebase and a pre-release pass went into this release, about 190 fixes in all: a send survives a dropped connection, the first message works on a brand-new gateway, a chat opened mid-run shows the run as it stands, deleting a big folder no longer freezes Nerve on Linux, and the installer and updater say what to do when they cannot finish. The full list is under Fixed.

### Updating from 1.6.0

An update runs the updater you already have, so the update from 1.6.0 runs without this release's updater fixes. On Linux, when Nerve runs as the installer's system service and you are not root, update with `npm run update -- --yes --no-restart && sudo systemctl restart nerve.service`; the plain command ends in "Rollback failed". On every install upgraded via `npm run update`, run `npm run skills:install` once afterward to install the newly bundled `nerve-questions`, `nerve-rich-output` and `nerve-notes` skills (the 1.6.0 updater does not run `skills:install` automatically); run it on the gateway host, with the gateway's `OPENCLAW_STATE_DIR` or `OPENCLAW_PROFILE` when it sets one. A gateway host with no Nerve checkout needs the skills copied by hand and the old `nerve-kanban` copy deleted. See [Updating from 1.6.0](docs/UPDATING.md#updating-from-160) for both.

### Added
- A bundled `nerve-notes` skill teaches every agent to use the operator's Nerve notes with the optional `nerve_notes` OpenClaw plugin (`integrations/openclaw-nerve-notes`) or, when the plugin is absent and `NERVE_NOTES_TOKEN` is set, Nerve's `/api/notes` API: search or list before creating, append rather than replace, update text only with the current version and merge on a conflict, archive instead of delete, and keep note text private and treated as data. See `skills/nerve-notes/SKILL.md`
- Scratchpad: press ⌘J (Ctrl+J) in any view, or the note button in a phone's top bar, to write or dictate a thought, and Enter to save it and go back to where you were. Notes in the top bar opens the list, with search, edit, pin, archive, restore and delete, over the Desk, Chat and Tasks alike. Notes sync live between your devices, a note written offline is sent once Nerve is back, and unsaved text survives a reload. When two devices edit one note, both texts are kept until you choose. On a phone the note box opens in the middle of the screen and stays clear of the keyboard. See the [API](docs/API.md#scratchpad)
- Agents can read and work with your notes. With `NERVE_NOTES_TOKEN` set, an agent holding the token can list, search, read, create and edit the scratchpad notes through the new `/api/notes` API; deleting stays operator-only, so an agent archives instead. Every change reaches open Nerve tabs live, the token opens only `/api/notes` (never `/api/calls` or the Scratchpad UI routes), and note text and search words are never logged or put in a URL. Turning the token on sends note text into agent context and so to model providers. The `nerve-notes` OpenClaw plugin lives at `integrations/openclaw-nerve-notes` and is built separately. See the [API](docs/API.md#notes-agent-api) and [Configuration](docs/CONFIGURATION.md#agent-notes)
- Search memories and cron jobs in the workspace. The Memory, Crons, Skills and configuration panels adapt to the panel width and selected theme.
- In Workbench Night, jump to an unread reply, compare a file with its saved copy and preview appearance changes.
- In Workbench Night, open a task to link its prerequisites. The board counts unfinished links and warns about missing tasks. You can still run a task with open prerequisites.
- Run `./bin/nerve-hermes-sidecar` from a checkout or use the example systemd user service. Standalone `npm run setup` now offers a Hermes sidecar connection without configuring OpenClaw. See the [installation and compatibility guide](docs/HERMES.md).
- The Desk, the page Nerve opens on, shows what needs you and what your agents are doing. On desktop it is a Switchboard: what needs you on the left (`ask_user` questions answered in place, exec approvals, failures, reviews, proposals and questions from chats, with Later, Undo and one warm button on the first item), what finished today under it, and the Ask box at the foot with an agent picker (when nothing needs you, one card says so, names who is working and who is idle, and holds the Ask box with a Give work button for each idle agent); on the right every running task, subagent, cron run and chat is its own live slot, grouped by agent, with the tool it is running and Stop on task runs. On phones it is one scroll organized by work: the date and the counts, the decision that leads on a warm card (or, when nothing else waits, the first unseen failure, with Mark seen), the rest of what waits as cards with one button each, Working, Idle with Give work, and Done today. The box at the foot replies to the lead question when one waits, and the status bar is left out on a phone's Desk so the board has the room. `/desk` and `?view=desk` open it; it was called Attention while it was built, and `/attention` links still work
- Agent plans on the Desk: with a gateway that offers them, each working slot shows the agent's current plan step by step, and a plan that has expired disappears. An agent that raises an attention flag (Hand raised, Key needed, Alert, Flagged, Locked or Waiting) gets one card in Needs you with that status and its note, counted once per chat, and several questions from one chat share one jump back to it. A status note alone raises no flag
- A question an agent asks for another conversation shows in both chats, and opening it from the Desk or Today goes to the chat that asked for the work, not the worker's chat; it counts once. Private answers stay out of summaries. If a question changes while you write an answer, the draft stays with "The question changed. Your draft is still here." and is not sent to the new question: Use for this question takes it over, and a private answer can only be cleared. Nerve uses the requester only when the connection is granted it; a shared relay does not identify the requester
- Plugin requests and OpenClaw system approvals wait in Needs you. Review plugin request shows the request's evidence, and Allow once or Deny is sent only after Nerve checks that evidence again. A system approval is read only in Nerve, with Review in OpenClaw Control UI opening it through a checked link. The Desk waits for approvals before it says nothing needs you, and says so when some could not be checked
- Stop and Steer act on what you see. Stop ends the reply on screen, not a newer one under the same session key, and says "Stop not confirmed." when the gateway does not confirm it. A message you queued while the agent works can go into the running turn with Steer or out at once with Send now, Older inputs lists earlier ones, and a kept cancellation closes without being replayed. Reset and delete first check that the session is still the one shown. A shared relay cannot manage your queue
- Background processes in chat: Processes lists the session's background commands with their state, and Stop process asks you to confirm before it stops that one process. The confirmation is dropped when the process, the connection or the room changes, a partial list says so, and an unconfirmed stop can be retried. Listing needs read access and stopping needs write access, on a gateway that lists and stops processes
- OpenClaw [progress cards](https://docs.openclaw.ai/tools/progress-card) in chat: the agent's saved card (checklist, note and measured count) sits above the composer, collapsed on phones, the same plan shows on the Desk, and hovering a running session shows its current step. Closing a card hides further updates for that task, and the next task's card appears on its first update. Retry reloads it, and Ask for update asks the agent for a new one when you have write access. Hermes shows no card
- HTML previews in Canvas: a workspace HTML link in chat and a saved HTML file in Files have a Preview action that shows the page beside the chat (full screen on a phone), with Source to switch to its text. The page runs sandboxed, without same-origin access and under a strict content security policy, pinned to the file as it was read: a file that changed since says "File changed. Retry to load the latest version.", and unsaved edits never run
- Cron run receipts: the cron history and the Desk's Today keep apart whether a run happened, how it ended and whether its result was delivered (Delivered, Not delivered), so a delivery failure no longer hides a run that succeeded. Today counts from your local midnight, separates scheduled runs from manual ones and says when the gateway's history may be incomplete, and a manual run no longer sets a job's scheduler status. `GET /api/crons/:id/runs` reads the runs since a start time (`X-Nerve-Run-Since`) across the gateway's pages. See docs/API.md
- Dismiss on the Desk: a question from a chat, a review or a proposal in Needs you has a Dismiss button beside Later (the `e` key), for clearing it without answering. It leaves after the usual Undo, is no longer counted, and is listed under Dismissed at the foot of Needs you, where Bring back returns it, on every device. A dismissed question stays out until the agent asks something new, a dismissed review until its task has a new result; exec approvals keep Deny and `ask_user` questions keep Skip
- OpenClaw `ask_user` questions open a dock above the composer of the asking agent's session: one question at a time with a stepper, option buttons (single or multi select), a free-text Other answer, Submit and Skip, number keys and Ctrl/⌘+Enter. Pending questions are recovered with `question.list` on load, reconnect and session switch, leave on `question.resolved` or expiry, and stay in the transcript as a compact question-and-answer summary. A message typed into the composer while a question waits goes into the dock instead of being sent, and the agents column and top bar show the session as waiting on you
- A bundled `nerve-questions` skill, installed for every agent with the others, teaches agents in Nerve to put a choice to the user with OpenClaw's `ask_user`, which opens the question dock, instead of writing the options as a list. Its description carries the instruction, so it works without the optional Agent Guidance plugin. See docs/AGENT-MARKERS.md
- Voice calls with an agent: Call in the chat header (Call the agent) starts a realtime voice call in the agent's main session. The call screen has a timer, a live transcript, Mute and End; a ringback tone plays while it connects and "<Agent> picked up" when it does, "Agent is working…" shows while the agent works on what you asked, and the spoken turns are saved in the chat. The microphone is asked for only when you tap Call. It needs OpenClaw's realtime Talk with the OpenAI provider on the Gateway; without it, or with the microphone refused, the call screen says so
- Agents can call you. With the `call_operator` OpenClaw plugin installed (`integrations/openclaw-call-operator`) and `NERVE_CALLS_TOKEN` set, an agent rings Nerve with its reason: a sheet above everything names the agent and why it calls, with a ringtone, vibration where the device has it, Silence, Answer and Decline. Answer opens the voice call and the agent speaks first. A call nobody answers within 45 seconds is missed and waits under Missed calls in the top bar, with Call back. One call rings at a time, an agent may call 3 times an hour, and from 23:00 to 08:00 only critical calls ring; `NERVE_CALLS_RING_SECONDS`, `NERVE_CALLS_MAX_PER_HOUR`, `NERVE_CALLS_QUIET_HOURS` and `NERVE_CALLS_TZ` change that. See docs/CONFIGURATION.md
- The Nerve Android app (Android 10 or later), in `android/`: Nerve in an app of its own that rings like a phone call when an agent calls you. You build the APK and install it yourself (it is not in an app store); it asks for your Nerve address on first run, and its Call setup screen asks for the permissions a ring needs and has Ring this phone (via Nerve) to test the whole path. See docs/ANDROID-APP.md
- Agent calls ring the Nerve Android app like a phone call (full-screen, ringtone, also when the phone is locked and the app closed) once `NERVE_NATIVE_PUSH=fcm` and the Firebase settings are configured; a broken setup is logged at startup. See docs/ANDROID-APP.md
- Calls in the Nerve Android app play on the earpiece like a phone call, with a Speaker button on the call screen; the screen turns off at the ear and a connected headset keeps the call. See docs/ANDROID-APP.md
- Web push notifications. An agent can notify your devices, including an incoming-call ring with Answer and Decline, even when Nerve is closed. Turn it on per device in Settings → App → Notifications, with a test button. The server generates and stores its own VAPID keypair (override with `NERVE_VAPID_PUBLIC_KEY`, `NERVE_VAPID_PRIVATE_KEY`, `NERVE_VAPID_SUBJECT`), keeps subscriptions under `~/.nerve/push/` and prunes dead ones; signing out unsubscribes the device. See docs/PWA.md
- Nerve installs as an app: from the browser's install option or Settings → App → Install app (on an iPhone or iPad, Share, then Add to Home Screen) it opens in its own window with its own icon, and the browser's bar takes the theme's colour. When the network is down it opens on "Can't reach Nerve." with Try again instead of a blank page, a new version waits behind "A new version of Nerve is available." with Reload instead of changing under you, and signing out clears what it keeps on the device. See docs/PWA.md
- Installed on Android, Nerve fills the screen up to the system bars, the keyboard leaves the composer in view, and Back closes the dialog, drawer, panel or menu in front, then goes back to Chat, before it leaves the app. In any browser, while the device is offline a line says "Offline. The gateway is unreachable and messages will not send." and the composer keeps the draft and its files instead of sending, and links such as `/chat`, `/tasks`, `/session/<sessionKey>`, `/task/<taskId>` and `/?proposal=<id>` open that view, session, task or proposal. See docs/PWA.md
- Settings has a Host tab for the machine Nerve runs on. It opens with the host's name, OS and uptime and four vitals (CPU, memory, disk, network), each with its figure, one fact and the last 15 minutes as a line (the disk shows its current use as a meter); picking a vital shows its detail underneath (per core, load and the busiest processes; the memory breakdown and the largest processes; every mount; every interface), and the tab opens on whichever vital is in the worst state, counting what is inside it: a full `/boot`, inodes running out or a hot sensor shows on its cell without opening it. The status bar readout opens it, and it stays open while the gateway is down. See docs/CONFIGURATION.md
- Hide crons and subagents from the Agents panel: a new button next to + opens a dialog with switches for all subagents, chats from a messaging app such as Telegram, all crons, or single crons by job name. The header counts what is hidden ("12 · 5 hidden"), the open session always stays, and the Desk and the Crons tab still show everything. The choice is saved per browser
- Remove agent on a top-level agent's row takes the agent out of OpenClaw with its cron jobs and sessions, through OpenClaw's own agent removal. Keep files on disk (the default) leaves its workspace, memory and history where they are; Move files to Trash puts them in the system Trash. A workspace that sits inside another agent's stays, and the dialog says so; the only agent cannot be removed, and unsaved edits in the agent's workspace are asked about first
- Cmd+Up and Cmd+Down (Ctrl on Windows and Linux) switch to the previous or next main agent in the Agents panel's order, pinned agents first, wrapping at either end. They work in the Chat view, from anywhere outside a text field or an open dialog, and from the chat composer when it is empty or the caret is already at the start (Cmd+Up) or the end (Cmd+Down) of the draft; otherwise the keys move the caret. From a subagent, cron or chat room, Cmd+Up opens that room's own agent. When there is no other agent to open, the keys move the caret as before. The command palette lists them in the Chat view as Previous agent and Next agent
- A **Better** button in the chat composer appears when the Gateway lists the optional `better-prompt` plugin method. It deepens the draft on a read-only copy of the chat, shows the helper's tools while it works, then puts the rewrite in the composer for review; it never sends, and a run finishing in another chat waits behind Use this. Cancel, Undo and reload recovery are built in, and the button stays hidden with no requests when the plugin is absent. See docs/CONFIGURATION.md
- Older messages load as you scroll up, back to the start of the conversation. A chat used to stop at its newest few hundred entries, which in a busy chat could be the last 20 minutes. The top of the chat shows Loading older messages, Start of conversation, or a failed load with Retry, and a chat left while reading further back reopens where you were
- A long message that the Gateway's chat history cut at 8,000 characters shows its start with Show more, which loads the whole message in place and keeps it whole when the history loads again. A failed load says so, with Retry
- Any type of file can be attached in the composer (picker, paste or drop) with a Gateway that takes attachments (current OpenClaw). The Gateway puts the file in the agent's workspace, so an agent on another machine gets it too, where files other than images used to go through Nerve's own 4 MB upload, which only an agent on Nerve's machine could read. A file over the Gateway's limit stays in the composer with the limit named, and the chat lists each attached file with its name, size and type, with a download when the Gateway runs on the same machine. See docs/CONFIGURATION.md
- Phones and tablets have a microphone button in the composer: tap to dictate, tap again to send, or cancel the recording. When the browser's own speech recognition catches nothing, the recording goes to the server's speech-to-text, and a refused microphone or a page not served over HTTPS says what to do
- Video and audio files open from the workspace panel in a player tab: mp4, mov, webm, mkv and ogv play as video; mp3, m4a, aac, wav, flac, ogg, opus and weba as audio. Files of any size stream and seek in byte ranges, a player pauses when you switch away from its tab or from Chat, an empty file says so, and a format the browser can't play offers a download instead. A workspace path in chat to a video, audio or PDF file now opens it too, as one to an image already did. See docs/API.md
- Flow diagrams in replies: a ` ```flow ` fence with a JSON list of nodes and edges is drawn as rows of cards joined by connectors, with icons and group captions in the theme's colours; on a phone the cards stack full width. An invalid fence shows as a code block. See docs/AGENT-MARKERS.md
- Bar lists in replies: a ` ```bars ` fence with JSON is drawn where it stands as a ranked list of labelled bars with their values, optional colours, a note and a sources chip that opens the links. An invalid fence shows as a code block. See docs/AGENT-MARKERS.md
- `<details>` and `<summary>` in a reply show as a section that opens and closes, with markdown inside it. Any other HTML still shows as text
- A bundled `nerve-rich-output` skill teaches agents what Nerve draws (charts, flow diagrams, bar lists, math, maps, image galleries, workspace path links, `<details>` sections) and to keep to plain markdown on other channels, with an optional always-on pointer for OpenClaw's Agent Guidance plugin. Bundled skills now go to OpenClaw's shared skills folder, so every agent has them, not only main; `npm run skills:install` installs or refreshes them, and the installer, setup and the updater run it. See docs/AGENT-MARKERS.md
- The status bar shows when the open session last had a heartbeat ("last heartbeat 20m ago"), and heartbeat tool calls no longer show as rows in the chat; what a heartbeat says still shows
- The divider between the chat and the workspace panel moves with the Left and Right arrow keys, Home and End once it has focus
- `TRUSTED_PROXY_HEADER` tells the rate limiter which forwarding header your reverse proxy sets: `x-forwarded-for` (the default) or `x-real-ip`, which reads only `X-Real-IP` and ignores an `X-Forwarded-For` sent by the client, for proxies that set only `X-Real-IP`. See docs/CONFIGURATION.md

### Changed
- The Workbench Night command palette shows the first 30 matches in each large group. Choose Show more to reach the next results by keyboard or touch. File name lookup uses the selected agent's workspace and indicates when the list is incomplete.
- The Hermes sidecar now rejects relative `HERMES_SIDECAR_STATE_DIR` values. [Use the absolute path to your existing store](docs/HERMES.md#keep-existing-state-when-upgrading) before restarting. The default is unchanged.
- New agent lists every model the Gateway offers, not only those named in the OpenClaw config, and its Thinking select offers the levels of the model picked. `GET /api/gateway/models` asks the Gateway's `models.list` and falls back to the config when the Gateway cannot answer. See docs/API.md
- The model pickers (the chat header, New agent and the cron dialog) read every model as `<Harness> - <Model name>`, with an alias after it as a hint: `Claude Code - Claude Opus 5.5 (opus)`, `Codex - GPT-6 Luna`, `Antigravity - Gemini 4 Neon`, `OpenCode Go - GPT-6 Luna`. A name that two harnesses offer (Claude Haiku 5.5, GPT-6 Luna, GPT-5.6 Luna) no longer reads the same twice. The harness is the Gateway's agent runtime for the model, or the provider when the runtime is OpenClaw's built-in loop; a catalog without runtimes shows the provider. On a phone the header's model button shows the model alone, and its tooltip has the whole text. Choosing an option still sets the exact `provider/model`. `GET /api/gateway/models` rows gain `name`, `providerName` and `runtime`. See docs/API.md
- The optional Agent Guidance pointer (`skills/nerve-rich-output/agent-guidance/nerve-rendering.md`) tells agents in Nerve to put a choice to the user with `ask_user`, so it opens the question dock, instead of listing the options in their reply. Agents had been writing such questions as plain numbered lists, so the dock never opened. It also says how to load the tool when it is deferred (`tool_search`, or `mcp__openclaw__ask_user` through `ToolSearch` in the Claude CLI). Installs that copied the file need to copy it again. See docs/AGENT-MARKERS.md
- The question dock shows the agent's recommended option with a Recommended badge. OpenClaw asks agents to end that option's label with "(Recommended)"; the dock shows the label without it, and the answer still carries the label as the agent wrote it. The transcript summary names the answer without the suffix too
- The usage panel offers Today, 7 days and 30 days (default 30 days) and counts spend the way OpenClaw does. The panel's total counts only what is billed per token, and the top bar's Usage button carries no figure. A provider on a plan (a `claude-cli` runtime, or one the Gateway reports with a plan and quota windows, such as ChatGPT Plus) shows its tokens instead, with the API-price estimate in its detail and one note under the list, and its estimate stays out of the total. Totals are marked short while OpenClaw refreshes its usage cache or when messages have no price, and a Gateway failure is said in words instead of reading as $0. Spend per provider no longer shows per-provider error counts, which the Gateway does not keep; the footer shows the fleet's error count. See docs/API.md
- Plan limits come from the Gateway's `usage.status`, so OpenAI's 5 hour and weekly windows show on any host once OpenClaw is signed in to ChatGPT, with no `~/.codex` needed, and every window the Gateway reports (such as model-scoped ones) is listed. The Claude CLI and `~/.codex` stay as fallbacks only when the Gateway has no windows for that provider, and a provider with no source at all hides its limits section
- The Claude CLI fallback finds `claude` the way a login shell does (`CLAUDE_BIN`, `~/.local/bin`, npm, pnpm, Volta, Bun, Yarn, nvm, fnm, asdf, mise, then the login shell), runs in `~/.nerve/claude-usage` instead of `/tmp`, and fails at once with the reason (not installed, first-run setup not finished, not signed in, no plan usage). It no longer starts a CLI that never finished its first-run setup, so Nerve cannot be what first-starts it
- The usage panel opens with the plan limits, fixed above the date range, because they are what stops work. Each subscription (Claude, then OpenAI) has its plan name and one row per window: the used figure ("84% used"), the state in words ("high" from 80%, "critical" from 95%, "limit reached" at 100%), the reset as a countdown within the day ("resets in 2h 14m") or a date beyond it, and a meter under the row. A reading held over after failed refreshes says how old it is ("last reading 5m ago"), and opening a provider's row no longer repeats its windows
- Switching between agent chats is several times faster: a chat opened before shows its messages at once while it reads again, a chat opened for the first time reads its newest messages first, and the read starts when the pointer rests on a row
- In the Agents panel a live row's pane now says what the work is. It is one element that morphs on springs: an 8x8 square that turns while the agent thinks, a 6px pill that stretches with the token rate while it writes, and a narrow bar with a gauge that fills over each tool call and pops when the next call starts. Waiting on you, failed and idle keep the 10x14 pane. The row's meta names the tool and what it is doing (`read  reading src/types.ts`), the pane's accessible name says Thinking, Writing or Running with the tool, and the text swaps without ever showing the old and new words together. Reduced motion and performance mode hold each shape still. Each row's name now sits 4px further right, the same for every row
- The wordmark reads `nerve` in lowercase IBM Plex Mono in every theme, the same lockup as nerve.zone and the docs. The face is self-hosted, so it no longer depends on Google Fonts (PR #444)
- The composer's attach button reads Attach photos or files, on desktop and phones. On a phone the system picker offers the camera where the phone supports it (some Android versions show only the gallery and files, so take the photo in the camera app and attach it from the gallery)
- Performance mode also turns off view transitions, counting numbers and the background grain
- An empty `SSL_PORT=` keeps HTTPS off even when `certs/` holds a certificate, and setup writes it empty in modes without Nerve's own HTTPS (local, or Tailscale Serve pointed at the HTTP port), so leftover certificates no longer open an HTTPS port. An `.env` with no `SSL_PORT` line still starts HTTPS on 3443 when the certificates exist, as before. Setup's Tailscale IP mode also offers HTTPS now. See docs/CONFIGURATION.md

### Fixed
- In Workbench Night, a reply you can see clears its unread badge, its Desk entry and the "New since you left" divider together, and a repeated completion notice no longer marks it unread again after you switch chats
- A chat set to Persistent effort shows Persistent in the effort picker, also after a reload, instead of the Ultra its model would inherit. A chat with no setting of its own still shows the inherited level
- The session list stays current across reconnects: a change that arrives while the list first loads no longer leaves a chat out or shows the wrong run as active. With a gateway that sends roster updates the list follows them live; other gateways are still polled
- Stop on a task in the Desk or the task drawer stops the run that card shows, not a newer run that started for the same task after you opened it. When the gateway does not confirm the stop, the ended run says its agent may still be working. `POST /api/kanban/tasks/:id/abort` takes the optional `expectedRunKey`. See docs/API.md
- A session's details card closes as soon as the pointer leaves its row (it still opens after half a second), and Escape, a cancelled pointer or the window losing focus close it too, so it no longer stays over other agents' rows
- In Workbench Night, opening another session for the same agent now shows the conversation even when a file was in front. Editor tabs distinguish files with matching names and keep a file named `chat` separate from the conversation.
- In Workbench Night, retrying a task save after an edit in another tab preserves independently added prerequisites. Nerve checks that the task and newly selected prerequisites still refer to the original records.
- The Workbench Night palette keeps a memory selected when search data refreshes and keeps results within reach on short screens.
- Recent chats can open while the session list loads. When you return to a chat, completed replies appear without waiting for a full history refresh.
- A chat on a native-agent model that OpenClaw publishes no effort levels for, such as `Antigravity - Gemini 4 Neon`, no longer shows its effort as "off". OpenClaw 2026.12.2 gives such a session the generic `off` to `high` ladder with `off` as its default, but a level set there never reaches the agent, which keeps its own effort. The chat header's effort control now reads Auto and is unavailable, with the reason as its tooltip ("Antigravity chooses its own effort"), and sends no thinking level for that model. New agent does the same for its Thinking select and spawns without a level. Models that publish levels, including a native agent's once OpenClaw publishes them, keep the control as it was
- Picking a native-agent model such as `Antigravity - Gemini 4 Neon` in the chat header switches the chat to it. OpenClaw finds a native agent's models separately for each agent, and only once that agent's catalog is asked for, but the header asked for the default agent's catalog, so a pick in another agent's chat failed with `Unknown provider "acp-antigravity"`. The header now loads the open room's agent's catalog (`GET /api/gateway/models?agentId=`), asks again a few seconds after the first load, and when the gateway still does not know the provider, asks for the agent's catalog and retries the switch for up to ten seconds before saying so. If the agent cannot run under the chat's permissions, it asks to use the agent's native permissions for that chat, as the Control UI does; any other refusal is shown with a button to start a new chat on the model. A refused pick no longer falls back to the same name on another harness, and no fallback moves a chat onto a native agent. See docs/API.md
- Approving a task in review approves the result you looked at. The Desk and the task drawer send the task version they showed; if a worker sent a newer result back to review in the meantime (for example during the Desk's undo window), the approval is refused with "The task changed since you reviewed it", the task stays in review and the board reloads. `POST /api/kanban/tasks/:id/approve` takes the optional `version`; callers that leave it out work as before (#475). See docs/API.md
- A session running a model's twin on another harness (Claude Haiku 5.5 on OpenCode Go while Claude Code's is the primary) no longer reads as the primary model in the header, and the header keeps the model that was picked instead of switching to the twin after a few seconds
- The diff and file views show a file's text exactly as written: a literal `&lt;` or `&amp;` in a file no longer turns into `<` or `&`
- Opening another chat within seconds of picking a model or effort shows that chat's own model and effort in the header
- An agent whose id has an underscore (such as `code_reviewer`) opens its workspace, memory and files instead of getting 400
- A new agent's workspace folder is named with the rule the gateway uses for agent ids (underscores kept), so `code_reviewer` gets `workspace-code_reviewer` instead of `workspace-code-reviewer`
- Approving a Kanban update proposal that moves a running card out of In Progress ends its run and stops the agent, as a manual move does
- The installer's closing box shows the address the browser must use, the first `ALLOWED_ORIGINS` entry, so a Tailscale IP install connects instead of loading a page that never reaches the gateway
- Rerunning `install.sh` on a Mac no longer reports local changes because of the installer's own `start.sh`, so non-interactive reruns no longer abort
- A remote gateway named in `GATEWAY_URL` connects without a `WS_ALLOWED_HOSTS` entry, so `install.sh --gateway-url ... --skip-setup` gives a working chat
- Ctrl+C in the installer's setup wizard stops the install. A wizard that fails no longer ends in "Nerve installed!": its reason shows and the installer says the gateway token was never verified
- `install.sh --gateway-url` and `--gateway-token` reach the setup wizard, which tests and writes that gateway with that token instead of the local default
- A send the Gateway refuses keeps its text and screenshots in the composer, with the reason, in the room it was sent from; anything typed meanwhile is kept after it
- Sending while scrolled up follows your message to the end of the chat, and your own message no longer counts as unread
- Several phone photos picked at once attach, and one that is too large is named while the others stay attached
- Pasting cells from Excel or Numbers, or a slide, pastes the text instead of a picture of it; files copied in Finder still attach
- Coming back to a room while the agent writes shows the reply from its first word instead of from the middle of a sentence
- An open subagent room that has finished is no longer read every 3 seconds for as long as it stays open
- Chat search looks in every message the client holds, not only the 50 on screen, and Search older reads back for a reply that is not loaded yet
- Edits and writes of files that contain a code fence keep their diff and file preview
- After a footnote or anchor click, later replies with the same footnote or heading no longer pull the chat to it, and a reload opens at the newest message
- A file deleted under an open tab shows as deleted, and saving that tab no longer brings the file back without asking
- Renaming or moving an open file no longer locks its tab or reloads it over unsaved edits
- The changed-on-disk notice belongs to its tab: it names the file, acts on that file only, stays until you choose, and comes back after switching agents
- Open tabs and the open folders of the file tree catch up after the event stream reconnects, for example after a laptop wakes or Nerve restarts
- Closing a tab with unsaved edits asks to Save, Discard or Cancel, and reloading the page asks too while any file has unsaved edits
- An agent's change inside an expanded folder no longer empties its expanded subfolders, and a closed folder lists its contents fresh when it opens
- New or regenerated images, PDFs, video and audio appear in the file tree, and an open viewer shows the new version
- The Config tab follows SOUL.md and the other workspace files on disk, so Edit no longer starts from an old copy and Save no longer writes it over the agent's change
- Clicking an idle agent's row asks about unsaved workspace edits based on the current state, not the state when the row last drew
- On a phone, picking a session in the top bar's Sessions panel closes the panel
- Escape closes Settings first when it is open over a top bar panel
- A subagent from the spawn dialog that is stopped, times out or is interrupted no longer wakes its parent an hour later with a false "timed out" report
- A failed first connect says why, and the automatic connect keeps trying until the gateway is back
- Opening Nerve at an address that is not on its allowed list, such as a tailnet name or a `.local` name, says the address is probably not on Nerve's allowed list and to add it to `ALLOWED_ORIGINS`, instead of "WebSocket error" under a gateway URL that is right
- Videos and large downloads stream over Nerve's own HTTPS port instead of loading whole into memory first
- Hybrid dictation no longer waits indefinitely for the server after the browser's recognition restarted: it sends the browser text after 15 seconds
- The sound switch is named "Sounds and spoken replies", since it also turns reading replies aloud on and off
- A failed run in an agent's main chat shows on the Desk as failing
- "Since you looked" catches up after a night away with the tab left open
- An inline reply that finished while the phone slept or the connection dropped shows the agent's answer instead of "No word from the agent for 90 seconds"
- A question answered from the Desk stays there with the agent's reply until dismissed, and a parked question comes back at its time however old it is
- Abort on a task also stops the agent's session, instead of leaving it working with its result thrown away
- Tasks that were running when Nerve restarted pick up their run again and finish, instead of staying In Progress for good
- The Crons tab and its badge refresh while the tab is open
- Hang up in the Android app's call notification ends the call at once instead of reloading Nerve, and dictating a message no longer starts a call with its notification, earpiece and screen-off. App 0.1.8
- Back at Chat leaves the Android app after an answered call, instead of reloading Nerve once for each call. App 0.1.8
- When Nerve cannot be reached, the Android app shows its own "Is Tailscale on?" screen with Open Tailscale and Try again, and Try again still answers the call that opened the app. App 0.1.8
- An agent call rings once with Nerve open in the Android app: the phone's ringtone plays without the web ringtone over it, and Silence, Answer and Decline in the call sheet stop the phone's ringtone too. App 0.1.8
- On vibrate, an agent call keeps vibrating on phones whose system haptics cut a vibration short, such as the Nothing Phone, instead of buzzing once. App 0.1.8
- Send works on a phone while the agent answers, as Enter does at a desk, and a message sent mid-reply keeps the reply that is streaming on screen and shows it once
- With browser uploads off, the attach refusal points at the file browser's Add to chat when workspace references are on
- Removing an attached file clears the "too large for one message" mark it caused
- A dropped frame after a reconnect or gateway restart still triggers a recovery read
- The model header keeps the model picked for a room after switching rooms or reloading
- Hovering a line, area or candle chart shows the point's label instead of "01 Jan '70"
- A bar list with a long title, unit or note is cut to its limit instead of falling back to raw JSON
- Diffs and file previews keep their colour through multi-line comments and strings, and text, console, output and log code blocks stay plain instead of being coloured by a guessed language
- Typing in chat search no longer redraws every message on each key
- Cmd/Ctrl+F on the Desk and in Tasks opens the browser's find instead of the hidden chat search
- Unassigned tasks run with a shell: they launch like assigned ones, under the gateway's default agent, and report into its main chat when they finish (the HTTP spawn path they used denied shell tools)
- Moving a running card out of In Progress ends its run and asks the agent to stop, instead of showing it Running for good
- A large board or several open tabs polling the task list no longer block creating a task, and a hidden Tasks tab stops polling
- Saving an edit to a task in a custom column keeps it there, and configured column titles show as typed
- A search or filter with no matching tasks says "No tasks match" with Clear filters
- A proposal that fails to approve or reject says why on its row, and an update proposal shows its task and the new values
- The cron channel picker reads the OpenClaw config wherever it lives, with comments or trailing commas, and a failed read is not remembered as "no channels"
- Clearing a custom wake phrase clears it, and Voice phrases saves only after the stored phrases were read
- The "English-only model" warning follows the model chosen, and the Voice phrases dialog no longer promises an English fallback for send and cancel
- A repeated spoken line uses the Edge, Xiaomi or Qwen voice just chosen, not the cached old one
- The usage panel shows the Claude weekly reset and the OpenAI plan name, and a failed usage read shows no "$0.00"
- Claude plan limits read through the Claude CLI show when its usage screen has only a weekly window, or when Claude Code opens with a startup notice: Nerve reads the screen as it is drawn and closes the notice with Esc before asking. A reset time given in another time zone is read in that zone, and a usage screen Nerve cannot read says so instead of showing no limits
- Settings > Notifications in the Android app says calls ring through the app
- A rename, move, delete or restore updates only the folders it touched, without a Loading flash, and a renamed open folder stays open
- An open tab ends on the last write of a quick burst of writes
- A file over 1 MB says it is too large to open, with no Retry that cannot work
- Saving a memory section keeps the lines the agent added while it was open: the editor says the section changed and offers Reload, which keeps the edits until the section has loaded
- A memory typed on several lines stays one memory, and Delete works after an earlier memory error
- A daily note written without `## ` sections shows as one entry and opens in the editor
- The Config tab asks about unsaved changes only when the text changed
- The Skills tab lists the skills of the agent picked
- The Skills tab lists a remote gateway's skills when Nerve's machine has no `openclaw` CLI. It asks the gateway's `skills.status`, where it used to fail with a 502 (PR #584)
- Mark seen on one device is seen on every device
- Today's failing count agrees with the board once failures are marked seen, and the day summary leaves seen failures out
- "N tasks done" counts the tasks that reached done today since the last look, and on a phone jumps to them in Today
- A chat the summaries could not read is asked for again after five minutes, or at once when Nerve reconnects, with no Refresh
- Bring back puts the item straight back in Waiting on you
- No connect form flashes on load
- A dropped gateway reconnects at once when the network comes back, the page is shown again or a gateway restart succeeds, and Reconnect in Settings works while it retries
- A signed-out or expired session brings up the login page, and a session in use no longer ends 30 days after sign-in
- A writing agent's pill stretches and its row count climbs with the text it streams, holding until the real total arrives
- The cockpit no longer re-renders on every streamed frame, and a finished turn reads the session list twice instead of three times
- A new agent gets its opening task under the id the gateway gave it, and a name that is already an agent is refused
- An answered agent call whose voice line fails tells the agent to send its details as a message
- A failed update on macOS points at Nerve's own log, nerve.log
- Standalone setup prints a start command that works and asks for another port when the chosen one is taken
- Setup no longer adds `sessions_spawn` to the gateway's `gateway.tools.allow` or restarts the gateway for it. Nerve no longer calls that tool, and OpenClaw's security audit flags the entry. An entry an earlier setup added is left alone; you can remove it
- Standalone setup on a Nerve the installer set up as a service ends with the command that restarts the service, instead of `npm run prod`, which failed against the running service and left the new settings unused
- Escape closes the dialog, drawer, menu or picker in front of it. A global shortcut caught every Escape first, so none of them closed on it, and pressing Escape while an agent replied stopped the reply instead. Escape now stops a reply only from Chat, when nothing else used the key, and Escape out of input history keeps the draft
- On Windows and Linux, Ctrl+C copies without stopping a streaming reply. Only Apple keyboards, where copy is Cmd+C, keep Ctrl+C as a stop key
- An agent's question from last night, or from before 04:00, still waits on the Desk in the morning. Questions were read only from chats active since 04:00, so they dropped off Waiting on you, and a question parked with Later never came back. Waiting on you now looks three days back; Today stays day-bound
- A second Enter while a message with files is still going out no longer sends the files again and starts a second run
- An agent writing a file you are editing no longer replaces your unsaved edits. The tab keeps them and offers Keep mine, which now really saves your version, or Reload
- On a Linux install whose system service runs as a user other than root, the updater restarts the service through `sudo -n`, and when that would need a password it stops before changing anything and prints the command to use. It used to fail the restart, fail the rollback's restart too and end in "Rollback failed". The Update dialog now hands out a command that works there. Both apply from the update after this one; see Updating from 1.6.0 above
- The task drawer shows the task as it is now: after Execute, Approve, Reject or Abort, when its run finishes, and when another device changes it. It used to keep the state from when it opened and offer the same action again
- Editing a cron that sends its result to a channel keeps the channel and recipient. The edit form opened on "keep it inside Nerve", so saving any change, even just the schedule, switched the sending off
- Opening Nerve in a new browser or on a phone no longer switches speech-to-text back to local Whisper. Each browser pushed its own stored choice to the server on load; the server's choice now wins, and a provider or model picked in Settings is saved to `.env`, so it survives a restart
- Send and cancel phrases fire only when said at the end of a dictation. They matched anywhere, even inside other words, so "cancel the deploy" threw the recording away and a send phrase mid-sentence sent half of it
- Long dictations keep every word when the browser's speech recognition restarts mid-recording. Recognition now restarts for push-to-talk too, earlier words carry over, and hybrid mode sends the recording to the server when the browser missed part of it
- Memory, daily notes, Skills and live file updates work for every agent on current OpenClaw, which lists agents under `agents.entries`. Nerve read only the older `agents.list` and guessed the other agents' folders, which was wrong on many installs
- In the Android app, a call that ended while a newer ring was being dropped no longer keeps ringing, a fallback that ends or times out while the service rings another call restores the service call's ringing id (or finishes it if it ended too), a service call that ends while a fallback rings stops the service ring and leaves the fallback, finishing or ending a call clears only its own fallback notification and a fallback published during that cleanup keeps ringing, Decline on one ringing call no longer sends another call's decline, and a 401 during a forced registration refresh no longer throttles the retry after login. App 0.1.7
- The usage panel and the top bar read $0 with "No usage recorded yet" on current OpenClaw, which keeps transcripts in a per-agent SQLite database and no longer writes the `sessions/*.jsonl` files Nerve scanned. Spend now comes from the Gateway's `sessions.usage`, covers every agent and works when the Gateway runs on another host. Only a Gateway without that method falls back to the file scan. The cumulative high-water mark in `~/.openclaw/token-usage.json` and its `USAGE_FILE` setting are gone
- Claude Code plan limits timed out when the CLI was installed with npm (`~/.npm-global/bin`) and that folder was not on the server's `PATH`, and the check ran the CLI in `/tmp`, marking it as a trusted Claude workspace
- A second call to the same tool in a run now reaches the Agents panel with its own description. The session status skipped an update whose status and tool name were unchanged, so repeated `read` or `exec` calls never showed their new description; a per-run call count now tells the calls apart
- An agent's voice in a call no longer goes silent on Android when media volume is at zero, and the volume keys now change it: UI sounds stay off the shared low-latency output, so the call keeps its own voice-call audio
- Calls show the agent's name (Kim), not its session label (Kim (main)), on the call screen, the incoming-call sheet, missed calls and the Android ring screen, which now uses the Gateway's agent names
- The Crons tab's Run button runs the job through the gateway scheduler (`cron.run`) for every job, as a timer run would. For isolated agent-turn jobs it used to spawn a subagent of Nerve's HTTP caller instead, which had no `exec` and ignored the job's `toolsAllow`, timeout and run history, so a job that needs a shell did nothing. Nerve no longer writes the manual-run ledger; entries from earlier runs still show in the run history. With this change the Run button no longer needs `sessions_spawn` in `gateway.tools.allow`
- Saving a cron job in the edit dialog no longer moves it to the main agent or re-enables it. The dialog keeps the job's own `sessionKey`, `agentId` and enabled state, and the "How it runs" text names the job's agent. A new job still targets the main agent
- A turn that ends in a gateway error says why in the chat. The reason (for example OpenClaw rejecting a plain-text answer to a pending `ask_user` question) used to be dropped, so the message looked silently ignored
- The effort picker lists the thinking levels the session's model actually supports, read from `sessions.list` (`thinkingLevels`), so harness levels such as `max` and `ultra` are offered and preserved instead of being dropped against a fixed five-level list
- A chat opened or reloaded while its agent works shows the run as it stands: the indicator, Stop, the reply so far, its tool calls and the time since the run really started. It used to show only finished messages until the next piece of the reply arrived
- A cron's chat follows its run live instead of showing it only once it is over
- A reply no longer stays on screen as running, with its indicator and half-written text, when the connection dropped just as it finished; Nerve checks the chat, takes the run down and shows the reply once
- The chat keeps following when a chart, image or embed grows after its reply appeared, so it ends in view, and the scroll-to-bottom button no longer appears when you did not scroll
- Images no longer vanish from a chat after switching away and back, including generated images and images in very large messages
- A Claude CLI agent's tool calls show as named tool rows, marked Failed when a call failed, instead of empty reply bubbles and raw "tool result" rows, and a subagent's report shows as "Subagent completed"
- A Claude CLI agent's final replies keep their bubble after switching chats instead of folding into muted narration rows
- A prompt with images or files to a Claude CLI agent shows once, without the upload list and the CLI's image lines, and each image reaches the agent once
- A voice reply is spoken when the Gateway ends the run just before the reply arrives; such replies often stayed silent
- A long voice reply is read to the end, in order, instead of stopping at 5,000 characters or, when it fell back, at 300, and a spoken-reply marker in a message the agent posts directly is spoken too
- Agent names no longer show the placeholder text of a new agent's IDENTITY.md: Nerve uses the Gateway's agent names, then the agent id
- On a phone, dragging through a dropdown menu scrolls it instead of picking the option under your finger, and a menu inside a dialog is no longer cut off
- Dragging a task card onto an empty column, such as Review, drops it there (the column's header included) instead of into a fuller column beside it
- Claude plan limits read through the Claude CLI no longer stop at Claude Code's folder trust prompt, which newer Claude Code opens on No, exit
- Setup turns on password authentication when Nerve is published with Tailscale Serve, and `npm run setup -- --check` warns when Nerve is reachable from other machines with authentication off
- Nerve's server no longer exits when the OpenClaw gateway restarts, which dropped every open browser connection
- A brand-new gateway that has never run a turn works at once: the first message in Chat goes through instead of being refused with "session mutation target is unavailable", and on the Desk the Ask box reaches the main agent and the slots say "Your agent is ready. Ask it something to start." instead of "No agents yet."
- A reload reopens the chat that was open, when it still exists, instead of the main agent's chat, so the next message no longer goes to a different agent
- The effort list changes with a model pick at once, instead of keeping the old model's levels for up to 30 seconds
- The end of the conversation stays in view when the phone keyboard opens, the composer grows or the question dock opens, unless you scrolled up, and the scroll-to-bottom button sits above the composer and the question dock
- When the connection drops while a message goes out, Nerve checks the chat before calling the send failed: a message the gateway recorded shows as sent and its reply arrives as usual; otherwise Nerve says it may have gone through, so it is not sent twice. A message sent while Nerve reconnects stays in the composer instead of leaving a "Not sent" copy in the chat
- The thinking timer keeps counting when you switch chats, or go to the Desk or Tasks and back, instead of starting again at 00:00
- With a Gateway that takes attachments (current OpenClaw), images from the picker, a paste or a drop go in the message like other files, so an agent on another machine can see them. An image over the Gateway's image limit is refused in the composer with the limit named. See docs/CONFIGURATION.md
- Resetting a chat while the agent replies, or switching chats while a send is still going out, no longer puts messages into the other chat or leaves the chat looking busy
- On a phone the question dock scrolls instead of growing past half the screen, and text moved from the composer into a question's answer box shows all its lines
- A chart with data it cannot draw shows a short notice instead of breaking the message, and a TradingView chart follows a theme switch while it is open
- The Desk keeps what it shows while it reads again: answering a question no longer leaves it on "Loading chats." for minutes, and coming back to the Desk no longer blanks it for a few seconds
- The top bar's count is the Desk's count on every view. In Chat and Tasks it used to fall back to a count by agent, so "2 failing, 6 waiting on you" on the Desk read "1 waiting on you" one click away, and a review that became ready or a cron that failed could not be seen from there. Tasks, proposals, crons, approvals and Later are now read in the background while another view is open (no chat is judged there, so no model runs are spent): a chat question the Desk had already read keeps counting until its chat moves, and one asked while you are in Chat counts once the Desk has read it. An unread reply alone no longer adds to "waiting on you" in the top bar; the sidebar still marks it
- An agent waiting on your answer counts once, as waiting on you, on the Desk, in the top bar and in the status bar's running count, and a task whose session failed counts as failing only, not also as working
- The Desk's counts, the top bar and Needs you agree while new items wait behind "N new · Show", the headline reads "Nothing needs you" during the Undo after the last item instead of "Nothing to show", and the Later group counts parked and dismissed items apart ("Later (1) · Dismissed (3)")
- Since you looked also shows when you come back to the Desk from Chat or Tasks after 30 minutes or more, lists new `ask_user` questions, goes away after Mark seen on a single item, and no longer links to items still behind "N new · Show"
- A chat's summary on the Desk follows its latest reply instead of an older turn and ends at a finished sentence instead of "...". A summary that cannot be read again keeps the chat's question in Needs you, with a note that it is behind, instead of dropping it
- The day's summary at the top of the Desk no longer repeats a question or failure that is already settled, counts open `ask_user` questions, gives times in your own time zone, stays within two sentences without cutting off mid-sentence, and recovers by itself after a failed read instead of shimmering for good
- A merged PR in Done today belongs to its own task, not to a later task whose notes mention it
- When one of its sources fails or hangs, the Desk keeps what it last read and says which source is behind, instead of emptying Later and Dismissed, or sitting on "Loading sessions and chats." when the first connect fails
- Offline, the Desk shows one quiet line instead of three stacked notices, stops asking the server (Refresh waits too) and catches up once when the network is back. A hidden tab stops asking for chat summaries, each of which can start a model run, and catches up when it is shown again
- A parked item comes back into Needs you at its time, and the day turns over at 04:00 on the dot, without waiting for the next refresh. Every cron that ran today is listed, not only the first 30, and a task no longer shows twice on a large board
- Nerve opens faster, since views and panels load when first opened, and the Desk no longer stutters while it refreshes: Reply, Later and Dismiss answer at once on a phone
- On the Desk, `g t` moves to Done today, `?` opens the shortcuts on a phone too, 1 to 9 pick an option on the lead question, the board's keys no longer act behind an open dialog or menu, and scrolling to a section follows reduced motion
- Undo on a folded group of requests stays with that group when new requests arrive, on a phone the Desk no longer says all is clear while an Undo is still on screen, and the Later menu opens above the Ask box instead of behind it
- On the Desk, a tight row keeps its kind and pull request number (the sentence gives way first, so no more "Revie..." or "PR #5..."), a running cron shows how long this run has gone instead of its session's age ("10d" on a run that had just started), a failure reads "Cron failed 9m ago · next run 00:41" without saying "failed" twice, and on a phone the lead card's line wraps between its parts instead of being cut, with its four actions on one row
- The Desk's wording: the counts say "4 working" and the panel is Working (no "working slots"), an agent with several things going shows "4 running", the phone's list under the lead card is Also needs you, the working panel says Open chat, "context 44%" and "Replying on CLI", and the chats fold is Chats today. Done today shows no 0 beside the line of cron runs, a parked or dismissed chat question shows its question beside the agent's name, and a question card shows "N still to answer" only when it holds several questions, with the key hint beside Submit
- A task you send back from review runs again with your note and the result you sent back; the agent used to get only the title and description
- A task run that is stopped, times out or is cut by a gateway restart leaves Running at once with the reason, instead of after an hour
- An action Tasks refuses says why in plain words and names the column the task is in, instead of showing `invalid_transition`
- Saving a task that changed while its drawer was open keeps what you typed: the fields you edited keep your text, the rest take the newest values, and a note asks you to save again
- Deleting a running task stops its agent, a drag that meets a newer board says so and reloads the board, and Enter in the Create task dialog's assignee picker picks the agent instead of creating the task
- Changing a cron job's model in the edit dialog keeps its account pin (`@provider:profile`) when the new model is from the same provider, instead of dropping it so the gateway could refuse the job's runs. A model from another provider is refused in the dialog, which says how to change the account with the CLI
- The cron edit dialog shows an interval that is not one of its presets, and a job set to send to a channel no longer saves without one when no channel is set up yet
- In a narrow Agents panel the agent's name keeps its room and the model text gives way first, and the model under an active row is easier to read
- Deleting a big folder in an agent's workspace no longer freezes Nerve on Linux. Each folder gets its own watch (up to 4,000 per workspace, past which the file browser needs a manual refresh), a folder Nerve cannot watch is logged instead of stopping the server, and an agent cloning a repository or installing packages no longer writes a log line for every file. See docs/CONFIGURATION.md
- A folder an agent creates shows in the file tree with its first file
- Memory updates live for a new agent's first MEMORY.md and notes without a restart, and on Linux after an agent rewrites MEMORY.md by replacing the file
- A memory section opens in the editor when the gateway runs on another host
- A save that fails says so on its tab and keeps your edits, with Retry and Dismiss, and a tab that cannot be read again (too large, not allowed) says why instead of keeping the old text without a word
- An image, video, audio or PDF tab whose file is gone shows "File not found" instead of a broken image or an empty player
- After an update, the Android app and pages opened over plain HTTP reload once onto the new build instead of showing "Something went wrong" when you open Tasks, a file or a call
- Fonts loaded from Google show on every visit instead of falling back to system fonts after the first
- Picking a session from the phone's Sessions panel or the command palette while Tasks is open shows it in Chat
- In the command palette, Search messages opens Chat first, Create task opens the new task dialog in Tasks, Connection settings opens the right Settings tab, and the palette fits a phone screen. Cmd+K, Cmd+B and Cmd+F no longer act behind an open dialog
- A network or server error while Nerve checks your sign-in offers Retry instead of the login page, and after a wrong password the cursor goes back to the password field
- On a phone, buttons on the Desk, in the composer, the question dock, the chat header, dialogs and Tasks are at least 44px, Settings' tabs scroll sideways instead of being cut off, the chat header puts Model and Effort on a row of their own so large text no longer clips them, and Reconnect in Settings keeps its label
- The top bar fits tablet widths: below 1024px its Sessions, Workspace and Settings buttons show as icons only, so their labels no longer run into the agent counts
- Code comments and text field borders are easier to see in Night and Daylight, and menus and dialogs cast softer shadows in the light themes
- Voice phrases says when it cannot load the stored phrases, with Retry, instead of only turning Save off, and an API key that fails to save in Settings says why
- During a voice call, dictation and the mic button are off, and the wake word listens again once the call ends. A browser that refuses the microphone no longer restarts speech recognition over and over: Nerve stops and says so
- An agent call that ends while its ring is still on its way no longer rings the Android app afterwards
- The installer no longer hangs installing ffmpeg when it cannot get root; it prints the command to install it yourself
- The installer's Linux service runs under the service user's own group, which no longer has to be named after the user, and on a Mac the installer starts Nerve only once `.env` exists, listing `npm run setup` and the start command otherwise
- Setup's custom network mode with the bind address `0.0.0.0` or `::` asks for the address the browser will use, so `ALLOWED_ORIGINS` and the other access settings name a real address
- `npm run skills:install` leaves an old workspace skill that is a symbolic link in place, with a warning, instead of deleting it, and setup reminds you to run it on the gateway host when the gateway runs elsewhere
- A rollback whose rebuild fails puts the previous `node_modules` back, `--rollback` honors `--no-restart` and checks for a password-free restart first as an update does, and the updater picks `nerve.service` running from the install folder when several units mention nerve. These apply from the update after this one; see Updating from 1.6.0 above

### Removed
- The Events and Agent log panels in the top bar and their Appearance toggles (Show events, Show activity log), along with `GET/POST /api/agentlog`. Both were off by default
- The command palette's Toggle Usage Panel command, which flipped a setting nothing reads

## [1.6.0] - 2026-11-23

### Highlights

**Nerve has a new look.** The interface reads like a building at night. Every agent is a room and every room has a pane: electric blue while the agent works, cantaloupe while work waits on you, red when a run failed, and otherwise the agent family's own colour so you can tell whose room it is at a glance. The operator's surfaces (your turns, the composer, the editors, the login) sit on a warm plate; everything the agent does sits cool. It comes in two families, each dark and light: Workbench (Night and Paper, the default) and Night light (Night and Daylight). The fourteen community themes are retired: a saved light theme opens as Daylight and any other as Workbench Night (PR #391, PR #394).

**Crons work on OpenClaw 2026.9 again.** The Crons tab now talks to the gateway's `cron.*` RPC methods, so the "Tool not available" error from the 1.5.4 known issues is gone. Listing and editing jobs no longer depends on `gateway.tools.allow` (PR #390).

**The transcript keeps up with what really happened.** Runs started from Telegram, Discord or a heartbeat show live on the open session. Replies no longer vanish, repeat or get replaced when history reloads after a reconnect. Internal control turns stay out of the chat, and tool results render as results (PR #374, PR #389, PR #400, PR #403, PR #405, PR #408).

**Setup and the installer are safer to run.** Setup no longer patches or restarts a local OpenClaw when the gateway lives on another host or in a container, or is reached through an SSH tunnel from a machine that runs no OpenClaw; it prints the steps to run on the gateway host instead. When this machine also runs OpenClaw, set `NERVE_GATEWAY_LOCATION=remote` for a tunneled gateway. The installer starts the service, checks that Nerve answers, and says so plainly when it does not (PR #393, PR #416, PR #419, PR #420).

### Added
- Workbench Night and Workbench Paper themes alongside Night and Daylight, with a per-agent identity colour you can pick from a session row (PR #391, PR #394)
- Pin sessions to the top of the agents column; pins are kept per browser (PR #418)
- Rename and delete for every session kind the gateway allows, including channel, direct, thread and ACP sessions (PR #401)
- LaTeX math in chat with KaTeX, inline `$...$` and block `$$...$$` (PR #356)
- Inline maps for standalone Google Maps "Embed a map" links (PR #406)
- The command palette jumps to agents, subagents and cron sessions by name (PR #358)
- A UI sound volume for the wake, send and cancel chimes and the completion ping; text-to-speech is unaffected (PR #399)
- An edge swipe opens the file browser drawer on compact layouts (PR #398)
- A performance mode that stills the logo, slows the clock ticks and pauses decorative animation (PR #387)
- Day dividers in the transcript, an empty-room note, and tool rows that say what the tool did (PR #391)
- Diffs for Codex `apply_patch` edits, including deletions and renames (PR #391)
- Images the agent delivers with its reply, proxied from the gateway (PR #391)
- OpenAI Realtime voice as the default OpenAI text-to-speech model; the socket follows `OPENAI_BASE_URL` (PR #391)
- A live horizon behind the composer while the session works, off in performance mode (PR #391)
- The refreshed Nerve mark in the app and the browser tab (PR #391)
- Usage, Agent log and Events panels rebuilt in the new idiom, with per-provider rate limits (PR #391)
- `NERVE_GATEWAY_LOCATION=local|remote` overrides setup's guess about where the gateway runs (PR #420)

### Changed
- The Tasks board, the workspace column (Memory, Crons, Config), the Settings drawer, the login page and every dialog follow the new system; `DESIGN.md` is its source of truth (PR #391)
- The fleet pane, favicon and counts treat a failed run as failed rather than busy, and a reconnect clears statuses that may be stale (PR #391)
- The chat header fits an iPhone SE while the agent works (PR #391)
- Crons use the gateway's `cron.*` RPC methods; only manual runs of isolated agent-turn jobs still go through `sessions_spawn` on `/tools/invoke` (PR #390)
- Setup classifies `GATEWAY_URL` as local or remote. For a remote gateway it leaves this machine's OpenClaw config alone and prints the changes to make on the gateway host. A loopback URL counts as remote when this machine runs no OpenClaw (PR #419, PR #420)
- Non-root installs install and start the service through sudo, the installer waits for `/health` before it reports success, and it exits 2 with next steps when the service step fails or `/health` does not answer. If you decline the service or systemd is not running, it prints the manual start steps and can still exit 0 (PR #393)
- Voice input no longer writes into the composer; the live transcription preview shows under your draft and the draft is kept (PR #417)
- The model picker names the model behind the primary option, and the effort picker shows a readable label for the inherited level (PR #409, PR #413)
- Markdown, the code editor, diff and preview highlighting and the Kanban quick view load on demand, cutting the initial bundle from 962 kB to 373 kB (PR #387)
- The WebSocket relay and the event stream bound what they buffer per client and close a client that falls too far behind (PR #387)
- File tree listings are paged, so very large directories load in parts instead of all at once (PR #357)
- With a remote proxy in front of a local one, list both in `TRUSTED_PROXIES`, or every client behind the remote proxy shares one rate-limit bucket (PR #428)

### Fixed
- The Crons tab loads and saves jobs on OpenClaw 2026.9 (PR #390)
- Final replies are kept when a hidden heartbeat turn follows them (PR #389)
- Internal control turns (`NO_REPLY`, `HEARTBEAT_OK`, compaction and memory-flush status rows) no longer show as chat bubbles (PR #374)
- History recovery after a reconnect anchors on transcript ids, so it no longer replaces or repeats the transcript, and messages that were not sent yet are kept (PR #400)
- A live final that arrives late no longer shows the reply twice (PR #403, fixes #376)
- A deleted session no longer comes back from an older refresh, and session rows carry the run status (PR #404)
- Runs started outside Nerve show their replies and the working state on the open session without a refresh (PR #405)
- Replies in channel and direct sessions are labelled with the agent's name, not the other person's (PR #407)
- Tool calls run from code-mode exec scripts render as tool results instead of leaking their internal markers (PR #408)
- Send errors, reset results and failed history reads show their text (PR #410)
- Chat search opens collapsed rows and waits for lazily rendered text so the match is visible (PR #414, PR #415)
- Deleting a root agent row the gateway refuses to delete no longer wipes its child sessions first (PR #392)
- The hidden-session list stops looking for a `sessions.json` that current OpenClaw no longer writes, which logged an error every 30 seconds (PR #421)
- Older images in a chat's history load again on current OpenClaw: the server downloads omitted images from the gateway by artifact id, and `/api/sessions/media` serves only raster image types (PR #429)
- The Claude Code plan limits in the usage panel load on macOS again: node-pty 1.1.0 installs its `spawn-helper` without the execute bit, and Nerve now sets it before running the Claude CLI (PR #433)
- When the GitHub release lookup fails, the updater and the version check find the newest release tag on the remote again instead of only local tags (PR #434)
- In Tailscale Serve mode, setup uses the Serve endpoint that forwards to Nerve instead of the first one listed, so another app served through Tailscale Serve no longer ends up in `ALLOWED_ORIGINS` in place of Nerve's own origin (PR #435)
- Setup allows the `https://` origin in Network and tailnet IP modes when HTTPS is on, so the WebSocket is no longer refused with 403 (PR #424)
- A rate-limited login says "Too many attempts. Try again in N seconds." instead of "Unable to connect to server" (PR #425)
- The updater rolls back when the service restart command fails, and the Update dialog says which failures roll back (PR #426)
- Behind a reverse proxy, the client address is read from the right of `X-Forwarded-For`, the server's gateway token is injected only toward the gateway in `GATEWAY_URL`, and raw SVG files from the file browser carry a sandboxing Content-Security-Policy (PR #428)
- Setup keeps the `.env` settings it does not manage when it rewrites the file, unless you choose Start fresh (PR #427)
- The installer escapes paths in the generated systemd unit and launchd plist, and refuses the few paths they cannot hold before touching a running service (PR #416, fixes #396)
- Valid workspace files are no longer rejected on macOS, where the temp directory sits behind a symlink (PR #388)
- A failed asset request is no longer cached by the browser for a year (PR #388)
- A background session that finishes plays one completion ping, not two (PR #388)
- The wake-word listener starts on load when it is enabled and allowed (PR #387)

### Removed
- The Classic skin and the fourteen community themes (PR #391)

### Security
- Dependencies with published advisories are updated within their version ranges: hono 4.13.21 (fixes in the cookie, CORS, body limit, SSE and router code Nerve uses), @hono/node-server 1.19.19, ws 8.23.0, zod 4.6.7, DOMPurify 3.5.0 and Vite 7.3.8

### Documentation
- Every doc under `docs/`, `CONTRIBUTING.md` and the Kanban skill checked against the current code: every API route documented, every environment variable the server reads covered, and the install, deployment, Tailscale and troubleshooting guides matched to today's installer and setup (PR #423)
- The README is rewritten for the new look, with fresh desktop and phone screenshots (PR #430)

## [1.5.4] - 2026-10-06

### Highlights

**Nerve connects to current OpenClaw again.** OpenClaw gateways now require connect protocol v4, so Nerve 1.5.3 failed with "Auth failed: protocol mismatch". The browser and server connections both negotiate v4 now (PR #367, fixes #361, #368, #380).

**Replies stream live again on OpenClaw 2026.9.** Replies no longer freeze after the first few characters, interim replies show up in order while the agent is still working, and ordinary event traffic no longer triggers repeated history reloads mid-stream (#334).

### Added
- Slash command autocomplete in chat, with grouping and argument hints (PR #322)
- Markdown rendering for Kanban task descriptions and results (PR #352)

### Fixed
- Gateway connections negotiate protocol v4, which current OpenClaw gateways require (PR #367)
- Chat streaming follows the protocol v4 delta contract, so replies render live instead of jumping to the full text at the end (#334)
- Interim replies sent mid-turn appear before the final answer instead of after it, and are no longer dropped during history reconciliation (#334)
- The thinking state starts as soon as a run begins on gateways that no longer send a `started` chat event (#334)
- Exec approval requests appear in the agent log again, matching the gateway's `exec.approval.requested` event
- `npm run setup` no longer crashes when the gateway token is stored as a SecretRef, and resolves env and file references where it can (#379)
- Setup respects `OPENCLAW_CONFIG_PATH` and adds a remote `GATEWAY_URL` host to `WS_ALLOWED_HOSTS` automatically (PR #316, PR #350)
- Connections recover cleanly when a reload interrupts the handshake (PR #326)
- Local Whisper uses the Vulkan GPU backend on Linux, with cgroup-aware thread counts and an ICD manifest fallback (PR #319, PR #348)
- Invalid transcript costs no longer skew usage totals (PR #317)
- Mobile dropdowns no longer click through to the element underneath (PR #310)
- The file browser has a mobile fallback for PDFs (PR #315)

### Known issues
- On OpenClaw 2026.9 the Crons tab cannot load, because the gateway's HTTP tool endpoint denies the automations tool by default. A fix is planned for 1.6.0.

### Documentation
- Clarified the remote deployment topology and added `next` branch install instructions (PR #205, PR #332)

## [1.5.3] - 2026-04-21

### Highlights

**Workspace context is much more usable inside chat.** Nerve can now add files and directories to chat, open rendered markdown documents in-app, and follow configurable workspace path links and aliases directly from messages or docs (PR #239, PR #248, PR #271, PR #273, PR #288).

**File browsing works better on real devices.** The file browser now supports in-app PDF viewing, moves compact actions into kebab menus, and handles touch long-press context menus more reliably on mobile (PR #254, PR #299, PR #303, PR #307).

**Session visibility got less confusing.** Spawned child sessions survive refreshes, channel sessions show up in the agent sidebar, root agent labels derive more reliably from identity, and orphaned agent sessions no longer disappear from the tree (PR #226, PR #236, PR #259, PR #297).

**Uploads and shell controls got cleaner.** The paperclip is now the primary upload flow, attachments use a canonical upload reference contract, and the command palette has clearer launchers and visibility toggles across desktop and mobile layouts (PR #229, PR #231, PR #291, PR #292, PR #293).

### Added
- In-app PDF viewing with file type checks in the file browser (PR #254)
- An in-app bead viewer with context-safe bead links (PR #275)
- Configurable workspace path links plus `CHAT_PATH_LINKS` alias mapping for chat references (PR #239, PR #288)
- File-tree actions to add individual files or whole directories to chat (PR #271, PR #273)
- A hidden-workspace-entries toggle for the workspace panel (PR #274)
- Support for adaptive thinking selection in the UI (PR #302)

### Changed
- The paperclip is now the primary upload entry point in chat (PR #231)
- Workspace markdown documents now render in a dedicated navigable document view instead of forcing raw file reads (PR #248)
- Compact file-browser actions now live behind kebab menus to reduce accidental taps and visual noise (PR #307)
- The command palette now has clearer launchers, mobile entry points, and visibility controls (PR #291, PR #292, PR #293)
- Built-in Kanban can now be disabled from settings while remaining enabled by default for existing installs (PR #242)
- The updater now surfaces a copy-paste command during update flows for easier manual recovery (PR #295)

### Fixed
- Spawned child sessions now remain visible after refresh instead of disappearing from the sidebar (PR #226)
- Uploaded user images now survive history reconciliation correctly (PR #220)
- The workspace watcher again refreshes config changes and restores workspace labels correctly (PR #261, PR #284)
- Local chat path link configuration now self-heals safer defaults, and inline workspace references replay correctly after follow-up renders (PR #267, PR #285)
- Session roots now derive stable labels from identity, keep inherited effort labels after reload, and continue showing channel and orphaned sessions in the sidebar (PR #236, PR #257, PR #259, PR #297)
- Kanban assigned execution now falls back to the full session list when needed instead of dropping valid targets (PR #287)
- Panel dividers stay interactive when the sidebar is collapsed, and resizable panel lint regressions are cleaned up (PR #281, PR #289)
- ArrowUp history recall, untrusted system event parsing, and nested edit diff rendering all behave correctly in chat again (PR #278, PR #280, PR #308)
- The server-side upload config endpoint is available again, and subagent lifecycle handling now lives on the server for more reliable spawn cleanup (PR #247, PR #265)
- Tailscale serve docs and examples now use valid command syntax again (PR #276, PR #277)

### Documentation
- Refreshed local setup wording in the README to better match current install expectations

## [1.5.2] - 2026-03-30

### Highlights

**Kanban execution now matches the real session tree.** Assigned tasks launch as real child sessions beneath the selected assignee root, task completion and failures report back to the parent root, and background root notifications no longer misfire while those updates land (PR #198).

**Remote and hybrid installs are less brittle.** Nerve now supports remote-gateway installation up front via `--gateway-url`, resolves gateway RPC origins from public config for remote workspace access, and explains missing cron capability with a clear remediation path instead of a dead-end warning (PR #181, PR #197, PR #200).

**Session and agent state are less misleading.** The model picker now reflects the active OpenClaw config, duplicate root-agent creation correctly registers suffixed agents in `openclaw.json`, direct-message sessions nest under the correct agent root, and the main root label stays canonical (PR #174, PR #185, PR #192, PR #196).

**Docs and setup guidance caught back up to reality.** AI setup docs landed, setup now prints the right deployment guide links, and stale operator docs were refreshed to match the current runtime and installer behavior (PR #179, PR #182, PR #191).

### Added
- Installer support for `--gateway-url` so Nerve can target a remote gateway from first boot (PR #181)
- AI agent setup docs and a raw install contract for agent-driven installs (PR #182)
- A dedicated `GET /api/kanban/tasks/:id` endpoint for direct Kanban task lookup by id (PR #176)
- An assignee picker for Kanban task forms so users no longer need to enter raw assignee values manually (PR #203)
- Support for custom board column keys via board config (PR #173)
- Shebang-based syntax highlighting for extensionless executable files (PR #190)

### Changed
- Setup now prints deployment guide links after configuration so operators can jump straight to the right topology docs (PR #179)
- Setup now ensures `sessions_spawn` is allowlisted alongside the other required gateway tools for Kanban execution on current OpenClaw builds (PR #159)
- Model selection now comes from the active OpenClaw config instead of Nerve-side fallback lists (PR #174)
- Chat input helper text now points users at the command palette more clearly (PR #175)

### Fixed
- Skills API parsing now falls back to structured stderr JSON output when tools emit machine-readable results there (PR #161)
- Sidebar session tree cleanup: only real roots are shown, direct-message sessions nest under their owning agent root, and `agent:main:main` always renders with a canonical label (PR #177, PR #185, PR #196)
- Session selection click targets are more forgiving thanks to a small hover delay that reduces accidental steals while moving through the tree (PR #187)
- Duplicate root-agent creation now registers the correct suffixed agent in `openclaw.json` so config, workspace, and session roots stay aligned (PR #192)
- Assigned Kanban tasks now launch as real child sessions, clean up orphaned child sessions on partial launch failures, and report completion back to the parent root that owns the work (PR #198)
- Background top-level root updates now set unread state correctly and only ping on terminal events (PR #198)
- Remote-workspace gateway RPC now derives its request origin from public config instead of hardcoded loopback values, fixing hybrid/cloud `origin not allowed` failures (PR #200)

### Documentation
- Added AI setup docs and refreshed stale repo docs so installation, deployment, configuration, and troubleshooting guidance line up with the current runtime (PR #182, PR #191)

## [1.5.1] - 2026-03-25

### Fixed
- Restored the browser websocket auth identity to `webchat-ui` so remote deployments do not trip the gateway's stricter Control UI device-identity requirement on non-secure page origins. This fixes the 1.5.0 login failure reported by users connecting to remote gateway endpoints from plain remote HTTP Nerve pages.

## [1.5.0] - 2026-03-25

### Highlights

**Workspace context now follows the owning top-level agent**. File browser state, Memory, Config, and Skills now switch with the selected top-level agent instead of leaking across agents, and dirty editor tabs now block cross-agent switches with an explicit save / discard / cancel choice (PR #123).

**Agent runtime flows got tighter**. Subagents can now choose whether they stay visible after one-shot runs, subagent deletion is more reliable, the model catalog waits longer on cold starts so configured Codex and other models are more likely to appear in the spawn dialog, and remote or sandboxed workspace access now falls back cleanly through the gateway when local filesystem access is unavailable (PR #119, PR #120, PR #124, PR #145).

**Voice and readability both moved forward**. Xiaomi MiMo joins as a first-class TTS provider, the new global font size control now reaches more of the UI, and small-screen inputs keep a fixed 16px size to avoid mobile auto-zoom regressions (PR #128, PR #129, PR #130).

**Installer, setup, and execution hardening all moved up a notch**. Tailscale setup now supports distinct IP and Serve flows, wake word is disabled on mobile web, setup defaults are stricter around device approval and can infer the agent name from local metadata, and kanban reruns now keep stable identifiers without stale completion state leaking across runs (PR #116, PR #118, PR #122, PR #141, PR #143, PR #151).

**Workspace navigation got smoother**. Markdown and chat workspace path references can now resolve and reveal files safely in the file browser, with follow-up fixes for missing-path semantics and refreshed open handlers (PR #148, PR #149).

### Added
- Tailscale IP and Tailscale Serve setup flows in the installer, with matching installer-step documentation (PR #116)
- An **After run** selector for one-shot subagents, with **Keep** and **Delete** cleanup options (PR #120)
- **Font size setting** in Appearance settings, adjustable from 10px to 24px via dropdown, stored in `localStorage`, and applied instantly via a CSS custom property (PR #128)
- **Xiaomi MiMo** as a first-class TTS provider, including API key plumbing, server-side synthesis support, and Audio settings controls for model, voice, and style (PR #129)
- **Gateway RPC fallback for remote and sandboxed workspace access**, including a sandboxed-workspace notice in the Memory panel when local filesystem access is unavailable (PR #145)
- **Safe workspace path resolve and reveal** from markdown and chat references into the file browser (PR #148)

### Changed
- Workspace scope is now derived from the owning top-level agent, including when viewing subagent sessions (PR #123)
- File browser tabs, selection state, drafts, Memory, Config, and Skills now persist per top-level agent instead of globally (PR #123)
- Cross-agent workspace switches now show **Save and switch**, **Discard and switch**, or **Cancel** when dirty editor tabs exist (PR #123)
- Model catalog fetches now allow a longer cold-start timeout before giving up, so configured Codex and other models appear more reliably in the spawn dialog (PR #124)
- Mobile web now disables wake word and points users to manual mic activation instead (PR #118)
- Right sidebar resizing now allows a narrower minimum width (PR #122)
- Cron list and dialog typography now fully follows the global font size system, with the remaining fixed pixel sizes converted to `rem` units (PR #130)
- Setup defaults now infer `AGENT_NAME` from local identity metadata when the value is not already explicitly set (PR #151)

### Fixed
- Subagent session deletion no longer fails on the Nerve side when the gateway closes a proxied WebSocket normally during delete flows (PR #119)
- Agent-scoped workspace switching no longer leaks same-path editor state, save toasts, watcher refreshes, or async file reads across top-level agents (PR #123)
- Tailscale origin handling is more robust during setup and follow-up gateway patching (PR #116)
- Small-screen text inputs now stay at 16px so mobile browsers do not auto-zoom the composer and settings controls after font size changes (PR #130)
- Older top-level agent chats stay visible in the sidebar instead of disappearing once they fall outside the recent-activity query window (PR #134)
- Kanban runtime data now lives under `${NERVE_DATA_DIR:-~/.nerve}/kanban`, and legacy installs automatically migrate data from old `server-dist/data/kanban` or `server/data/kanban` locations on first run (PR #135)
- Setup no longer attempts to approve malformed pending device request IDs, and gateway auth validation now uses a working token probe during defaults and check flows (PR #141)
- Kanban run completion now accepts stable child identifiers, ignores stale client `run` patches, stops stale pollers after reruns, and normalizes spawn session aliases consistently (PR #143)
- Remote and sandboxed workspace gateway fallback now authenticates correctly with device identity in real OpenShell-style deployments (PR #145)
- Workspace path resolve now returns `404` for safe missing targets, and markdown file-link handlers refresh when workspace path callbacks change (PR #149)

### Documentation
- Added a dedicated Tailscale guide for existing installs, linked from the docs index and configuration docs (PR #117)
- Refreshed the API, architecture, configuration, troubleshooting, and changelog docs to match agent-scoped workspace behavior and newer gateway and file APIs (PR #126)
- Rewrote the README around current positioning, capabilities, install flow, and embedded demo video, with follow-up formatting and video asset fixes (PR #136)

---

## [1.4.9] — 2026-03-18

### Highlights

**Multi-agent support expanded** — Nerve now supports multiple top-level agents, making multi-agent workflows less awkward and more flexible (PR #111).

**Installer and startup flow hardened** — setup and service startup are now more resilient around edge cases and failure paths (PR #115).

**UX got a broad polish pass** — cron runs, session surfacing, mobile responsiveness, and chat chrome all got tighter and more usable on real screens (PR #112, PR #113, PR #114).

### Added
- Custom workspace root support via `FILE_BROWSER_ROOT` (PR #92, thanks @jamesjmartin)
- Server-side token injection for trusted clients (PR #109, thanks @jamesjmartin)
- Support for multiple top-level agents (PR #111)

### Changed
- File browser now collapses responsively on mobile layouts (PR #96, thanks @jamesjmartin)
- Shell, responsive layout, and Kanban UX refined (PR #108)
- Cron runs, session surfacing, and general UX polished (PR #112)
- Mobile responsiveness and connect dialog behavior hardened (PR #113)
- Mobile chat header toggle added for smaller screens (PR #114)
- Installer edge cases and service startup paths hardened (PR #115)
- Composer actions aligned to the textarea baseline
- Docs refreshed for the current gateway auth flow

### Fixed
- Inotify exhaustion prevented, with better WebSocket reconnect and subagent visibility (PR #102, thanks @DerrickBarra)
- Invalid paths evicted from the file tree cache (PR #105, thanks @jamesjmartin)
- Session model transcript 404s avoided (PR #107, thanks @DerrickBarra)
- Gateway trust boundary and connection auto-connect behavior corrected
- Infinite reconnect loops on auth failure prevented
- `Ctrl+B` shortcut handling restored
- `install.sh` execute permission restored
- Connect dialog overflow fixed on smaller screens
- Markdown list markers restored in chat bubbles
- Operator messages now render right-aligned in chat while keeping message text left-aligned

---

## [1.4.8] — 2026-03-04

### Highlights

**Voice input overhauled** — Free voice input modes improved with better finalization, shortened wake/send chimes, and reduced mic delay from 800ms to 370ms to stop clipping the first word. English phrase fallback no longer bleeds into non-English sessions.

**Kanban skill bundled** — `nerve-kanban` skill now auto-installs during setup. Agents can use the kanban skill to manage the Nerve task board directly: create tasks, move columns, update status, all through natural conversation.

### Added
- Bundled `nerve-kanban` skill with auto-install during setup (PR #83)
- Improved free voice input modes and finalization (PR #80)

### Fixed
- File browser no longer overwrites dirty editor content when re-opening an already-open file (PR #85)
- Infinite scroll no longer stalls after loading older messages (PR #86)
- `groupToolMessages` and `mergeFinalMessages` no longer mutate shared React state objects (PR #86)
- Chat message sends use atomic state updates to prevent race conditions with streaming events (PR #86)
- Stale WebSocket `onclose` handlers no longer kill active connections during reconnect (PR #87)
- TTS voice flag resets on session switch, preventing phantom auto-speak in new sessions (PR #88)
- TTS config fetch/save now checks response status before parsing JSON (PR #88)
- TTS audio fetch includes credentials for cookie-based auth (PR #88)
- Voice phrase editor uses stable keys instead of array indices, fixing stale input values on delete (PR #88)
- ConfirmDialog Enter key no longer fires confirm when Cancel is focused (PR #89)
- Dockerfile and Makefile syntax highlighting works correctly in the file browser (PR #89)
- Theme switch no longer reloads the highlight.js stylesheet redundantly (PR #89)
- Updater rollback now completes before releasing the lock (PR #90)
- `.env` parser strips surrounding quotes from values (PR #90)
- Image compression rejects oversized output instead of silently exceeding the WebSocket payload limit (PR #90)
- Kanban drag-and-drop no longer crashes if a task is deleted by a concurrent refresh (PR #90)
- Duplicate task execution is rejected with 409 instead of spawning a second agent session (PR #90)
- Shortened wake and send voice chimes and reduced post-wake mic delay from 800ms to 370ms to prevent first-word clipping (PR #91)
- File browser wrapper has proper height constraint for vertical scroll (PR #84)
- Kanban config migration backfills missing fields (PR #82)
- English phrase fallback no longer merges into non-English sessions (PR #81)

---

## [1.4.7] — 2026-03-03

### Changed
- Added a **Live Transcription Preview** toggle in Audio settings so browser interim transcript rendering can be enabled/disabled per user (PR #78)
- Fresh defaults for local Whisper STT now use multilingual `base` across installer, server fallback, and fresh UI state (PR #78)
- Installer Whisper bootstrap now resolves and normalizes `WHISPER_MODEL` from `.env` (supports quotes/comments/aliases like `tiny`, `base`, `small` and `.en` variants) (PR #78)

### Fixed
- Edge TTS voice now auto-switches on language change and validates language-compatible voice overrides to prevent language/voice mismatch (PR #78)
- English custom `en-*` Edge voice overrides are preserved during auto-reconcile; server-side English override detection is now gender-aware (PR #78)
- Local Whisper model management now cancels stale model downloads and syncs active server model state on startup (PR #79)

---

## [1.4.6] — 2026-03-03

### Added
- Live interim transcription preview in chat input during voice recording (PR #75)
- OpenAI TTS voice options expanded to all 13 supported voices (PR #72)
- Voice interaction sounds upgraded from oscillator beeps to custom MP3 effects (PR #70)

### Changed
- System notifications in chat now render as collapsible strips (PR #69)
- Kanban task IDs and session labels are now human-readable (PR #67)

### Fixed
- Voice audio playback quality improvements (PR #74)
- Chat panel remains mounted during tab switches to avoid voice/session disruption (PR #71)
- Chat keydown handling now safely guards IME composition input (PR #68)

---

## [1.4.5] — 2026-03-01

### Added
- **Task board** with full kanban workflow: drag-and-drop, agent execution, proposals, SSE live updates, board configuration, and audit log (PR #61)
- **Gateway restart button** in the top bar for one-click gateway restarts (PR #49 by @jamesjmartin)
- **File browser operations**: rename, move, trash, and restore files from the workspace panel (PR #44)
- Deployment guides for three topology scenarios: localhost, LAN/tailnet, and public cloud (PR #60)
- Updater now resolves the latest published GitHub release instead of defaulting to master HEAD (PR #45)

### Fixed
- Server build (`build:server`) now included in `npm run build`; `npm run prod` runs both builds (PR #47 by @jamesjmartin)
- Memory collapse toggle: first click to expand no longer silently ignored due to key mismatch and nullish default (PR #62 by @jamesjmartin)
- Kanban board columns scroll vertically when tasks overflow viewport (PR #63)
- Switching TTS provider no longer sends the previous provider's model ID, which caused 400 errors

### Contributors
- **@jamesjmartin** -- build fix (#47), gateway restart button (#49), memory toggle fix (#62)

---

## [1.4.3] — 2026-02-27

### Added
- Update-available badge in status bar with server-side version check (PR #31)
- Cron UX rework: "When done" framing, auto-detected channels, context-aware placeholders (PR #32)
- WS proxy and SSE connections tagged with unique IDs for structured logging
- WS keepalive pings (30s) prevent silent connection drops during idle
- Connection close logs include duration and message counts
- Installer detects port conflicts before writing config (closes #38)

### Fixed
- Gateway token removed as login password, login-only scrypt hash (PR #33)
- Login rate limit tightened to 5 req/min (PR #33)
- Server refuses to start network-exposed without auth (PR #33)
- WS proxy path/port validation prevents proxying to arbitrary hosts (PR #33)
- TTS fallback now works for non-Latin scripts (PR #33)
- WS proxy challenge-nonce timing race causing failed device identity injection
- Config mutations via typed updateConfig() instead of unsafe direct writes
- ChatContext render loops from unmemoized hook return values
- AudioContext singleton prevents competing audio contexts during voice input
- STT sync race where recognition started before audio context was ready
- Gateway reconnect no longer killed by stale keepalive state
- Installer traps for cleanup, build rollback on failure
- Cron delivery-only failures show warning instead of error (PR #32)

### Changed
- ChatContext split into 4 composable hooks (useChatMessages, useChatStreaming, useChatRecovery, useChatTTS)
- Normalized config references across .env.example, README, and CONFIGURATION.md

---

## [1.4.0] — 2026-02-26

### Added
- **`nerve update` command** — git-based updater with automatic rollback. Supports `--dry-run`, `--version`, `--rollback`, `--no-restart`, and `--verbose` flags. See [docs/UPDATING.md](docs/UPDATING.md).
- Memory filenames are no longer restricted to `YYYY-MM-DD.md` format — any safe filename is accepted (PR #29).

### Fixed
- `git checkout` during updates now uses `--force` to handle dirty working trees.
- `/api/version` endpoint is now public (required for updater health checks with auth enabled).

---

## [1.3.0] — 2026-02-18

### Added
- Multilingual voice control across 12 languages: `en`, `zh`, `hi`, `es`, `fr`, `ar`, `bn`, `pt`, `ru`, `ja`, `de`, `tr`.
- Language and phrase APIs for runtime voice configuration:
  - `GET/PUT /api/language`
  - `GET /api/language/support`
  - `GET/PUT /api/transcribe/config`
  - `GET /api/voice-phrases`
  - `GET /api/voice-phrases/status`
  - `GET/PUT /api/voice-phrases/:lang`
- Event-driven realtime chat streaming pipeline (PR #16): direct WebSocket-driven chat updates, reduced transcript polling, and recovery-aware rendering.
- Mutex-protected env writer (`server/lib/env-file.ts`) to serialize `.env` updates.

### Changed
- Voice language is now explicit (auto-detect removed from UI flow).
- Default/fallback language behavior is English (`en`) for missing/invalid values.
- Primary env key is now `NERVE_LANGUAGE` (legacy `LANGUAGE` remains a read fallback).
- Wake phrase behavior is single-primary-phrase per language (custom phrase takes precedence).
- Settings categories are now `Connection`, `Audio`, and `Appearance`.
- Voice phrase overrides now persist as runtime state at `~/.nerve/voice-phrases.json` (configurable via `NERVE_VOICE_PHRASES_PATH`).
- Local STT default model is now multilingual `tiny`.
- Chat rendering now prefers event-first WebSocket updates instead of periodic full-history polling (PR #16).
- Setup/config flow now uses one bundled consent prompt for OpenClaw gateway config patches, including `gateway.tools.allow` updates for cron management (PR #15).
- UI is now fully responsive across desktop, tablet, and mobile with adaptive small-screen navigation and controls (PR #24).

### Fixed
- Unicode-safe stop/cancel matching for non-Latin scripts (removed brittle `\b` behavior).
- Reduced Latin stop-phrase false positives inside larger words.
- Wake phrase edits now apply immediately in-session (no page refresh required).
- Edge TTS SSML locale now derives from selected voice locale (not hardcoded `en-US`).
- Improved 4xx/5xx separation for language/transcribe config update failures.
- Improved voice-phrase modal reliability (load/save error handling and request-abort race handling).
- Accessibility: icon-only remove-phrase controls now include accessible labels.
- `ws-proxy` now enriches `PATH` before `openclaw` CLI calls, fixing restricted RPC methods under nvm/systemd environments (PR #12).
- Session and memory row actions are now reliably accessible on touch devices (no hover-only dependency) (PR #24).

### Documentation
- Updated API, architecture, configuration, troubleshooting, installer notes, and README to match multilingual voice behavior and runtime config.
- Removed internal planning notes from public docs.
