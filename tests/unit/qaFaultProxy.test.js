// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startFaultProxy } from '../e2e/qaFixtures.js';
import { claimPrivateDir, controlServer, writePrivate } from '../../scripts/lib/qaControl.mjs';

const closers = [];
afterEach(() => { closers.splice(0).forEach((close) => close()); });

async function echoBehindProxy() {
  const echo = net.createServer((s) => { s.on('error', () => {}); s.pipe(s); });
  await new Promise((r) => { echo.listen(0, '127.0.0.1', r); });
  const proxy = await startFaultProxy({ target: echo.address().port });
  closers.push(() => { proxy.stop(); echo.close(); });
  return proxy;
}

/** What one connection gets back: the reply, 'closed', or 'silent' after 300 ms. */
const ask = (port, socket = net.connect(port, '127.0.0.1')) => new Promise((resolve) => {
  socket.on('error', () => {});
  socket.once('data', (d) => resolve(String(d)));
  socket.once('close', () => resolve('closed'));
  setTimeout(() => resolve('silent'), 300);
  socket.write('hello');
  closers.push(() => socket.destroy());
});

describe('the QA fault proxy', () => {
  it('breaks a connection on demand and heals', async () => {
    const proxy = await echoBehindProxy();
    expect(await ask(proxy.port)).toBe('hello');
    proxy.set('refuse');
    expect(await ask(proxy.port)).toBe('closed');
    proxy.set('stall');
    expect(await ask(proxy.port)).toBe('silent');
    proxy.set('delay', 100);
    const before = Date.now();
    expect(await ask(proxy.port)).toBe('hello');
    expect(Date.now() - before).toBeGreaterThanOrEqual(95);
    proxy.set('pass');
    expect(await ask(proxy.port)).toBe('hello');
  });

  it('cuts an open connection once and accepts the next', async () => {
    const proxy = await echoBehindProxy();
    const socket = net.connect(proxy.port, '127.0.0.1');
    expect(await ask(proxy.port, socket)).toBe('hello');
    const closed = new Promise((r) => { socket.once('close', () => r('closed')); });
    proxy.drop();
    expect(await closed).toBe('closed');
    expect(await ask(proxy.port)).toBe('hello');
  });

  /** All a connection got so far, once it is `length` long or after `ms`. */
  const heard = (socket) => {
    let text = '';
    socket.on('data', (d) => { text += d; });
    return async (length, ms = 1500) => {
      for (const end = Date.now() + ms; text.length < length && Date.now() < end;) await new Promise((r) => { setTimeout(r, 10); });
      return text;
    };
  };

  it('hands on what an open connection said during a stall once it heals', async () => {
    const proxy = await echoBehindProxy();
    const socket = net.connect(proxy.port, '127.0.0.1');
    closers.push(() => socket.destroy());
    const text = heard(socket);
    socket.write('one ');
    expect(await text(4)).toBe('one ');
    proxy.set('stall');
    socket.write('two ');
    expect(await text(8, 200)).toBe('one ');
    socket.write('three ');
    proxy.set('pass');
    expect(await text(14)).toBe('one two three ');
    socket.write('four');
    expect(await text(18)).toBe('one two three four');
  });

  it('keeps the order when a delay ends with something still on its way', async () => {
    const proxy = await echoBehindProxy();
    const socket = net.connect(proxy.port, '127.0.0.1');
    closers.push(() => socket.destroy());
    const text = heard(socket);
    proxy.set('delay', 250);
    socket.write('one ');
    await new Promise((r) => { setTimeout(r, 60); });
    proxy.set('pass');
    socket.write('two');
    expect(await text(7)).toBe('one two');
  });

  it('refuses an unknown mode', async () => {
    const proxy = await echoBehindProxy();
    expect(() => proxy.set('explode')).toThrow('Unknown fault mode: explode');
  });
});

describe('the QA control server', () => {
  const TOKEN = 'a'.repeat(64);
  const open = async () => {
    const ran = [];
    const server = controlServer({ async stop(body) { ran.push(body); return { stopping: true }; } }, TOKEN);
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    closers.push(() => server.close());
    const { port } = server.address();
    const send = (path, headers = {}, method = 'POST') => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers: { 'x-qa-token': TOKEN, ...headers } }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      req.end('{"n":1}');
    });
    return { ran, port, send };
  };

  it('runs a command for whoever holds the token', async () => {
    const { ran, send } = await open();
    expect(await send('/stop')).toEqual({ status: 200, body: { stopping: true } });
    expect(ran).toEqual([{ n: 1 }]);
  });

  it('refuses a request without the token, from a page, or for another host', async () => {
    const { ran, port, send } = await open();
    for (const headers of [
      { 'x-qa-token': '' }, { 'x-qa-token': 'b'.repeat(64) }, { 'x-qa-token': 'short' },
      { origin: 'https://evil.example' }, { origin: `http://127.0.0.1:${port}` }, { origin: 'null' },
      { host: `evil.example:${port}` }, { host: `localhost:${port}` }, { host: '127.0.0.1' },
    ]) expect(await send('/stop', headers), JSON.stringify(headers)).toMatchObject({ status: 403 });
    expect(ran).toEqual([]);
  });

  it('knows only its own commands', async () => {
    const { send } = await open();
    for (const name of ['constructor', 'toString', '__proto__', 'nope', '']) {
      expect(await send(`/${name}`)).toEqual({ status: 400, body: { error: `Unknown command /${name}` } });
    }
    expect((await send('/stop', {}, 'PUT')).status).toBe(400);
  });
});

// POSIX owners and modes: qa-app runs on macOS and Linux only.
describe.skipIf(process.platform === 'win32')('the QA state dir', () => {
  const scratch = () => {
    const root = mkdtempSync(join(tmpdir(), 'qa-dir-'));
    closers.push(() => rmSync(root, { recursive: true, force: true }));
    return root;
  };
  const mode = (path) => statSync(path).mode & 0o777;

  it('is made for this user alone, and so is what is written in it', () => {
    const dir = join(scratch(), 'mvqa');
    expect(claimPrivateDir(dir, { create: false })).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(claimPrivateDir(dir)).toBe(true);
    expect(mode(dir)).toBe(0o700);
    expect(claimPrivateDir(dir)).toBe(true);
    const file = join(dir, 'state.json');
    writePrivate(file, '{}');
    expect(mode(file)).toBe(0o600);
    chmodSync(file, 0o644);
    writePrivate(file, '{}');
    expect(mode(file)).toBe(0o600);
  });

  it('refuses a link, a file, a dir others can write, and a dir of somebody else', () => {
    const root = scratch();
    const real = join(root, 'real');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(root, 'link'));
    writeFileSync(join(root, 'file'), '');
    for (const [name, bits] of [['group', 0o770], ['world', 0o707]]) { mkdirSync(join(root, name)); chmodSync(join(root, name), bits); }
    for (const name of ['link', 'file', 'group', 'world']) {
      for (const create of [true, false]) expect(() => claimPrivateDir(join(root, name), { create }), name).toThrow(/MV_QA_DIR/);
    }
    expect(() => claimPrivateDir(real, { uid: process.getuid() + 1 })).toThrow(/MV_QA_DIR/);
  });
});
