#!/usr/bin/env bash
# Compiles the iPhone app's own Swift (src-tauri-mobile/native/ios) for the simulator, without
# building the app: no Rust target, no signing. Needs Xcode with an iOS SDK.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Tauri's Swift library is inside the tauri crate, at the version Cargo.lock names.
tauri=$(cargo metadata --format-version 1 --locked --manifest-path "$root/src-tauri-mobile/Cargo.toml" |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(require("path").dirname(JSON.parse(s).packages.find(p=>p.name==="tauri").manifest_path)))')
mkdir "$work/.tauri"
cp -R "$tauri/mobile/ios-api" "$work/.tauri/tauri-api"
cp -R "$root/src-tauri-mobile/native/ios" "$work/ios"
chmod -R u+w "$work"

cd "$work/ios"
xcodebuild build -quiet -scheme tauri-plugin-mv-native -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$work/build" CODE_SIGNING_ALLOWED=NO
