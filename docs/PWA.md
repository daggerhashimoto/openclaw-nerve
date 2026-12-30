# PWA — install, service worker, and offline behavior

Nerve ships a web app manifest, icons and a service worker so it can be
installed on Android, iOS and desktop. This document is the normative policy
for the worker: what it caches, how a new deploy reaches installed clients,
and which extension points exist for push.

## Update policy (normative)

**Update policy: prompt.**

A deploy publishes a new `sw.js` whose precache manifest carries
content-hashed revisions of that build's static files. The browser installs
the new worker into the *waiting* state. The worker does **not** call
`skipWaiting()` during install and does **not** claim clients
(`clientsClaim: false`). Nerve shows "A new version of Nerve is available.", with Reload and Later (an hour);
only when the operator chooses Reload does the page post `SKIP_WAITING` to
the waiting worker. The worker then activates, Workbox deletes the precache
entries belonging to the previous build, and the page reloads exactly once
on `controllerchange` (a page the worker never controlled reloads when the
worker reports `activated`, because it gets no `controllerchange`).

If an unsaved file causes the operator to cancel navigation, Reload remains
available and goes directly to the new build on the next attempt. The call
stays connected until the page actually leaves or the call screen closes.

Registration re-checks for a new worker hourly and whenever the tab becomes
visible again, so a long-lived installed window still learns about a deploy.

**Why prompt and not `autoUpdate`.** Auto-activating mid-session swaps the
precache under a running bundle. A lazy route or editor chunk from the old
build can then be evicted and its URL requested after the server no longer
serves that hash. Prompting bounds the switch to a reload, when no old code
is executing. It also avoids interrupting an active chat, dictation or TTS
session with a forced reload.

## Why this cannot reintroduce the stale-bundle-after-deploy problem

`server/app.ts` deliberately serves `index.html` only for extensionless app
routes and returns a real 404 for a missing hashed asset. Its comment names
the failure it prevents: after a deploy, a stale bundle must not load
`index.html` as JavaScript. `server/middleware/cache-headers.ts` supports the
same contract — hashed assets are `immutable`, non-hashed files revalidate,
API responses are `no-cache`, and error responses are `no-store`.

The worker keeps that contract instead of weakening it:

1. **Navigation is network-only.** HTML is never served cache-first while
   the network is reachable, so an online client always receives the new
   `index.html` that references the new content hashes. The precached
   `index.html` is kept as part of the offline build but is never used as a
   navigation fallback; offline navigations get the explicit `offline.html`
   page instead of booting a gateway-less chat UI.
2. **The navigation fallback is gated to navigations.** `offline.html` is
   returned only for `request.mode === 'navigate'` and never for `/api/*`.
   Asset requests are never answered with HTML, so the browser cannot be
   handed `index.html` where it expects a `.js`/`.css` payload. A hash that
   is not in the current precache manifest goes to the network, where the
   server's extension-aware fallback in `server/app.ts` 404s it.
3. **One build's files are cached together.** The precache manifest is
   generated from the build output and revised by content hash. The shell
   and its hashed chunks always belong to the same build; there is no path
   that mixes an old `index.html` with new (or missing) chunk names.
4. **The cache only changes at activation, and activation follows the
   operator's Reload in one window.** `skipWaiting`/`clientsClaim` are off
   during install, so activation never happens under a page by itself. At
   activation, outdated precaches from the previous build are removed, so a
   subsequent failure cannot fall back to files from an older release.
   Activation is per registration, not per window: a second window that did
   not press Reload keeps running the old build under the new worker, and a
   lazy chunk it has not loaded yet is gone from the precache and from the
   server (a 404, never HTML). The app recovers instead of staying broken:
   the window keeps showing the update notice (Reload reloads it directly),
   and when such a window hits a missing chunk (`vite:preloadError`) it
   reloads once into the new build. This applies only after the new worker
   took control of that window, so an offline or flaky chunk fetch never
   triggers a reload. A window the worker never controlled (the very first
   page load, before any reload) does not receive that signal and needs a
   manual reload after a deploy, as any single-page app does.
