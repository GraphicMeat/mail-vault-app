#!/bin/bash
# Makes out/MailVault Blood.app: the program, its fonts and texts, the icon and the daemon of MailVault's newest nightly.
#   tools/mac-app.sh            signed with the Developer ID in this Mac's keychain
#   tools/mac-app.sh --adhoc    signed for this Mac only (CI); also runs the app once in an empty home
# Nothing is sent to Apple (tools/app-here.sh --apple does), so a copy that was downloaded is stopped by Gatekeeper; one built here opens.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=GraphicMeat/mail-vault-app ID=com.mailvault.blood
APP="out/MailVault Blood.app" ADHOC=0
[ "${1:-}" = --adhoc ] && ADHOC=1
if [ $ADHOC = 1 ]; then SIGN=- STAMP=--timestamp=none
else
    STAMP=--timestamp SIGN=
    OURS=$(security find-identity -v -p codesigning | sed -nE 's/^ *[0-9]+\) ([0-9A-F]{40}) "Developer ID Application: .*\(([A-Z0-9]{10})\)"$/\1 \2/p' | sort -u)
    [ -n "$OURS" ] || { echo "no Developer ID Application certificate in the keychain"; exit 1; }
fi
TMP=$(mktemp -d /tmp/blood.XXXXXX); MOUNT="$TMP/dmg" PID=
# Short on purpose: a socket's path may have 104 letters.
end() { [ -z "$PID" ] || kill "$PID" 2>/dev/null || true; hdiutil detach "$MOUNT" -quiet 2>/dev/null || true; rm -rf "$TMP"; }
trap end EXIT

# The newest of the nightly's disk images, kept in out/ under its own name.
mkdir -p out
if command -v gh >/dev/null && gh api "repos/$REPO/releases/tags/nightly" >"$TMP/r.json" 2>/dev/null; then :
else curl -fsSL "https://api.github.com/repos/$REPO/releases/tags/nightly" >"$TMP/r.json"; fi
URL=$(python3 -c 'import json,re,sys
# The page also keeps the image of the night before, sometimes uploaded later: the build time is in the name.
a=[x for x in json.load(open(sys.argv[1]))["assets"] if re.search(r"-nightly\.\d+.*\.dmg$",x["name"])]
print(max(a,key=lambda x:re.search(r"-nightly\.(\d+)",x["name"])[1])["browser_download_url"])' "$TMP/r.json")
DMG="out/${URL##*/}"
[ -f "$DMG" ] || { curl -fL --retry 3 -sS -o "$DMG.part" "$URL"; mv "$DMG.part" "$DMG"; }
NIGHTLY=${DMG##*/MailVault-v}; NIGHTLY=${NIGHTLY%.dmg}
mkdir "$MOUNT"; hdiutil attach "$DMG" -nobrowse -readonly -quiet -mountpoint "$MOUNT"
FROM=$(find "$MOUNT" -maxdepth 1 -name '*.app' | head -1)
# Only a daemon with a Developer ID signature goes in, and under our own certificate only one that our own team signed.
NEED='anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13]'
DAEMON="$FROM/Contents/MacOS/mailvault-daemon"
if [ $ADHOC = 1 ]; then codesign --verify --strict -R="$NEED" "$DAEMON"
else
    # A keychain may hold the certificates of several teams.
    while read -r cert team; do
        if codesign --verify --strict -R="$NEED and certificate leaf[subject.OU] = \"$team\"" "$DAEMON" 2>/dev/null; then SIGN=$cert; break; fi
    done <<<"$OURS"
    [ -n "$SIGN" ] || { echo "no certificate here is of the team that signed the nightly's daemon"; exit 1; }
fi

blood build --release mailvault.main -o "$TMP/mailvault-blood"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$TMP/mailvault-blood" "$APP/Contents/MacOS/"
cp -X "$FROM/Contents/MacOS/mailvault-daemon" "$APP/Contents/MacOS/"
cp -R assets "$APP/Contents/Resources/assets"
cp -R packages/words/assets/. "$APP/Contents/Resources/assets/"
cp app/mac/Info.plist "$APP/Contents/Info.plist"
plutil -insert MailVaultDaemon -string "$NIGHTLY" "$APP/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$(date -u +%Y%m%d%H%M)" "$APP/Contents/Info.plist"
mkdir "$TMP/icon.iconset"
for s in 16 32 128 256; do
    sips -z $s $s app/mac/icon.png --out "$TMP/icon.iconset/icon_${s}x$s.png" >/dev/null
    sips -z $((s * 2)) $((s * 2)) app/mac/icon.png --out "$TMP/icon.iconset/icon_${s}x$s@2x.png" >/dev/null
done
iconutil -c icns "$TMP/icon.iconset" -o "$APP/Contents/Resources/icon.icns"

# The nightly's daemon is signed to run only inside MailVault's sandbox; this app has none, so it is signed anew.
sign() { codesign --force --options runtime $STAMP --sign "$SIGN" --identifier "$2" "$1"; }
sign "$APP/Contents/MacOS/mailvault-daemon" $ID.daemon
sign "$APP" $ID

# What was made, looked at.
codesign --verify --deep --strict "$APP"
foreign=$(otool -L "$APP/Contents/MacOS/mailvault-blood" | tail -n +2 | awk '{ print $1 }' | grep -v '^/usr/lib/\|^/System/' || true)
[ -z "$foreign" ] || { echo "needs libraries that are not in the app: $foreign"; exit 1; }
"$APP/Contents/MacOS/mailvault-blood" --check-files || { echo "the app does not find its own fonts and texts"; exit 1; }
if [ $ADHOC = 1 ]; then
    # The whole way, in an empty home laid out like MailVault's sandbox: the app starts its daemon, and takes it along when it
    # quits. Never on a person's Mac: the daemon would look into that person's keychain.
    BOX="$TMP/home/Library/Containers/com.mailvault.app/Data"
    mkdir -p "$BOX/.mailvault" "$BOX/Library/Application Support/com.mailvault.app"
    "$APP/Contents/MacOS/mailvault-blood" --home "$TMP/home" --seconds 12 & PID=$!
    for _ in $(seq 100); do [ -S "$BOX/.mailvault/mv.sock" ] && break; sleep 0.1; done
    [ -S "$BOX/.mailvault/mv.sock" ] || { echo "the app's daemon does not start"; exit 1; }
    pgrep -f "$PWD/$APP/Contents/MacOS/mailvault-daemon" >/dev/null || pgrep -f "$APP/Contents/MacOS/mailvault-daemon" >/dev/null || { echo "another daemon answered"; exit 1; }
    wait "$PID"; PID=
    ! pgrep -f "$APP/Contents/MacOS/mailvault-daemon" >/dev/null || { echo "the daemon outlives the app"; exit 1; }
fi
echo "made $APP with daemon $NIGHTLY"
codesign -dv "$APP" 2>&1 | grep 'Identifier=\|Signature=\|Timestamp='
