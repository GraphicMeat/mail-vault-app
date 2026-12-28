#!/usr/bin/env bash
# Compiles the phone app's own Android code (src-tauri-mobile/native/android) and runs its unit
# tests, without building the app: no NDK, no Rust. Needs an Android SDK and a JDK 17 or newer.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Tauri's Android library is inside the tauri crate, at the version Cargo.lock names.
tauri=$(cargo metadata --format-version 1 --locked --manifest-path "$root/src-tauri-mobile/Cargo.toml" |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(require("path").dirname(JSON.parse(s).packages.find(p=>p.name==="tauri").manifest_path)))')

# The app's own Gradle setup (plugin versions, wrapper), with only these two modules in it.
gen="$root/src-tauri-mobile/gen/android"
cp -r "$gen/gradle" "$gen/gradlew" "$gen/gradle.properties" "$gen/build.gradle.kts" "$work/"
cp -r "$tauri/mobile/android" "$work/tauri-android"
cp -r "$root/src-tauri-mobile/native/android" "$work/mv-native"
printf "include ':tauri-android', ':mv-native'\n" > "$work/settings.gradle"

cd "$work"
sh ./gradlew --no-daemon --console=plain :mv-native:assembleRelease :mv-native:testReleaseUnitTest
