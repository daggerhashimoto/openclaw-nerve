# Architecture

Nerve is a local-first web cockpit for OpenClaw agents: chat, voice input, TTS, workspace files, crons, a task board and fleet monitoring in the browser. The browser talks to the OpenClaw gateway over a WebSocket that the Nerve server proxies. Some surfaces also depend on whether the Nerve server can read the agent workspace on its own filesystem.

For UI design rules (color, type, the parts, motion, words), see [DESIGN.md](../DESIGN.md). This document covers code structure and data flow only.

## System diagram

```
┌──────────────────────────────────────────────────────────────────┐
│  Browser (React SPA)                                             │
│                                                                  │
│  ┌──────────┐ ┌──────────┐ ┌───────────┐ ┌────────┐ ┌─────────┐  │
│  │ Chat     │ │ Sessions │ │ Workspace │ │ Kanban │ │ Files   │  │
│  └────┬─────┘ └────┬─────┘ └─────┬─────┘ └───┬────┘ └────┬────┘  │
│       │            │             │           │           │       │
│  ┌────┴────────────┴─────────────┴───────────┴───────────┴────┐  │
│  │  React contexts: Gateway, Settings, Session, Chat          │  │
│  └──────────────┬──────────────────────────────┬──────────────┘  │
│                 │ WebSocket (/ws)              │ fetch /api/*,   │
│                 │                              │ SSE /api/events │
└─────────────────┼──────────────────────────────┼─────────────────┘
                  │                              │
┌─────────────────┼──────────────────────────────┼─────────────────┐
│  Nerve server (Hono on Node.js)                │                 │
│                 │                              │                 │
│  ┌──────────────┴──────────────┐  ┌────────────┴──────────────┐  │
│  │ WebSocket proxy             │  │ REST API + SSE            │  │
│  │ (server/lib/ws-proxy.ts)    │  │ (server/routes/*)         │  │
│  │ origin + auth check,        │  │ middleware stack,         │  │
│  │ Ed25519 device identity,    │  │ static dist/ + SPA        │  │
│  │ gateway token injection     │  │ fallback                  │  │
│  └──────────────┬──────────────┘  └────────────┬──────────────┘  │
│                 │                              │                 │
│                 │   ┌──────────────────────────┴──────────────┐  │
│                 │   │ Gateway RPC client, HTTP tool client,   │  │
│                 │   │ kanban store, file watcher, TTS / STT   │  │
│                 │   │ services, usage tracking                │  │
│                 │   └──────────────────────────┬──────────────┘  │
└─────────────────┼──────────────────────────────┼─────────────────┘
                  │ WS                           │ WS RPC + HTTP
                  └──────────────┬───────────────┘
                     ┌───────────┴───────────────┐
                     │  OpenClaw gateway         │
                     │  (default                 │
                     │   ws://127.0.0.1:18789,   │
                     │   may be remote)          │
                     └───────────────────────────┘
```

## Locality model

Nerve has three boundaries, and each can be local or remote:

1. Browser ↔ Nerve server
2. Nerve server ↔ OpenClaw gateway
3. Nerve server ↔ agent workspace filesystem

Chat only needs the first two. Full workspace behaviour also needs the third: Nerve must be able to read the same workspace directories the agents use. That holds in deployment A and usually in same-host deployment C. It does not hold in deployment B, or in split-host deployment C, unless you mount or replicate the workspace onto the Nerve host.

| Boundary | Local case | Remote case |
|----------|------------|-------------|
| Browser ↔ Nerve | Loopback browsers are trusted for gateway token injection when auth is off | Use `NERVE_AUTH=true`. Authenticated sessions still get server-side token injection for the configured gateway |
| Nerve ↔ gateway | Default. Minimal config, loopback origin | Needs the gateway's `controlUi.allowedOrigins`, and sometimes `NERVE_PUBLIC_ORIGIN` so server-side RPC presents the real browser-facing origin |
| Nerve ↔ workspace | Full file browser, file mutations, raw previews, file watchers | Gateway RPC fallback (`agents.files.*`) on specific routes only. Partial, not full parity |

### Remote workspace fallback

When the workspace directory is not on the Nerve host (`server/lib/workspace-detect.ts`), routes fall back as follows:

| Surface | Local workspace | Remote workspace |
|---------|-----------------|------------------|
| Allowlisted config files (`SOUL.md`, `TOOLS.md`, `IDENTITY.md`, `USER.md`, `AGENTS.md`, `HEARTBEAT.md`, `CHAT_PATH_LINKS.json`) | Local read and write | Gateway read and write, top-level files only |
| File tree | Full nested tree with paging | Top-level listing only |
| Text file read and write | Any allowed path | Top-level text files only |
| Rename, move, trash, restore, path resolve | Supported | `501` with `Not supported for remote workspaces` |
| Raw image and binary preview (`/api/files/raw`) | Supported | `404`, not available |
| Memory | `MEMORY.md` plus daily files under `memory/` | `MEMORY.md` only |
| Skills | `openclaw skills list --json --agent <id>` | No gateway fallback |

Open tabs send their agent and source (`local` or `gateway`) on every save, including **Keep mine**. `PUT /api/files/write` checks that location again and returns 412 if it changed. A new file without a prior source or timestamp can bootstrap a local workspace unless `NERVE_WORKSPACE_REMOTE=true`.

## Frontend

React 19, TypeScript, Vite 7 and Tailwind CSS v4. The `@/` import alias maps to `src/`.

### Entry and shell

- `src/main.tsx` applies the stored theme before the first render, starts capturing the install prompt, registers the production service worker (see [PWA.md](./PWA.md)), then mounts `ErrorBoundary → StrictMode → BackNavigationProvider → AuthGate`. `BackNavigationProvider` (`src/pwa/`) owns Android hardware back for every `useBackHandler` below it.
- `src/features/auth/AuthGate.tsx` checks `/api/auth/status`. It shows a loading mark, the login page, or the app wrapped in its providers: `GatewayProvider → SettingsProvider → SessionProvider → QuestionsProvider → ChatProvider → App`. `QuestionsProvider` keeps the agents' `ask_user` questions for every session.
- `src/App.tsx` is the layout and wiring layer. It owns the view mode (`attention`, `chat` or `kanban`, which the top bar calls Tasks), keyboard shortcuts, the command palette, the connect dialog, the reconnect banner ("Signal lost. Reconnecting..."), the dialogs for reset, gateway restart, workspace switch and spawn, and the agent-call surfaces: the incoming-call sheet, the missed-calls button in the top bar and the voice call overlay. It also mounts the service worker's `UpdateNotice` and `PushSubscriptionSync`.

