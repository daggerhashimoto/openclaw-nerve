# Nerve for Android

A small native app that shows Nerve in a WebView and rings like a phone call
when an agent calls you: full-screen call screen on the lock screen, your
ringtone on loop, vibration, and it works with the app closed. Answer opens
the web voice call inside the app.

Design, server side and operator steps: [docs/ANDROID-APP.md](../docs/ANDROID-APP.md).

## Layout

```
app/src/main/java/io/github/daggerhashimoto/nerve/
  MainActivity.kt          WebView shell: mic grants for the Nerve origin only, uploads,
                           downloads, external links, microphone service during calls
  SetupActivity.kt         Nerve URL, permissions, push status, test rings
  NerveOrigin.kt           https origin handling; the only place paths become URLs
  NerveApi.kt              JSON client that reuses the WebView's session cookie
  Prefs.kt                 app-private settings (backups off)
  push/NervePushService    FCM messages → CallRouter
  push/PushRegistrar       /api/native/config → start Firebase → /api/native/devices
  push/RegistrationRules   throttle, opt-out, stale origin and payload key decisions (unit-tested)
  push/SignInWatch         registers after a login that loads no page (unit-tested)
  push/PayloadCrypto       AES-256-GCM, mirrors server/lib/native-push/crypto.ts
  call/CallMessage         push payloads, mirrors server/lib/native-push/payload.ts
  call/CallRouter          dedupe, late-call handling, CallState
  call/CallGuards          per-call checks before ringing, stopping and answering (unit-tested)
  call/IncomingCallService phoneCall foreground service: notification + Ringer
  call/IncomingCallActivity full-screen call screen (unlock to answer)
  call/OngoingCallService  microphone foreground service while the web call runs
  call/AppRecordingWatcher this app's own microphone use (Android 11+ app-op)
  call/RecordingSignal     when that signal may end the call, with the fallback (unit-tested)
  call/Ringer              looping ringtone + vibration, follows the ringer mode
```

## Build

Needs JDK 17 and the Android SDK (platform 36, build tools). Android Studio
works as is. From the command line:

```bash
cd android
export ANDROID_HOME=~/Android/Sdk          # wherever the SDK lives
./gradlew assembleDebug testDebugUnitTest
# APK: app/build/outputs/apk/debug/app-debug.apk
```

Optional: bake in the Nerve URL so the first launch skips typing it. Pass it on
the command line; don't commit it.

```bash
./gradlew assembleDebug -Pnerve.url=https://my-host.my-tailnet.ts.net
```

The build needs no Firebase files. The app fetches the Firebase client settings
from Nerve (`GET /api/native/config`) after login.

On a small machine, cap the heap: `./gradlew --no-daemon -Dorg.gradle.jvmargs=-Xmx1536m assembleDebug`.

### Release build

Create a signing key once, on your own machine, and keep it out of the
repository. Every update must be signed with the same key.

```bash
keytool -genkeypair -v -keystore ~/nerve-release.jks -alias nerve \
  -keyalg RSA -keysize 4096 -validity 10000

NERVE_KEYSTORE=~/nerve-release.jks NERVE_KEYSTORE_PASSWORD=… \
NERVE_KEY_ALIAS=nerve NERVE_KEY_PASSWORD=… ./gradlew assembleRelease
# APK: app/build/outputs/apk/release/app-release.apk
```

Debug and release builds have different signatures: uninstall one before
installing the other.

## Install

- With a cable: `adb install -r app/build/outputs/apk/debug/app-debug.apk`
  (from `android/`). `-r` keeps the app's data when the new build has the same
  signature.
- Without: copy the APK to the phone and open it; allow "Install unknown apps"
  for the file manager or browser when Android asks.

Then open **Nerve**, enter the Nerve URL, log in (unless Nerve runs with
`NERVE_AUTH=false`), and finish **Call setup** (also in the launcher icon's
long-press menu).

## Tests

`./gradlew testDebugUnitTest` runs JVM tests for the payload crypto (against the
vector the server test seals, `app/src/test/resources/sealed-call-vector.json`),
message parsing, origin handling, the registration rules (throttle, opt-out,
stale origin and payload key), the sign-in watch, the call guards (ended or
mismatched calls) and the recording-signal decisions. Ringing, the lock screen, FCM and the
WebView call need a real phone; see the checklist in docs/ANDROID-APP.md.
