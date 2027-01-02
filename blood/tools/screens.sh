#!/usr/bin/env bash
# The nine screens against today's app as it was last read (screens/*/today): tools/screens.sh <folder with the built check samples> [screen ..]
# Prints one line for each screen and look, and what differs; the exit code is 1 when anything does.
set -uo pipefail
cd "$(dirname "$0")/.."
at=$1; shift; bad=0
[ $# -gt 0 ] || set -- sidebar maillist find people settings reader compose storage start
for s in "$@"; do looks=(light dark)
  # As the window is on a Mac: beside or under the window buttons, and pages whose scroll bar takes no room. Its reading
  # holds only the states that are drawn otherwise there; the rest are those of light.json or dark.json.
  for m in mac-light mac-dark; do [ -f "screens/$s/today/$m.json" ] && looks+=($m); done
for look in "${looks[@]}"; do
  t=screens/$s/today o=$at/$s.$look; rm -rf "$o"; mkdir -p "$o"; p="$at/check$s"; with=(node checker/compare.mjs) wanted=(--wanted screens/$s/wanted.txt)
  case $look in *dark) dark=dark;; *) dark="";; esac; today=$t/$look.json
  case $look in
    mac-*) export MAC=1; today=$o/mac.json; cat "screens/$s/wanted.txt" "screens/$s/wanted-mac.txt" > "$o/wanted.txt" 2>/dev/null; wanted=(--wanted "$o/wanted.txt")
      node -e 'const { readFileSync, writeFileSync } = require("fs"), [usual, mac, to] = process.argv.slice(1), read = f => JSON.parse(readFileSync(f, "utf8")); writeFileSync(to, JSON.stringify({ ...read(usual), ...read(mac) }))' "$t/${look#mac-}.json" "$t/$look.json" "$today";;
    *) unset MAC;;
  esac
  case $s in
    sidebar) "$p" "$o/ours.json" $look;;
    maillist) "$p" "$today" "$o/ours.json" "$o/calls.json" ${look#mac-}; with=(node samples/checkmaillist/compare.mjs); wanted=();;
    find) "$p" $t/answers.json "$o/ours.json" "" $dark;;
    people) "$p" screens/$s "$o" ${look#mac-};;
    # Today's side was read from the browser demo, which says three sentences of its own.
    storage) node screens/storage/demo-words.mjs "$at/words" && "$p" screens/$s "$o" ${look#mac-} "" "" "$at/words" && node screens/storage/joined.mjs "$o/ours.json" "$o/joined.json" && mv "$o/joined.json" "$o/ours.json" && node screens/storage/joined.mjs "$today" "$o/today.json" && today=$o/today.json;;
    settings) "$p" "$o/ours.json" "" $dark;;
    reader) "$p" $t/answers.json "$today" "$o/ours.json" "$o/calls.json" ${look#mac-};;
    compose) "$p" ${look#mac-} "$o/ours.json" "" "$o/calls.json";;
    start) "$p" "$today" "$o/ours.json" 8 ${look#mac-};;
  esac || { echo "$s $look: the sample failed"; bad=1; continue; }
  "${with[@]}" "$today" "$o/ours.json" "${wanted[@]}" --quiet > "$o/report.txt"; how=$?
  n=$(grep -c BAD "$o/report.txt"); may=$(cat "screens/$s/left.txt" 2>/dev/null || echo 0)
  [ $how -ne 0 ] && [ "$n" = 0 ] && { echo "$s $look: the comparison itself failed"; bad=1; continue; }
  echo "$s $look: $n differences, $may known"
  [ "$n" -le "$may" ] || { grep BAD "$o/report.txt" | head -40; bad=1; }
done; done
exit $bad
