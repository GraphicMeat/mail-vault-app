#!/bin/bash
# Builds the Blood interface (blood/) and puts it into a built MailVault.app, unsigned: Contents/MacOS/mailvault-blood and
# Contents/Resources/blood. Apple silicon only; the switch in Settings is hidden elsewhere (src-tauri/src/interface.rs).
#   scripts/build-blood.sh <MailVault.app>
set -euo pipefail
cd "$(dirname "$0")/.."
APP="$(cd "$1" && pwd)"
VERSION=0.0.28 SUM=67037f4b13d6e8eacfd9f320dac2a02f9f6fe393263bed06d02ba281db2d9ee1
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
# Always the pinned compiler, whatever is installed: what ships must not depend on the machine.
curl -fsSL --retry 3 -o "$TMP/blood.tar.gz" "https://github.com/anomalyco/blood/releases/download/v$VERSION/blood-$VERSION-macos-arm64.tar.gz"
echo "$SUM  $TMP/blood.tar.gz" | shasum -a 256 -c - >/dev/null
mkdir "$TMP/blood"; tar xzf "$TMP/blood.tar.gz" -C "$TMP/blood"
BLOOD="$(find "$TMP/blood" -type f -name blood | head -1)"
(cd blood && "$BLOOD" build --release mailvault.main -o "$TMP/mailvault-blood")
foreign=$(otool -L "$TMP/mailvault-blood" | tail -n +2 | awk '{ print $1 }' | grep -v '^/usr/lib/\|^/System/' || true)
[ -z "$foreign" ] || { echo "Blood needs libraries that are not in the app: $foreign"; exit 1; }
rm -rf "$APP/Contents/Resources/blood"
cp "$TMP/mailvault-blood" "$APP/Contents/MacOS/mailvault-blood"
cp -R blood/assets "$APP/Contents/Resources/blood"
cp -R blood/packages/words/assets/. "$APP/Contents/Resources/blood/"
"$APP/Contents/MacOS/mailvault-blood" --check-files || { echo "Blood does not find its fonts and texts"; exit 1; }
echo "   ✓ Blood interface added ($(du -sh "$APP/Contents/Resources/blood" | cut -f1) of fonts and texts)"
