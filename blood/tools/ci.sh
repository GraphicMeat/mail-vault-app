#!/usr/bin/env bash
# Everything CI runs, the same on Linux and macOS: tools/ci.sh [folder for pictures and readings]
# Needs `blood` and `node` on the PATH; on Linux also a display (xvfb-run) and wgpu-native.
set -uo pipefail
cd "$(dirname "$0")/.."
out=${1:-out}; mkdir -p "$out"; bad=0
step() { echo "::group::$1"; shift; "$@" || { echo "::error::failed: $*"; bad=1; }; echo "::endgroup::"; }

step "Packages" blood pkg lock
git diff --exit-code package.lock || { echo "::error::package.lock is out of date"; bad=1; }
step "Calls of the daemon" python3 packages/client/names.py .. --check
step "Check" blood check
step "Tests" blood test
step "The checker's own tests" node --test checker/compare.test.mjs
cmp -s assets/editor.html packages/editorpage/dist/editor.html || { echo "::error::assets/editor.html is not the built editor"; bad=1; }
helper() { cc -Wall -o "$out/helper_check" packages/helper/checks/helper_check.c && "$out/helper_check"; local how=$?; rm -f "$out/helper_check"; return $how; }
step "The daemon in the app" helper
for sample in checkcontrols checklayers basesample; do step "Build $sample" blood build "$sample.main" -o "$out/$sample"; done

# Our parts against today's app, as it was last read (checker/data).
alike() {
  local theme=$1 palette=$2 mode=$3 of
  for of in checkcontrols checklayers; do "$out/$of" "checker/data/parts.$theme.json" "$out/$of.$theme.json" "$palette" "$mode" || return 1; done
  # Not drawn by the samples: the mail list's search field and chips.
  node -e '
    const { readFileSync, writeFileSync } = require("fs"), [today, a, b, to] = process.argv.slice(1), read = f => JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(`${to}.ours.json`, JSON.stringify({ ...read(a), ...read(b) }));
    writeFileSync(`${to}.today.json`, JSON.stringify(Object.fromEntries(Object.entries(read(today)).filter(([key]) => !/^(chip|searchfield)\./.test(key)))));
  ' "checker/data/parts.$theme.json" "$out/checkcontrols.$theme.json" "$out/checklayers.$theme.json" "$out/$theme" &&
    node checker/compare.mjs "$out/$theme.today.json" "$out/$theme.ours.json" --quiet
}
step "Blue light like today's" alike blue-light 8 light
step "Blue dark like today's" alike blue-dark 8 dark
step "Teal light like today's" alike teal-light 2 light
step "Teal dark like today's" alike teal-dark 2 dark

# All nine screens in the states of today's app. Linux only: today's side was read in a browser on Linux, where the
# window has no traffic lights and texts stand up to 1.5 points elsewhere.
if [ "$(uname)" != Darwin ]; then
  screens=(sidebar maillist find people settings reader compose storage start)
  mkdir -p "$out/screens"
  for s in "${screens[@]}"; do step "Build check$s" blood build "check$s.main" -o "$out/screens/check$s"; done
  step "The nine screens like today's" tools/screens.sh "$out/screens"
  rm -rf "$out"/screens/{check*,words}
fi
if [ "$(uname)" = Darwin ]; then step "The app" tools/mac-app.sh --adhoc; rm -f out/*.dmg; fi
step "Build MailVault" blood build mailvault.main -o "$out/mailvault"

# The sample window really opens and draws. Pictures are for people; a program that fails, or a screen without the window's own ground, fails the run.
shoot() {
  local page=$1 look=$2 ground=$3 file="$out/$1-${2// /-}.png"
  "$out/basesample" assets --page "$page" --look "$look" --seconds 6 & local pid=$!
  sleep 4
  if [ "$(uname)" = Darwin ]; then screencapture -x "$file"; else import -window root "PNG24:$file"; fi
  wait "$pid" && node checker/drawn.mjs "$file" "$ground" 0.1
}
for page in Controls Menus Movements Languages; do step "Window: $page" shoot "$page" "Light Blue" f0f2f6; done
step "Window: dark" shoot Controls "Dark Blue" 0e1015
# The whole program over made-up mail; no daemon is looked for.
whole() {
  local file="$out/mailvault-$1.png" ground=$2 f; shift 2
  local made=(--made-up checker/data/answers.json); for f in screens/*/today/answers.json; do made+=(--made-up "$f"); done
  "$out/mailvault" "${made[@]}" "$@" --assets assets --size 1200x800 --now 1799056800 --seconds 8 & local pid=$!
  sleep 5
  if [ "$(uname)" = Darwin ]; then screencapture -x "$file"; else import -window root "PNG24:$file"; fi
  wait "$pid" && node checker/drawn.mjs "$file" "$ground" 0.1
}
step "Window: MailVault" whole light f0f2f6
rm -f "$out"/{mailvault,checkcontrols,checklayers,basesample}
exit $bad
