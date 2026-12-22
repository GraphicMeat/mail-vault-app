// @vitest-environment node
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startFaultProxy } from '../e2e/qaFixtures.js';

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

  it('refuses an unknown mode', async () => {
    const proxy = await echoBehindProxy();
    expect(() => proxy.set('explode')).toThrow('Unknown fault mode: explode');
  });
});
