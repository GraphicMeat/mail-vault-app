// Runs the tests a change can break, instead of the whole suite:
//   node scripts/test-changed.mjs [base] [--js | --rust | --ui] [-- vitest args]
// `base` defaults to where this branch left main. Frontend, three sets in one Vitest run:
//   1. tests whose import graph reaches a changed file (`vitest related`),
//   2. changed test files themselves,
//   3. every test that reads files from disk (a scan of sources, styles, catalogs, the website):
//      it imports nothing it checks, so no graph can tell which change breaks it.
// A change to the test setup itself runs everything.
// Rust: the crates a changed file sits in and every workspace crate that depends on them
// (`cargo metadata`), kept to the crates CI tests (the `cargo test -p` lines of ci.yml; the shell
// crates need a built app around them). Cargo.toml or Cargo.lock at the root runs them all.
// UI: `check:ui` for any change to the app or its UI tests, then the journeys (tests/ui/cases) that
// cover a changed file, on every layout.
// Must pass before each push to main. The nightly CI runs the full suites.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Files that change how every test runs. */
const RUN_ALL = /^(package(-lock)?\.json|vitest\.(config|setup)\.js)$/;
// ponytail: all disk-reading tests run every time (about one test file in seven). Narrow them by
// the directories each one reads if this set grows slow.
const READS_DISK = 'readFileSync|readdirSync|globSync|readFile\\(|fs\\.promises|execSync|spawnSync';
const TESTS = ['*.test.js', '*.test.jsx', '*.test.mjs', '*.test.ts', '*.test.tsx'];
// Suites with their own config and runner (vitest.config.js excludes them).
const OTHER_SUITES = /^(tests\/(e2e|integration)\/|src-core\/tests\/fixtures\/gen\/|docs\/archive\/|blood\/)/;

/** `'all'` when a changed file alters the test setup, else `'related'`. */
export function mode(changed) {
  return changed.some((file) => RUN_ALL.test(file)) ? 'all' : 'related';
}

/** Names of the crates to test for `changed` (repo-relative paths). `packages` is the workspace:
 *  `{ name, dir, deps: [names] }`, `dir` repo-relative; `tested` the names CI tests. */
export function crates(changed, packages, tested) {
  if (changed.some((file) => /^Cargo\.(toml|lock)$/.test(file))) return [...tested].sort();
  const owner = (file) => packages
    .filter((p) => file.startsWith(p.dir + '/'))
    .sort((a, b) => b.dir.length - a.dir.length)[0]?.name;
  const hit = new Set(changed.map(owner).filter(Boolean));
  // Everything that depends on a hit crate, however far up.
  for (let grew = true; grew;) {
    grew = false;
    for (const p of packages) {
      if (!hit.has(p.name) && p.deps.some((dep) => hit.has(dep))) { hit.add(p.name); grew = true; }
    }
  }
  return [...hit].filter((name) => tested.has(name)).sort();
}

/** Files the UI check reads: the app and the UI tests, not the app's unit tests. */
const UI = /^((src|tests\/ui|prototypes\/desktop)\/(?!.*__tests__\/|.*\.test\.)|(app|mobile)\.html$)/;

/** What the UI side runs for `changed`: `null` for nothing, else the case files whose journey is
 *  new, edited, or covers a changed file; a stylesheet or the preview shell runs them all. `cases` is `{ filename, covers }` of tests/ui/cases. */
export function journeys(changed, cases) {
  if (!changed.some((file) => UI.test(file))) return null;
  // A stylesheet and the preview shell reach every screen.
  const every = changed.some((file) => /^src\/(.*\.css$|demo\/)/.test(file));
  const hit = new Set(changed);
  return cases
    .filter(({ filename, covers }) => every || hit.has('tests/ui/cases/' + filename) || Object.keys(covers).some((key) => hit.has(key)))
    .map(({ filename }) => filename);
}

function workspace() {
  const meta = JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], { encoding: 'utf8', maxBuffer: 64 << 20 }));
  return meta.packages.map((p) => ({
    name: p.name,
    dir: relative(meta.workspace_root, dirname(p.manifest_path)).replaceAll('\\', '/'),
    deps: p.dependencies.filter((d) => d.path).map((d) => d.name),
  }));
}

