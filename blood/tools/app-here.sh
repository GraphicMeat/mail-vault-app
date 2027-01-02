#!/bin/bash
# The signed MailVault Blood.app, made on this Mac: the newest main, the daemon of the newest nightly, the Developer ID
# certificate of this Mac's keychain.
#   tools/app-here.sh            opens on this Mac
#   tools/app-here.sh --apple    also sends it to Apple's notary, so that it opens on any Mac: out/MailVault-Blood.zip
# For --apple, KEYS is a folder with AuthKey_<key id>.p8 and a .txt that holds that key id and the issuer id.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.blood/bin:$PATH"   # where Blood installs itself; not every shell looks there
KEYS=${KEYS:-$HOME/Documents/graphicmeat/secrets/AppStore} APP="out/MailVault Blood.app"
case "${1:-}" in ''|--apple) ;; *) sed -n '2,7s/^# //p' "$0"; exit 2 ;; esac
if [ "${1:-}" = --apple ]; then
    # The key whose id stands in the .txt: the folder may hold others.
    key=; for f in "$KEYS"/AuthKey_*.p8; do id=${f##*/AuthKey_}; id=${id%.p8}; if cat "$KEYS"/*.txt 2>/dev/null | grep -qw -- "$id"; then key=$f; break; fi; done
    issuer=$(cat "$KEYS"/*.txt 2>/dev/null | grep -Eio '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}' | head -1 || true)
    [ -n "$key" ] && [ -n "$issuer" ] || { echo "no AuthKey_*.p8 whose id is in a .txt beside it, or no issuer id, in $KEYS"; exit 1; }
    with=(--key "$key" --key-id "$id" --issuer "$issuer")
fi
# A checkout of main takes what is new; any other is built as it stands.
if [ "$(git branch --show-current)" = main ]; then git pull --ff-only -q; fi
git log -1 --format='building %h %s'
tools/mac-app.sh
if [ "${1:-}" = --apple ]; then
    ditto -c -k --keepParent "$APP" out/send.zip
    xcrun notarytool submit out/send.zip "${with[@]}" --wait --timeout 40m --output-format json > out/answer.json || true
    rm out/send.zip
    if [ "$(plutil -extract status raw out/answer.json)" != Accepted ]; then
        xcrun notarytool log "$(plutil -extract id raw out/answer.json)" "${with[@]}"; exit 1
    fi
    xcrun stapler staple "$APP"
    spctl --assess --type execute "$APP"
    ditto -c -k --keepParent "$APP" out/MailVault-Blood.zip
fi
open -R "$APP"
