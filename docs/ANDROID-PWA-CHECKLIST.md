# Android PWA: manual device checklist

Status: the code for the Android standalone behaviors below is in this branch and is
unit-tested where unit tests can reach it. **No check below has been run on a physical
Android phone in this environment.** They are the acceptance pass for this card.

Related: [PWA install, service worker and offline policy](./PWA.md),
[Android native app notes](./ANDROID-APP.md).

## What is implemented

| Area | Behavior |
|------|----------|
| Safe areas | `viewport-fit=cover` and `env(safe-area-inset-*)`: the shell pads the top bar, composer and status bar; the settings drawer, compact file drawer, dialogs, lightbox, command palette and voice-call screen pad their own fixed edges. |
| Dynamic viewport | `100dvh` replaces `100vh` on the shell, login/loading/error screens, dialogs and the voice-call overlay. The viewport also opts into `interactive-widget=resizes-content`, so Android shrinks the layout for the soft keyboard and the composer stays on screen. |
| Hardware back | One history guard is kept while a surface is open. Back closes, in order: dialogs/lightbox → the settings and file drawers, the page of a task and top-bar panels → command palette/search/proposal inbox/slash menu → the return path to the Desk (a session opened from it goes back there) → a full-area view (Desk/Tasks) back to Chat. At the root no guard is kept, so back leaves the PWA. |
| Connectivity | An explicit **Offline. The gateway is unreachable and messages will not send.** banner while `navigator.onLine` is false; the existing gateway reconnecting banner (with attempt count) takes over when the browser is online but the socket is not. |
| Sends while offline | The composer keeps the draft and attachments and says **You are offline. This message was not sent.** It never queues a message and never shows one as delivered. A send the Gateway refuses marks the bubble **Not sent** and adds a `Send error:` system line. |
| Gallery and camera | One attach button opens the system file picker. The input takes `*/*` (images included) when inline uploads are enabled and the Gateway advertises attachment limits, or when file-reference or two-mode uploads are enabled, and `image/*` otherwise. It allows multiple files and has no `capture` attribute; the available sources, including any camera entry, depend on the Android system chooser. Staged cards show the file name and human-readable size; over-limit files show the named limit in a `role="alert"` line. |
| Entry links | `/?session=…`, `/?view=attention\|chat\|tasks`, `/?task=…`, `/?proposal=…`, and the extensionless paths `/attention`, `/chat`, `/tasks`, `/session/<key>`, `/task/<id>`. Links are read once after the auth gate and removed from the address bar. |
| Share target | **Not included.** See "Deferred" below. |

## Prerequisites

- A phone running Android 12 or newer with Chrome.
- Nerve served over HTTPS (required for service worker, install and push). On a
  Tailscale-only install use the `https://<node>.<tailnet>.ts.net` address.
- The gateway reachable from the phone.
- For the deep-link checks, a session key, a task id and a proposal id from the board.

Open `chrome://inspect/#devices` on a desktop with USB debugging, or use
`chrome://inspect` over the same network, to see console errors and `popstate`/online
activity.

## Install and launch

| # | Step | Expected |
|---|------|----------|
| 1 | Open the Nerve URL in Chrome. | Login page (when auth is on) or the app. |
| 2 | Log in. | Nerve opens; the URL has no login redirect loop. |
| 3 | Chrome menu → **Add to Home screen** / **Install app**. | Install sheet names Nerve and shows the icon. |
| 4 | Launch from the home-screen icon. | Standalone window: no Chrome address bar; top bar is below the status bar; composer above the gesture bar. |
| 5 | Switch to **Chat**, then press back with no overlay open. | The PWA leaves to the launcher (does not get stuck). From the Desk or Tasks the first back goes to Chat instead; see rows 26–27. |
| 6 | Relaunch. | The session cookie is still valid: no login prompt. |

## Layout, safe areas and rotation

