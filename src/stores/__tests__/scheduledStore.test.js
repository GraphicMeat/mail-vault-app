import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockDaemonCall = vi.fn();
vi.mock('../../services/daemonClient', () => ({
  daemonCall: (...args) => mockDaemonCall(...args),
  DaemonError: class DaemonError extends Error {},
}));

const cleanupDraftFor = vi.fn();
vi.mock('../../services/localDrafts', () => ({ cleanupDraftFor: (...args) => cleanupDraftFor(...args) }));

const { useScheduledStore, scheduledPendingCount } = await import('../scheduledStore');
const { zonedTimeToEpoch } = await import('../../utils/scheduledTime');

const ROW = {
  id: 'r1', accountId: 'a1', mailbox: 'Scheduled', uid: 1,
  envelope: '{"to":"x@example.com"}',
  localTime: '2026-10-01T09:00', tz: 'Europe/Vilnius',
  fireAt: zonedTimeToEpoch('2026-10-01T09:00', 'Europe/Vilnius'),
  status: 'queued', attempts: 0, lastError: '', createdAt: 0, updatedAt: 0,
};

beforeEach(() => {
  mockDaemonCall.mockReset();
  useScheduledStore.setState({ rows: [] });
});

describe('scheduledStore', () => {
  it('loads the queue from the daemon', async () => {
    mockDaemonCall.mockResolvedValueOnce([ROW]);
    await useScheduledStore.getState().loadRows();
    expect(mockDaemonCall).toHaveBeenCalledWith('scheduled.list', {});
    expect(useScheduledStore.getState().rows).toEqual([ROW]);
  });

  it('patches a row\'s status from a scheduled-send event, and nothing else', () => {
    useScheduledStore.setState({ rows: [ROW] });
    useScheduledStore.getState().applyEvent({ id: 'r1', status: 'sending' });
    expect(useScheduledStore.getState().rows).toEqual([{ ...ROW, status: 'sending' }]);
  });

  it('ignores an event for a row it does not have', () => {
    useScheduledStore.setState({ rows: [ROW] });
    useScheduledStore.getState().applyEvent({ id: 'unknown', status: 'sent' });
    expect(useScheduledStore.getState().rows).toEqual([ROW]);
  });

  it('ignores a malformed event rather than throwing', () => {
    useScheduledStore.setState({ rows: [ROW] });
    expect(() => useScheduledStore.getState().applyEvent(null)).not.toThrow();
    expect(useScheduledStore.getState().rows).toEqual([ROW]);
  });

  it('creates through scheduled.create and adds the returned row', async () => {
    mockDaemonCall.mockResolvedValueOnce(ROW);
    const params = {
      accountId: 'a1', account: { email: 'a1' }, email: { to: 'x@example.com' },
      localTime: ROW.localTime, tz: ROW.tz, fireAt: ROW.fireAt, sentMailbox: null, remindDays: 3, ownAddresses: ['a1@example.com'],
    };
    const row = await useScheduledStore.getState().create(params);
    expect(mockDaemonCall).toHaveBeenCalledWith('scheduled.create', params);
    expect(row).toEqual(ROW);
    expect(useScheduledStore.getState().rows).toEqual([ROW]);
  });

  it('reschedules with exactly localTime, tz and fireAt — never a partial patch', async () => {
    const rescheduled = { ...ROW, localTime: '2026-11-01T09:00', tz: 'Europe/Vilnius', fireAt: 123 };
    mockDaemonCall.mockResolvedValueOnce(rescheduled);
    useScheduledStore.setState({ rows: [ROW] });
    await useScheduledStore.getState().reschedule('r1', { localTime: '2026-11-01T09:00', tz: 'Europe/Vilnius', fireAt: 123 });
    expect(mockDaemonCall).toHaveBeenCalledWith('scheduled.update', {
      id: 'r1', localTime: '2026-11-01T09:00', tz: 'Europe/Vilnius', fireAt: 123,
    });
    expect(useScheduledStore.getState().rows).toEqual([rescheduled]);
  });

  /// Saving an edited scheduled email: the whole rebuild (account, email,
  /// sentMailbox) and the time go over the SAME row id in one call.
  it('replaces a row in place through scheduled.update, rebuild and time together', async () => {
    const replaced = { ...ROW, envelope: '{"to":"y@example.com"}', localTime: '2026-11-01T09:00' };
    mockDaemonCall.mockResolvedValueOnce(replaced);
    useScheduledStore.setState({ rows: [ROW] });
    const fields = {
      account: { email: 'a1' }, email: { to: 'y@example.com' }, sentMailbox: 'Sent',
      localTime: '2026-11-01T09:00', tz: 'Europe/Vilnius', fireAt: 123, remindDays: 7, ownAddresses: ['a1@example.com'],
    };
    await useScheduledStore.getState().replace('r1', fields);
    expect(mockDaemonCall).toHaveBeenCalledWith('scheduled.update', { id: 'r1', ...fields });
    expect(useScheduledStore.getState().rows).toEqual([replaced]);
  });

  it('leaves the row alone when the daemon refuses the replacement', async () => {
    mockDaemonCall.mockRejectedValueOnce(new Error('E_SCHEDULED_NOT_EDITABLE: already sent'));
    useScheduledStore.setState({ rows: [ROW] });
    await expect(useScheduledStore.getState().replace('r1', { account: {}, email: {} })).rejects.toThrow('E_SCHEDULED_NOT_EDITABLE');
    expect(useScheduledStore.getState().rows).toEqual([ROW]);
  });

  it('marks a row cancelled locally — the RPC answers null either way', async () => {
    mockDaemonCall.mockResolvedValueOnce(null);
    useScheduledStore.setState({ rows: [ROW] });
    await useScheduledStore.getState().cancel('r1');
    expect(mockDaemonCall).toHaveBeenCalledWith('scheduled.cancel', { id: 'r1' });
    expect(useScheduledStore.getState().rows[0].status).toBe('cancelled');
  });

  it('sendNow replaces the row with whatever the daemon answers', async () => {
    const sent = { ...ROW, status: 'sent' };
    mockDaemonCall.mockResolvedValueOnce(sent);
    useScheduledStore.setState({ rows: [ROW] });
    await useScheduledStore.getState().sendNow('r1');
    expect(mockDaemonCall).toHaveBeenCalledWith('scheduled.send_now', { id: 'r1' });
    expect(useScheduledStore.getState().rows).toEqual([sent]);
  });

  describe('recomputeFireAt', () => {
    it('pushes a corrected fireAt with the full {id, localTime, tz, fireAt} triple', async () => {
      const stale = { ...ROW, fireAt: ROW.fireAt - 3600_000 }; // wrong by an hour
      useScheduledStore.setState({ rows: [stale] });
      mockDaemonCall.mockResolvedValueOnce({ ...stale, fireAt: ROW.fireAt });

      await useScheduledStore.getState().recomputeFireAt();

      expect(mockDaemonCall).toHaveBeenCalledWith('scheduled.update', {
        id: 'r1', localTime: ROW.localTime, tz: ROW.tz, fireAt: ROW.fireAt,
      });
    });

    it('never wakes the daemon for a row whose fireAt is already correct', async () => {
      useScheduledStore.setState({ rows: [ROW] });
      await useScheduledStore.getState().recomputeFireAt();
      expect(mockDaemonCall).not.toHaveBeenCalled();
    });

    it('skips non-queued rows — a sent or cancelled row is never rescheduled', async () => {
      const sent = { ...ROW, status: 'sent', fireAt: ROW.fireAt - 3600_000 };
      useScheduledStore.setState({ rows: [sent] });
      await useScheduledStore.getState().recomputeFireAt();
      expect(mockDaemonCall).not.toHaveBeenCalled();
    });

    it('keeps the old fireAt (to retry next launch) when the push fails', async () => {
      const stale = { ...ROW, fireAt: ROW.fireAt - 3600_000 };
      useScheduledStore.setState({ rows: [stale] });
      mockDaemonCall.mockRejectedValueOnce(new Error('offline'));
      await expect(useScheduledStore.getState().recomputeFireAt()).resolves.toBeUndefined();
      expect(useScheduledStore.getState().rows).toEqual([stale]);
    });
  });

  describe('suggestTz', () => {
    it('asks the daemon about the address and resolves its facts to a zone', async () => {
      mockDaemonCall.mockResolvedValueOnce({ headerOffsetMinutes: null, headerDateMs: null, rememberedTz: 'Europe/Vilnius' });
      await expect(useScheduledStore.getState().suggestTz('bob@example.com'))
        .resolves.toEqual({ tz: 'Europe/Vilnius', source: 'history' });
      expect(mockDaemonCall).toHaveBeenCalledWith('scheduled.suggest_tz', { address: 'bob@example.com' });
    });

    it('is no suggestion, not an error, when the daemon fails or knows nothing', async () => {
      mockDaemonCall.mockRejectedValueOnce(new Error('offline'));
      await expect(useScheduledStore.getState().suggestTz('bob@example.com')).resolves.toBeNull();
      mockDaemonCall.mockResolvedValueOnce(null);
      await expect(useScheduledStore.getState().suggestTz('bob@example.com')).resolves.toBeNull();
    });
  });
});

