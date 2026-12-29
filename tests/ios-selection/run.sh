#!/bin/bash
# anyjob --mac bash tests/ios-selection/run.sh
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)
cp "$root/src-tauri-mobile/native/ios/Sources/"{FieldPan,FingerWatch,Shake}.swift App/
[ -x "$root/node_modules/.bin/esbuild" ] || (cd "$root" && npm ci --ignore-scripts >/dev/null)
node "$root/node_modules/esbuild/install.js" >/dev/null 2>&1 || true
"$root/node_modules/.bin/esbuild" "$root/src/utils/emailIframeAutoSize.js" --bundle --format=iife --global-name=A --outfile=App/bundle.js
"$root/node_modules/.bin/esbuild" "$root/src/preview/phoneViewport.js" --bundle --format=iife --global-name=V --outfile=App/viewport.js
udid=$(xcrun simctl list devices available -j | python3 -c "import json,sys;d=json.load(sys.stdin)['devices'];print([x['udid'] for k,v in sorted(d.items()) if 'iOS' in k for x in v if 'iPhone' in x['name']][-1])")
echo "sim $udid"; xcrun simctl list devices | grep "$udid"
xcodebuild -version | tr "\n" " "; echo
out=$(mktemp -d)
set +e
xcodebuild test -project Selection.xcodeproj -scheme Selection -destination "id=$udid" -derivedDataPath "$out" CODE_SIGNING_ALLOWED=NO > "$out/log" 2>&1
code=$?
grep -E "SEL |SHAKE |FOCUS |FILL |error:|Test Case|\*\* " "$out/log" | cut -c1-20000
xcrun simctl shutdown "$udid" 2>/dev/null
rm -rf "$out"
exit $code
