#!/usr/bin/env bash
# Check the machine and environment for a TestFlight upload.
#
# Usage:
#   ASC_KEY_PATH=~/.appstoreconnect/private_keys/AuthKey_ABC123DEFG.p8 \
#   APPLE_TEAM_ID=TEAM123456 ASC_KEY_ID=ABC123DEFG \
#   ASC_ISSUER_ID=00000000-0000-0000-0000-000000000000 \
#   scripts/ios-testflight-preflight.sh
#
# Exits non-zero and names the missing pieces. It never prints a secret.
set -euo pipefail

missing=0
note() { printf '  %-24s %s\n' "$1" "$2"; }
fail() { printf '  %-24s %s\n' "$1" "$2" >&2; missing=1; }
ok() { printf '  %-24s %s\n' "$1" "$2"; }

echo "Toolchain"
if command -v xcodebuild >/dev/null 2>&1 && xcodebuild -version >/dev/null 2>&1; then
  ok "Xcode" "$(xcodebuild -version | head -1)"
else
  fail "Xcode" "not installed or not selected (xcode-select --install is not enough; install Xcode)"
fi
if command -v xcodegen >/dev/null 2>&1; then
  ok "XcodeGen" "$(xcodegen --version 2>/dev/null | head -1 || echo present)"
else
  fail "XcodeGen" "brew install xcodegen"
fi
if command -v fastlane >/dev/null 2>&1; then
  ok "fastlane" "$(fastlane --version 2>/dev/null | tail -1 | tr -d '[:space:]')"
else
  note "fastlane" "not installed; the GitHub workflow installs it, or run bundle install in ios/"
fi

echo
echo "App Store Connect"
for name in APPLE_TEAM_ID ASC_KEY_ID ASC_ISSUER_ID; do
  value="${!name:-}"
  if [ -n "$value" ]; then
    ok "$name" "set (${#value} chars)"
  else
    fail "$name" "missing"
  fi
done
if [ -n "${ASC_KEY_PATH:-}" ] && [ -f "${ASC_KEY_PATH}" ]; then
  ok "ASC_KEY_PATH" "a file"
elif [ -n "${ASC_PRIVATE_KEY:-}" ]; then
  ok "ASC_PRIVATE_KEY" "set inline"
else
  fail "ASC_KEY_PATH" "missing (the App Store Connect .p8 file)"
fi

echo
echo "Server-side APNs (for the phone to ring)"
for name in NERVE_APNS_KEY_FILE NERVE_APNS_KEY_ID NERVE_APNS_TEAM_ID; do
  value="${!name:-}"
  if [ -n "$value" ]; then
    ok "$name" "set"
  else
    note "$name" "not set in this shell (needed on the Nerve host, not for the upload)"
  fi
done

echo
if [ "$missing" -ne 0 ]; then
  echo "Not ready: fill in the missing items above." >&2
  exit 1
fi
echo "Ready. From ios/: bundle exec fastlane beta"