// The Sidebar badge that leads to the Scheduled folder: every row still
// waiting on the user or the worker. An `uncertain` row (cut off mid-send, or
// left `sending` by a crash) waits on the user's Retry or Discard, so it counts.
describe('scheduledPendingCount', () => {
  it('counts queued, failed and uncertain rows, nothing else', () => {
    const rows = ['queued', 'failed', 'uncertain', 'sending', 'sent', 'cancelled'].map((status, i) => ({ ...ROW, id: `r${i}`, status }));
    expect(scheduledPendingCount(rows)).toBe(3);
    expect(scheduledPendingCount([{ ...ROW, status: 'uncertain' }])).toBe(1);
    expect(scheduledPendingCount([])).toBe(0);
  });
});

// A send in its undo window is the daemon's too, so a quit does not lose it.
describe('a held send', () => {
  const store = () => useScheduledStore.getState();
  const DRAFT = { _draftId: 'd1', _draftRevision: 3 };
  let kept;
  beforeEach(() => {
    kept = {};
    vi.stubGlobal('localStorage', { getItem: k => kept[k] ?? null, setItem: (k, v) => { kept[k] = v; } });
    cleanupDraftFor.mockReset().mockResolvedValue(undefined);
  });

  it('is due after the window has ended, and is not listed while this app holds it', async () => {
    mockDaemonCall.mockResolvedValueOnce({ ...ROW, id: 'h1' });
    expect(await store().hold({ accountId: 'a1' }, 300, DRAFT)).toBe('h1');
    const [method, params] = mockDaemonCall.mock.calls[0];
    expect(method).toBe('scheduled.create');
    expect(params.fireAt - Date.now()).toBeGreaterThan(350_000);
    expect(params.fireAt - Date.now()).toBeLessThan(425_000);
    expect(zonedTimeToEpoch(params.localTime, params.tz)).toBe(params.fireAt);
    mockDaemonCall.mockResolvedValueOnce([ROW, { ...ROW, id: 'h1' }]);
    expect((await store().loadRows()).map(r => r.id)).toEqual(['r1']);
  });

  it('comes back to the app, unless the daemon is already sending it', async () => {
    mockDaemonCall.mockResolvedValueOnce({ ...ROW, id: 'h2' }).mockResolvedValueOnce(null);
    await store().hold({}, 5, DRAFT);
    expect(await store().release('h2')).toBe(true);
    expect(JSON.parse(kept['mailvault-held-sends'])).toEqual({});
    mockDaemonCall.mockRejectedValueOnce(new Error('E_SCHEDULED_NOT_EDITABLE: already being sent')).mockResolvedValue([]);
    expect(await store().release('h2')).toBe(false);
    mockDaemonCall.mockRejectedValueOnce(new Error('daemon gone'));
    await expect(store().release('h2')).rejects.toThrow('daemon gone');
  });

  it('removes the draft once the daemon has sent it after a quit, and not before', async () => {
    kept['mailvault-held-sends'] = JSON.stringify({ q1: DRAFT });
    mockDaemonCall.mockResolvedValueOnce([{ ...ROW, id: 'q1' }]);
    await store().loadRows();
    expect(cleanupDraftFor).not.toHaveBeenCalled();
    store().applyEvent({ id: 'q1', status: 'sent' });
    await vi.waitFor(() => expect(JSON.parse(kept['mailvault-held-sends'])).toEqual({}));
    expect(cleanupDraftFor).toHaveBeenCalledExactlyOnceWith(DRAFT);
  });
});
