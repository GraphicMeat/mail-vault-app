// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createDemoRecords } from '../../../../demo/records.js';

const listeners = new Map();
const emit = (event, payload) => listeners.get(event)?.forEach(cb => cb({ payload }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (event, cb) => {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(cb);
  return () => listeners.get(event).delete(cb);
}) }));
vi.mock('../../../../services/transport', () => ({ send: vi.fn(async method => (method === 'backup.records.code' ? 'AAAA-BBBB-CCCC-7KQ2' : null)) }));
const saveTextAs = vi.fn(async () => true);
vi.mock('../../../../services/records', async original => ({ ...await original(), saveTextAs: (...args) => saveTextAs(...args), appVersion: async () => '9.9.9' }));
const { default: RecordsArchive } = await import('../RecordsArchive');
const { EVENT_GROUPS, logDetail } = await import('../RecordsLogDialog');
const { default: en } = await import('../../../../i18n/locales/en.json');

const account = { id: 'a1', email: 'luke@mock.test' };
const MAIL = [{ mailbox: 'INBOX', uid: 1, date: '2020-01-02', subject: 'Rechnung' }, { mailbox: 'Sent', uid: 2, date: '2021-01-02', subject: 'Hello' }];
const calls = [];
let records;
let override = null;

beforeEach(() => {
  calls.length = 0;
  override = null;
  saveTextAs.mockClear();
  records = createDemoRecords({ emit, now: () => Date.parse('2026-12-30T10:00:00Z'), rowsOf: () => MAIL });
  window.__TAURI__ = { core: { invoke: vi.fn(async (command, args) => {
    calls.push([command, args]);
    if (command === 'records_call') return override?.(args) ?? records.call(args.method, args.params);
    if (command === 'records_start') return records.start(args.params);
    return null;
  }) } };
});
afterEach(cleanup);
const changes = () => calls.filter(([, a]) => a.method === 'backup.records.change').map(([, a]) => a.params.change);

async function enabled() {
  render(<RecordsArchive account={account} canStart />);
  fireEvent.click(await screen.findByTestId('records-keep'));
  const done = await screen.findByTestId('records-code-done');
  await waitFor(() => expect(screen.getByTestId('records-code').textContent).toBe('AAAA-BBBB-CCCC-7KQ2'));
  expect(done.disabled).toBe(true);
  fireEvent.change(screen.getByTestId('records-code-typed'), { target: { value: '7kq2' } });
  fireEvent.click(done);
  await screen.findByText('2 emails in the archive, 4 lines in the log');
}

it('is not there without archive mode, unless the account already keeps records', async () => {
  const { container } = render(<RecordsArchive account={account} canStart={false} />);
  await waitFor(() => expect(calls.length).toBe(1));
  expect(container.innerHTML).toBe('');
  records.call('backup.records.change', { accountId: 'a1', change: { do: 'enable', code: 'x' } });
  cleanup();
  render(<RecordsArchive account={account} canStart={false} />);
  expect(await screen.findByTestId('records-check')).toBeTruthy();
});

it('starts only after the recovery code was typed, then takes in the mail that is there', async () => {
  await enabled();
  expect(changes()).toEqual([{ do: 'enable', code: 'AAAA-BBBB-CCCC-7KQ2' }]);
  expect(calls.filter(([c]) => c === 'records_start').map(([, a]) => a.params.work.kind)).toEqual(['settle']);
});

it('saves a period when the field is left, and a hold only with a reason', async () => {
  await enabled();
  const years = screen.getByTestId('records-years');
  fireEvent.change(years, { target: { value: '10' } });
  expect(changes()).toHaveLength(1);
  fireEvent.blur(years);
  await waitFor(() => expect(changes()[1]).toEqual({ do: 'period', folder: null, years: 10 }));
  await waitFor(() => expect(screen.getByTestId('records-hold').disabled).toBe(false));
  fireEvent.click(screen.getByTestId('records-hold'));
  expect(screen.getByTestId('records-hold-do').disabled).toBe(true);
  fireEvent.change(screen.getByTestId('records-reason'), { target: { value: 'Audit 2026' } });
  fireEvent.click(screen.getByTestId('records-hold-do'));
  expect(await screen.findByText('Nothing is deleted. Reason: Audit 2026')).toBeTruthy();
});

// Clicking a button leaves the field: a button that a save greyed out would swallow that very click.
it('keeps the buttons on while a period is saved, and saves it first', async () => {
  await enabled();
  const years = screen.getByTestId('records-years');
  fireEvent.change(years, { target: { value: '10' } });
  fireEvent.blur(years);
  expect(screen.getByTestId('records-check').disabled).toBe(false);
  fireEvent.click(screen.getByTestId('records-check'));
  expect((await screen.findByTestId('records-verdict')).textContent).toContain('Nothing is wrong: all 2 emails');
  expect(changes()[1]).toEqual({ do: 'period', folder: null, years: 10 });
});

it('checks the archive, says the result and saves it as text', async () => {
  await enabled();
  fireEvent.click(screen.getByTestId('records-check'));
  expect((await screen.findByTestId('records-verdict')).textContent).toContain('Nothing is wrong: all 2 emails');
  await waitFor(() => expect(screen.getByTestId('records-report').disabled).toBe(false));
  fireEvent.click(screen.getByTestId('records-report'));
  await waitFor(() => expect(saveTextAs).toHaveBeenCalledWith('mailvault-records-check-2026-12-30.txt', expect.stringContaining('MailVault 9.9.9')));
});

it('shows the log, filters it, and saves it as a table', async () => {
  await enabled();
  fireEvent.click(screen.getByTestId('records-log'));
  await waitFor(() => expect(screen.getByTestId('records-log-rows').textContent).toContain('Archive started'));
  fireEvent.change(screen.getByTestId('records-log-filter'), { target: { value: 'mail' } });
  await waitFor(() => expect(screen.getByTestId('records-log-rows').textContent).not.toContain('Archive started'));
  fireEvent.click(screen.getByTestId('records-log-save'));
  await waitFor(() => expect(saveTextAs.mock.calls[0][0]).toMatch(/\.csv$/));
});

it('lists the found mail before an export, and leaves out what was unticked', async () => {
  await enabled();
  fireEvent.click(screen.getByTestId('records-export-open'));
  expect((await screen.findByTestId('records-export')).disabled).toBe(true);
  fireEvent.click(screen.getByTestId('records-find'));
  const list = await screen.findByTestId('records-ticks');
  expect(list.textContent).toContain('Rechnung');
  fireEvent.click(list.querySelectorAll('input')[1]);
  expect(screen.getByTestId('records-export').textContent).toBe('Export 1 email');
});

it('asks for the password on a computer that never opened the archive, and offers nothing else', async () => {
  override = ({ method }) => (method.endsWith('.get') ? { available: true, on: true, password: true, locked: true, open: false, report: null } : null);
  render(<RecordsArchive account={account} canStart />);
  expect(await screen.findByTestId('records-unlock')).toBeTruthy();
  expect(screen.queryByTestId('records-years')).toBeNull();
});

it('has words for every event the log can hold', () => {
  const events = Object.values(EVENT_GROUPS).flat();
  for (const event of events) expect(en[`records.log.event.${event}`], event).toBeTruthy();
  expect(logDetail({ event: 'renamed', folder: 'A', uid: 1, to: 'B', to_uid: 2 }, k => k)).toBe('A · 1 → B · 2');
});
