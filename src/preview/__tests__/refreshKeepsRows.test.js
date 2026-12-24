// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useViewStore } from '../../stores/viewStore';
import { connectPhone } from '../workspace';

// The phone reads a folder 100 rows at a time as the list is scrolled. A refresh (new mail, a pass
// that ended, the timer) read the first page alone, so a list scrolled further was cut back to it.
const folders = {};
let gate;
let limits;
const listed = (id, uids) => uids.map((uid) => ({ accountId: id, folder: 'INBOX', uid, dateMs: uid * 1000, subject: `Mail ${uid}`, from: { name: 'S', address: 's@x.y' }, seen: true }));
const upTo = (n) => Array.from({ length: n }, (_, i) => n - i);

beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (args?.method === 'mobile.messages.page') {
      const { accountId, folder, cursor, limit } = args.params;
      limits.push(limit);
      await gate?.(args.params);
      const all = folder === 'INBOX' ? folders[accountId] || [] : [];
      const rest = cursor ? all.filter((uid) => uid < cursor.uid) : all;
      const rows = rest.slice(0, Math.min(limit, 200));
      return { rows: listed(accountId, rows), total: all.length, synced: true, nextCursor: rest.length > rows.length ? { uid: rows.at(-1) } : null };
    }
    if (args?.method === 'mobile.messages.thread') return { rows: [] };
    return invoke(command, args);
  };
  limits = [];
  phone.setState({ init: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});

const uids = () => mail.getState().emails.map((e) => e.uid);
const more = () => mail.getState().loadMoreEmails();
const refresh = () => mail.getState().loadEmails();
let painted;
let a;
beforeEach(async () => {
  gate = null;
  a = mail.getState().accounts[0].id;
  for (const id of Object.keys(folders)) delete folders[id];
  folders[a] = upTo(450);
  await mail.getState().activateAccount(a, 'INBOX');
  await more();
  await more();
  expect(uids()).toHaveLength(300);
  painted = [];
  limits = [];
});
mail.subscribe((s, prev) => { if (painted && s.emails !== prev.emails) painted.push(s.emails.length); });

it('keeps every page read when the list is read again', async () => {
  await refresh();
  expect(Math.min(...painted)).toBe(300);
  expect(uids()).toEqual(upTo(450).slice(0, 300));
});

it('takes in new mail and still reaches the last row, without a page more each time', async () => {
  for (let i = 1; i <= 5; i++) {
    folders[a] = upTo(450 + i);
    await refresh();
    expect(uids()[0]).toBe(450 + i);
    expect(uids()).toContain(151);
  }
  expect(uids().length).toBeLessThan(360);
});

it('reaches the last row in a few reads however much mail came', async () => {
  folders[a] = upTo(1450);
  await refresh();
  expect(uids()).toContain(151);
  expect(limits.length).toBeLessThan(18);
});

it('takes out mail that is gone, the last row of the list too', async () => {
  folders[a] = upTo(450).filter((uid) => ![400, 200, 151].includes(uid));
  await refresh();
  expect(uids().filter((uid) => [400, 200, 151].includes(uid))).toEqual([]);
  expect(uids()).toContain(152);
});

it('reads on from where it was', async () => {
  await refresh();
  await more();
  expect(uids()).toEqual(upTo(450).slice(0, uids().length));
  expect(uids().length).toBeGreaterThanOrEqual(400);
});

it('keeps a page that came in while it read', async () => {
  let release;
  let held = false;
  gate = ({ cursor }) => {
    if (held || cursor) return undefined;
    held = true;
    return new Promise((r) => { release = r; });
  };
  const reading = refresh();
  await vi.waitFor(() => expect(release).toBeTruthy());
  await more();
  expect(uids()).toHaveLength(400);
  release();
  await reading;
  expect(Math.min(...painted)).toBe(400);
});

it('stops where the folder ends', async () => {
  folders[a] = upTo(3);
  await refresh();
  expect(uids()).toEqual([3, 2, 1]);
  folders[a] = [];
  await refresh();
  expect(uids()).toEqual([]);
});

it('keeps every page of All Inboxes', async () => {
  const b = mail.getState().accounts[1].id;
  folders[b] = upTo(250);
  await mail.getState().setUnifiedInbox(true);
  await more();
  const had = uids().length;
  expect(had).toBe(400);
  painted = [];
  await refresh();
  expect(Math.min(...painted)).toBe(had);
});

it('opens another folder at its first page, whatever was read of the last', async () => {
  const b = mail.getState().accounts[1].id;
  folders[b] = upTo(250);
  const old = refresh();
  await mail.getState().activateAccount(b, 'INBOX');
  await old;
  expect(uids()).toHaveLength(100);
  expect(mail.getState().emails.every((e) => e._accountId === b)).toBe(true);
});

// The phone holds no second copy of a list: coming back to it reads the engine again.
it('shows no mail that was deleted while the app was away, in a folder or in All Inboxes', async () => {
  const wake = () => document.dispatchEvent(new Event('visibilitychange'));
  const shown = [];
  const stop = mail.subscribe((s, prev) => { if (s.emails !== prev.emails) shown.push(s.emails.map((e) => e.uid)); });
  folders[a] = upTo(450).filter((uid) => uid !== 440);
  wake();
  await vi.waitFor(() => expect(shown.length).toBeGreaterThan(0));
  expect(shown.some((ids) => ids.includes(440))).toBe(false);

  await mail.getState().setUnifiedInbox(true);
  shown.length = 0;
  folders[a] = folders[a].filter((uid) => uid !== 445);
  wake();
  await vi.waitFor(() => expect(shown.length).toBeGreaterThan(0));
  expect(shown.some((ids) => ids.includes(445))).toBe(false);
  await mail.getState().activateAccount(a, 'INBOX');
  await mail.getState().setUnifiedInbox(true);
  expect(shown.some((ids) => ids.includes(445))).toBe(false);
  stop();
});
