# Nerve for Android: incoming calls that ring like a phone

Status: design plus a first build. The app and the server module are in this
repository; the server side is off unless `NERVE_NATIVE_PUSH` names a provider
(`fcm` for Android). For the iOS counterpart, see [IOS-APP.md](./IOS-APP.md).

## Goal

When an OpenClaw agent calls the operator (the `call_operator` tool and the
call-request store from the incoming-calls work), the operator's Android phone
rings like a phone call:

- a full-screen incoming-call screen, also on the lock screen;
- a looping ringtone and vibration until the call is answered, declined,
  cancelled by the agent, or times out;
- it works when the phone is locked, asleep, and Nerve is not open.

Answering opens the existing web voice call (PR #463: OpenClaw `talk.client.*`,
OpenAI WebRTC, agent consult) inside the app. The app does not reimplement
WebRTC or the realtime protocol.

Nerve is reached over Tailscale (`https://<node>.<tailnet>.ts.net`, tailnet
only). Push services are on the public internet. The design keeps those two
paths separate: the push only wakes the phone and says "ring"; everything else
goes to Nerve over the tailnet.

## Summary of decisions

| Question | Decision |
|---|---|
| Shell | Plain native Kotlin app with an Android System WebView for Nerve. No Capacitor, no TWA. |
| Ringing | Phone-call foreground service (`phoneCall` type) that plays the ringtone and posts a `CallStyle` notification with a full-screen intent. No Telecom `ConnectionService` in v1. |
| Wake-up | Firebase Cloud Messaging (FCM) high-priority data messages, sent by Nerve with the FCM HTTP v1 API. Payload encrypted end to end with a per-device key. UnifiedPush stays possible behind the same provider interface. |
| Distribution | Sideloaded APK. Debug build first, then a release build signed with the operator's own key. Play only if wanted later. |
| Code location | `android/` in this repository, next to the server contract it depends on. |

The sections below give the reasons.

## 1. Shell: WebView app, not Capacitor or a TWA

The app needs two things at once: native code for the ringing (service,
notification, lock-screen activity) and the existing web call running with a
working microphone, WebRTC and the Nerve session cookie.

### Trusted Web Activity (Bubblewrap): rejected

- A TWA only hides the URL bar after Chrome verifies Digital Asset Links. Chrome
  checks the `/.well-known/assetlinks.json` statement through Google's
  Digital Asset Links service, which has to fetch it from the public internet.
  A tailnet-only origin can't be verified, so the app would open as a Custom
  Tab with a URL bar.
- The page runs in Chrome, with Chrome's cookie jar. Native code in the app
  can't read the Nerve session, so it can't register the device or decline a
  call without a second credential.
- There is no JavaScript bridge between the page and the app, which the call
  lifecycle (microphone foreground service, hang-up) needs.

The one TWA advantage, reusing the Chrome PWA's login, is not worth those
costs.

### Capacitor: not needed

Capacitor is also a System WebView with a plugin bridge. Its value is a
plugin ecosystem and an iOS project. Neither helps here:

- the ringing, the call screen and the foreground services are custom native
  code either way;
- `@capacitor/push-notifications` shows ordinary notifications, not call-style
  ringing, and needs `google-services.json` at build time;
- loading a remote `server.url` is a supported but discouraged Capacitor mode;
- iOS would need CallKit and PushKit with an Apple Developer Program account,
  which is out of scope.

Capacitor would add an npm toolchain and a sync step to the Android build for
no gain.

### WebView app: chosen

A small Kotlin app with one `WebView` that loads the configured Nerve origin.

- **Microphone and WebRTC.** System WebView supports `getUserMedia` and
  `RTCPeerConnection`. The app holds `RECORD_AUDIO` and
  `MODIFY_AUDIO_SETTINGS`, and `WebChromeClient.onPermissionRequest` grants
  `RESOURCE_AUDIO_CAPTURE` only to the Nerve origin. Camera and other
  resources are denied.
- **Audio without a page gesture.** The operator taps Answer on a native
  screen, not in the page. `mediaPlaybackRequiresUserGesture = false` lets the
  agent's audio start without a second tap in the page (otherwise the web call
  would show its "tap to hear audio" state).