5. **`sw.js` itself is served `no-cache`.** The update check can never be
   satisfied from a stale HTTP cache; the browser revalidates the worker
   script on every check.

The server's `Cache-Control` policy remains the source of truth for HTTP
caching. The worker adds an offline copy of files that were already public
and content-hashed; it does not extend their lifetime on the network.

**Pages without a worker.** The Nerve Android app (which removes any worker)
and browsers that cannot register one (plain `http://` away from localhost)
keep no copy of the old build, so after a deploy their next lazy chunk 404s.
On a missing chunk (`vite:preloadError`) such a page reloads once into the
new build, only while the browser reports being online and at most once in
30 seconds, so a chunk that keeps failing shows the error page instead of
reloading in a loop.

**What such a reload never costs.** No window reloads by itself while text
that somebody typed stands in a field (`src/pwa/typedText.ts`): the view that
failed says so and offers Retry. Nor does it reload when code failed that was
only fetched ahead of its use (`src/pwa/quietImport.ts`, `fetchAhead`): it is
fetched again when its view opens.

## What the worker caches

- **Precache (install time):** the build output — `index.html`,
  `offline.html`, `offline-retry.js`, hashed JS/CSS chunks, self-hosted fonts, icons, the
  manifest and highlight.js themes. Each entry is revised by content hash
  and any single file above 4 MB is skipped with a build warning.
- **Runtime, fonts:** `/fonts/*` and `fonts.gstatic.com` are
  cache-first with a bounded store (30 entries / 1 year) because font files
  are immutable.
- **Runtime, images:** `/icons/*` and the favicons are stale-while-revalidate
  with a bounded store (60 entries / 30 days).
- **Runtime, Google Fonts CSS:** stale-while-revalidate, 10 entries / 30 days.

Every runtime cache is bounded by entry count and age; Workbox expires old
entries on use.

## What the worker must never cache

The following are excluded from both precache and runtime caching, and are
also asserted by unit tests over the exported route policy:

- `/api/*` — including `/api/auth/*`, chat history, sessions, files, media
  and every other gateway-backed response. API responses are per-session and
  must only come from the network.
- `/health` and any WebSocket upgrade (`/ws`, `ws:`/`wss:` schemes). The
  worker does not intercept WebSocket traffic; the browser handles it
  directly and it is never cached.
- Any non-GET request (login, logout, sends, mutations).

Because no API response is ever stored, a shared or installed client cannot
serve another user's chat or auth data from a cache. In addition, signing out
locks the screen, clears input history and drafts, disposes in-memory
attachment previews and removes service-worker caches. Only the server can
clear the HTTP session cookie. When sign-out fails, the client keeps a pending
marker in browser storage and retries on reconnect, manual retry or next load.
Wait for confirmation before handing over the device. If the browser blocks
both local and session storage the lock can only protect the current page.

One thing stays: a scratchpad note the server has not confirmed yet is kept in
this browser's IndexedDB (`nerve-scratchpad`), because no other copy exists. It
is sent after the next sign-in. Unsaved scratchpad text is cleared with the
other drafts.

## Offline behavior

When a navigation fails because the network is down, the worker returns the
precached `offline.html` (looked up with Workbox's revision-aware
`matchPrecache`). That page reports the connection problem without showing
any conversation. Try again reloads the same address, preserving the path,
query and fragment.

The page loads neither the app nor its stylesheet, so it looks like the sign-in
page in the stored theme on its own: `theme-boot.js` marks the theme, and the
page repeats the few color values it needs from `src/lib/themes.ts`.
`src/pwa/manifest.test.ts` fails when the two differ.

`/api/*` requests are not answered from cache while offline; the app sees a
network error and its existing disconnected state, rather than fabricated
data.

Scratchpad notes are the one thing the app takes while it is offline. A new
note is stored in IndexedDB, marked **Waiting to sync**, and sent when the
connection is back: on the browser's `online` event, when the event stream
reconnects, when the app comes to the front, and on a timer that backs off to
one minute. The note's ID is made on the device, so sending it twice never makes
two notes. Changes to existing notes need the server; text that could not be
saved stays in its editor. The worker has no part in this, so the app has to be
open for waiting notes to be sent.