| # | Step | Expected |
|---|------|----------|
| 7 | Look at the top bar and composer in portrait. | No content under the status bar or gesture bar; no clipped Send button. |
| 8 | Rotate to landscape, then back. | Top bar, composer and status bar reflow; left/right notch insets are not covered; no horizontal scrollbar. Open the voice-call screen in landscape too: its close button and header clear the notch. |
| 9 | Open Settings. | It starts below the status bar and ends above the gesture bar; its header and last row are fully reachable. |
| 10 | Open Tasks, then a task (its page covers the board). | Same safe-area behavior; All tasks is tappable. |
| 11 | Open the compact file drawer (the button at the left of the chat's head, or a swipe from the left edge). | Drawer starts under the top bar (safe area included) and its bottom is above the status bar. |
| 12 | Open an image attachment (lightbox). | Image controls are inside the safe area; the image is not under the notch. |

## Soft keyboard and composer

| # | Step | Expected |
|---|------|----------|
| 13 | Focus the composer. | The soft keyboard opens; the composer stays visible above it; the transcript shrinks rather than the composer sliding under the keyboard. |
| 14 | Type a multi-line message. | The textarea grows to its 160px cap and scrolls; Send stays reachable. |
| 15 | Clear the draft, then type `/` as the first character. | The slash menu opens above the composer, fits the reduced height and scrolls; arrow keys/tap still select. |
| 16 | Send. | The message appears as the head of a new turn, then the reply streams; the keyboard does not cover the newest message or the composer. |
| 17 | Tap the mic, speak, stop. | Recording state is visible; the transcript sends as a voice message. The composer draft is untouched. |
| 18 | Attach a file while the keyboard is open, then close it. | The attachment card is visible; the composer and Send return to the normal position. |
| 19 | Open the model and effort menus in the message box (and the palette). | Menus render above the keyboard/reduced viewport and remain scrollable. Pressing back with a menu open closes the menu, not the app. |

## Hardware back

Run these with the app standalone, not in a Chrome tab.

| # | Step | Expected |
|---|------|----------|
| 20 | Open Settings, press back. | Settings closes; the app stays. |
| 21 | Open a task, press back. | Its page closes; the board stays. |
| 22 | Type into what is asked or under Your call of a task, press back, open the task again. | Its page closes without a question, and what was typed is still there. |
| 23 | Open an image lightbox, press back. | Lightbox closes; chat stays. |
| 24 | Open the command palette, press back. | Palette closes; chat stays. |
| 25 | Open the compact file drawer, press back. | Drawer closes; chat stays. |
| 26 | Go to Desk, press back. | Chat opens; the app stays. |
| 27 | Open Tasks, press back. | Chat opens; the app stays. |
| 28 | From the Desk open a session, press back. | The Desk returns; no Back to Desk bar sits above the chat. |
| 29 | At Chat root with nothing open, press back. | The PWA leaves to the launcher. |
| 30 | Open a dialog nested on a drawer or panel (for example Voice phrases inside Settings), press back twice. | First back closes the nested surface, the second closes the parent; no exit from a nested surface. |

## Connectivity, reconnect and sends

| # | Step | Expected |
|---|------|----------|
| 31 | Turn on airplane mode while chat is idle. | **Offline. The gateway is unreachable and messages will not send.** banner appears below the compact top bar; the Desk/Chat/Tasks chips stay tappable. |
| 32 | Type a message and tap Send while offline. | Draft and attachments stay; **You are offline. This message was not sent.** appears; nothing is added to the chat. |
| 33 | Turn airplane mode off. | Offline banner disappears and the socket reconnects at once; while it is re-establishing, the reconnecting banner shows, then clears at Connected. |
| 34 | Send the draft. | It sends normally. |
| 35 | Lock the phone for a minute, unlock, foreground Nerve. | The app is still logged in; the connection recovers or the reconnecting banner is shown; no blank screen. |
| 36 | Keep the phone online (no airplane mode, no offline banner) and stop the gateway, or block it at the reverse proxy, then send a message. Restore the gateway afterwards. | The browser stays online, so the composer accepts the send and adds a bubble; the gateway refusal or timeout marks that bubble **Not sent** and a `Send error:` line gives the reason; the app does not claim delivery. (Row 32 covers the offline case, where no bubble is added.) |

## Chat, voice, dropdowns and flow diagrams

| # | Step | Expected |
|---|------|----------|
| 37 | Send a prompt and watch a streaming reply. | Streaming text and activity log render; scroll anchoring follows the reply. |
| 38 | Cancel a run while it streams. | Stop reaches the gateway; the run ends in the UI. |
| 39 | Record a voice message. | Mic permission is requested once; recording indicator; transcript sends; no draft corruption. |
| 40 | Change the model/effort dropdowns. | Selection applies; no layout jump or covered menu. |
| 41 | Trigger a flow diagram / chart in a reply. | The diagram renders, can be scrolled horizontally without moving the whole page, and survives rotation. |
| 42 | Background the app during a reply for ~30 s, then foreground. | The reply recovers from history/heartbeat; no duplicate final answer. |

## Uploads and photos

Rows 43–45 need browser uploads on: `NERVE_UPLOAD_INLINE_ENABLED` must be `true`
(the default). With it `false` the attach button cannot stage photos or other browser
uploads, and rows 43–45 cannot stage their selected files. A workspace file can still
be attached with "Add to chat" in the file browser, but only with
`NERVE_UPLOAD_FILE_REFERENCE_ENABLED=true` (it defaults to `false`); setting only
`NERVE_UPLOAD_INLINE_ENABLED=false` leaves "Add to chat" refusing the file. Restore the
setting before running rows 43–45.

| # | Step | Expected |
|---|------|----------|
| 43 | Attach → pick a photo from the gallery. | Photo stages with its file name and size. |
| 44 | Attach → pick a non-image document (PDF/CSV/ZIP). | Stages with its real name, type and size; Send carries it. |
| 45 | Attach → take a photo (when the Android chooser offers the camera) → confirm. | Photo stages with the name Android gives it and its size. If the chooser has no camera entry for `*/*`, the photo is attached from the gallery instead. |
| 46 | Attempt a file over the inline/Gateway limit. | Over the Gateway limit (the Gateway advertises an attachment policy): a non-image stays as a staged card naming the file and the limit, and Send refuses until it is removed; an image over the image limit is refused in the composer error line, with no card staged. Over the inline limit (a non-image file with no Gateway attachment policy): the composer error line names the file and the limit, no card is staged, and Send is not blocked. |
| 47 | Send the upload. | The message carries the attachment; the agent receives it (path or Gateway attachment, depending on config). |
| 48 | With files already staged, go offline and press Send. | The offline send message appears; the staged files remain. Then reconnect before the entry-link checks, since row 51 needs the gateway. (A selected file can still stage offline while a previously advertised Gateway attachment policy is retained; uploads that need server staging cannot.) |

## Entry links

Use links that are **not** in the manifest `start_url`; they are entry points.

| # | Step | Expected |
|---|------|----------|
| 49 | Open `/?view=desk` (or the older `/?view=attention`). | The Desk opens. |
| 50 | Open `/?session=<sessionKey>` (URL-encode a key such as `agent:main:main`). | Chat opens on that session once the list loads; the query disappears from the address bar. |
| 51 | Open `/?task=<taskId>`. | Tasks opens at the task's page (the board fetches the task if it is beyond the first page). |
| 52 | Open `/tasks` then `/session/<key>` as paths. | Same targets; the path is rewritten to `/` after the link is taken. |
| 53 | Open any of the above while signed out. | Login page first; after login the target opens. |
| 54 | Open a link that lands on a view other than Chat (`/?view=attention`, `/attention`, `/tasks`, `/?task=<taskId>`, `/?proposal=<proposalId>`), then press back. | The view returns to Chat (or the task's page closes first), not out of the PWA. |
| 55 | Open a link that lands on Chat (`/?session=<sessionKey>`, `/session/<key>`, `/?view=chat`, `/chat`), then press back with nothing open. | Chat is the root, so back leaves the PWA, the same as row 29. |

## Deferred / not included

- **Share target.** Not added: handling an Android share needs a `share_target` manifest
  entry, a service-worker `fetch` handler for `POST /share-target`, a cache/redirect for
  the shared body and an in-app composer handoff. That is its own card; nothing here
  reads shared text or files.
- **Offline send queue.** There is no queue. Sends are direct websocket requests; offline
  sends are blocked in the composer and a failed send is marked **Not sent**.
  `navigator.onLine === true` only means the device has a network; the gateway
  reconnecting banner covers the remaining cases.
- **Physical-device verification.** Everything above is code + unit tests in this
  environment. A phone pass is still required for rows 1–55; record the device model,
  Android version, Chrome version and pass/fail notes.
