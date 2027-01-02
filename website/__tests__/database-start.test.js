import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const { keepTrying } = createRequire(import.meta.url)('../api/database.js');

it('a database that comes up after the server is found without a restart', async () => {
  let down = 8;
  const said = [];
  const waits = [];
  await keepTrying(async () => { if (down-- > 0) throw new Error('connect ECONNREFUSED'); }, (e) => said.push(e), { wait: async (ms) => { waits.push(ms); } });
  expect(said.at(-1)).toBeNull();
  expect(said.slice(0, -1)).toEqual(Array(8).fill('connect ECONNREFUSED'));
  expect(waits.slice(0, 3)).toEqual([1000, 2000, 4000]);
  expect(Math.max(...waits)).toBe(30_000);
});

it('the server says so until then', () => {
  const server = readFileSync(new URL('../api/server.js', import.meta.url), 'utf8');
  expect(server).toMatch(/let dbError = 'starting'/);
  expect(server).toMatch(/keepTrying\(initDatabase, /);
  expect(server).toMatch(/res\.status\(dbError \? 503 : 200\)\.json\(\{ status: /);
});
