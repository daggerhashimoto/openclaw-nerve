# Nerve for iOS

Native SwiftUI + WKWebView shell for Nerve, with PushKit/CallKit incoming
agent calls and a TestFlight pipeline. Design, server settings and the full
operator checklist: [docs/IOS-APP.md](../docs/IOS-APP.md).

## Build

Needs Xcode 16+ and [XcodeGen](https://github.com/yonaskolb/XcodeGen):

```bash
brew install xcodegen
cd ios
xcodegen generate
open Nerve.xcodeproj
```

Set your Apple Developer team under **Signing & Capabilities**. The Debug
configuration uses APNs sandbox; Release and TestFlight use production.

Command line:

```bash
xcodebuild -project Nerve.xcodeproj -scheme Nerve \
  -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 16' \
  CODE_SIGNING_ALLOWED=NO test
```

## TestFlight

```bash
cd ios
bundle install
export APPLE_TEAM_ID=TEAM123456
export ASC_KEY_ID=ABC123DEFG
export ASC_ISSUER_ID=00000000-0000-0000-0000-000000000000
export ASC_KEY_PATH="$HOME/.appstoreconnect/private_keys/AuthKey_ABC123DEFG.p8"
export BUILD_NUMBER="$(date -u +%Y%m%d%H%M)"
bundle exec fastlane beta
```

The lane does not create the App Store Connect app record; create it once
first. To upload from GitHub instead, add the four repository secrets and run
**Actions → iOS → Run workflow** with `upload_to_testflight`; it uses the same
UTC build number scheme. See [docs/IOS-APP.md](../docs/IOS-APP.md#testflight)
for the one-time setup and where each credential comes from.

## Server

The app needs Nerve with an APNs key:

```bash
NERVE_NATIVE_PUSH=apns
NERVE_APNS_KEY_FILE=~/.nerve/native/AuthKey_ABC123DEFG.p8
NERVE_APNS_KEY_ID=ABC123DEFG
NERVE_APNS_TEAM_ID=TEAM123456
NERVE_IOS_BUNDLE_ID=io.github.daggerhashimoto.nerve
```

Use `NERVE_NATIVE_PUSH=fcm,apns` instead when Firebase is set up for the
Android app too. Without APNs, the web app still runs in the shell, but the
phone does not ring for calls.

## Layout

```
Nerve/Sources/App       SwiftUI entry point and AppDelegate
Nerve/Sources/Core      origin, settings, registration, API, sealed payloads
Nerve/Sources/Calls     PushKit, CallKit, audio session
Nerve/Sources/Web       WKWebView shell, bridge, uploads/downloads
Nerve/Sources/UI        setup screen, error panel
Nerve/Resources         Info.plist, entitlements, AppIcon
NerveTests              origin, message, crypto, registration tests
fastlane                TestFlight beta lane
project.yml             XcodeGen project source of truth
```
