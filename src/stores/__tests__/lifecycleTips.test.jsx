// @vitest-environment jsdom
//
// Daily tips ride the lifecycle-note channel: the app hands the daemon the tip
// facts beside the billing ones, and the daemon decides. Tips and billing notes
// are two switches: the App Store build has no billing notes but does get tips.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

const flags = vi.hoisted(() => ({ appStore: false }));
vi.mock('../../utils/buildFlags', async (importOriginal) => ({
  ...(await importOriginal()),
  get IS_APPSTORE_BUILD() { return flags.appStore; },
}));
vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn(),
  lifecycleMarkSeen: vi.fn(),
  lifecycleDismiss: vi.fn(),
}));

const api = await import('../../services/api');
const { useSettingsStore } = await import('../settingsStore');
const { useLifecycleStore, lifecycleState } = await import('../lifecycleStore');
const { useLifecycleMail } = await import('../../hooks/useLifecycleMail');
const { TIPS } = await import('../../data/tips.js');

const TIP = { id: 'tip:1', kind: 'tip', atMs: 2000, seen: false, dismissed: false };
const NOTE = { id: 'free-nudge', kind: 'free-nudge', atMs: 1000, seen: false, dismissed: false };
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(async () => {
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, lastSyncAt: 0 });
  flags.appStore = false;
  api.lifecycleSync.mockReset();
  api.lifecycleSync.mockResolvedValue({ rows: [TIP] });
});
afterEach(() => cleanup());

describe('the facts the daemon gets', () => {
  it('include whether tips are on, when they started and how many are ready', () => {
    const state = lifecycleState({ lifecycleMessages: true, tipMessages: true, tipsDone: false, tipsStartedAt: 7 });
    expect(state).toMatchObject({ billingNotes: true, tips: true, tipsStartedAt: 7, tipsReady: 25 });
    expect(TIPS.filter(t => t.ready).map(t => t.n)).toEqual(TIPS.map(t => t.n));
  });

  it('turn tips off when they are stopped or the quiz is done', () => {
    expect(lifecycleState({ tipMessages: false }).tips).toBe(false);
    expect(lifecycleState({ tipMessages: true, tipsDone: true }).tips).toBe(false);
    expect(lifecycleState({}).tipsStartedAt).toBeNull();
  });

  it('turn billing notes off with their own switch', () => {
    expect(lifecycleState({ lifecycleMessages: false, tipMessages: true })).toMatchObject({ billingNotes: false, tips: true });
  });
});

describe('sync', () => {
  it('the App Store build asks for tips and never for billing notes', async () => {
    flags.appStore = true;
    useSettingsStore.setState({ tipsStartedAt: 5 });
    await useLifecycleStore.getState().sync();
    expect(api.lifecycleSync).toHaveBeenCalledTimes(1);
    expect(api.lifecycleSync.mock.calls[0][0]).toMatchObject({ billingNotes: false, tips: true, tipsStartedAt: 5 });
    expect(useLifecycleStore.getState().rows).toEqual([TIP]);
  });

  it('billing notes off alone still asks, for the tips', async () => {
    useSettingsStore.setState({ lifecycleMessages: false });
    await useLifecycleStore.getState().sync();
    expect(api.lifecycleSync.mock.calls[0][0]).toMatchObject({ billingNotes: false, tips: true });
  });

  it('with both off, the rows go at once and only a lesson picked in Settings comes back', async () => {
    useLifecycleStore.setState({ rows: [TIP, NOTE], openId: TIP.id });
    useSettingsStore.setState({ lifecycleMessages: false, tipMessages: false });
    const picked = { ...TIP, id: 'tip:2', picked: true };
    api.lifecycleSync.mockResolvedValueOnce({ rows: [picked, TIP, NOTE] });
    await useLifecycleStore.getState().sync();
    expect(api.lifecycleSync).toHaveBeenCalledTimes(1);
    expect(useLifecycleStore.getState()).toMatchObject({ rows: [picked], openId: null });
  });

  // The daemon's answer is held back until the rows were checked.
  const heldAnswer = () => {
    let answer;
    api.lifecycleSync.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    return () => answer({ rows: [NOTE] });
  };

  it('stopping the tips takes the tip rows away at once, before the daemon answers', async () => {
    useLifecycleStore.setState({ rows: [TIP, NOTE], openId: TIP.id });
    const answer = heldAnswer();
    useSettingsStore.getState().setTipMessages(false);
    const done = useLifecycleStore.getState().sync();
    expect(useLifecycleStore.getState()).toMatchObject({ rows: [NOTE], openId: null });
    answer();
    await done;
  });

  it('a stop from the store removes the rows and records the switch', async () => {
    useLifecycleStore.setState({ rows: [TIP, NOTE], openId: TIP.id });
    const answer = heldAnswer();
    const done = useLifecycleStore.getState().stopTips();
    expect(useSettingsStore.getState().tipMessages).toBe(false);
    expect(useLifecycleStore.getState()).toMatchObject({ rows: [NOTE], openId: null });
    answer();
    await done;
  });
});

describe('an answer that arrives after the tips went off', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const held = () => {
    const out = {};
    out.promise = new Promise((resolve, reject) => { out.resolve = resolve; out.reject = reject; });
    return out;
  };

  it('brings no tip row back when the request was sent with tips on', async () => {
    const first = held();
    const second = held();
    api.lifecycleSync.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const done = useLifecycleStore.getState().sync();
    useLifecycleStore.getState().stopTips();
    try {
      first.resolve({ rows: [TIP, NOTE] });
      await settle();
      expect(useLifecycleStore.getState().rows).toEqual([NOTE]);
    } finally {
      // The store asks one at a time: a request left hanging would hold every later test.
      second.resolve({ rows: [NOTE] });
      await done;
    }
  });

  it('keeps no tip row when the daemon fails after the quiz ended them', async () => {
    useLifecycleStore.setState({ rows: [TIP, NOTE], openId: TIP.id });
    const answer = held();
    api.lifecycleSync.mockReturnValueOnce(answer.promise);
    const done = useLifecycleStore.getState().sync();
    useSettingsStore.setState({ tipsDone: true });
    answer.reject(new Error('no daemon'));
    await done;
    expect(useLifecycleStore.getState()).toMatchObject({ rows: [NOTE], openId: null });
  });
});

describe('useLifecycleMail', () => {
  function Probe() { useLifecycleMail(); return null; }

  it('asks again when the tips start, stop or finish', async () => {
    render(<Probe />);
    await flush();
    const asked = () => api.lifecycleSync.mock.calls.length;
    const before = asked();
    act(() => { useSettingsStore.setState({ tipsStartedAt: 99 }); });
    await flush();
    expect(asked()).toBe(before + 1);
    act(() => { useSettingsStore.setState({ tipsDone: true }); });
    await flush();
    expect(asked()).toBe(before + 2);
    expect(api.lifecycleSync.mock.calls.at(-1)[0].tips).toBe(false);
  });
});
