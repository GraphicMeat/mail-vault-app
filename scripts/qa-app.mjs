#!/usr/bin/env node
/**
 * MailVault on mock services, for hand and scripted QA. Nothing here reaches a
 * real account, the real app data or the OS keychain.
 *
 *   npm run build:e2e                       # once, and after every edit
 *   node scripts/qa-app.mjs start           # mocks + the app
 *   node scripts/qa-app.mjs start --no-app  # mocks only (a simulator build)
 *   node scripts/qa-app.mjs help
 *
 * `start` leaves a supervisor running that owns the mock servers, a fault proxy
 * in front of each IMAP and SMTP port, tauri-wd and the app. The other commands
 * talk to it over loopback. What runs, and on which port, is in the state file
 * (`<dir>/state.json`), with the token every command must send; both are this
 * user's alone. `stop` ends only the processes listed there.
 */
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ImapFlow } from 'imapflow';
import {
  MOCK_PASSWORD, appDataDir, buildMockServer, mockAccount, seedAccounts, startMockImap, stopDaemon,
} from '../tests/e2e/mockImap.js';
import { graphAccount, graphScenarioFolders, startMockGraph } from '../tests/e2e/mockGraph.js';
import { MB, deliver as deliverJmap, jmapAccount, jmapScenario, seedJmapAccount, startMockJmap } from '../tests/e2e/mockJmap.js';
import { FAULT_MODES, GRAPH_QA_ID, QA_ACCOUNTS, rawMessage, startFaultProxy } from '../tests/e2e/qaFixtures.js';
import { claimPrivateDir, controlServer, writePrivate } from './lib/qaControl.mjs';

const REPO = resolve(import.meta.dirname, '..');
const APP = process.env.TAURI_APP_BINARY || join(REPO, 'target/debug/mailvault');
// Fixed ports, so an account added in a simulator survives a restart of the mocks.
const BASE_PORT = Number(process.env.MV_QA_PORT) || 47100;
const DIR = process.env.MV_QA_DIR || join(tmpdir(), `mvqa-${process.getuid?.() ?? 'me'}`);
const HOME = join(DIR, 'home');
const STATE = join(DIR, 'state.json');
const LOG = join(DIR, 'qa.log');
// sun_path on macOS, with its trailing NUL.
const SOCKET_LIMIT = 104;

const HELP = `usage: node scripts/qa-app.mjs <command>
  start [--no-app] [--fresh] [--premium]   --fresh: no accounts, no settings (onboarding)
  stop | status | ports
  restart-app                              same data, new app process
  deliver <email> [--subject S] [--from F] [--body B] [--html H] [--folder F] [--count N]
  fault <email|all> <${FAULT_MODES.join('|')}> [ms]    imap and smtp of that account
  drop <email|all>                         cut the open connections once
Files: ${DIR} (MV_QA_DIR), ports from ${BASE_PORT} (MV_QA_PORT)`;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const readState = () => { try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch { return null; } };
const commandOf = (pid) => { try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim(); } catch { return ''; } };
const childrenOf = (pid) => { try { return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).split(/\s+/).filter(Boolean).map(Number); } catch { return []; } };

function parseArgs(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) words.push(argv[i]);
    else if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) flags[argv[i].slice(2)] = true;
    else flags[argv[i].slice(2)] = argv[++i];
  }
  return { flags, words };
}

/** Ends a process only while its pid still runs the command we recorded. */
async function end({ pid, match }) {
  const ours = () => match && commandOf(pid).includes(match);
  if (!ours()) return;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50 && ours(); i++) await sleep(100);
  if (ours()) process.kill(pid, 'SIGKILL');
}

// ── The supervisor ───────────────────────────────────────────────────────────