## Android standalone behavior

The manifest, icons and `theme-color` from the original PWA work are unchanged. The
Android standalone pass adds the behaviors an installed window needs beyond a Chrome
tab. The manual acceptance pass is in
[ANDROID-PWA-CHECKLIST.md](./ANDROID-PWA-CHECKLIST.md).

### Viewport, safe areas and the keyboard

`index.html` uses
`viewport-fit=cover, interactive-widget=resizes-content`. The shell, login/loading/error
screens and dialogs use `100dvh` instead of `100vh`. The shell pads the four
`env(safe-area-inset-*)` edges for the top bar, composer and status bar; fixed drawers,
dialogs, the lightbox, the command palette and the voice-call overlay pad their own
edges because they sit outside that padding. `interactive-widget=resizes-content` makes
Android shrink the layout viewport when the soft keyboard opens, so the composer stays
visible; the slash menu and dialog maxima use `dvh` so they still fit.

### Hardware back

`src/pwa/backNavigation.ts` keeps exactly one history guard while a nested surface is
registered. Back pops the guard, closes the top handler, and puts the guard back while
more surfaces remain. At the root no guard exists, so back leaves the PWA normally.

`useBackHandler` is used by Settings, the page of a task, the compact file drawer, top-bar
panels, the command palette, the search bar, the proposal inbox, the slash-command
menu and the confirmation dialogs. Radix
`DialogContent` registers itself while its dialog is open, so every dialog built on it
participates without per-dialog wiring. The image lightbox renders its own
`DialogPrimitive.Content` instead of `DialogContent`, so it calls `useBackHandler`
directly. App views then go back to Chat before the app can exit.

### Connectivity and failed sends