- **Session cookie.** The operator logs in once inside the app. The cookie
  (`HttpOnly`, `SameSite=Strict`, 30-day TTL) lives in the WebView's
  `CookieManager`, which native code can read. Native requests to Nerve
  (device registration, decline) send the same cookie, so there is one login
  and no extra secret. The cookie jar is separate from Chrome's; logging in
  to the Chrome PWA doesn't log in the app.
- **Without auth.** With `NERVE_AUTH=false` there is no login and no cookie:
  Nerve's auth middleware lets every `/api/*` request through, including
  `/api/native/*` and the decline. The app doesn't wait for a cookie. It asks
  Nerve, and only a `401` means "log in first". Logging in doesn't load a new
  page (the web app swaps views), so after a `401` the app watches its cookie
  jar for a few minutes and registers as soon as the session cookie appears.
  It compares against the cookie the request went out with, so a login that
  finishes while that request is in flight registers right away.
- **Bridge.** Native code can inject a listener for the Nerve origin only
  (`WebViewCompat.addWebMessageListener`), unlike `addJavascriptInterface`,
  which is exposed to every frame. The call screen uses it to say when a call
  is up and to switch the loudspeaker, and the incoming call sheet to learn
  whether the phone rings for calls itself; see
  [Call lifecycle](#call-lifecycle-inside-the-app).
- **Background microphone.** Android silences microphone capture for apps in
  the background (Android 9+). During a call the app runs a foreground service
  of type `microphone`, started while the app is in the foreground (required
  on Android 14+), so the call keeps working with the screen off.
- **What a WebView lacks.** Web Push and the Notifications API don't exist in
  WebView. Feature detection already hides web-push controls there, and the
  native push replaces them. `beforeinstallprompt` never fires. The page
  doesn't register the service worker in the app (it recognises the app by
  the `NerveAndroid/<version>` token in the user agent) and removes one an
  earlier version left. Offline handling is native: a worker would answer a
  failed page load with the web offline page, and the app's "Can't reach
  Nerve. Is Tailscale on?" screen, which also keeps a tapped Answer link for
  Retry, would never show.

### Answer hand-off

```
FCM data message ─► NervePushService ─► IncomingCallService (rings)
                                               │
                       full-screen intent ─► IncomingCallActivity
                                               │ Answer
                                               ▼
                      KeyguardManager.requestDismissKeyguard (unlock)
                                               │
                                               ▼
       MainActivity loads https://<nerve>/?call=<id>&action=answer
                                               │
           web app (incoming-calls work) posts /api/calls/<id>/answer
           and opens the PR #463 voice call, which asks for the mic
                                               │
     onPermissionRequest(audio) ─► grant
     call-active true (NerveAndroid) ─► OngoingCallService (mic FGS) + earpiece
```

- The deep link is the contract from the incoming-calls work
  (`buildCallDeepLink(id, 'answer')`). The push payload carries it as a path,
  and the app only accepts a relative path, which it resolves against the
  configured origin.
- Answering from the lock screen asks the operator to unlock first. A real
  phone call can be talked through on the lock screen, but the WebView is the
  whole Nerve UI, and showing it over the keyguard would hand the agent
  console to anyone holding the phone. A call-only locked view can come later.
- Decline (screen button or notification action) stops the ringing at once and
  posts `/api/calls/<id>/decline` with the session cookie. If Nerve is
  unreachable, the request times out to `missed` on the server.

## 2. Ringing: call-style notification plus a phone-call service

Options:

1. **Self-managed `ConnectionService` (Telecom, `MANAGE_OWN_CALLS`)** or the
   Jetpack `core-telecom` wrapper. The system knows a call is ringing:
   Bluetooth headset and car buttons, Wear OS, and correct behaviour when a
   cellular call is already active.
2. **`CallStyle` notification with a full-screen intent**, with the ringtone
   played by the app's own foreground service.

