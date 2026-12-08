# Nerve for iOS

Status: the app, the APNs server channel and the TestFlight pipeline are in
this repository. Shipping a build to TestFlight needs an Apple Developer
Program membership and an App Store Connect API key; those are the only
credentials the operator has to supply. See [TestFlight](#testflight) for the
exact steps.

The iOS app is the counterpart to [Nerve for Android](./ANDROID-APP.md). It
shows Nerve in a native WKWebView and rings like a phone when an agent calls
you, including on the lock screen and when the app is closed. Answering opens
the existing web voice call inside the app; the app does not reimplement
WebRTC.

## What it does

- **Nerve in a native shell.** WKWebView loads the configured `https://` origin,
  keeps the session cookie, grants the microphone to the Nerve origin only,
  handles uploads and downloads, opens external links in Safari, and shows the
  same "Can't reach Nerve. Is Tailscale on?" panel as Android.
- **A real incoming-call screen.** PushKit VoIP pushes wake the app from a
  terminated state; CallKit shows the system call screen with Answer and
  Decline. The ring follows the phone's silent and Do Not Disturb settings and
  shows in Recents.
- **Answer → web call.** Answer opens the same `/?call=<id>&action=answer`
  path the Android app uses; the web app posts the answer and starts the voice
  call. The CallKit call stays up while that page loads and starts the web
  call (up to 60 seconds), then ends when the web call ends. The microphone
  foreground lifetime is kept alive by CallKit and the `audio` and `voip`
  background modes.
- **One bridge contract.** The iOS app exposes `window.NerveAndroid` (and
  `window.NerveIOS`) through a `WKScriptMessageHandler`. The web app's existing
  `call-active`, `audio-route`, `native-ring-query` and `ring-silence` messages
  work unchanged, as do the `nerve-android:*` DOM events. Mute in the CallKit
  call screen dispatches `nerve-android:set-muted`; the web call applies it,
  and CallKit shows the mute only once the page confirms it. The page's own
  Mute button posts `call-muted`, and the app asks CallKit for the same state;
  neither side sends a mute back to where it came from. The user agent adds
  `NerveiOS/<version>`, which the web app uses to skip Web Push and service
  worker registration in the app, just as it does for `NerveAndroid/`.
- **Sealed pushes.** At registration the app generates a random 256-bit key
  and sends it to Nerve over the tailnet. Every APNs payload is AES-256-GCM
  sealed under that key with the device id as associated data. Apple sees only
  `{nerve, d, n, c}`. The same wire format as Android
  (`server/lib/native-push/crypto.ts`).

## Server configuration

The native channel is off until `NERVE_NATIVE_PUSH` names a provider. Use
`apns` for iOS only, `fcm` for Android only, or `fcm,apns` for both. Ringing
Android and iOS together needs `fcm,apns` with the Firebase settings from
[Nerve for Android](./ANDROID-APP.md) as well; `apns` alone gives Android no
native push.

1. In the Apple Developer portal, create an **APNs Auth Key** (Keys → + → Apple
   Push Notifications service). Download the `.p8` once; note its Key ID (10
   characters). Note the Team ID from Membership.
2. Store the key outside the repository and make it private:
   ```bash
   mkdir -p ~/.nerve/native
   chmod 700 ~/.nerve/native
   cp AuthKey_ABC123DEFG.p8 ~/.nerve/native/AuthKey_ABC123DEFG.p8
   chmod 600 ~/.nerve/native/AuthKey_ABC123DEFG.p8
   ```
3. Add to Nerve's `.env`:
   ```bash
   NERVE_NATIVE_PUSH=apns
   NERVE_APNS_KEY_FILE=~/.nerve/native/AuthKey_ABC123DEFG.p8
   NERVE_APNS_KEY_ID=ABC123DEFG
   NERVE_APNS_TEAM_ID=TEAM123456
   NERVE_IOS_BUNDLE_ID=io.github.daggerhashimoto.nerve
   ```
   If Firebase is configured for Android too, use
   `NERVE_NATIVE_PUSH=fcm,apns` instead, so both platforms ring.

   Optional:
   - `NERVE_APNS_TOPIC` overrides the APNs topic. The default is
     `<NERVE_IOS_BUNDLE_ID>.voip`.
   - `NERVE_APNS_ENVIRONMENT` is the default environment for devices that do
     not report one (`production` for TestFlight and the App Store, `sandbox`
     for a Debug build). The app reports its own environment at registration,
     so a phone can switch between a Debug build and TestFlight without
     changing the server.
4. Restart Nerve. The startup log says
   `[native-push] APNs (iOS) is on` (or both providers). A bad key, Key ID or
   Team ID is reported at startup as misconfigured.
5. Register the phone from the app's **Call setup** screen. `Push` must say
   **Registered**. **Ring this phone (via Nerve)** exercises the whole APNs
   path; **Ring locally** exercises CallKit without the server.

The public `GET /api/native/config` response includes
`{ providers: ["apns"], apns: { topic, environment } }`. The APNs key, Key ID
and Team ID never leave the server.

## Build

Needs Xcode 16 or newer, [XcodeGen](https://github.com/yonaskolb/XcodeGen), and
an Apple Developer team for a signed build.

```bash
brew install xcodegen
cd ios
xcodegen generate
open Nerve.xcodeproj
```

Select your team under **Signing & Capabilities**, choose a device, and run.
For a Debug build on a physical device, the `Nerve.debug.entitlements` file
uses the APNs sandbox environment; TestFlight and Release builds use
`Nerve.entitlements` with production.

Command-line build and tests (no signing needed for the simulator):

```bash
cd ios
xcodegen generate
xcodebuild -project Nerve.xcodeproj -scheme Nerve \
  -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 16' \
  CODE_SIGNING_ALLOWED=NO test
```

The generated `Nerve.xcodeproj` is not committed; `project.yml` is the source
of truth, so a merge does not fight over `project.pbxproj`.

### Layout

```
ios/
  project.yml                XcodeGen target, scheme, signing and build settings
  Nerve/Sources/
    App/                     SwiftUI entry point and AppDelegate
    Core/                    origin, settings, registration rules, API client,
                             payload crypto, call messages, push registrar
    Calls/                   PushKit + CallKit, audio session
    Web/                     WKWebView shell, bridge, uploads/downloads
    UI/                      setup screen, error panel, web shell wrapper
  Nerve/Resources/           Info.plist, entitlements, AppIcon
  NerveTests/                origin, message, crypto and registration tests
  fastlane/                  beta lane: build, sign, upload to TestFlight
```

The shared sealed-payload test vector is
`ios/NerveTests/Fixtures/sealed-call-vector.json`, the same file the Android
app and the server test use. The iOS test opens it with CryptoKit, so the
three implementations cannot drift.

## Call flow

```
APNs VoIP push (topic <bundle>.voip)
      │  { nerve, d, n, c }
      ▼
PushKitManager (main queue)
      │  AES-256-GCM open with the install key
      ▼
CallMessage.parse → CallKitManager.reportIncoming
      │
      ▼
iOS incoming-call screen (lock screen, silent/DND respected)
      │ Answer                       │ Decline
      ▼                              ▼
CallKit answer action                POST /api/calls/<id>/decline
      │
      ▼
Nerve opens /?call=<id>&action=answer
      │
      ▼
web app answers and starts the voice call
      │  call-active true
      ▼
AudioSessionManager: .playAndRecord / .voiceChat, background audio
```

The app schedules a local end at `ringUntil` (capped at 120 seconds). Unlike
Android, the server does **not** send `call-ended` over VoIP: Apple requires
every VoIP push to report a CallKit call before the callback returns, and an
already-ended call has nothing to report. A call cancelled by the agent or
answered on another device therefore stops ringing on iOS at `ringUntil`, not
instantly. The local end also posts a missed-call notification when
notifications are allowed.

## TestFlight

The TestFlight lane needs:

| Credential | Where it comes from | Used for |
|---|---|---|
| Apple Developer Team ID | Apple Developer → Membership | signing |
| App Store Connect API Key ID | App Store Connect → Users and Access → Integrations → App Store Connect API | uploading |
| Issuer ID | same page | uploading |
| API private key (`.p8`) | same page, downloaded once | uploading |

The APNs Auth Key from [Server configuration](#server-configuration) is a
different key. Do not use it for App Store Connect.

### One-time App Store Connect setup

1. Join the Apple Developer Program (the free account cannot upload to
   TestFlight).
2. Create the app record once, by hand. The Fastlane lane does not create
   it: `produce` cannot use an App Store Connect API key, and uploading to an
   app that has no record fails.
   1. In the Apple Developer portal, **Certificates, Identifiers & Profiles →
      Identifiers → +**, register an explicit App ID with bundle id
      `io.github.daggerhashimoto.nerve` and turn on **Push Notifications**.
   2. In App Store Connect, **Apps → + → New App**: platform iOS, the name you
      want (it must be unused on the App Store, for example
      `Nerve: Agent Cockpit`), primary language English (U.S.), the bundle id
      from step 1, and any SKU (for example `nerve-ios`).

   Instead of both steps, an Apple ID login (with two-factor authentication)
   can do it from `ios/`. Install the gems first, then create the app and
   turn on Push Notifications (`produce` registers the App ID without it):

   ```bash
   cd ios
   bundle install
   bundle exec fastlane produce --username you@example.com --app_identifier io.github.daggerhashimoto.nerve --app_name "Nerve: Agent Cockpit" --sku nerve-ios --language en-US
   bundle exec fastlane produce enable_services --username you@example.com --app_identifier io.github.daggerhashimoto.nerve --push-notification
   cd ..
   ```

   The bundle id string can match the Android package; App Store Connect
   treats iOS and Android as separate platforms.
3. Create an App Store Connect API key with **App Manager** or **Admin** access.
   Download the `.p8` and note the Key ID and Issuer ID.
4. Add the phone's UDID? Not for TestFlight. TestFlight builds are distributed
   by Apple; internal testers are App Store Connect users, external testers use
   a public link after Beta App Review.

### Upload from this Mac

From the repository root, check the environment first; it names anything
missing without printing secrets:

```bash
scripts/ios-testflight-preflight.sh
```

Then:

```bash
cd ios
xcodegen generate
bundle install
export APPLE_TEAM_ID=TEAM123456
export ASC_KEY_ID=ABC123DEFG
export ASC_ISSUER_ID=00000000-0000-0000-0000-000000000000
export ASC_KEY_PATH="$HOME/.appstoreconnect/private_keys/AuthKey_ABC123DEFG.p8"
export BUILD_NUMBER="$(date -u +%Y%m%d%H%M)"
export TESTFLIGHT_CHANGELOG="First Nerve iOS build"
bundle exec fastlane beta
```

The lane needs the app record from the one-time setup and the
`Nerve.xcodeproj` that `xcodegen generate` writes (see [Build](#build)); the
project is not committed. It archives with
automatic signing and the API key (`-allowProvisioningUpdates`), exports an
App Store build, and uploads it to TestFlight. `BUILD_NUMBER` must increase
for every upload. Local and GitHub uploads both use the UTC minute
(`YYYYMMDDHHMM`), so they keep increasing whichever one ran last; always pass
`-u` to `date`, since local time can run hours ahead of UTC.

### Upload from GitHub Actions

The workflow `.github/workflows/ios.yml` builds and tests on every iOS change.
The **Upload to TestFlight** job is manual:

1. Add repository secrets in **Settings → Secrets and variables → Actions**:
   - `APPLE_TEAM_ID`
   - `ASC_KEY_ID`
   - `ASC_ISSUER_ID`
   - `ASC_PRIVATE_KEY` — the full `.p8` contents, including the BEGIN/END lines.
2. Run **Actions → iOS → Run workflow**, set `upload_to_testflight` to true, and
   optionally fill in `changelog`.
3. The build number is the UTC minute (`YYYYMMDDHHMM`), the same scheme as an
   upload from this Mac. To set it yourself, fill in `build_number` (digits
   only, higher than the last uploaded build). When processing finishes, the
   build appears under TestFlight in App Store Connect.

If you want a required reviewer before an upload, create an environment named
`testflight` with that rule and add `environment: testflight` to the upload job
in `.github/workflows/ios.yml`.

Without those four secrets the upload job fails before it contacts Apple with
a clear `Missing repository secret …` message. The build/test job needs no
secrets.

### Distribution notes

- **Internal testers** (App Store Connect users on the team) can install a
  build as soon as processing finishes; internal testing does not go through
  Beta App Review.
- **External testers** need Beta App Review. A Nerve build points at the
  operator's own server, so describe the app as an operator console for a
  self-hosted OpenClaw gateway in the review notes and provide a demo account
  or a test server.
- The app is iPhone-only (`TARGETED_DEVICE_FAMILY = 1`). iPad support can be
  enabled later; the web UI is responsive.
- Export compliance: `ITSAppUsesNonExemptEncryption` is false; the app uses
  only HTTPS and standard OS encryption.

## Security

- The app binds to the same tailnet-only Nerve origin as Android. It does not
  add a public relay. APNs is used only to wake the phone; Answer and Decline
  go to Nerve over the tailnet.
- The APNs key, Key ID and Team ID stay on the server. The app receives only
  the public topic and environment, and its own registration response.
- The payload key never leaves the phone or the server. Apple sees ciphertext.
- The WKWebView session cookie is read only to authenticate registration and
  decline requests. It is not stored anywhere else.
- `WKScriptMessageHandler` is accepted only from the main frame of the
  configured Nerve origin; microphone grants are limited to that origin too.

## What needs a real phone

The simulator covers the shell, tests and CallKit UI, but not the end-to-end
ring:

- APNs VoIP push from a terminated app, on the lock screen, screen off and on;
- Answer → unlock → web call: microphone, agent audio, earpiece/speaker, the
  call continuing with the screen off;
- Decline, ring timeout, missed-call notification;
- silent / vibrate / Do Not Disturb behaviour (CallKit follows the system);
- a call while Nerve is open and in front (CallKit ring, no double ringtone);
- registration right after login with `NERVE_AUTH=true`, and with
  `NERVE_AUTH=false`;
- Tailscale down: the call rings, Answer shows the reachability panel;
- a Debug (sandbox) build and a TestFlight (production) build registering to
  the same server, and the server routing each to the right APNs host.

## Failure modes

| Situation | Behaviour |
|---|---|
| Phone offline for the whole ring | APNs drops the push at its expiration; nothing rings late. |
| Push arrives after `ringUntil` | No ring; a missed-call note if notifications are allowed. |
| Tailscale down | Rings; Answer shows "Can't reach Nerve. Is Tailscale on?" with Tailscale and Retry. |
| Session cookie expired | Ring still arrives (the token stays registered); Answer lands on the login. Registration status says "Not signed in". |
| APNs token rotated | PushKit `didUpdate` re-registers on the next app run. |
| Unregister on the setup screen | Stored; page loads and token rotation do not register again. Only Register clears it. |
| Nerve URL changed | The old server is told (best effort), the payload key rotates, and the phone registers with the new server unless opted out. |
| Agent cancels or answers elsewhere | iOS stops at `ringUntil`; see the note above. |
| A second call while one is ringing or up | Reported to CallKit and ended at once (one call at a time); PushKit requires a report for every VoIP push. |
| Push the phone cannot open (an old key after a server change, another device id) | Reported to CallKit as a call from "Nerve" and ended at once, with no agent name or reason. |
| Full-screen CallKit denied? | CallKit is system UI; the call still rings as a CallKit call. |
| Logout in the web UI | The phone stays registered (v1). Unregister from the setup screen. |

## Operator checklist

1. Server: `NERVE_NATIVE_PUSH=apns` (or `fcm,apns` when Firebase is set up for
   Android too), APNs key configured, restarted, startup log says APNs is on.
2. Mac: Xcode 16+, XcodeGen, Apple Developer team.
3. App Store Connect: app record, API key, app name.
4. GitHub: four secrets, run the workflow with `upload_to_testflight`.
5. Phone: install the TestFlight build, enter the Nerve URL, log in, finish
   **Call setup**, then **Ring this phone (via Nerve)** with the phone locked.