`useOnlineStatus` watches `online`/`offline`. While the browser is offline the app shows
**Offline. The gateway is unreachable and messages will not send.** and the composer
refuses to send without clearing the draft or its attachments. There is no offline
queue for messages (scratchpad notes have one, see [Offline behavior](#offline-behavior)): a message is either accepted by the Gateway or marked **Not sent** (with a
`Send error:` line giving the reason). A send the Gateway refuses, for example while its
socket is reconnecting although the browser is online, puts the text back in the composer
(above anything typed since) and keeps the attached files and screenshots, and says why,
so the message can be sent again as it was. If the operator has opened another room by
then, the composer is not given the first room's text. A send, whether accepted or
refused, only ever removes the files it carried, never one attached after it started.
Once the browser is online again the socket reconnects at once, without waiting out its
backoff, and the gateway's existing reconnecting banner carries the reconnect state.

### Entry links

The app accepts one navigation link after the auth gate mounts it:

| Target | Query | Path |
|--------|-------|------|
| Desk | `/?view=desk` (or `attention`) | `/desk` (or `/attention`) |
| Chat | `/?view=chat` | `/chat` |
| Tasks | `/?view=tasks` | `/tasks` |
| Models, in Settings | `/?view=models` | `/models` |
| Session | `/?session=<sessionKey>` | `/session/<sessionKey>` |
| Task | `/?task=<taskId>` | `/task/<taskId>` |
| Proposal | `/?proposal=<proposalId>` | (query only) |

The link is read once and removed with `replaceState`; unrelated query parameters (the
call deep link's `call`/`action`) are preserved. A session link waits for the session
list, then switches; a task/proposal link opens the task's page on the board. The manifest
`start_url` remains `/`, so a normal launch is never forced into a shared target. A
share target is **not** included (it needs a `share_target` manifest entry, a
service-worker `POST /share-target` handler and a composer handoff; it is a separate
card).

### Uploads and photos

One attach button opens the system file picker on every layout. Its input takes
`accept="*/*"` (images included) when inline uploads are enabled and the Gateway
advertises attachment limits, or when file-reference or two-mode uploads are enabled;
otherwise it falls back to `accept="image/*"`. It allows multiple files and carries no
`capture` attribute.
On iOS the sheet offers the photo library, the camera and file browsers in
one place; Android's chooser adds the camera when it maps the accepted types to an
image source. Photos, camera captures and documents share the same staging pipeline.
Names and sizes are preserved and over-limit files keep their readable, `role="alert"`
error until removed.

Android Chrome's chooser is the one place this is weaker than a dedicated camera
button: for `*/*` it may offer the gallery and file browsers without a direct "Take
photo" entry, so a capture that starts in the camera app is attached from the gallery.
The button is one control by design; a separate `capture` input would bypass the file
picker again.

## Registration

The worker is registered in production builds only (`import.meta.env.PROD`).
The Vite dev server and unit tests never register it, so HMR and tests are
unaffected. `sw.js` is served from the site root with
`Service-Worker-Allowed: /` and `Cache-Control: no-cache`; its scope is `/`.
The CSP allows workers from the same origin (`worker-src 'self'`).

The native Android app's WebView does not register it. The app adds
`NerveAndroid/<version>` to its user agent; `registerServiceWorker()` sees it
(`isNerveAndroidApp()`, `src/pwa/nerveAndroid.ts`), skips registration and
unregisters a worker an earlier version left. The app has its own offline
screen, which a worker's `offline.html` would pre-empt. See
[ANDROID-APP.md](./ANDROID-APP.md).

The [macOS app](../integrations/desktop/README.md) opts out the same way with
`NerveDesktop/<version>` (`isNerveDesktopApp()`, `src/pwa/nerveDesktop.ts`), so
its "Can't reach Nerve" screen and ten-second retry can show.

## Web push

Nerve can wake an installed or open client with a Web Push message, so an
agent can reach the operator when the app is closed. The first consumer is an
incoming in-app voice call ("Linus wants to talk: <reason>" with Answer and
Decline); the layer itself is generic.

Push handlers live in `src/sw/push.ts` (`registerPushHandlers()`), called from
the worker entry next to `registerCachingRoutes()`. They add `push`,
`notificationclick` and `pushsubscriptionchange` listeners and do not touch
routes, strategies, precache configuration or the update policy. This is why
the worker is built with `injectManifest`.

### Pieces

| Where | What |
|-------|------|
| `server/lib/push/vapid.ts` | VAPID keypair: from `NERVE_VAPID_*` env, else generated on first use and kept in `${NERVE_DATA_DIR:-~/.nerve}/push/vapid.json` (0600) |
| `server/lib/push/subscriptions.ts` | Durable subscription list (`push/subscriptions.json`), deduped by endpoint, capped at 50, pruned on 404/410 |
| `server/lib/push/send.ts` | `sendPush(payload, options)`: the one call other server code makes |
| `server/lib/push/payload.ts` | Payload validation and per-kind delivery defaults |
| `server/lib/push/wire.ts` | Wire constants and message types shared by the server, the app and the worker. It imports nothing and uses no Node or DOM globals, so all three tsconfigs compile it |
| `server/lib/push/call-notifier.ts` | Rings subscribed PWAs for agent calls and closes the notification when the call ends |
| `server/routes/push.ts` | `/api/push/*` routes, behind the normal `/api` auth |
| `src/sw/push.ts` | Worker: show, click, re-subscribe |
| `src/push/` | Client: Settings row, subscribe flow, shared contract |

Routes (all require a session when `NERVE_AUTH=true`; see [API](./API.md#web-push)):
`GET /api/push/public-key`, `POST /api/push/subscribe`,
`POST /api/push/unsubscribe`, `POST /api/push/test`.

### Server API

```ts
import { sendPush } from './lib/push/send.js';

const result = await sendPush(payload, { ttl, urgency, topic, endpoint });
// { attempted, delivered, pruned, failed, failures }
```

`sendPush` fans out to every subscribed device (or one, with `endpoint`). It
resolves with a delivery summary and does not throw for delivery failures. It
rejects only for an invalid payload (`PushPayloadError`) or unusable VAPID
configuration (`VapidConfigError`). Subscriptions the push service reports as
gone (404/410), or that were created under a different VAPID key, are removed.

### Payload contract

The server sends this JSON as the push body (`PushWireMessage`); callers pass
the same fields, minus `v` and `sentAt`, to `sendPush`.

```ts
{
  v: 1,
  kind: 'call' | 'notice' | 'call-cancel',
  title: string,          // ≤ 100 chars, truncated with …
  body: string,           // ≤ 300 chars, may be ''
  tag: string,            // notification identity, ≤ 100 chars
  url: string,            // same-origin path opened on click, default '/'
  data?: object,          // opaque JSON; kind 'call' requires data.callId
  actions?: { action: string; title: string }[],   // ≤ 2; ignored for call
  sentAt: number,         // server ms since epoch
}
```

The whole message must stay under 3500 bytes. `url` must be a path starting
with a single `/`; the worker also refuses to leave its own origin.

| Kind | Delivery defaults | Worker behaviour |
|------|-------------------|------------------|
| `call` | urgency `high`, TTL 45 s, Topic derived from `tag` | Rings: `requireInteraction`, vibration, `renotify`, actions **Answer** (`answer`) and **Decline** (`decline`). `data.callId` is required; the server adds `data.expiresAt` (server clock, ms) unless given. |
| `call-cancel` | urgency `high`, TTL 60 s, Topic derived from `tag` | Closes every notification with that `tag`. |
| `notice` | urgency `normal`, TTL 1 h, no Topic | A quiet notification with the payload's own actions. |

`ttl`, `urgency` and `topic` can be overridden per call. A Web Push `Topic`
lets a newer message replace a still-queued one at the push service; because
`call` and `call-cancel` for the same `tag` share a Topic, a cancel replaces a
ring that never reached an offline device.

**One tag per call.** Use `call:<callId>` as the `tag` for both the ring and its
cancel. A same-tag push replaces the notification already shown, and
`call-cancel` closes by tag.

**Always cancel.** The server must send `call-cancel` whenever ringing ends
(answered, declined, timed out, withdrawn), including answered on another
device. A notification with `requireInteraction` stays until dismissed, and the
worker cannot close it on a timer.

**Cancel shows then closes.** Browsers require every push to show a
notification (`userVisibleOnly`), and WebKit revokes a subscription that
receives silent pushes. So for `call-cancel` the worker first shows a silent
notification with the same `tag` (replacing the ring), then closes everything
under that tag. A device may therefore flash a notification for an instant.

**Expiry is the server's.** `data.expiresAt` uses the server clock. The worker
does not compare it with the device clock (a skewed phone would silently drop
every call). The app should confirm with the server that a call is still live
before connecting audio.

### Click contract

`notificationclick` always closes the notification, then:

1. If a Nerve window is open (focused, then visible, then any), the worker
   focuses it and posts one `PushActionMessage` to it. It does **not** navigate
   or reload that window.
2. Otherwise it opens a new window at the click URL.

The click URL is the payload `url` resolved against the worker's origin. For
`kind: 'call'` the worker adds the call to the query:

| Click | URL | `PushActionMessage.action` |
|-------|-----|----------------------------|
| Answer button | `/?call=<callId>&action=answer` | `answer` |
| Decline button | `/?call=<callId>&action=decline` | `decline` |
| Notification body | `/?call=<callId>` (no action) | `default` |

For other kinds the URL is the payload `url` unchanged, and the message
carries the clicked action id (`default` for the body).

```ts
// posted to an open window (src/push/contract.ts)
{
  type: 'nerve:push-action',
  action: 'answer' | 'decline' | 'default' | string,
  kind, tag,
  callId?: string,       // kind 'call' only
  url: string,           // absolute URL the worker would have opened
  data?: object,         // the payload's data
}
```

The incoming-call UI wires both routes in
`src/features/calls/useIncomingCalls.ts`: `takeCallDeepLink()` on load and
`subscribeToCallActionMessages()` for the worker message. Its parser accepts
both `nerve:push-action` (what `src/sw/push.ts` posts) and the older
`nerve:call-action` shape; a body click (`action: 'default'`) only opens the
call, never answers it.

A Decline click opens the app like the others. The call API exists and the app
already uses it (`POST /api/calls/:id/decline`); the worker could decline in the
background in a later change. Today it still opens the app so the call UI and
voice setup follow one path.

### Incoming agent calls

`server/lib/push/call-notifier.ts` registers with the call-request store next
to the SSE and native notifiers, so every `call_operator` request rings the
operator's subscribed PWA:

- **Ring.** `onIncomingCall` sends `kind: 'call'` with title
  `<Agent> wants to talk`, the request reason as the body, tag `call:<id>`, URL
  `/?call=<id>`, `data.callId`, `data.expiresAt` (the request's `ringUntil`, on
  the server clock) and the fixed Answer / Decline actions. The push TTL is the
  request's remaining ring window (`ringUntil - now`, at least one second).
- **Cancel.** `onCallRequestEnded` sends `kind: 'call-cancel'` with the same
  `tag` for every way ringing ends: answered in any client, declined,
  cancelled, missed or expired. The store emits this hook once per request, so
  one transition never sends two cancels. The shared tag and Topic replace a
  still-queued ring and close a shown one, and the cancel keeps a ten-minute
  TTL so a phone that went offline while ringing can still close the
  notification.

The notifier never rings a request that is no longer `ringing` or whose ring
window has closed. Delivery problems do not affect the call: no subscriptions
resolves with zero attempts, and a broken `NERVE_VAPID_*` configuration is
logged per send instead of being thrown into the call lifecycle.

**Scope.** iPhone and iPad (a Home Screen web app; iOS 16.4+) and desktop
browsers ring through this path. Android phones ring through the native app's
FCM channel ([ANDROID-APP.md](./ANDROID-APP.md)); the Android PWA is not the
intended ringing client. Real-device ringing and backgrounding (iOS
suspension, Focus / Do Not Disturb, per-browser notification permissions) still
need operator verification.

**Android with the native app.** Do not enable PWA notifications on the same
phone yet. Web push currently fans out to every subscription, so an Android
PWA with notifications on can ring twice — once from web push and once from
the native app's FCM. Filtering phones that run the native app out of the web
push call ring is a follow-up. Inside the app itself, Settings → App →
Notifications has no switch: it says calls ring through the Nerve app and
points to Call setup in the app icon's long-press menu.

### Subscriptions and rotation

- The browser subscribes with the server's VAPID public key
  (`GET /api/push/public-key`) and names that key when it registers
  (`applicationServerKey`); the server refuses the registration with `409` if
  it has rotated in between. The server records the key with each
  subscription. The key is read once per process, so a change (new env keys, or
  `vapid.json` replaced) takes effect after a **server restart**. From then on
  the next send removes subscriptions made under the old key, and a device with
  notifications on repairs itself the next time the app opens
  (`PushSubscriptionSync`) without prompting.
- `pushsubscriptionchange` re-subscribes with the server's current key and
  posts the new subscription with `oldEndpoint`, so the server replaces the
  stale record. If the worker cannot reach the server (offline, signed out) the
  app repairs it on its next start.
- The test button sends a `notice` to this device only.

### Sign-out

Signing out unsubscribes this device first, **before** the session cookie is
cleared (the unsubscribe route is authenticated). The browser unsubscribe starts
immediately and does not wait for the server; the server request is cut off
after three seconds so sign-out never hangs. A handed-over phone therefore
stops receiving the previous operator's calls, with one caveat: if the browser
unsubscribe has not finished within the three seconds, sign-out completes
anyway and the unsubscribe can still land afterwards.

### Platform notes

- **Permission is requested only when the operator turns Notifications on in
  Settings → App**, never on first paint.
- **Secure context required.** Push needs HTTPS (or `localhost`).
- **Android (Chrome).** Works in a tab or the installed app. Do not enable
  notifications in the PWA while the native app is installed; see the
  double-ring note above. Android shows a generic badge until a monochrome
  badge asset is added.
- **iOS / iPadOS 16.4+.** Push exists only for a web app added to the Home
  Screen; a Safari tab reports "Add to Home Screen first" in Settings. WebKit
  revokes a subscription that receives pushes without showing a notification,
  which is why `call-cancel` shows then closes.
- **Desktop.** Chrome, Edge and Firefox work. Focus-stealing and notification
  persistence follow the OS "do not disturb" settings.
- Notification action buttons are not shown on every platform (support
  varies, notably on Firefox and Safari); the body click then opens the call
  with no action, and the app shows its own Answer / Decline.