A self-managed Telecom app still has to draw its own incoming-call UI, which in
practice is the same `CallStyle` full-screen notification, so option 1 is
option 2 plus Telecom. Telecom adds failure modes that are hard to debug on a
single sideloaded install: `addNewIncomingCall` refusals, a disabled phone
account, and OEM-specific bugs (Signal, for example, keeps Telecom behind a
device allowlist). It also ties the in-call audio to Telecom's state while the
audio actually belongs to WebRTC in the WebView.

**Decision: option 2 for v1, with Telecom as a later addition** for headset
buttons and cellular-call interplay. Details:

- **`IncomingCallService`**, foreground service type `phoneCall`.
  `FOREGROUND_SERVICE_PHONE_CALL` needs `MANAGE_OWN_CALLS` in the manifest (an
  install-time permission), which the app declares. A high-priority FCM message
  lets an app start a foreground service from the background (Android 12+).
- **Notification**: `NotificationCompat.CallStyle.forIncomingCall` with Answer
  and Decline actions, category `CALL`, ongoing, and a full-screen intent to
  `IncomingCallActivity`. When the phone is locked or the screen is off, the
  full-screen activity takes over. When the phone is unlocked and in use,
  Android shows a heads-up call notification instead, the same as the system
  dialer.
- **`IncomingCallActivity`**: `showWhenLocked` and `turnScreenOn`, the agent
  name, the reason, Answer and Decline.
- **Ringtone**: `MediaPlayer`, looping, `USAGE_NOTIFICATION_RINGTONE`, the
  phone's default ringtone, with transient audio focus so music pauses. It
  follows the ringer mode: silent mode is silent, vibrate mode only vibrates.
  Do Not Disturb silences it unless the operator lets Nerve's call channel
  override DND.
- **Vibration**: a ring-ring (two 900 ms buzzes) every 3.8 s with ringtone
  usage, unless the ringer is silent. Each cycle is its own vibration, started
  again by a timer: some phones (Nothing OS) cancel a running vibration for
  their own short system haptics as the call notification appears, and a
  repeating waveform would not come back.
- **Stop conditions**: Answer, Decline, a `call-ended` push (answered
  elsewhere, cancelled by the agent, missed on the server), or the local
  deadline (`ringUntil`, capped at 120 s). A missed or cancelled call leaves a
  "Missed call" notification.
- **Full-screen intent permission (Android 14+)**: `USE_FULL_SCREEN_INTENT` is
  special app access. Google Play revokes it for apps that aren't calling or
  alarm apps; a sideloaded app normally keeps the install-time grant, but some
  builds differ. The app checks `NotificationManager.canUseFullScreenIntent()`
  and links to the setting. Without it the call still rings as a heads-up
  notification.
- **Fallback**: if Android refuses the foreground service, the app posts the
  same notification on a fallback channel with the ringtone as the channel
  sound, marked insistent (the sound repeats until the notification is
  handled) and with a timeout.
- **Duplicates and ordering**: FCM can deliver twice or out of order. The app
  remembers recent call ids and ended ids, so a late `call` after its
  `call-ended` never rings, and a duplicate doesn't restart the ring.

### Ringing while Nerve is open

The app rings for a call whether or not Nerve is in front, and the page's
incoming call sheet has its own ringtone and vibration for browsers. Inside the
app they would play over each other, so the sheet leaves the ringing to the
app when the phone rings for calls itself:

- At boot the page posts `{ type: "native-ring-query" }` to
  `window.NerveAndroid`. The app answers with a `nerve-android:native-ring`
  DOM event, `{ on }`, and sends it again after each registration attempt and
  when the app comes back to the front (the setup screen may have changed it).
- Only a definite answer changes `on`. A registration that succeeded turns it
  on. Nerve saying native push is off, an older Nerve without it, Unregister
  on the setup screen, and a new Nerve URL turn it off, and so does never
  having registered. A failed attempt (Nerve unreachable, a 5xx, not signed
  in) keeps the last value, so a network blip doesn't make a registered phone
  ring twice; the setup screen still shows the error. With `on` false the
  sheet rings with its own ringtone, as in a browser.