The view mode is saved in `localStorage` (`nerve:viewMode`). The Desk is the landing view: a page load with nothing saved opens on it, and so does the first load in a browser that has not opened it before, whatever mode was saved (`getInitialViewMode` in `src/features/attention/initialViewMode.ts`). After that the saved mode wins, with a saved Tasks falling back to Chat while the board is hidden. Entry links (`/?view=attention`, `/attention`, `/session/<key>`, ...) pick the view as well ([PWA.md](./PWA.md#entry-links)).

Layout, left to right: the Files column (it steps aside where there is no room; on compact layouts it is a drawer that also opens with a swipe from the left edge), the chat column (`TabbedContentArea`: the chat plus open file and bead tabs), and the side panel (`WorkspacePanel`) with the tabs Agents, Memory, Crons, Tasks and Config. The top bar and the status bar stand above and below. The Desk and Tasks each replace the columns as a full view (`fullAreaView`); the chat stays mounted underneath so a dictation in progress survives a switch. The Desk is imported with the shell and stays mounted once it has been shown. A question or a command that waits for the operator opens inside the message box of its chat (`MessageBox`). Settings, the command palette, the session list, the workspace panel, the voice call overlay and the Kanban view are lazy-loaded, the first four inside `PanelErrorBoundary`.

### Contexts

| Context | File | Responsibilities |
|---------|------|------------------|
| `GatewayContext` | `src/contexts/GatewayContext.tsx` | Wraps `useWebSocket`: connection state, `connect`/`disconnect`, `rpc()` (with a per-request timeout), the attachment limits the Gateway advertised at connect (`attachmentPolicy`), event fan-out through `subscribe()`, model and thinking from the `status` RPC. `viewerEpoch` says when what is kept of the gateway may no longer be this viewer's: it moves on a connect or disconnect by the operator, when the gateway refuses the connection, and when the line comes back with other rights, but not on a plain drop. Saves the gateway URL and token in `localStorage` (`oc-config`) |
| `SettingsContext` | `src/contexts/SettingsContext.tsx` | UI sounds and their volume, TTS provider and model, STT provider, input mode and model, wake word, panel ratio, theme, font, font sizes, panel visibility toggles, performance mode, and the status bar system resources toggle. Persists to `localStorage`; STT provider and model changes are also sent to the server, and on load the browser adopts the server's STT provider and model |
| `SessionContext` | `src/contexts/SessionContext.tsx` | Session list (`sessions.list` RPC plus `/api/sessions/hidden`), per-session agent status (`IDLE`, `THINKING`, `STREAMING`, `DONE`, `ERROR`), busy and unread state, and session actions: spawn, rename, delete, abort. The rows outlive a dropped line: they stay on screen, without this viewer's rights in them and marked `sessionsStale`, until the first list of the new connection replaces them all, and until then every session action refuses; a message still goes out, since it takes nothing from a row. They go at once when `viewerEpoch` moves |
| `ChatContext` | `src/contexts/ChatContext.tsx` | Run state and gateway event handling for the open session. Composes `useChatMessages` (message buffer, history read in pages, infinite scroll; see [Chat history](#chat-history)), `useChatStreaming` (stream rendering, processing stage, the wait for a failing model (`lib/runRetry`), the time of the run's last real frame, activity log), `useChatRecovery` (reconnect and gap recovery) and `useChatTTS` (spoken replies, completion sounds). The fields that change with every streamed frame (stream, processing stage, last event time, activity log, current tool) sit in a second context: App reads `useChatState()` without them and only the chat panel reads `useChatStream()`; `useChat()` returns both |

Contexts subscribe to gateway events with `GatewayContext.subscribe()`. `SessionContext` tracks `agent` and `chat` events to drive status; `ChatContext` renders the open session's stream and subscribes to that session with `sessions.messages.subscribe` so runs started outside Nerve (a channel message, a heartbeat) appear too.

### Feature modules (`src/features/`)

Each feature keeps its components, hooks, types and pure logic together. Many expose an `index.ts` barrel.

| Directory | What lives there |
|-----------|------------------|
| `approvals/` | What waits for an OK. `ApprovalControls` draws a command (`CommandOk`, whole, Allow once locked until its end was in view) or a plugin's request (`PluginOk`, reviewed before it can be allowed), `useCommandOk` sends a decision at once, for a chat and the page of its task, and `useChatApprovals` has what waits in one chat. The lists themselves are `attention/execApprovals` and `attention/useNativeApprovals`, each read once for every view |
| `attention/` | The Desk (its code keeps the page's first name, Attention), where the app opens: one board ordered by whose turn it is (Failing, Waiting on you, Working, Done). `AttentionView` renders what `buildBoard` and `buildAttention` derive; `facade/` draws one row of hourly cells per agent and `today/` the day digest. `useAttentionSources` polls tasks and proposals every 5 s and crons every 60 s while the view is active, and the board also reads the session context and the gateway's exec approvals (`execApprovals`). `useAttentionSummaries` and `today/useDaySummary` read `/api/attention/summaries` and `/api/attention/day-summary`, `facade/useAgentActivity` reads `/api/attention/activity`, and `useLater` keeps parked items through `/api/attention/later`. The operator's actions go through `useAttentionActions` and `deferredActions` (an undo window before the request leaves); `useInlineReplies` sends replies and Ask box prompts into sessions; `useBoardKeys` and `triage` carry keyboard triage. Design rules are in the Desk section of [DESIGN.md](../DESIGN.md) |
| `auth/` | `AuthGate`, `LoginPage`, `useAuth` (reads `/api/auth/status` at load, exposes `login`/`logout`, and `showLoginIfSessionEnded`, which asks again and switches to the login page when the session is gone) |
| `beads/` | Bead viewer tabs: `links.ts` parses bead links in markdown, `useBeadDetail` fetches `/api/beads/:id`, `BeadViewerTab` renders the bead |
| `calls/` | Agent calls on the operator's side: `useIncomingCalls` keeps the ringing request, a short "ended" flash and the missed list in step with `/api/calls` (an initial read, the `call.incoming` and `call.updated` SSE events, and a re-read each time the stream connects), and runs deep-link and service-worker answer or decline actions (`deepLink`). `IncomingCallSheet` is the sheet that rings (`tones` and `ringWindow`; `nativeRing` leaves the ringing to the Android app when it rings itself), `MissedCallsButton` the top bar's missed list, `opening` the context an answered or returned call starts with. The server side is [Agent calls](./API.md#agent-calls) |
| `charts/` | `extractCharts` parses `[chart:{...}]` markers; `InlineChart` routes them to lazy renderers (see below) |
| `chat/` | `ChatPanel` puts a chat together: `ChatHeader`, `SearchBar` + `useMessageSearch`, the transcript with its `Ruler`, and `MessageBox` (everything below the transcript). `transcript/` draws the conversation as ruled turns and reads no chat of its own: `Transcript` takes a chat's messages, `TurnList` its turns, both with an `env` (names, links), a `run`, a `plan` and what the chat `waits` for, and with `form="pane"` for a narrow column. In it, `turns` builds turns out of rows, `steps` the steps behind an answer, `planSteps` puts them under the steps of the agent's plan, `callTimes` keeps how long watched calls took, `useReadingPlace` holds the text still while anything around it changes, `rulerMarks` and `useMessagePins` serve the ruler. `groups` puts turns into groups of about 12 that the browser skips as a whole while they are out of view (`content-visibility`); only the turns of the last group rest one by one, because what rests inside something at rest wakes up too late to keep the text still. `HandedChat` is the card of a chat this one started, `ProcessList` the background commands, `useSteadyEnv` keeps `env` the same object so that a long chat is not drawn again for every word. `DiffBlock` (in `DiffView`) draws the changes of one file: of an edit (`DiffView`) and of a diff somebody wrote (`patch`, used by the Markdown renderer for `diff` fences). `FileContentView` and `ImageLightbox` show files and pictures. `operations/` holds pure logic with no React: `loadHistory`, `sendMessage`, `streamEventHandler` (classifies gateway frames, including protocol v4 `status` and `deltaText`), `historyPaging` (the room's transcript as raw entries read in pages, united with every read), `mergeRecoveredTail` (`keepUnsentMessages`, which keeps unsent prompts on top of the transcript), `realtimeState`, `heartbeatRuns`. `box/` holds the parts of the message box: `needs` gathers what a chat waits for, `boxState` says what the box is for, `InputBar` (beside it) is the uncontrolled field with its bar, and the rest draws questions, OKs, a failed run, a task to review, waiting messages, files, slash commands and the model and effort menus. `components/` holds the chat header, `RunClock`, `RetryTurn`, plus `useModelEffort` (the choice of model and effort) The files of a draft belong to the draft (`composerDrafts.ts`), not to the composer on screen: `box/attachmentWork.ts` makes each one ready or says why not, one try at a time, and `fileHold()` in `box/attachmentWords.ts` is the one check that keeps a message back until all of them are. |
| `command-palette/` | `CommandPalette` and `commands.ts`: app commands (`createCommands`) and jump-to-agent or session entries (`createSessionCommands`) |
| `connect/` | `ConnectDialog`, prefilled from `/api/connect-defaults` |
| `dashboard/` | `TokenUsage`, `useLimits` (Claude Code and Codex limits, polled every 60 s) |
| `file-browser/` | `FileTreePanel` (virtualised rows), `useFileTree` with `utils/fetchTreeListing` (follows the server's `nextCursor` paging), `useOpenFiles` (tabs, save with mtime conflict detection), `TabbedContentArea`, lazy `FileEditor` (CodeMirror 6), `MarkdownDocumentView`, `ImageViewer`, `PdfViewer`, `MediaViewer` (video and audio), `hooks/useEdgeSwipeToOpen` |
| `kanban/` | `KanbanPanel` (the view), `KanbanBoard`/`KanbanColumn`/`KanbanCard`, `page/TaskPage` (one task), `NewTaskCard`, `Proposals`, `TasksTab` with `TaskLane` (the same board as one column, the Tasks tab of the side panel). `useTaskBoard` joins the reads of `useKanban` with the moves of `useTaskMoves`; what a move does is the plain module `lib/moves.ts`. A card is carried by `useKanbanDragDrop` (`@dnd-kit` for when and with what) and `lib/carry.ts` (the card itself), and `lib/places.ts` says where it would land on lanes side by side, `lib/stack.ts` on lanes on top of each other |
| `markdown/` | `MarkdownRenderer`: `react-markdown` with `remark-gfm`, TeX math through `remarkTexMath` + `rehype-katex`, `<details>` disclosures through `remarkDetails` (the only HTML it reads), `flow` fences through `FlowBlock`, `bars` fences (ranked bar lists with a note and a source chip) through `BarsBlock`, `diff` fences as the changes of each file through `DiffBlock`, `highlight.js` code blocks (sanitised), workspace path links (`inlineReferences`), bead links, and standalone `https://www.google.com/maps/embed?pb=...` links rendered as a map iframe in chat. `CodeBlockActions` adds copy buttons. Everything an agent can write is indexed in [AGENT-MARKERS.md](./AGENT-MARKERS.md) |
| `memory/` | The Memory tab (`MemoryTab`). `notesFile`, `notesEdit` and `notesSearch` read notes, work out the smallest edit and search; `agentNotes` holds each agent's notes and runs its saves in turn; `useMemories` reads them while the tab is in view |
| `questions/` | An agent's `ask_user` questions. `QuestionsProvider` and `useQuestions` listen for the gateway's `question.requested` and `question.resolved` events, recover pending prompts with `question.list` on connect, reconnect and session switch (half-written answers wait by question id over a dropped line and come back with the same question, private ones never), and answer or skip with `question.resolve`. `questionModel` is the pure state and answer payload, `useQuestionControl` drives the question on show and `QuestionControls` draws it, for the message box, a task's page and the Desk (options, own answer, Back, Submit answer, Skip; words written for a question that ended stay for the message box of its chat; an option whose label ends in "(Recommended)", OpenClaw's convention for the agent's pick, says Recommended before its description in place of the suffix and still answers with its label as written), and `questionSummaryRows` keeps what became of an ended prompt in the transcript |
| `scratchpad/` | The operator's notes, in every view. `useScratchpad` is what `App.tsx` needs: the two surfaces' open state and the palette commands. `CaptureDialog` is the note box (Cmd/Ctrl+J), `Pad` the list, beside or over the room on desktop and full screen on a phone. `notesStore` lives outside React: it holds the server's notes, the notes still to be sent and the open edits. A new note goes to `outbox` (IndexedDB) under an ID made on the device and leaves it when the server confirms that ID. `drafts` keeps unsaved text in `localStorage`, which sign-out clears |
| `sessions/` | `SessionList`, `SessionNode`, `SessionInfoPanel`, `SpawnAgentDialog`, `rowNote` (the one thing a row says), `sessionTree` (parent and child tree), `sessionKeys` (session key parsing and types), `pinnedSessions` (pins kept per browser in `localStorage`), `sessionDeletion` (which sessions the gateway refuses to delete), `statusUtils` |
| `settings/` | `SettingsDrawer` with `ConnectionSettings`, `AudioSettings`, `AppearanceSettings`, `VoicePhrasesModal`, and the page of `models/` as a tab; `App` keeps that page's store, so changes nobody saved outlive the drawer |
| `system/` | The host's resources: `HostTab` (the Host tab of Settings), `HostReadout` (the status bar line), `systemResourcesStore` (one shared poll that runs only while a reader is mounted and the page is visible), `Sparkline` and `sparklinePath` (inline SVG, nothing animated), `format` (units and the 85% and 95% levels) |
| `tts/` | `useTTS` (plays `/api/tts` audio; providers `openai`, `replicate`, `edge`, `xiaomi`) and `useTTSConfig` (`/api/tts/config`) |
| `voice/` | `useVoiceInput` (Web Speech API and MediaRecorder, wake word, stop and cancel phrases, server transcription through `/api/transcribe`), `microphone` (one recording at a time, and whose the Shift keys are, when the note box opens over the composer), `audio-feedback` (UI sounds), `wakeWordSupport` |
| `voice-call/` | The browser realtime voice call. `useVoiceCall` owns microphone permission, the server calls (`api`, the `/api/voice-call/*` routes that proxy the gateway's realtime Talk), the WebRTC `realtimeTransport` and the close path; `callMachine` is the pure call state, `readiness` decides whether the gateway can start a call, `VoiceCallOverlay` is the full-screen call and `androidAudioRoute` tells the Android app when a call is up and moves it between earpiece and speaker |
| `workspace/` | `WorkspacePanel`, the side panel with tabs Agents, Memory, Crons, Tasks and Config (Skills is a view under Config), `sidePanelState` (its tab, width and whole window, shared with the frame), `panel/` (the parts and states every tab shares, and `signals`: what waits, for the tabs' lamps and the agents list), hooks `useWorkspaceFile`, `useCrons`, `useSkills`, plus `workspaceScope`, `workspaceSwitchGuard` and `persistedDrafts` |

Chart routing in `InlineChart`:

| Type | Renderer | Use |
|------|----------|-----|
| `tv` | TradingView widget | Live market tickers |
| `line`, `area`, `candle` | Lightweight Charts | Custom time series and OHLC data |
| `bar`, `pie` | Recharts | Categories and proportions |

### Workspace scope rules

The workspace scope follows the owning top-level agent:

- Root sessions use their own agent's workspace.
- Subagent and cron-run sessions inherit the owning top-level agent's workspace.
- A child session never creates its own workspace scope.
- The dirty-file prompt fires only when the owning top-level agent changes.
- Closing an editor tab with unsaved edits asks Save, Discard or Cancel, and Save closes the tab only once the save has gone through. A reload or closing the browser tab asks first while any open file has unsaved edits.
- Memory, Config, Skills, file-browser state and persisted drafts switch per agent. Crons and Kanban stay global.

### Shared code

- `src/components/`: app chrome and shared pieces: `TopBar`, `StatusBar`, `ResizablePanels`, `ContextMeter`, `UpdateBadge`, `ConfirmDialog`, `WorkspaceSwitchDialog`, `ErrorBoundary`, `PanelErrorBoundary`, `NerveLogo`.
- `src/pwa/`, `src/push/` and `src/sw/`: the installed-app layer. `src/pwa/` holds service worker registration and the update state (`register`, `UpdateNotice`), the install prompt (`install`, `InstallAppRow`), Android hardware back (`backNavigation`, `BackNavigationProvider`), entry links (`deepLinks`), the offline state (`online`), sign-out cleanup (`session`) and the check for the Nerve Android app (`nerveAndroid`). `src/push/` is the client side of Web Push (the Settings row, subscribe and unsubscribe, `PushSubscriptionSync`, the contract shared with the worker). `src/sw/` is the worker itself, built by `vite-plugin-pwa`: caching rules (`caching.ts`) and the `push`, `notificationclick` and `pushsubscriptionchange` handlers (`push.ts`). Policy, update flow and the push contract are in [PWA.md](./PWA.md); the Android app is in [ANDROID-APP.md](./ANDROID-APP.md).
- `src/components/ui/`: the parts every screen is built from (`button`, `AgentKey`, `Lamp`, `Steps`, `Options`, `Chip`, `Choice`, `switch`, `input`, `SentenceSetting`, `Menu`, `Popover`, `dialog`, `Toast`, `Table` and others), described in DESIGN.md. `/parts` in a build shows them all.
- `src/styles/`: the type table (`type.css`), motion and stillness (`motion.css`) and the parts' look (`parts.css`), imported by `src/index.css`.
- `src/lib/`: themes (`themes.ts`: Workbench Night, Workbench Paper, Night, Daylight), fonts, the states of a lamp (`paneState.ts`), constants and context-window limits, formatting, times and durations in words (`timeWords.ts`), the letters on agent keys (`agentKeys.ts`), DOMPurify sanitising, `highlight.js` setup, gateway URL comparison, performance mode.
- `src/types.ts`: gateway frame and payload types shared by the client. `src/utils/helpers.ts`: content extraction and tool-call descriptions.
- `src/test/`: Vitest setup and a mock gateway.

### Hooks (`src/hooks/`)

| Hook | Purpose |
|------|---------|
| `useWebSocket` | Gateway WebSocket: connect handshake (protocol v4, keeping the `policy.attachments` limits of each connect reply), RPC with timeouts, event dispatch, reconnect with exponential backoff and jitter (from the second failed reconnect on, each failure also calls `showLoginIfSessionEnded`, since a refused upgrade shows the browser no 401, so a signed-out or expired session would otherwise retry forever), and `retryNow`, which reconnects at once instead (it runs when the browser comes back online, when the page becomes visible and after a successful gateway restart, and does nothing unless the socket is reconnecting); a first connect that closes without completing sets the close reason, or `Gateway unreachable at <url>`, as the connect error |
| `useConnectionManager` | Auto-connect (the connect form stays closed, with the boot mark showing, until the connect fails or there is nothing to connect to by itself; the connect is then retried on the reconnect backoff while the form is up, until the operator connects, edits the form or leaves), official gateway URL resolution from `/api/connect-defaults`, `serverSideAuth` gating, saved credentials; Reconnect in Settings also runs while the socket is reconnecting, to apply a new URL or token |
| `useChatMessages`, `useChatStreaming`, `useChatRecovery`, `useChatTTS` | The four parts of `ChatContext` |
| `useDashboardData` | Token usage while its panel is open and the list of memories while the command palette is, over REST. Passes `memory.changed` on to the Memory tab |
| `useServerEvents` | SSE client for `/api/events` |
| `useGatewayRestart` | Gateway restart confirmation, progress and result notice |
| `useInputHistory` | Up and down arrow history for the composer, stored in `localStorage` |
| `useTabCompletion` | Tab completion in the composer |
| `useKeyboardShortcuts` | Global shortcut registration |

## Backend

Hono on Node.js 22 or later, TypeScript, ES modules.

### Entry points

- `server/index.ts`: validates config and prints the banner, starts the file watchers, the HTTP server, and an HTTPS server when certificates exist. Attaches the WebSocket proxy to both. Handles graceful shutdown on `SIGTERM` and `SIGINT`.
- `server/app.ts`: the Hono app: middleware, route mounting, static files from `dist/`, and the SPA fallback (extensionless paths get `index.html`; missing assets get `404`).

### Middleware

In order, from `server/app.ts`:

| Step | Source | Notes |
|------|--------|-------|
| Error handler | `middleware/error-handler.ts` (`app.onError`) | JSON `{ error }` for `/api/*`, plain text otherwise. Logs stacks outside production |
| Logger | `hono/logger` | Request logging |
| CORS | `hono/cors` + `lib/origin-utils.ts` | Allows loopback origins and `ALLOWED_ORIGINS`. Credentials on. Methods GET, POST, PUT, PATCH, DELETE, OPTIONS |
| Security headers | `middleware/security-headers.ts` | CSP (a route's own policy is kept, as for raw SVG), `X-Frame-Options: SAMEORIGIN`, `nosniff`, referrer policy, HSTS when `NODE_ENV=production`, default `Cache-Control: no-store` |
| Body limit | `hono/body-limit` | `/api/*` only, `config.limits.maxBodyBytes`, `413` when exceeded |
| Auth | `middleware/auth.ts` | With `NERVE_AUTH=true`, requires a valid session cookie on `/api/*`, except the auth endpoints, `/api/version` and `/health`, and hands out a fresh cookie once more than half the session lifetime has passed. Static files pass through; the login gate handles them |
| Compression | `hono/compress` | Skipped for `/api/events` (SSE), `/api/files/raw` and `/api/chat-attachment` |
| Cache headers | `middleware/cache-headers.ts` | API and `/health`: `no-cache`. Hashed assets: immutable for a year. Other static files: `must-revalidate` |

Rate limiting is not global. Routes opt in with presets from `middleware/rate-limit.ts` (sliding window per client IP, method and path; `X-Forwarded-For` trusted only from loopback or `TRUSTED_PROXIES`):

| Preset | Limit per minute | Used by |
|--------|------------------|---------|
| `rateLimitGeneral` | 60 | Most API routes |
| `rateLimitPolling` | 150 | `GET /api/system/resources`, `GET /api/kanban/tasks`, `GET /api/kanban/proposals` (lists several open tabs poll every few seconds) |
| `rateLimitTTS` | 10 | `POST /api/tts` |
| `rateLimitTranscribe` | 30 | `POST /api/transcribe` |
| `rateLimitAuth` | 5 | `POST /api/auth/login` |
| `rateLimitRestart` | 3 | `POST /api/gateway/restart` |

### API routes

Every route file in `server/routes/` is mounted from `server/app.ts`. See [API.md](./API.md) for request and response details.

| File | Routes | Purpose |
|------|--------|---------|
| `health.ts` | `GET /health` | Server status plus a gateway reachability probe |
| `auth.ts` | `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/logout` | Password login with a signed session cookie |
| `connect-defaults.ts` | `GET /api/connect-defaults` | Gateway WS URL, agent name, `authEnabled`, `serverSideAuth`. `token` is always `null` |
| `events.ts` | `GET /api/events`, `POST /api/events/test` (development only) | SSE stream |
| `version.ts`, `version-check.ts` | `GET /api/version`, `GET /api/version/check` | Running version; newer release check (GitHub release, then semver tag) |
| `server-info.ts` | `GET /api/server-info` | Server time, timezone, gateway start time, agent name |
| `system-resources.ts` | `GET /api/system/resources` | The host's CPU, memory, disks, network, processes and temperatures with 15 minutes of history, from one shared sampler. Needs the operator session when `NERVE_AUTH` is on, and never takes an agent token; with auth off, local callers reach it like every other route |
| `gateway.ts` | `GET /api/gateway/models`, `GET /api/gateway/session-info`, `POST /api/gateway/session-patch`, `POST /api/gateway/restart` | The model catalog (the gateway's `models.list` first, the OpenClaw config as fallback), session model and thinking, HTTP model change, gateway restart |
| `model-settings.ts` | `GET`/`POST /api/model-settings` | Every agent's, chat's and cron's model and effort, for Models in Settings. The rules are in `lib/model-settings.ts`; `lib/model-catalog.ts` names the models for it and for `gateway.ts` |
| `sessions.ts` | `GET /api/sessions/hidden`, `GET /api/sessions/runtime`, `GET /api/sessions/:id/model`, `GET /api/sessions/media`, `POST /api/sessions/spawn-subagent` | Hidden cron sessions, model and thinking read from transcripts, transcript images, and a server-side subagent spawn. `hidden` and `runtime` look sessions up in the agent's local `sessions.json`, which current OpenClaw (database-backed) and remote gateways do not provide: `hidden` then returns `storeMissing: true` and `runtime` returns `missing: true`. `media` downloads an omitted image from the gateway by its artifact id, so it works on current OpenClaw. Only a request without an `artifactId` (older OpenClaw) reads `sessions.json`, and a missing file answers `404` |
| `chat-media.ts` | `GET /api/chat-media` | Proxies raster images the gateway hosts for chat replies, so the browser never needs the gateway token |
| `chat-attachment.ts` | `GET /api/chat-attachment`, `GET /api/chat-attachment/status` | Sends back a file that came with a chat prompt (a `media://inbound/<id>` reference), read from the Gateway's media store when it is on this machine; always as a download |
| `channels.ts` | `GET /api/channels` | Messaging channels configured in OpenClaw |
| `crons.ts` | `GET`/`POST /api/crons`, `PATCH`/`DELETE /api/crons/:id`, `POST /api/crons/:id/toggle`, `POST /api/crons/:id/run`, `GET /api/crons/:id/runs` | Cron jobs through the gateway's `cron.*` RPC methods. A manual run uses `cron.run`, so the gateway scheduler runs the job |
| `workspace.ts` | `GET /api/workspace`, `GET`/`PUT /api/workspace/:key` | Allowlisted workspace files per agent |
| `memories.ts` | `GET`/`POST`/`DELETE /api/memories`, `GET`/`PUT /api/memories/text`, `GET`/`PUT /api/memories/section` | Agent-scoped `MEMORY.md` and daily files. New memories are also sent to the gateway's `memory_store` tool (best effort) |
| `file-browser.ts` | `GET /api/files/tree`, `/resolve`, `/read`, `/raw`; `PUT /api/files/write`; `POST /api/files/rename`, `/move`, `/trash`, `/restore` | Workspace file browser. The tree is paged (`limit`, `cursor`, `nextCursor`); writes use mtime conflict detection (`409`) |
| `files.ts` | `GET /api/files` | Serves local image files by path (image types only, traversal blocked) |
| `upload-config.ts`, `upload-reference.ts` | `GET /api/upload-config`, `POST /api/upload-reference/resolve` | Attachment upload mode and limits; turns uploads or workspace paths into canonical workspace references (workspace paths, and every file with a Gateway that advertises no attachment limits; other browser uploads, images included, go to the Gateway in `chat.send`) |
| `beads.ts` | `GET /api/beads/:id` | Bead details through the `bd` CLI (`bd show <id> --json`) |
| `kanban.ts` | `/api/kanban/tasks` (CRUD, `reorder`, `execute`, `complete`, `approve`, `reject`, `abort`), `/api/kanban/proposals` (list, create, `approve`, `reject`), `/api/kanban/config` | Task board. See [Kanban subsystem](#kanban-subsystem) |
| `scratchpad.ts` | `GET`/`POST /api/scratchpad/notes`, `PATCH`/`DELETE /api/scratchpad/notes/:id` | The operator's notes, from `scratchpad-store.ts`. See [Scratchpad](./API.md#scratchpad) |
| `notes.ts` | `GET`/`POST /api/notes`, `POST /api/notes/search`, `GET`/`PATCH`/`DELETE /api/notes/:id` | Agent notes API over `scratchpad-store.ts`, sharing validation and error mapping with `scratchpad.ts` through `note-api.ts` (the agent side accepts `NERVE_NOTES_TOKEN`; delete is operator-only). See [Notes (agent API)](./API.md#notes-agent-api) |
| `skills.ts` | `GET /api/skills` | `openclaw skills list --json --agent <id>` for the selected agent |
| `tokens.ts` | `GET /api/tokens` | Token and spend totals for Today, 7 days or 30 days, from the Gateway's `sessions.usage` (every agent, any host). Only a Gateway without that method falls back to scanning `.jsonl` transcripts |
| `tts.ts` | `POST /api/tts`, `GET`/`PUT /api/tts/config` | Speech synthesis and voice config |
| `transcribe.ts` | `POST /api/transcribe`, `GET`/`PUT /api/transcribe/config`, `GET`/`PUT /api/language`, `GET /api/language/support` | Speech-to-text, STT config, language and provider support |
| `voice-phrases.ts` | `GET /api/voice-phrases`, `GET /api/voice-phrases/status`, `GET`/`PUT /api/voice-phrases/:lang` | Wake, stop and cancel phrases per language |
| `api-keys.ts` | `GET`/`PUT /api/keys` | Which API keys are set; writes keys to `.env` |
| `claude-code-limits.ts`, `codex-limits.ts` | `GET /api/claude-code-limits`, `GET /api/codex-limits` | Plan limits from the Gateway's `usage.status` (cached 1 minute). Only when it reports none: Claude limits from the `claude` CLI in a PTY, OpenAI limits from the local Codex CLI. Those fallbacks are cached 5 minutes |
| `attention.ts` | `POST /api/attention/summaries`, `POST /api/attention/day-summary`, `GET /api/attention/activity`, `GET`/`POST`/`DELETE /api/attention/later`, `GET`/`POST /api/attention/seen` | Desk thread summaries, daily briefing, recent activity feed, Later queue and seen markers |
| `push.ts` | `GET /api/push/public-key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe`, `POST /api/push/test` | Web Push VAPID public key, device subscriptions and test notifications (`test` limited to 5/min) |
| `voice-call.ts` | `POST /api/voice-call/{catalog,create,offer,tool-call,wait,steer,transcript,close}` | Browser WebRTC realtime Talk proxy (keeps provider secrets on the server under single-use call tokens) |
| `calls.ts` | `GET`/`POST /api/calls`, `POST /api/calls/seen`, `GET /api/calls/:id`, `POST /api/calls/:id/{answer,decline,cancel,dismiss}` | Agent-to-operator ringing calls, long-poll wait and missed-call inbox (agent side accepts `NERVE_CALLS_TOKEN`) |
| `native.ts` | `GET /api/native/config`, `GET`/`POST /api/native/devices`, `DELETE /api/native/devices/:id`, `POST /api/native/devices/:id/test` | Native Android app FCM configuration, device registration and test ring (`test` limited to 5/min) |

### How the server reaches the gateway

- `server/lib/gateway-rpc.ts` (`gatewayRpcCall`): one persistent WebSocket to the gateway, signed with Nerve's device identity, negotiating protocol v4. Used for `cron.*`, `sessions.*`, `usage.status` and `sessions.usage` (the usage panel), `agents.files.*` (remote workspace fallback), `artifacts.download` (omitted history images) and the Kanban assignee launch path.
- `server/lib/gateway-client.ts` (`invokeGatewayTool`): HTTP `POST /tools/invoke`. Still used for `subagents` and `sessions_history` (polling Kanban runs an earlier Nerve launched with `sessions_spawn`), `sessions_list` and `session_status` (`/api/gateway/session-info` and `session-patch`), and `memory_store`.

### Server modules (`server/lib/`)

| Area | Modules |
|------|---------|
| Config and auth | `config.ts` (env, defaults, startup validation, refuses `HOST=0.0.0.0` without auth unless `NERVE_ALLOW_INSECURE=true`), `constants.ts`, `session.ts` (HMAC-SHA256 session tokens, scrypt passwords), `trust-utils.ts`, `origin-utils.ts`, `env-file.ts` |
| Gateway | `gateway-process.ts` and `gateway-locator.ts` (find the gateway's PID by the port it listens on, for `server-info` and the Host tab), `ws-proxy.ts`, `ws-backpressure.ts`, `device-identity.ts` (Ed25519 keypair in `${NERVE_DATA_DIR:-~/.nerve}/device-identity.json`), `gateway-rpc.ts`, `gateway-client.ts`, `subagent-spawn.ts`, `openclaw-config.ts`, `openclaw-bin.ts` |
| Workspace and files | `agent-workspace.ts`, `workspace-detect.ts`, `file-utils.ts`, `file-ops.ts` (rename, move, trash, restore), `file-watcher.ts`, `files.ts`, `upload-config.ts`, `upload-reference.ts`, `chat-path-links-config.ts` |
| Kanban | `kanban-store.ts`, `kanban-assignee.ts`, `kanban-subagent-fallback.ts`, `parseMarkers.ts` |
| Scratchpad | `scratchpad-store.ts` (one JSON file behind a mutex, written through a temp file and rename; a damaged file is left alone and reported) |
| Beads and plans | `beads.ts`, `plans.ts` |
| Host metrics | `system-resources/`: `sampler.ts` (the shared sampler: starts on the first read, stops 30 s after the last, deltas, history ring), `collectors.ts` (Linux `/proc`, macOS system tools, a generic `os` fallback), `linux-parsers.ts`, `darwin-parsers.ts`, `calc.ts` |
| Usage, voice, utilities | `gateway-usage.ts` (`sessions.usage` and `usage.status` readers, and the rule for plan versus per-token billing), `token-usage.ts` (the legacy transcript scan), `claude-cli.ts` (finds the `claude` CLI without starting it), `tts-config.ts`, `language.ts`, `voice-phrases.ts`, `cached-fetch.ts`, `mutex.ts`, `sse-backpressure.ts`, `release-source.ts` |

`file-watcher.ts` watches each agent's `MEMORY.md` and `memory/` directory, and the whole workspace recursively unless `NERVE_WATCH_WORKSPACE_RECURSIVE=false`. It broadcasts agent-tagged `memory.changed` and `file.changed` SSE events. The workspace tree is watched through `tree-watcher.ts`: natively on macOS and Windows, and on Linux one folder at a time, never entering excluded or dot folders, with at most 4,000 folders per workspace. Node's own recursive watcher on Linux held the event loop for minutes while a big tree was deleted. If a workspace's watch still holds the event loop up (a check runs 2 s late while it had changes), it is stopped for 10 minutes and that workspace falls back to manual refresh.

### Services (`server/services/`)

External provider clients: `openai-tts.ts`, `openai-realtime-tts.ts`, `replicate-tts.ts`, `edge-tts.ts`, `xiaomi-tts.ts`, `tts-cache.ts` (in-memory LRU with TTL and a 100 MB budget), `openai-whisper.ts`, `whisper-local.ts` (whisper.cpp through `@fugood/whisper.node`, downloads models on demand), and `claude-usage.ts` (runs `claude` in a PTY and parses `/usage`).

`POST /api/tts` uses the requested provider, otherwise OpenAI when an OpenAI key is set, then Replicate when a Replicate token is set, then Edge.

### Updater

`npm run update` runs `bin/nerve-update.ts` (compiled to `bin-dist/bin/nerve-update.js`), which drives `server/lib/updater/`: lock, preflight, resolve the target release, snapshot, check out, build, restart the service, health check, and roll back on failure. State lives in `~/.nerve/updater/`. See [UPDATING.md](./UPDATING.md).

### Setup and install

`npm run setup` runs the interactive wizard in `scripts/setup.ts` with helpers in `scripts/lib/` (gateway detection and locality, access plan, `.env` writer, certificates, Tailscale, prerequisite checks, and `openclaw-skills.ts`, which installs the bundled agent skills into OpenClaw's shared skills directory; `npm run skills:install` runs that step alone). `install.sh` installs, builds and registers the service. See [INSTALLER-STEPS.md](./INSTALLER-STEPS.md) and [CONFIGURATION.md](./CONFIGURATION.md).

## Data flow

### WebSocket proxy

```
Browser WS → /ws?target=<gateway ws url> → server/lib/ws-proxy.ts → OpenClaw gateway
```

1. The browser opens `/ws` on the Nerve server (HTTP or HTTPS).
2. The upgrade is refused with `403` if the `Origin` is not allowed, and with `401` if auth is on and the session cookie is invalid.
3. The `target` must be a `ws:` or `wss:` URL for the gateway in `GATEWAY_URL` or a host in `WS_ALLOWED_HOSTS`, or the socket closes with `1008`.
4. The proxy opens the upstream socket. It holds the client's `connect` request until the gateway's `connect.challenge` arrives, then signs the nonce with Nerve's Ed25519 device identity and, for trusted clients that sent no token and only toward the gateway in `GATEWAY_URL`, injects the gateway token. If no challenge arrives within 5 seconds, it sends the request without device identity.
5. If the gateway closes with `1008` for a device problem (unknown device, pairing required, token or signature mismatch), the proxy retries once without device identity, with reduced scopes.
6. After the handshake, frames pass through in both directions. Frames sent before the gateway is ready are buffered (up to 100 frames or 1 MB).

### Gateway RPC from the browser

The client calls gateway methods with `GatewayContext.rpc()`:

| Method | Used for |
|--------|----------|
| `connect` | Handshake, protocol v4, sent by `useWebSocket` |
| `status` | Current model and thinking level |
| `sessions.list` | Session list |
| `sessions.patch` | Label, model and thinking changes |
| `sessions.reset` | Clear a session's context |
| `sessions.delete` | Delete a session |
| `sessions.messages.subscribe`, `sessions.messages.unsubscribe` | Follow the open session, including runs Nerve did not start |
| `agents.create` | Register a new top-level agent when spawning one |
| `chat.send` | Send a message (with an idempotency key) |
| `chat.history` | Load history: the newest entries, or with `cursor` the page before them (see [Chat history](#chat-history)) |
| `chat.message.get` | Read whole a history row the gateway cut short (its `[chat.history omitted: message too large]` placeholder) |
| `chat.abort` | Stop the current run |

Subagent spawns go through `POST /api/sessions/spawn-subagent` instead, so the server owns the child's lifecycle.

### Chat history

A room opens on its newest entries and reads further back as the reader scrolls, to the first message of the conversation. The pure logic is `src/features/chat/operations/historyPaging.ts`; `useChatMessages` holds it for the open room and `ChatPanel` shows the top.

- **Reads.** `chat.history { sessionKey, limit }` returns the newest entries, at most 512 KiB of them, with an opaque `olderCursor` while older ones exist. Passing it back as `cursor` reads the page before. A cursor page sets no `hasMore`: a cursor present is the only sign there is more, a missing one means the start was reached. An empty page with a cursor is not the end. `windowReset: true`, or another `sessionId`, means the conversation changed under the cursor: Nerve reads the newest end again and drops what it had loaded. Every raw read first has its oversized rows (the gateway's `[chat.history omitted: message too large]` placeholders) read whole through `chat.message.get`, before it is united with anything, so the walk's pages and older pages get the same recovery as the first read. A gateway that sends no cursor keeps the older behaviour for a read that is not complete (a first read of 100, then one of 500, the rest out of reach, and no start marker, since the start is not known). A read it answers complete (`hasMore: false`, or, when it says nothing, fewer entries than asked for) holds the whole conversation, and the start marker shows.
- **Opening a room.** The first read is the short one (`FIRST_PAGE_LIMIT`, with a byte budget once the gateway has shown it takes cursors). When it carries a cursor no full read follows; the next page is read ahead instead, and the run report of the first read stands. Reopening a room, a reconnect and a hover read behave as before. A room left with older pages loaded keeps all of them, and how many rows it showed (for the three rooms left most recently). If it was left with more than the default window shown and the reader above its end, the panel also remembers the row being read, so the room opens there, and the way down says how many rows arrived meanwhile; any other room opens at its newest message.
- **Raw entries, not rows.** The rows of a turn depend on all of its entries (a result is paired with its call, narration is tagged intermediate, an imported prompt copy is dropped when its twin is in the read), so rows from reads cut in different places never merge. `RoomHistory` holds the entries read, each once, oldest first. Every read (the first page, the full read, a refresh, a recovery, a reconnect, an older page) is united with them by `__openclaw.id` (the read's copy wins, entries inside its window that it lacks go, entries outside it stay) and the turns are cut again with `prepareTurns`. A turn that is the same as before keeps its rows, the same objects; one that changed is processed again with `processTurns`. So the rows after any sequence of reads are the rows of one read of everything held (`historyPaging.test.ts` checks it at every cut point, with Claude CLI and embedded shapes).
- **What stays local.** Prompts still sending or failed, replies history has not recorded, and notices only the screen holds are put back on top by `keepUnsentMessages` after each read, which also keeps the images a row showed when a read answers its entry without them and drops the Claude CLI import's copy of a prompt once the gateway's row is in the transcript. A live final is marked with the run its frame names (`liveFinal`) and goes as soon as the transcript holds the reply that ended that run, whatever its text and time say, also when a read adds nothing else; it gives the recorded reply its images first when that has none. Some agents' endings are not marked by the gateway: then the last reply read of the run counts as its ending (`terminalInferred`), it has to share the final's words, and it never says that the run is over. When the frame names another run than the transcript does, or none, it goes when the recorded ending reply of its own turn (the turn after the prompt before it on screen; none while that prompt is not recorded yet) has the same words, however long ago that was recorded. Matching is one to one (`replyCopies.ts`): exact run ids are matched first and their records are taken, and two different runs are two replies even with the same words within a minute. A read applies only if no other read was put on screen since it went out (a subagent poll that lands after a refresh is dropped), and a reset of the conversation invalidates every read still out for it. Entries without ids cannot be united; such a read is merged as rows, as before.
- **A read that joins nothing.** Short reads (a refresh of 100, a recovery of 40 to 120) can miss everything held when the transcript grew by more than they hold. Every read of the newest end goes through `readTail`, which then follows the read's cursor back (up to `MAX_JOIN_PAGES`, 5) until an entry is shared, and unites the pages with it. The loaded pages are dropped only on `windowReset`, another `sessionId` (also on an empty read), or when the walk still joins nothing; the top then says so, and the divider is brought into view. A page that fails to read ends the walk and the read is used as it stands. A walk whose read was thrown away before it reached the screen (a run frame came while it was out) leaves its pages for the room's next read, which carries on from them. The divider goes when the reader scrolls back to the end or up past it, not when a page lands.
- **Window and read-ahead.** The screen shows the last `visibleCount` rows of what is loaded and `loadMore` shows 30 more. Once more than the default is shown, rows that arrive at the end widen the window by as many, so its top stays on the row being read. While fewer than 60 rows stay hidden it also reads the next page, one at a time; a page that lands after the room changed is dropped. Pages that bring no row (the gateway hides entries) are followed by the next, up to 12 in a row.
- **Top of the transcript.** `Older messages` (the sentinel), `Loading older messages` while a page is out (rows already read still show as the reader scrolls), an inline `Could not load older messages` with Retry when it failed (the cursor is kept, scrolling reads no more until Retry, and a sentinel stays while rows read are hidden), `Start of conversation`, and `Reloaded from the latest messages` after a drop.
- **Reading position.** `ChatPanel` remembers the first row in view and where it stands (`scrollAnchor.ts`, rows carry `data-row-key`) and scrolls until it stands there again after the rows change and when the content resizes (an image above loads). The browser's own scroll anchoring is turned off on the list so the two never both move it. Nothing is held while the chat follows the conversation. A panel that another view hides (no layout box) keeps the row it remembered, and holds it once it shows again.

### Gateway events

| Event | Purpose |
|-------|---------|
| `connect.challenge` | Starts the handshake (`{ nonce }`) |
| `chat` | Run state for a session: `started` (protocol v4 gateways send repeated `status` frames instead), `delta` (`deltaText`, with a `message` snapshot on the first frame; a room opened mid-reply can get bare appends first, and takes the text before them from the run's `inFlightRun` snapshot in history), `final`, `aborted`, `error` |
| `agent` | Agent streams: `lifecycle`, `tool` (start and result), `assistant` |
| `session.tool` | A tool call of a run another connection started, or none did; the open session reads it as an `agent` tool event |
| `session.message` | A row committed to a subscribed session's transcript |
| `sessions.changed` | With `phase: "message"`, reports a committed row the gateway could not send as `session.message` |
| `cron` | A cron job fired |
| `exec.approval.requested`, `exec.approval.resolved` | Exec approval flow (keeps the Desk's approvals current) |
| `presence` | Presence updates |

### Server-sent events

```
Browser → GET /api/events → text/event-stream
```

The server emits `memory.changed` and `file.changed` (from the file watcher and the memories API, tagged with `agentId`), `call.incoming` and `call.updated` (from `server/routes/calls.ts`, each carrying the call `request`, when an agent's call starts ringing or changes), `scratchpad.changed` (from `server/routes/scratchpad.ts` and `server/routes/notes.ts`) and a `ping` every 30 seconds. The client subscribes to those events plus `connected`; nothing else is emitted. Events are not replayed, so when the stream comes back after a drop the client reads its open text tabs and the open folders of the file tree again, and `useIncomingCalls` reads `GET /api/calls` again each time the stream connects. The scratchpad also sends the notes that waited and reads its list again. The event table is in [API.md](./API.md#event-types). Image, PDF, video and audio viewers are not read again on a reconnect; they refresh from live `file.changed` events. SSE is excluded from compression, and slow clients are handled by `sse-backpressure.ts`.

### REST

REST routes either call the gateway (crons, gateway info, Kanban, remote workspace fallback, subagent spawn) or read local state (workspace files, transcripts, tokens, server info, the Kanban store).

## Kanban subsystem

A task board with agent execution, drag-and-drop ordering, and proposals that let agents suggest changes.

### Store

```
${NERVE_DATA_DIR:-~/.nerve}/kanban/tasks.json   tasks, proposals and board config in one JSON file
${NERVE_DATA_DIR:-~/.nerve}/kanban/audit.log    append-only audit log (JSONL)
```

`KanbanStore` (`server/lib/kanban-store.ts`) serialises every mutation through an async mutex, reads the file, applies the change, and writes it back through a temp file and rename. The schema is versioned (`meta.schemaVersion`) and `migrate()` backfills new fields on every read. On first start, data from the legacy `server-dist/data/kanban/` or `server/data/kanban/` locations is migrated into the data directory.

### State machine

```
                   execute                  run succeeds          approve
  backlog ─────┐                     ┌───────> review ─────────────> done
               ├──────> in-progress ─┤           │
  todo ────────┘           │         │           │ reject (note required,
                           │         │           │ clears run and result)
                           │         │           v
                           │         └─ run fails or times out ──> todo
                           └──── abort ────────────────────────> todo
```

| Transition | From | To | Trigger |
|------------|------|----|---------|
| Execute | `backlog`, `todo` | `in-progress` | `POST .../execute` |
| Complete (success) | `in-progress` | `review` | Poller or `POST .../complete` |
| Complete (error) | `in-progress` | `todo` | Poller, timeout, or `POST .../complete` with `error` |
| Approve | `review` | `done` | `POST .../approve` |
| Send back (API: reject) | `review` | `todo` | `POST .../reject` |
| Abort | `in-progress` | `todo` | `POST .../abort` |

`cancelled` exists as a status (hidden column by default) but has no workflow transition; tasks move there with `PATCH`.

### Versioning

Every task has a `version` that increments on each mutation. `PATCH /api/kanban/tasks/:id` and `POST .../reorder` must send the current version. On a mismatch the server returns `409`:

```json
{ "error": "version_conflict", "serverVersion": 5, "latest": { "...": "..." } }
```

Workflow actions check the task's status. `POST /api/kanban/tasks/:id/approve` also accepts an optional `version` field and returns `409 version_conflict` if the task changed since it was reviewed. That check runs only when the caller sends the reviewed `version`: without it, approving a task that changed while it was in review succeeds, as long as the task is still in review. Execute, complete, reject and abort do not take a version.

### Execution

`POST /api/kanban/tasks/:id/execute` runs inside a per-task mutex (`kanban-execute:<id>`). A task already in progress gets `409 duplicate_execution`. Every task then runs as a child of an agent root:

- **The parent root** is the assigned agent’s `agent:<id>:main`. For unassigned, operator and legacy main tasks Nerve uses the default agent in `agents.list`, with `agent:main:main` reserved as the legacy fallback. The root must exist in `sessions.list`. Nerve stores it on the run and creates a child there. The poller reads the reply, saves it and any proposals in a single board update, then attempts a parent report. A stopped child sends no report. The result recovery action reads the existing child and cannot launch a new one.
- **No `sessions_spawn`**: unassigned tasks used to be spawned with the `sessions_spawn` HTTP tool. A child spawned over `/tools/invoke` inherits that endpoint's tool deny list (`exec`, `shell`, `fs_write` and more), so it could not run a shell. Only the poller for such older runs remains: it reads the `subagents` tool every 5 seconds and fetches the reply with `sessions_history`.

Both pollers stop after 720 attempts (60 minutes) and fail the run with "Run timed out (polling limit reached)". They also stop when the task no longer matches the run. A successful run moves the task to `review` with the reply as its result; a failed one returns it to `todo`. A child whose run ended `timeout`, `interrupted` or `killed` counts as failed at once: a stopped run as "Agent run was stopped", the other two with the child's error, or "Agent run timed out" and "Agent run was interrupted" when it has none.

Pollers live in server memory. On startup `resumeKanbanRuns()` picks up each
`in-progress` task with a `running` run using the stored session identifiers
and parent. Older runs without a stored root use the legacy lookup. The
background resume skips runs it already monitors.

A resumed poller reads the run's child session before the 60-minute limit counts the run's age. The first poll that has seen the child counts the age from `run.startedAt`, so a run that is already past 60 minutes and still going fails with the timeout on the next check. A poll that could not see the child, for instance because the gateway is not answering yet, counts as one attempt like any other. The child is looked for in `sessions.list` (the assigned-root poller reads the next pages while the gateway reports `hasMore` and the child is not on the page) or in the `subagents` result. A child that is in neither has left the window of those lists, and the poller reads its history. Only a history whose last message is the agent's final reply, marked `__openclaw.runTerminal` or with `stopReason: "stop"`, completes the run, with that reply as the result and the markers in it. Assistant text that is not the final reply, an empty history and a read that fails leave the run going, and the next poll reads the history again, until the run completes or the 720 attempts are used. A resumed run with no stored child key takes a child under the root only when its label is the one the run was launched with.

Model and thinking resolve as: execute request, then task, then the board's `defaultModel` and `defaultThinking`, then OpenClaw's default model. Thinking falls back to `low` when unset or `off`.

### Markers and proposals

When a run finishes (through the poller or `POST .../complete`), its result is scanned for markers:

```
[kanban:create]{"title":"Fix login bug","priority":"high"}[/kanban:create]
[kanban:update]{"id":"abc","status":"done"}[/kanban:update]
```

Each valid marker becomes a proposal, and the markers are stripped from the saved result. The full format is in [Agent Markers](./AGENT-MARKERS.md). The board's `proposalPolicy` decides what happens next: `confirm` (default) keeps proposals pending until the operator approves or rejects them in the inbox; `auto` applies them on creation.

### Polling

| What | Who | Interval |
|------|-----|----------|
| Task list | Frontend (`useKanban`) | 5 s while the board or the Tasks tab is in view and the page is visible; nothing while the Tasks tab is hidden |
| Proposals | Frontend (`useProposals`) | 5 s |
| Running tasks | Backend, one loop per run | 5 s, up to 60 minutes |

## Build system

### Development

```bash
PORT=3081 npm run dev          # Vite on :3080 (VITE_PORT), proxies /api and /ws to :3081
PORT=3081 npm run dev:server   # tsx watch server/index.ts
```

Vite proxies to `http://localhost:${PORT:-3081}` (the `PORT` of the Vite process). The backend defaults to `:3080`, so set `PORT=3081` for both in this split setup; passing it to Vite too keeps the proxy right when the shell already exports `PORT`.

### Production

```bash
npm run build          # tsc -b, vite build → dist/, then npm run build:server
npm run build:server   # server → server-dist/, updater CLI → bin-dist/
npm start              # node server-dist/index.js
npm run prod           # npm run build, then start
```

### Vite

- Plugins: `@vitejs/plugin-react`, `@tailwindcss/vite`, `vite-plugin-pwa` (`VitePWA` with `injectManifest` building `src/sw/sw.ts`).
- `@/` alias to `src/`; `__APP_VERSION__` is defined from `package.json`.
- Manual chunks: `react-vendor`, `markdown`, `charts-vendor`, `lightweight-charts`, `editor-vendor`, `ui-vendor`, `utils`. No production sourcemaps.
- Dev server binds `VITE_HOST` (default `127.0.0.1`) and uses HTTPS when `certs/cert.pem` and `certs/key.pem` exist, unless `VITE_DISABLE_HTTPS=true`.

### TypeScript

`tsconfig.json` references five type-check-only projects, all `strict`:

- `config/tsconfig.app.json`: `src/` (tests and `src/sw/` excluded)
- `config/tsconfig.node.json`: `vite.config.ts`
- `config/tsconfig.sw.json`: `src/sw/` (service worker)
- `config/tsconfig.server.json`: `server/` (emitted to `server-dist/` by `build:server`)
- `config/tsconfig.scripts.json`: `scripts/`

`config/tsconfig.bin.json` compiles `bin/` and `server/lib/updater/` (tests excluded) to `bin-dist/` separately.

`server/lib/push/wire.ts` is the one server file that client code imports (`src/push/contract.ts`), so the app and worker projects compile it too. Keep it free of imports and of Node and DOM globals.

## Testing

Vitest with jsdom and global test APIs. Tests sit next to the code they cover in `src/`, `server/` and `scripts/`.

```bash
npm test                # watch mode in a terminal
npm test -- --run       # single run, as CI does
npm run test:coverage   # V8 coverage: text, HTML, lcov
```

- Setup: `src/test/setup.ts` (jest-dom matchers, a `localStorage` shim). `src/test/mock-gateway.ts` helps tests that need a gateway.
- Excluded: `node_modules/`, `server-dist/`, `bin-dist/`, `integrations/*/dist/` and `.worktrees/`.
- CI (`.github/workflows/ci.yml`) runs on every push and pull request with Node 22: `npm ci`, `npm run lint`, `npm run build` (which includes `build:server`) and `npm test -- --run`.
