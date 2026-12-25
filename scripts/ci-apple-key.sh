#!/usr/bin/env bash
# CI only: checks the secrets every App Store build needs and writes the App Store Connect key where
# altool looks for it. The ASC_API_KEY_P8 secret may be the .p8 text or its base64.
set -euo pipefail
for v in MAILVAULT_GOOGLE_OAUTH_CLIENT_ID MAILVAULT_GOOGLE_OAUTH_CLIENT_SECRET APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER ASC_API_KEY_P8; do
    [ -n "${!v:-}" ] || { echo "::error::$v is empty"; exit 1; }
done
dir="$HOME/.appstoreconnect/private_keys"
mkdir -p "$dir"
key="$dir/AuthKey_$APPLE_API_KEY.p8"
umask 077
case $ASC_API_KEY_P8 in
    *'BEGIN PRIVATE KEY'*) printf '%s\n' "$ASC_API_KEY_P8" > "$key" ;;
    *) printf '%s' "$ASC_API_KEY_P8" | base64 --decode > "$key" ;;
esac
echo "APPLE_API_KEY_PATH=$key" >> "$GITHUB_ENV"