- With `on` true the sheet still shows Answer and Decline. Its Silence (and
  Escape), and a pending Answer or Decline, post
  `{ type: "ring-silence", id }`, which stops the app's ringtone for that call;
  the call notification stays until the call ends.
- An older app never answers the query, so the page keeps ringing (with the
  app's ringtone too, as before). An older page never asks and rings as
  before; nothing else changes for it.

### Call lifecycle inside the app

- The call screen posts `{ type: "call-active", active }` to
  `window.NerveAndroid`: `true` once the call holds the microphone (after the
  grant), `false` when it ends or the call screen closes. On `true` the app
  starts `OngoingCallService` (type `microphone`, ongoing `CallStyle`
  notification with Hang up) and the earpiece route; on `false` it ends both.
  Granting the microphone alone starts nothing, so dictating a chat message
  shows no in-call notification and keeps the normal audio route.
- The page posts `call-active` `false` once at boot, so the app knows this
  page load reports its calls. An older page (from a server that predates
  this) never does: for it the app still treats the microphone grant as the
  call, as before, and an older app ignores the message.
- The app also ends the call when its own audio recording stops. On Android
  11+ it watches the `RECORD_AUDIO` app-op for its own package
  (`AppOpsManager.startWatchingActive`; without `WATCH_APPOPS` Android reports
  only the caller's uid, and the WebView records under the app's uid). `AudioManager` recording callbacks are not used: they list every
  app's recordings, anonymised, so another app recording kept the call
  "running". The signal only ends the call once it has shown the app
  recording; it then ends the call after four seconds without recording.
  If it doesn't show the app recording within 20 seconds of the call start
  (no app-op event, every poll false or unknown), the app treats it as
  unavailable on this phone for that call. Android 10 has no per-app signal
  for a regular app at all. In both cases the call ends with the page's
  `call-active` `false` or the WebView's own state: a page navigation (which
  tears down WebRTC), Hang up, or the app closing. A live call is never cut
  off because a phone didn't report the app-op. With an older page the cost
  remains: if the page never starts recording after the grant (the web call
  failed), the in-call notification stays until one of those happens.
- A new page load always ends the call, on every Android version.
- A page the app starts over with (the answer deep link while Nerve is open,
  the hang-up reload, Retry on the error panel, a new Nerve URL) clears the
  WebView's back list once it has finished loading. Without that, each answered
  call left one more page behind, and Back at Chat reloaded Nerve (once per
  call) before it left the app. The page's own back guard for an open surface
  (Settings, the call sheet, the Desk) can be pushed before the clear (the
  call screen an answer link opens), and the clear removes it. So after the
  clear the app dispatches a `nerve-android:history-cleared` DOM event, and the
  page pushes the guard again while a surface is open; Back then closes that
  surface instead of leaving the app. The first load of the app has nothing
  before it and is not cleared.