async function serve({ flags }) {
  const state = { token: randomBytes(32).toString('hex'), dir: DIR, home: HOME, log: LOG, startedAt: new Date().toISOString(), pids: {}, accounts: [], webdriver: null };
  const save = () => writePrivate(STATE, JSON.stringify(state, null, 2));
  const track = (name, pid, match) => { state.pids[name] = { pid, match }; save(); };
  track('supervisor', process.pid, 'qa-app.mjs');

  const servers = [];
  const targets = new Map(); // email -> { imapPort (direct), proxies }
  const seeded = [];
  for (const [i, account] of QA_ACCOUNTS.entries()) {
    const mock = await startMockImap(account.scenario());
    servers.push(mock);
    track(`imap:${account.email}`, mock.pid, 'mock-imap-server');
    const imap = await startFaultProxy({ port: BASE_PORT + 10 + 2 * i, target: mock.port });
    const smtp = await startFaultProxy({ port: BASE_PORT + 11 + 2 * i, target: mock.smtpPort });
    targets.set(account.email, { direct: mock.port, proxies: [imap, smtp] });
    seeded.push(mockAccount({ ...account, port: imap.port, smtpPort: smtp.port }));
    state.accounts.push({
      type: 'imap', id: account.id, name: account.name, email: account.email, password: MOCK_PASSWORD,
      host: '127.0.0.1', imapPort: imap.port, smtpPort: smtp.port, security: 'none',
    });
  }

  const graph = await startMockGraph();
  let graphFolders = graphScenarioFolders();
  const putGraph = () => fetch(`${graph.origin}/__mock/folders`, { method: 'PUT', body: JSON.stringify(graphFolders) });
  await putGraph();
  const graphSeed = { ...graphAccount(), id: GRAPH_QA_ID };
  seeded.push(graphSeed);
  state.accounts.push({ type: 'graph', id: graphSeed.id, email: graphSeed.email, base: graph.base });

  const jmap = await startMockJmap(jmapScenario());
  servers.push(jmap);
  track('jmap', jmap.pid, 'mock-jmap-server');
  const jmapSeed = jmapAccount(jmap.origin);
  state.accounts.push({ type: 'jmap', id: jmapSeed.id, email: jmapSeed.email, password: jmapSeed.password, sessionUrl: jmapSeed.jmapSessionUrl });

  const env = {
    ...process.env,
    HOME,
    // NSHomeDirectory ignores HOME: WebKit's storage and the app's defaults follow this one.
    CFFIXED_USER_HOME: HOME,
    MAILVAULT_TEST_CREDENTIALS: join(appDataDir(HOME), 'test-credentials.json'),
    MAILVAULT_TEST_KEYCHAIN: join(HOME, 'keychain.json'),
    MAILVAULT_TEST_PGP_KEYS: join(HOME, 'pgp-keys.json'),
    MAILVAULT_TEST_SMIME_KEYS: join(HOME, 'smime-keys.json'),
    MAILVAULT_IMAP_PLAINTEXT: '1',
    MAILVAULT_SMTP_PLAINTEXT: '1',
    MAILVAULT_GRAPH_BASE: graph.base,
    MAILVAULT_JMAP_BASE: jmap.origin,
  };
  // What another client of these mocks needs in its own environment.
  state.env = Object.fromEntries(Object.entries(env).filter(([k]) => /^MAILVAULT_(IMAP|SMTP|GRAPH|JMAP)_/.test(k)));

  let tauriWd = null;
  const wd = `http://127.0.0.1:${BASE_PORT + 1}`;
  const wdCall = async (method, path, body) => {
    const r = await fetch(`${wd}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const { value } = await r.json();
    if (!r.ok) throw new Error(`tauri-wd ${method} ${path}: ${JSON.stringify(value)}`);
    return value;
  };
  const openApp = async () => {
    const { sessionId } = await wdCall('POST', '/session', {
      capabilities: { alwaysMatch: { browserName: 'wry', 'tauri:options': { application: APP } } },
    });
    state.webdriver = { hostname: '127.0.0.1', port: BASE_PORT + 1, sessionId };
    const app = childrenOf(tauriWd.pid).find((pid) => commandOf(pid).includes(APP));
    if (app) track('app', app, APP);
    save();
  };
  const closeApp = async () => {
    if (state.webdriver) await wdCall('DELETE', `/session/${state.webdriver.sessionId}`).catch(() => {});
    if (state.pids.app) await end(state.pids.app);
    stopDaemon(HOME);
    state.webdriver = null;
    delete state.pids.app;
    save();
  };

  if (!flags['no-app']) {
    mkdirSync(appDataDir(HOME), { recursive: true });
    if (flags.fresh) writeFileSync(env.MAILVAULT_TEST_CREDENTIALS, '{}');
    else {
      seedAccounts(HOME, seeded);
      seedJmapAccount(HOME, jmapSeed);
      writeFileSync(join(appDataDir(HOME), 'frontend-settings.json'), JSON.stringify({
        'mailvault-settings': {
          // Newer than any migration: every setting left out keeps the default a new user gets.
          version: 24,
          state: {
            onboardingComplete: true, logVerbosity: 'verbose',
            ...(flags.premium ? { billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active', clientAccessGranted: true } } : {}),
          },
        },
      }));
    }
    tauriWd = spawn('tauri-wd', ['--port', String(BASE_PORT + 1)], { stdio: 'inherit', env });
    track('tauri-wd', tauriWd.pid, 'tauri-wd');
    for (let i = 0; ; i++) {
      try { await wdCall('GET', '/status'); break; } catch (e) { if (i > 50) throw e; await sleep(200); }
    }
    await openApp();
    // A sleeping display suspends the page's timers, and everything then looks hung.
    if (process.platform === 'darwin') spawn('caffeinate', ['-dimsu', '-w', String(process.pid)], { stdio: 'ignore' });
  }

  const each = (email) => {
    const list = email === 'all' ? [...targets.values()] : [targets.get(email)];
    if (!list[0]) throw new Error(`No mock IMAP account ${email}. Have: all, ${[...targets.keys()].join(', ')}`);
    return list.flatMap((t) => t.proxies);
  };

  const commands = {
    async deliver({ email, folder, count = 1, subject = 'New QA mail', from, body = 'Delivered by qa-app.', html }) {
      const known = state.accounts.find((a) => a.email === email);
      if (!known) throw new Error(`No mock account ${email}`);
      for (let i = 0; i < Number(count); i++) {
        const title = Number(count) > 1 ? `${subject} ${i + 1}` : subject;
        const raw = rawMessage({ to: email, body, html: html ?? null, headers: { Subject: title, ...(from ? { From: from } : {}) } });
        if (known.type === 'jmap') await deliverJmap(jmap.origin, folder || MB.inbox, raw);
        else if (known.type === 'graph') {
          const box = graphFolders.find((f) => f.displayName === folder || f.wellKnownName === (folder || 'inbox'));
          if (!box) throw new Error(`No folder ${folder}`);
          const key = `qa-${Date.now()}-${i}`;
          box.messages.unshift({ id: key, internetMessageId: `<${key}@mock.test>`, receivedDateTime: new Date().toISOString(), subject: title, isRead: false, body });
          await putGraph();
        } else {
          const client = new ImapFlow({ host: '127.0.0.1', port: targets.get(email).direct, secure: false, auth: { user: 'qa', pass: MOCK_PASSWORD }, logger: false });
          await client.connect();
          try { await client.append(folder || 'INBOX', raw.replace(/\n/g, '\r\n'), [], new Date()); } finally { await client.logout(); }
        }
      }
      return { delivered: Number(count) };
    },
    async fault({ email, mode, ms = 1000 }) { each(email).forEach((p) => p.set(mode, Number(ms))); return { email, mode }; },
    async drop({ email }) { each(email).forEach((p) => p.drop()); return { email, dropped: true }; },
    async 'restart-app'() {
      if (!tauriWd) throw new Error('Started with --no-app');
      await closeApp();
      await openApp();
      return state.webdriver;
    },
    async stop() { setTimeout(shutdown, 50); return { stopping: true }; },
  };

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    if (tauriWd) { await closeApp(); await end(state.pids['tauri-wd']); }
    targets.forEach((t) => t.proxies.forEach((p) => p.stop()));
    servers.forEach((s) => s.stop());
    graph.stop();
    await sleep(1200); // a mock that ignored SIGTERM gets its SIGKILL
    rmSync(STATE, { force: true });
    process.exit(0);
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  controlServer(commands, state.token).listen(BASE_PORT, '127.0.0.1', () => { state.control = `http://127.0.0.1:${BASE_PORT}`; state.ready = true; save(); });
}

// ── The command line ─────────────────────────────────────────────────────────

const running = (state) => Boolean(state) && commandOf(state.pids.supervisor?.pid).includes(state.pids.supervisor?.match);

async function control(command, body = {}) {
  const state = readState();
  if (!running(state)) throw new Error('Not running. Start it: node scripts/qa-app.mjs start');
  const r = await fetch(`${state.control}/${command}`, { method: 'POST', headers: { 'x-qa-token': state.token }, body: JSON.stringify(body) });
  const out = await r.json();
  if (out.error) throw new Error(out.error);
  return out;
}

async function start({ flags }) {
  if (running(readState())) throw new Error(`Already running, see ${STATE}`);
  const socket = join(HOME, '.mailvault', 'mv.sock');
  if (Buffer.byteLength(socket) >= SOCKET_LIMIT) throw new Error(`MV_QA_DIR is too long: ${socket} is ${Buffer.byteLength(socket)} bytes, the limit is ${SOCKET_LIMIT - 1}`);
  if (!flags['no-app'] && !existsSync(APP)) throw new Error(`No app at ${APP}. Build it: npm run build:e2e`);
  buildMockServer();
  rmSync(HOME, { recursive: true, force: true });
  rmSync(STATE, { force: true });
  mkdirSync(HOME, { recursive: true });
  const log = openSync(LOG, 'w', 0o600);
  const child = spawn(process.execPath, [import.meta.filename, '__serve', ...process.argv.slice(3)], { detached: true, stdio: ['ignore', log, log], cwd: REPO });
  closeSync(log);
  child.unref();
  for (let i = 0; i < 240; i++) {
    const state = readState();
    if (state?.ready) return describe(state);
    if (child.exitCode !== null) break;
    await sleep(500);
  }
  await stop();
  throw new Error(`Did not start:\n${readFileSync(LOG, 'utf8').slice(-2000)}`);
}

async function stop() {
  const state = readState();
  if (!state) return { stopped: 'nothing was running' };
  if (running(state) && state.ready) await control('stop').catch(() => {});
  for (let i = 0; i < 150 && running(state) && state.ready; i++) await sleep(100);
  // Whatever a crashed supervisor left behind.
  const left = Object.values(state.pids);
  await Promise.all(left.map(end));
  stopDaemon(HOME);
  rmSync(STATE, { force: true });
  return { stopped: left.length, home: HOME };
}

const describe = ({ token: _token, ...state } = {}) => ({
  running: running(state.pids && state),
  ...(state.pids && { ...state, pids: Object.fromEntries(Object.entries(state.pids).map(([k, p]) => [k, `${p.pid}${commandOf(p.pid).includes(p.match) ? '' : ' (gone)'}`])) }),
});

const args = parseArgs(process.argv.slice(3));
const [email, mode, ms] = args.words;
const run = {
  __serve: () => serve(args),
  start: () => start(args),
  stop,
  status: () => describe(readState() ?? undefined),
  ports: () => readState()?.accounts ?? [],
  'restart-app': () => control('restart-app'),
  deliver: () => control('deliver', { email, ...args.flags }),
  fault: () => control('fault', { email, mode, ms }),
  drop: () => control('drop', { email }),
}[process.argv[2]];

if (!run) console.log(HELP);
else {
  try {
    // Before the state, the log or any pid in it is trusted.
    claimPrivateDir(DIR, { create: process.argv[2] === 'start' });
    const out = await run();
    if (out !== undefined) console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
