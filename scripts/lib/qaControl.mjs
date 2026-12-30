/** The locks on `scripts/qa-app.mjs`: who may command it, and where it keeps its state. */
import { timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';

/**
 * Runs `commands` for POSTs that carry `token`. The token is in the state file,
 * which only this user can read; a web page can reach the port, so a request
 * with an Origin, or for any other host, is refused before that.
 */
export function controlServer(commands, token) {
  const secret = Buffer.from(token);
  const allowed = (req) => {
    const given = Buffer.from(String(req.headers['x-qa-token'] ?? ''));
    return req.headers.origin === undefined && req.headers.host === `127.0.0.1:${req.socket.localPort}`
      && given.length === secret.length && timingSafeEqual(given, secret);
  };
  return createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const refuse = (status, error) => { res.statusCode = status; res.end(JSON.stringify({ error })); };
    if (!allowed(req)) { refuse(403, 'Not allowed'); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const name = req.url.slice(1);
      try {
        if (req.method !== 'POST' || !Object.hasOwn(commands, name)) throw new Error(`Unknown command ${req.url}`);
        res.end(JSON.stringify(await commands[name](body ? JSON.parse(body) : {})));
      } catch (e) {
        refuse(400, e.message);
      }
    });
  });
}

/**
 * Makes `dir` for this user alone, or checks that it is. Whoever can write there
 * chooses which pids `stop` ends and where the log goes, so anything else is
 * refused before a file in it is touched. False: not there, and not asked for.
 */
export function claimPrivateDir(dir, { create = true, uid = process.getuid?.() } = {}) {
  if (uid === undefined) throw new Error('qa-app needs a system with file owners: macOS or Linux');
  let stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    if (!create) return false;
    mkdirSync(dirname(dir), { recursive: true });
    mkdirSync(dir, { mode: 0o700 });
    stat = lstatSync(dir);
  }
  if (!stat.isDirectory() || stat.uid !== uid || stat.mode & 0o022) {
    throw new Error(`${dir} is not a private directory of this user. Remove it, or set MV_QA_DIR to another one`);
  }
  return true;
}

/** Writes a file only this user can read. */
export function writePrivate(path, text) {
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600); // one that was already there keeps its old mode
}