- Hang up in the notification dispatches a `nerve-android:hangup` DOM event.
  The web call ends at once, as if End was tapped, and posts `call-active`
  `false`, which ends the call in the app. If the call is still up three
  seconds later (an older page doesn't listen), the app reloads Nerve, which
  tears down WebRTC; the web call closes its server session on `pagehide`.

### Earpiece and loudspeaker

A call starts on the earpiece, like a phone call: `CallAudioRoute` asks for
the built-in earpiece with `AudioManager.setCommunicationDevice` while the
call is up (Chromium picks the loudspeaker for WebRTC on its own and is
overruled a few times per choice if it picks again), holds a
`PROXIMITY_SCREEN_OFF_WAKE_LOCK` so the screen turns off at the ear, and
hands the route back to the system when the call ends. A connected headset
(wired, USB, Bluetooth, hearing aid) keeps the call. The call screen shows a
Speaker button inside the app only: the page posts
`{ type: "audio-route", speaker }` to `window.NerveAndroid` (an
androidx.webkit message listener limited to the Nerve origin), and the app
reports the route back with a `nerve-android:audio-route` DOM event.

This only works because the agent's voice is real call audio. Android's
shared low-latency output (AAudio MMAP) runs as media, and a WebRTC stream
that starts while a low-latency media stream is open joins it: the voice
then follows media volume (silent at zero), can only use the loudspeaker,
and the volume keys, which control call volume during a call, can't reach
it. Nerve's UI sounds (call tones, pings) therefore use
`latencyHint: 'playback'` contexts (`src/lib/uiAudioContext.ts`), which take
a normal output, so a call opens its own voice-call stream.

## 3. Wake-up when the app is closed: FCM

The phone has to be woken from Doze within a second or two, with the app not
running. Options:

| Option | Wakes a closed app in Doze | Needs | Verdict |
|---|---|---|---|
| **FCM high-priority data message** | Yes. The only push channel Android exempts from Doze by design; Google Play services keeps one connection for all apps. | A free Firebase project; a service-account key on the server; Play services on the phone. | **Chosen** |
| UnifiedPush with ntfy.sh | Depends on the distributor. The Play build of ntfy wakes through ntfy.sh's own FCM; the F-Droid build keeps a persistent connection. | The ntfy app on the phone; a public ntfy server sees the (encrypted) traffic. | Fallback for a Google-free phone |
| UnifiedPush with self-hosted ntfy on the tailnet | Only while the phone's Tailscale tunnel and ntfy's socket survive Doze. | ntfy server on the VPS, ntfy app. | Not reliable enough to ring |
| App's own persistent connection over Tailscale | Same Doze problem, plus battery cost and Android 15 foreground-service time limits. | Nothing external. | Rejected |

FCM is internet-side and doesn't need the tailnet. The VPS needs outbound HTTPS
to `oauth2.googleapis.com` and `fcm.googleapis.com`; the phone needs Google
Play services. After the push, Answer and Decline go to Nerve over Tailscale.
If Tailscale is down, the phone still rings and shows the caller, and Answer
shows "Can't reach Nerve. Is Tailscale on?" with a button that opens Tailscale.
Set Tailscale on the phone to always-on VPN.

### Privacy: the payload is encrypted

Google relays the message, so the reason text ("your server is down") would
otherwise pass through FCM. At registration (over the tailnet, with the
session cookie) the app generates a random 256-bit key and sends it to Nerve.
Nerve encrypts each payload with AES-256-GCM using that key and the device id
as associated data. FCM sees only `{nerve, d, n, c}` (version, device id,
nonce, ciphertext). The key never leaves the phone and the Nerve server.

### No `google-services.json` in the APK

The app doesn't use the Google Services Gradle plugin. After login it fetches
the Firebase client settings (project id, app id, API key, sender id; these
are public identifiers, not secrets) from `GET /api/native/config` and starts
Firebase in code. The same APK works with whatever Firebase project the
operator creates, and the build needs no Firebase files. The settings are
cached so a cold start from a push can start Firebase before the message is
handled.

### Server change: a `native` delivery channel next to web push

New module `server/lib/native-push/`, mounted as `/api/native/*` behind the
normal auth middleware, off unless `NERVE_NATIVE_PUSH` names a provider
(`fcm` for Android, `apns` for iOS, or `fcm,apns` for both):

- `devices.ts`: device registry in `${NERVE_DATA_DIR:-~/.nerve}/native/devices.json`
  (mode 0600, atomic writes), keyed by the app's installation id, at most 10
  devices.
- `crypto.ts`: AES-256-GCM payload sealing.
- `fcm.ts`: FCM HTTP v1 sender. Signs the service-account JWT with
  `node:crypto` (no Google SDK dependency), caches the access token, refreshes
  it once on 401, retries once on 429/5xx, and reports tokens FCM no longer
  accepts (`UNREGISTERED`, `SENDER_ID_MISMATCH`, invalid token) so the device
  is removed.
- `delivery.ts`: `NativePushDelivery.sendToAll(message)` and
  `createNativeCallNotifier(delivery)`, which returns a `CallRequestNotifier`
  (`onIncomingCall`, `onCallRequestEnded`) for the incoming-calls store.
- `index.ts`: `registerNativeCallNotifier(addCallRequestNotifier)`, which
  registers that notifier and returns the unregister function, or does
  nothing and returns `null` while native push is off.
- `server/routes/native.ts`: the HTTP API.

`server/routes/calls.ts` registers the notifier next to the SSE notifier it
already registers:

```ts
registerNativeCallNotifier(addCallRequestNotifier);
```

`NERVE_NATIVE_PUSH` is the feature flag. While it is unset, the call registers
nothing. When it is set, the server entry point resolves the settings at
startup (`checkNativePushAtBoot`), so a broken Firebase setup is logged when
Nerve starts, not at the first call. The service-account key is parsed with
`crypto.createPrivateKey` (RSA only) and `token_uri` must be on
`https://oauth2.googleapis.com/`, so a mangled key reads as misconfigured
instead of enabled. The notifier only reads the request fields it needs
(`id`, `agentId`, `reason`, `urgency`, `createdAt`, `ringUntil`, `state`,
`endedAt`), so the store's
`addCallRequestNotifier` fits as is and native-push doesn't import the store.
`server/lib/native-push/index.test.ts` checks this against a copy of the
store's notifier types. The store's `emit` already catches and logs
rejected notifier promises, so a failed push never affects the call.

FCM message rules:

- `call`: `android.priority = HIGH`, TTL = remaining ring time (a phone that
  was offline for the whole ring never rings late), `collapse_key = call_<id>`
  so a pending `call-ended` replaces a pending `call`.
- `call-ended`: high priority (it must wake the phone to stop the ringtone),
  TTL 10 minutes, same collapse key.
- `test`: a 20-second ring, sent from `POST /api/native/devices/:id/test`.

#### API

All routes need the operator session (cookie) when `NERVE_AUTH=true`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/native/config` | `{ enabled, provider, fcm?: { projectId, applicationId, apiKey, senderId }, reason? }`. The app uses `fcm` to start Firebase. |
| GET | `/api/native/devices` | Registered devices, without tokens or keys. |
| POST | `/api/native/devices` | Register or refresh: `{ installationId, platform: "android", provider: "fcm", token, key, name?, appVersion? }`. `key` is the base64 32-byte payload key. |
| DELETE | `/api/native/devices/:id` | Unregister a device. |
| POST | `/api/native/devices/:id/test` | Ring that device with a test call (5 per minute). |

#### Payload (inside the encryption)

```json
{ "v": 1, "type": "call", "id": "call_…", "agentId": "linus", "agentName": "Linus",
  "reason": "The deploy failed and I need a decision", "urgency": "normal",
  "createdAt": 1795900000000, "ringUntil": 1795900045000, "sentAt": 1795900000120,
  "answerPath": "/?call=call_…&action=answer", "declinePath": "/api/calls/call_…/decline" }

{ "v": 1, "type": "call-ended", "id": "call_…", "agentId": "linus", "agentName": "Linus",
  "state": "missed", "endedAt": 1795900045000, "sentAt": 1795900045010 }
```

The phone uses `ringUntil` directly when its clock is within two minutes of
`sentAt`, and `now + (ringUntil - sentAt)` otherwise. The ring never lasts more
than two minutes from arrival. Worst cases, with the default 45-second ring:

- **Clocks within two minutes.** The ring ends at Nerve's `ringUntil` read on
  the phone's clock, so a phone clock that is off by `e` moves the end by `e`:
  a slow clock rings up to `e` longer (Nerve has already marked the call
  missed and sent `call-ended`, which stops it when it arrives), a fast clock
  rings `e` shorter, and a clock more than about 44 seconds fast shows a missed
  call instead of ringing. Phones with automatic date and time are off by far
  less than a second.
- **Fallback (clocks more than two minutes apart).** The ring lasts the full
  ring window from arrival, so a push FCM delivered `d` seconds late rings `d`
  seconds past Nerve's `ringUntil`. FCM drops the push once its TTL (the
  remaining ring time) runs out, so `d` is below one ring window: at worst the
  phone rings one full window (45 seconds by default, 120 at most) after Nerve
  timed the call out, unless the `call-ended` push stops it sooner. Answering
  then gets "no longer ringing".

#### Configuration

| Variable | Meaning |
|---|---|
| `NERVE_NATIVE_PUSH` | `fcm` turns the Android channel on; `apns` the iOS one; `fcm,apns` both. Unset or `off`: no routes send anything, registration returns 503. |
| `NERVE_FCM_SERVICE_ACCOUNT` | Path to the Firebase service-account JSON (secret; `chmod 600`). |
| `NERVE_FCM_CLIENT_CONFIG` | Path to the Android app's `google-services.json` (not secret). Nerve reads the app id, API key and sender id from it. |
| `NERVE_FCM_APP_ID`, `NERVE_FCM_API_KEY`, `NERVE_FCM_SENDER_ID` | Instead of `NERVE_FCM_CLIENT_CONFIG`. |
| `NERVE_ANDROID_PACKAGE` | Package name to pick from `google-services.json` (default `io.github.daggerhashimoto.nerve`). |
| `NERVE_APNS_KEY_FILE`, `NERVE_APNS_KEY_ID`, `NERVE_APNS_TEAM_ID`, `NERVE_IOS_BUNDLE_ID` | iOS/APNs settings, documented in [IOS-APP.md](./IOS-APP.md). |

## 4. Distribution: sideloaded APK

- **Debug APK first** (`./gradlew assembleDebug`), signed with a debug key.
  Install it from a file or with `adb install`. Good for the first real-device
  test.
- **Release APK** for daily use: the operator creates a keystore on their own
  machine (`keytool -genkeypair …`), keeps it out of the repository, and builds
  with `NERVE_KEYSTORE`, `NERVE_KEYSTORE_PASSWORD`, `NERVE_KEY_ALIAS` and
  `NERVE_KEY_PASSWORD` set. Every later update must be signed with the same
  key. Switching between the debug and release builds needs an uninstall,
  because their signatures differ.
- **Android developer verification.** Google is rolling out a requirement that
  apps on certified Android devices come from verified developers, including
  sideloaded apps (starting September 2026 in a few countries, wider later).
  `adb install` from a computer stays available for development. Check the
  current state for the operator's country and phone before relying on file
  installs.
- **Play Store** only if wanted later. It needs a developer account and a
  full-screen-intent declaration (calling apps qualify).

## 5. Code location: `android/` in this repository

- The app and the server contract (payload format, encryption, registration
  API, deep link) change together. One branch and one review cover both, and a
  test fixture produced by the server is decrypted by the app's unit test.
- The installer and the Node build ignore `android/`; it adds no npm
  dependencies.
- A separate repository would make sense if the app got its own release
  cadence, contributors, or Play listing. Moving it out later is cheap.

## Operator steps

### Firebase (free, needs a Google account)

1. Create a Firebase project at <https://console.firebase.google.com> (Google
   Analytics not needed).
2. Add an Android app with package name `io.github.daggerhashimoto.nerve`. Skip
   the SDK steps. Download `google-services.json`.
3. Project settings → Service accounts → Generate new private key. This JSON is
   a secret.
4. Make sure the Firebase Cloud Messaging API (V1) is enabled (Project settings
   → Cloud Messaging).
5. On the Nerve host, store both files outside the repository, for example
   `~/.nerve/native/google-services.json` and
   `~/.nerve/native/fcm-service-account.json` (`chmod 600`), and add to
   Nerve's `.env`:

   ```
   NERVE_NATIVE_PUSH=fcm
   NERVE_FCM_SERVICE_ACCOUNT=/home/<user>/.nerve/native/fcm-service-account.json
   NERVE_FCM_CLIENT_CONFIG=/home/<user>/.nerve/native/google-services.json
   ```

6. Restart Nerve. The startup log says `[native-push] FCM is on` or explains
   what is wrong with the settings.

### Phone

1. Tailscale installed and set to always-on VPN.
2. Allow installs from the file manager or browser you use (Settings → Apps →
   Special app access → Install unknown apps), or use `adb install`.
3. Install the APK, open **Nerve**, enter the Nerve URL
   (`https://<node>.<tailnet>.ts.net`), and log in. With `NERVE_AUTH=false`
   there is nothing to log in to; the app registers on the first page load.
4. On the **Call setup** screen (opens on first run, and from the launcher
   icon's long-press menu), allow:
   - Notifications (Android 13+);
   - Full-screen calls (Android 14+, special app access);
   - Microphone;
   - Unrestricted battery use (recommended; some OEMs kill background apps
     despite FCM).
5. Check "Push: registered", then tap **Ring this phone (via Nerve)** with the
   phone locked to test the whole path. **Ring locally** tests only the ringing
   screen.
6. Optional: Settings → Notifications → Nerve → Incoming calls → allow
   "Override Do Not Disturb".

## Failure modes

| Situation | Behaviour |
|---|---|
| Phone offline for the whole ring | FCM drops the message at TTL; nothing rings late. |
| Push arrives after `ringUntil` | No ring; a missed-call notification. |
| Tailscale down on the phone | Rings; Answer shows a reachability error with "Open Tailscale"; Decline is local only. |
| Session cookie expired | Push still rings (the FCM token stays registered); Answer lands on the Nerve login, and registration refresh reports "not signed in" on the setup screen. |
| FCM token rotated | `onNewToken` re-registers (unless the phone was unregistered); Nerve also drops tokens FCM rejects, but only while the device still holds the rejected token, so a re-registration that raced the failed send survives. |
| Unregister on the setup screen | Remembered across restarts: page loads and token rotation don't register again, and the phone ignores call pushes. If Nerve couldn't be told, the app tells it again on the next page load. Only **Register** undoes it. |
| Nerve URL changed | The app removes its device from the old server (best effort), makes a new payload key so the old server's pushes no longer open, and registers with the new one only when the phone is not opted out; an Unregister opt-out carries over to the new server, which then gets no registration. A registration answer that arrives after the key changed (even after switching away and back) is ignored, and the stored fingerprint covers a digest of the key, so the next refresh registers the current key. |
| Call ends while unlocking to answer | The answer link doesn't open; a short message says the call ended. |
| Ringer silent or vibrate | Respected, also with Nerve open: the page plays no ringtone of its own while the phone rings for calls. |
| Do Not Disturb | Silenced unless the channel may override DND. |
| Full-screen intent denied | Heads-up call notification with Answer and Decline. |
| Foreground service refused | Insistent notification on the fallback channel. |
| Logout in the web UI | The phone stays registered (v1). Unregister from the setup screen. |

## What needs a real device

The VPS can build the APK and run the unit tests; it can't run Android. On a
real phone, check:

- the full-screen screen over the lock screen, screen off and on, phone locked
  and unlocked;
- the ringtone loop, vibration, silent/vibrate/DND behaviour, audio focus;
- FCM wake-up from Doze (`adb shell dumpsys deviceidle force-idle`) and after
  the app was swiped away or force-stopped (a force-stopped app gets no FCM
  until it is opened again; that is Android behaviour);
- Answer → unlock → web call: microphone, agent audio without a second tap,
  earpiece versus speaker routing, the call continuing with the screen off;
- Decline, cancel by the agent, server-side timeout, and a call answered on
  another device each stopping the ring;
- a call while Nerve is open and in front ringing once (the phone's ringtone,
  no web ringtone on top), Silence in the page's call sheet stopping the
  phone's ringtone, and the sheet ringing by itself after Unregister on the
  setup screen or on a server without native push;
- Back at Chat with nothing open leaving the app straight away after a call
  answered while Nerve was open, after Hang up in the in-call notification,
  and after Retry on the error panel (no Nerve reload, one press); Back still
  closing the call sheet, Settings, or the Desk first, also when
  the Desk was the last view used;
- the in-call notification going away as soon as the web call hangs up, and
  Hang up in it ending the call without a reload; dictating a message showing
  no in-call notification, earpiece route or screen-off at the ear;
- the in-call notification staying for a whole long call, also while another
  app records (the `RECORD_AUDIO` app-op signal must not end a live call);
  with a page from an older server, it going away a few seconds after the web
  call hangs up (that signal);
- registration right after logging in (no page load), and with
  `NERVE_AUTH=false`;
- OEM battery managers (Samsung, Xiaomi, OnePlus) not delaying FCM.