function ciTested() {
  const lines = readFileSync('.github/workflows/ci.yml', 'utf8').split('\n').filter((line) => /\bcargo test\b/.test(line));
  return new Set(lines.flatMap((line) => [...line.matchAll(/-p\s+([\w-]+)/g)].map((m) => m[1])));
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 << 20 }).split('\n').filter(Boolean);

function mergeBase() {
  // A job clone has only origin's main; a worktree has both, and local main is the newer one.
  for (const ref of ['main', 'origin/main']) {
    try { return git('merge-base', 'HEAD', ref)[0]; } catch { /* no such ref here */ }
  }
  throw new Error('test-changed: no main to compare with; pass a base commit');
}

function main() {
  const split = process.argv.indexOf('--');
  const own = process.argv.slice(2, split < 0 ? undefined : split);
  const passthrough = split < 0 ? [] : process.argv.slice(split + 1);
  const base = own.find((arg) => !arg.startsWith('--')) || mergeBase();
  const only = own.find((arg) => ['--js', '--rust', '--ui'].includes(arg));
  // Committed since base, uncommitted, and untracked; a deleted file has no tests of its own.
  const changed = [...new Set([
    ...git('diff', '--name-only', '--diff-filter=d', base),
    ...git('ls-files', '--others', '--exclude-standard'),
  ])].filter(existsSync);
  const vitest = (...args) => spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', ...args, ...passthrough], { stdio: 'inherit' }).status ?? 1;

  if (!changed.length) {
    console.log(`test-changed: nothing differs from ${base.slice(0, 9)}`);
    return 0;
  }
  const frontend = () => {
    if (mode(changed) === 'all') {
      console.log(`test-changed: test setup changed (${changed.filter((file) => RUN_ALL.test(file)).join(', ')}), running everything`);
      return vitest('run');
    }
    const scans = git('grep', '-lE', READS_DISK, '--', ...TESTS).filter((file) => !OTHER_SUITES.test(file));
    console.log(`test-changed: ${changed.length} changed files since ${base.slice(0, 9)}, plus ${scans.length} tests that read files from disk`);
    return vitest('related', '--run', '--passWithNoTests', ...new Set([...changed, ...scans]));
  };
  const rust = () => {
    // No cargo call for a change that touches no crate (a machine without Rust runs the rest).
    const inCrate = (file) => {
      for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) if (existsSync(dir + '/Cargo.toml')) return true;
      return /^Cargo\.(toml|lock)$/.test(file);
    };
    const names = changed.some(inCrate) ? crates(changed, workspace(), ciTested()) : [];
    console.log(`test-changed: rust crates: ${names.join(', ') || 'none'}`);
    if (!names.length) return 0;
    return spawnSync('cargo', ['test', '--no-fail-fast', ...names.flatMap((name) => ['-p', name])], { stdio: 'inherit' }).status ?? 1;
  };
  const ui = () => {
    const dir = 'tests/ui/cases/';
    const names = journeys(changed, readdirSync(dir).filter((f) => f.endsWith('.json')).map((filename) => ({ filename, ...JSON.parse(readFileSync(dir + filename, 'utf8')) })));
    console.log(`test-changed: UI journeys: ${names ? names.join(', ') || 'none, check:ui only' : 'none'}`);
    if (!names) return 0;
    const check = spawnSync('npm', ['run', 'check:ui'], { stdio: 'inherit', shell: process.platform === 'win32' }).status ?? 1;
    if (check || !names.length) return check;
    return spawnSync(process.execPath, ['tests/ui/run.mjs', '--journeys-only', '--only=' + names], { stdio: 'inherit' }).status ?? 1;
  };
  // All run even when one fails: one pass, every failure.
  const side = (flag, run) => (!only || only === flag) && run();
  const results = [side('--js', frontend), side('--rust', rust), side('--ui', ui)].filter((status) => status !== false);
  return Math.max(...results);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main());
