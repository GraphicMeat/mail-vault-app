// @vitest-environment jsdom
// The browser demo opens a sample conversation once its accounts are loaded. What the person opened
// first stays: a lesson, a preview of one or the quiz (they live in lifecycleStore, not in mailStore).
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../prototypes/desktop/Lab', () => ({ Lab: () => null }));
vi.mock('../../src/demo/runtime', () => ({ demoBackend: { invoke: async () => '{"mailboxes":[]}', on: () => {} } }));
vi.mock('../../src/utils/emailParser', async (original) => ({
  ...(await original()),
  buildThreads: () => new Map([['t', { emails: [{ threadId: 'launch', _mailbox: 'INBOX' }] }]]),
}));

import { openSample } from '../../prototypes/desktop/Desktop.jsx';
import { useMailStore } from '../../src/stores/mailStore';
import { useLifecycleStore } from '../../src/stores/lifecycleStore';

const selectThread = vi.fn();

beforeEach(() => {
  selectThread.mockClear();
  globalThis.innerWidth = 1440;
  useLifecycleStore.setState({ openId: null, peek: null, quizOpen: false });
  useMailStore.setState({
    unifiedInbox: true,
    activeAccountId: 'a',
    accounts: [{ id: 'a', demo: true, password: 'x' }],
    selectedThread: null,
    selectedEmailId: null,
    loadSentHeaders: async () => {},
    getChatEmails: () => [],
    selectThread,
  });
});

describe('the demo sample conversation', () => {
  it('opens when nothing is open', async () => {
    await openSample('a');
    expect(selectThread).toHaveBeenCalledTimes(1);
  });

  it.each([{ openId: 'tip:1' }, { peek: 1 }, { quizOpen: true }])('leaves %j open', async (open) => {
    const loading = openSample('a');
    useLifecycleStore.setState(open); // opened while the sample was still loading
    await loading;
    expect(selectThread).not.toHaveBeenCalled();
  });
});
