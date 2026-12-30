// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Map();
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (event, cb) => { listeners.set(event, cb); return () => listeners.delete(event); }) }));
vi.mock('../transport', () => ({ send: vi.fn() }));
const { recordsReportText, recordsVerdict, runRecordsJob, useRecordsJobs } = await import('../records');

const account = { id: 'a1', email: 'luke@mock.test' };
const good = { good: true, at: '2026-12-30T10:00:00Z', lines: 5, faults: [], seals: { right: 3, unchecked: 0 }, badStamps: 0, files: 2, unchanged: 2, changed: [], missing: [], unknown: [], unreadable: [], found: 0, head: 'abc' };
const frame = payload => listeners.get('records-progress')({ payload });

beforeEach(() => listeners.clear());

describe('a check as text', () => {
  it('says that nothing is wrong, and ties the log to its last line', () => {
    const text = recordsReportText({ account, report: good, version: '9.9.9' });
    expect(text).toContain('Nothing is wrong: all 2 emails are unchanged');
    expect(text).toContain('luke@mock.test');
    expect(text).toContain('Fingerprint of the last line: abc');
    expect(text).toContain('3 seals are right');
  });

  it('names each mail that is wrong and never calls the archive good', () => {
    const bad = { ...good, good: false, faults: [{ line: 4, kind: 'changed' }], lostLine: 9, changed: [{ folder: 'INBOX', uid: 7, line: 3 }], unknown: [{ folder: 'Sent', uid: 1 }] };
    expect(recordsVerdict(bad)).toBe('The log was changed or cut. 1 email was changed. 1 file is not in the log.');
    const text = recordsReportText({ account, report: bad, version: '' });
    expect(text).toContain('Line 4 was changed');
    expect(text).toContain('Line 9, written by this computer, is gone.');
    expect(text).toContain('INBOX | 7 | line 3');
    expect(text).not.toContain('Nothing is wrong');
  });
});

describe('a job', () => {
  it('shows its steps and answers its result, by its own frames only', async () => {
    let job;
    window.__TAURI__ = { core: { invoke: vi.fn(async (command, { params }) => { job = params.jobId; }) } };
    const result = runRecordsJob(account, { kind: 'check', code: null });
    await vi.waitFor(() => expect(job).toBeTruthy());
    expect(window.__TAURI__.core.invoke).toHaveBeenCalledWith('records_start', { params: { accountId: 'a1', email: 'luke@mock.test', jobId: job, work: { kind: 'check', code: null } }, folder: null });
    frame({ jobId: 'other', finished: true, result: 'no' });
    frame({ jobId: job, done: 1, total: 2 });
    expect(useRecordsJobs.getState().a1).toMatchObject({ kind: 'check', done: 1, total: 2 });
    frame({ jobId: job, finished: true, result: good });
    expect(await result).toEqual(good);
    expect(useRecordsJobs.getState().a1).toBeNull();
  });

  it('fails with what the daemon said, and is over', async () => {
    let job;
    window.__TAURI__ = { core: { invoke: vi.fn(async (command, { params }) => { job = params.jobId; }) } };
    const result = runRecordsJob(account, { kind: 'settle' });
    result.catch(() => {});
    await vi.waitFor(() => expect(job).toBeTruthy());
    frame({ jobId: job, finished: true, error: 'errors.recordsBusy' });
    await expect(result).rejects.toThrow('errors.recordsBusy');
    expect(useRecordsJobs.getState().a1).toBeNull();
  });
});

it('sends the calls that use no folder straight to the daemon', async () => {
  const { DAEMON_OWNED } = await vi.importActual('../transport');
  expect(DAEMON_OWNED.has('backup.records.code') && DAEMON_OWNED.has('backup.records.cancel')).toBe(true);
});
