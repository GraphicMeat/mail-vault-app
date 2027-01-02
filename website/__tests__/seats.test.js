import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The five device seats of a website subscription. The fake answers the statements seats.js makes and
// keeps one promise of the real database: a row read FOR UPDATE is held until the commit.
const require = createRequire(import.meta.url);
const { CLIENT_LIMIT, claimSeat, getActiveClients, noteSignin, touchSeat } = require('../api/seats.js');

const NOW = Date.UTC(2027, 0, 2);
const DAY = 86_400_000;
let clock;
beforeEach(() => { clock = NOW; });

function fakePool() {
  const customer = { id: 1, stripe_customer_id: 'cus_1', signin_at: null };
  const seats = [];
  let lock = Promise.resolve();
  const seat = (id) => seats.find((s) => s.client_id === id);
  const active = () => seats.filter((s) => !s.revoked_at && s.last_seen_at >= clock - 30 * DAY)
    .sort((a, b) => b.last_seen_at - a.last_seen_at);
  async function run(raw, p) {
    await null;
    const sql = raw.replace(/\s+/g, ' ').trim();
    if (sql.startsWith('SELECT signin_at FROM billing_customers')) return [[{ ...customer }]];
    if (sql.startsWith('SELECT revoked_at FROM billing_clients')) return [[seat(p[1])].filter(Boolean).map((s) => ({ ...s }))];
    if (sql.startsWith('SELECT id, client_id')) return [active().map((s) => ({ ...s }))];
    if (sql === 'UPDATE billing_customers SET signin_at = ? WHERE stripe_customer_id = ?') { if (p[1] === 'cus_1') customer.signin_at = p[0]; return [{}]; }
    if (sql === 'UPDATE billing_customers SET signin_at = NULL WHERE id = ?') { customer.signin_at = null; return [{}]; }
    if (sql.startsWith('UPDATE billing_clients SET revoked_at = NOW()')) { seat(p[1]).revoked_at = clock; return [{}]; }
    if (sql.startsWith('UPDATE billing_clients SET revoked_at = NULL')) { seat(p[1]).revoked_at = null; return [{}]; }
    if (sql.startsWith('UPDATE billing_clients SET client_name')) {
      const s = seat(p[5]);
      if (s && !s.revoked_at) Object.assign(s, { client_name: p[0] ?? s.client_name, app_version: p[2] ?? s.app_version, last_seen_at: ++clock });
      return [{}];
    }
    if (sql.startsWith('INSERT INTO billing_clients')) { seats.push({ client_id: p[1], client_name: p[2], app_version: p[4], revoked_at: null, last_seen_at: ++clock }); return [{}]; }
    throw new Error(`fakePool: unhandled SQL: ${sql}`);
  }
  return {
    customer, seats, ids: () => active().map((s) => s.client_id).sort(),
    execute: (sql, p) => run(sql, p),
    async getConnection() {
      let free = () => {};
      return {
        beginTransaction: async () => {},
        commit: async () => free(),
        rollback: async () => free(),
        release: () => free(),
        async execute(sql, p) {
          if (/FOR UPDATE/.test(sql)) { const before = lock; lock = new Promise((r) => { free = r; }); await before; }
          return run(sql, p);
        },
      };
    },
  };
}
const claim = (pool, clientId, more = {}) => claimSeat(pool, 1, { clientId, ...more }, clock);

describe('device seats', () => {
  it('a sixth device takes the place of the one seen longest ago', async () => {
    const pool = fakePool();
    for (const id of ['a', 'b', 'c', 'd', 'e']) expect(await claim(pool, id)).toBeNull();
    expect(await claim(pool, 'f')).toMatchObject({ clientId: 'a' });
    expect(pool.ids()).toEqual(['b', 'c', 'd', 'e', 'f']);
  });

  it('devices that lost their place do not come back by refreshing Billing', async () => {
    const pool = fakePool();
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    for (const id of ids) await claim(pool, id);
    for (const id of ids) await claim(pool, id);
    expect(pool.ids()).toEqual(['d', 'e', 'f', 'g', 'h']);
  });

  it('a removed device comes back with a new sign-in, once, and never over the limit', async () => {
    const pool = fakePool();
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) await claim(pool, id);
    await noteSignin(pool, 'cus_1', clock);
    await claim(pool, 'a');
    expect(pool.ids()).toEqual(['a', 'c', 'd', 'e', 'f']);
    await claim(pool, 'b');
    expect(pool.ids()).toEqual(['a', 'c', 'd', 'e', 'f']);
  });

  it('the sign-in of a device that still has its seat does not bring a removed one back', async () => {
    const pool = fakePool();
    for (const id of ['a', 'b']) await claim(pool, id);
    pool.seats[1].revoked_at = clock;
    await noteSignin(pool, 'cus_1', clock);
    await claim(pool, 'a');
    await claim(pool, 'b');
    expect(pool.ids()).toEqual(['a']);
  });

  it('an old sign-in does not count', async () => {
    const pool = fakePool();
    await claim(pool, 'a');
    pool.seats[0].revoked_at = clock;
    await noteSignin(pool, 'cus_1', clock - 2 * 60 * 60 * 1000);
    await claim(pool, 'a');
    expect(pool.ids()).toEqual([]);
  });

  it('devices signing in at the same moment cannot share the last seat', async () => {
    const pool = fakePool();
    for (const id of ['a', 'b', 'c', 'd']) await claim(pool, id);
    await Promise.all(['e', 'f', 'g', 'h', 'i'].map((id) => claim(pool, id)));
    expect((await getActiveClients(pool, 1)).length).toBe(CLIENT_LIMIT);
  });

  it('a customer above the limit from before keeps every device', async () => {
    const pool = fakePool();
    for (let i = 1; i <= 8; i++) pool.seats.push({ client_id: `d${i}`, revoked_at: null, last_seen_at: NOW - i });
    for (let i = 1; i <= 8; i++) await claim(pool, `d${i}`);
    expect(pool.ids()).toHaveLength(8);
  });

  it('being seen keeps the versions current and revives nothing', async () => {
    const pool = fakePool();
    await claim(pool, 'a', { clientName: 'Mac', appVersion: '2.29.0' });
    await touchSeat(pool, 1, { clientId: 'a', appVersion: '2.30.0' });
    expect(pool.seats[0]).toMatchObject({ client_name: 'Mac', app_version: '2.30.0' });
    pool.seats[0].revoked_at = clock;
    await touchSeat(pool, 1, { clientId: 'a' });
    expect(pool.ids()).toEqual([]);
  });

  it('a sign-in goes on when it cannot be noted', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await noteSignin({ execute: async () => { throw new Error('db down'); } }, 'cus_1');
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
