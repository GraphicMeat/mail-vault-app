// @vitest-environment jsdom

// A collapsed thread row has to answer "who was this sent to" without being
// opened: the recipient line is the second line of every thread message, and
// only `More` (date, message-id, source) waits behind the expand. The
// single-email header is the same: who sent it to whom is never folded away.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '../../services/workflows/bindStoreActions';

vi.mock('framer-motion', () => ({
  motion: { div: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })) },
  AnimatePresence: ({ children }) => children,
}));

const daemonCall = vi.hoisted(() => vi.fn());
vi.mock('../../services/daemonClient', () => ({ daemonCall: (...args) => daemonCall(...args) }));

const { EmailSenderInfo } = await import('../email/EmailSenderInfo');

const EMAIL = {
  uid: 1, subject: 'General', date: '2026-09-02T10:00:00Z',
  from: { name: 'prime', address: 'prime@mock.test' },
  to: [{ address: 'me@mock.test' }],
};

afterEach(cleanup);

describe('EmailSenderInfo thread variant', () => {
  it('names the recipient while collapsed, without the More control', () => {
    render(<EmailSenderInfo email={EMAIL} variant="thread" expanded={false} />);
    expect(screen.getByText(/^To: me@mock\.test/)).toBeTruthy();
    expect(screen.queryByText('More')).toBeNull();
  });

  it('adds the More control once expanded', () => {
    render(<EmailSenderInfo email={EMAIL} variant="thread" expanded />);
    expect(screen.getByText(/^To: me@mock\.test/)).toBeTruthy();
    expect(screen.getByText('More')).toBeTruthy();
  });
});

describe('EmailSenderInfo single variant', () => {
  it('names the recipients while collapsed, without the More control', () => {
    render(<EmailSenderInfo email={{ ...EMAIL, cc: [{ name: 'Copy', address: 'copy@mock.test' }] }} variant="single" expanded={false} />);
    expect(screen.getByText(/^To: me@mock\.test/)).toBeTruthy();
    expect(screen.getByText(/CC: Copy/)).toBeTruthy();
    expect(screen.queryByText('More')).toBeNull();
    expect(screen.queryByText(/^Message-ID:/)).toBeNull();
  });

  // The chevron beside the time IS the details toggle here: no second
  // More link under it doing the same thing one step later.
  it('the chevron opens the details directly, with no More link', () => {
    render(<EmailSenderInfo email={{ ...EMAIL, messageId: '<m1@mock.test>' }} variant="single" expanded />);
    expect(screen.queryByText('More')).toBeNull();
    expect(screen.queryByText('Less')).toBeNull();
    expect(screen.getByText(/<m1@mock\.test>/)).toBeTruthy();
    expect(screen.getByText('View Source')).toBeTruthy();
  });
});

describe('EmailSenderInfo click targets', () => {
  // A message is a line in a list of messages: clicking the line opens or
  // shuts it. Only the sender's ADDRESS writes back to him.
  it('a click on the row folds the message and composes nothing', () => {
    const onReply = vi.fn();
    const onToggle = vi.fn();
    render(<EmailSenderInfo email={EMAIL} variant="single" expanded={false} onReply={onReply} onToggle={onToggle} />);
    fireEvent.click(screen.getByTestId('sender-header'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onReply).not.toHaveBeenCalled();
  });

  it('a click on the address composes and leaves the message as it was', () => {
    const onReply = vi.fn();
    const onToggle = vi.fn();
    render(<EmailSenderInfo email={EMAIL} variant="thread" expanded={false} onReply={onReply} onToggle={onToggle} />);
    fireEvent.click(screen.getByTestId('sender-address'));
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('the address is the address, not the display name', () => {
    render(<EmailSenderInfo email={EMAIL} variant="thread" expanded={false} onReply={vi.fn()} />);
    expect(screen.getByTestId('sender-address').textContent).toContain('prime@mock.test');
  });

  it('the sender name opens the details, it does not compose', () => {
    const onReply = vi.fn();
    render(<EmailSenderInfo email={EMAIL} variant="thread" expanded={false} onReply={onReply} onToggle={vi.fn()} />);
    fireEvent.click(screen.getByText('prime'));
    expect(onReply).not.toHaveBeenCalled();
    expect(screen.getByText('Sender Details')).toBeTruthy();
  });

  it('a sender with no display name shows one line, and it is the address', () => {
    // Nothing else on the header carries his address, so that line IS the
    // compose target — otherwise this sender has none.
    const onReply = vi.fn();
    const bare = { ...EMAIL, from: { address: 'bare@mock.test' } };
    render(<EmailSenderInfo email={bare} variant="thread" expanded={false} onReply={onReply} onToggle={vi.fn()} />);
    fireEvent.click(screen.getByTestId('sender-address'));
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  it('the details popover composes from the address it prints', () => {
    const onReply = vi.fn();
    render(<EmailSenderInfo email={EMAIL} variant="thread" expanded={false} onReply={onReply} onToggle={vi.fn()} />);
    fireEvent.click(screen.getByText('prime'));
    fireEvent.click(screen.getByTestId('popover-address'));
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  it('the arrow folds the details and composes nothing', () => {
    const onReply = vi.fn();
    const onToggle = vi.fn();
    render(<EmailSenderInfo email={EMAIL} variant="single" expanded={false} onReply={onReply} onToggle={onToggle} />);
    fireEvent.click(screen.getByTestId('header-toggle'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onReply).not.toHaveBeenCalled();
  });

  it('the arrow names the direction it folds', () => {
    const { rerender } = render(<EmailSenderInfo email={EMAIL} variant="single" expanded={false} onToggle={vi.fn()} />);
    const arrow = screen.getByTestId('header-toggle');
    expect(arrow.getAttribute('aria-expanded')).toBe('false');
    expect(arrow.getAttribute('aria-label')).toBe('Show details');
    rerender(<EmailSenderInfo email={EMAIL} variant="single" expanded onToggle={vi.fn()} />);
    expect(screen.getByTestId('header-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('header-toggle').getAttribute('aria-label')).toBe('Hide details');
  });

  it('neither the arrow nor the row reaches a thread wrapper twice', () => {
    // ThreadView's wrapper answers a click on the snippet line by folding the
    // message; the header handles its own clicks and must not bubble one up,
    // or a single click would fold and unfold in the same frame.
    const wrapper = vi.fn();
    render(
      <div onClick={wrapper}>
        <EmailSenderInfo email={EMAIL} variant="thread" expanded={false} onToggle={vi.fn()} onReply={vi.fn()} />
      </div>,
    );
    fireEvent.click(screen.getByTestId('header-toggle'));
    fireEvent.click(screen.getByTestId('sender-header'));
    fireEvent.click(screen.getByTestId('sender-address'));
    expect(wrapper).not.toHaveBeenCalled();
  });

  it('a click that ends a text selection copies, it neither folds nor composes', () => {
    const onReply = vi.fn();
    const onToggle = vi.fn();
    const spy = vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false });
    render(<EmailSenderInfo email={EMAIL} variant="thread" expanded={false} onReply={onReply} onToggle={onToggle} />);
    fireEvent.click(screen.getByTestId('sender-header'));
    fireEvent.click(screen.getByTestId('sender-address'));
    expect(onReply).not.toHaveBeenCalled();
    expect(onToggle).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

// The popover's custody glyph reads a message by the reader buttons' rule:
// its own flag, or the keyed archived set at its own account and folder.
describe('EmailSenderInfo details popover custody', () => {
  const openPopover = (email) => {
    render(<EmailSenderInfo email={email} archivedEmailIds={new Set(['acc1:INBOX:1'])} variant="thread" expanded={false} onReply={vi.fn()} onToggle={vi.fn()} />);
    fireEvent.click(screen.getByText('prime'));
    return screen.getByTestId('msg-state-icon').getAttribute('data-state');
  };
  const setView = async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ activeAccountId: 'acc1', activeMailbox: 'INBOX', mailboxScope: null, unifiedInbox: false });
  };

  it('shows an open-folder message its folder holds archived as in the vault', async () => {
    await setView();
    expect(openPopover({ ...EMAIL, _accountId: 'acc1', _mailbox: 'INBOX' })).toMatch(/^archived/);
  });

  it('never reads another folder\'s uid against the open folder\'s archived uids', async () => {
    await setView();
    expect(openPopover({ ...EMAIL, _accountId: 'acc1', _mailbox: 'Sent' })).toMatch(/^server-only/);
  });
});

describe('EmailSenderInfo unsubscribe link', () => {
  it('shows only for a message with List-Unsubscribe and opens the confirm flow without folding the row', async () => {
    const { useUnsubscribeStore } = await import('../../stores/unsubscribeStore');
    useUnsubscribeStore.setState({ pending: null });
    const onToggle = vi.fn();
    render(<EmailSenderInfo email={EMAIL} variant="single" onToggle={onToggle} />);
    expect(screen.queryByTestId('sender-unsubscribe')).toBeNull();
    cleanup();

    const list = { ...EMAIL, _accountId: 'acc-1', listUnsubscribe: '<mailto:leave@mock.test>' };
    render(<EmailSenderInfo email={list} variant="single" onToggle={onToggle} />);
    fireEvent.click(screen.getByTestId('sender-unsubscribe'));
    expect(onToggle).not.toHaveBeenCalled();
    expect(useUnsubscribeStore.getState().pending).toMatchObject({
      accountId: 'acc-1', sender: 'prime@mock.test', listUnsubscribe: '<mailto:leave@mock.test>',
    });
  });
});

describe('EmailSenderInfo BIMI logo', () => {
  const brand = auth => ({ ...EMAIL, uid: 7, from: { name: 'Brand', address: 'news@brand.test' }, authenticationResults: auth });
  const ALIGNED = 'mx.test; dkim=pass; dmarc=pass header.from=brand.test';
  const MISALIGNED = 'mx.test; dmarc=pass header.from=evil.test';

  it('asks the daemon per message, so a cached logo never reaches a message that did not pass for the domain', async () => {
    daemonCall.mockImplementation(async (method, { authenticationResults }) =>
      ({ logo: authenticationResults.includes('header.from=brand.test') ? 'data:image/svg+xml;base64,PHN2Zy8+' : null }));
    render(<EmailSenderInfo email={brand(ALIGNED)} variant="single" />);
    expect((await screen.findByTestId('bimi-logo')).getAttribute('src')).toBe('data:image/svg+xml;base64,PHN2Zy8+');
    cleanup();

    render(<EmailSenderInfo email={brand(MISALIGNED)} variant="single" />);
    await vi.waitFor(() => expect(daemonCall).toHaveBeenCalledWith('bimi_logo', { domain: 'brand.test', authenticationResults: MISALIGNED }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.queryByTestId('bimi-logo')).toBeNull();
  });

  // The daemon decides: without a DMARC pass it answers no logo and looks nothing up.
  it('draws nothing without a DMARC pass, as the daemon answers', async () => {
    daemonCall.mockReset();
    daemonCall.mockResolvedValue({ logo: null });
    const failed = 'mx.test; dkim=pass; dmarc=fail header.from=brand.test';
    render(<EmailSenderInfo email={brand(failed)} variant="single" />);
    await vi.waitFor(() => expect(daemonCall).toHaveBeenCalledWith('bimi_logo', { domain: 'brand.test', authenticationResults: failed }));
    expect(screen.queryByTestId('bimi-logo')).toBeNull();
  });
});

// A message sent to sixty people must not push its body off the screen: the
// To/CC lines fold to one line with an ellipsis, and a toggle opens them.
// jsdom has no layout, so the overflow is stubbed on the element widths.
describe('EmailSenderInfo recipient fold', () => {
  const MANY = { ...EMAIL, to: Array.from({ length: 60 }, (_, i) => ({ address: `r${i}@mock.test` })) };
  let restore = [];
  const stubWidths = (scroll, client) => {
    for (const [prop, value] of [['scrollWidth', scroll], ['clientWidth', client]]) {
      const before = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
      Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => value });
      restore.push(() => (before
        ? Object.defineProperty(HTMLElement.prototype, prop, before)
        : delete HTMLElement.prototype[prop]));
    }
  };
  afterEach(() => { restore.forEach(fn => fn()); restore = []; });

  it('folds a list wider than one line and offers to show it all', () => {
    stubWidths(4000, 400);
    render(<EmailSenderInfo email={MANY} variant="single" expanded={false} onToggle={vi.fn()} />);
    const line = screen.getByTestId('recipient-lines');
    expect(line.className).toContain('truncate');
    const toggle = screen.getByTestId('recipients-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('Show all');
  });

  it('unfolds on the toggle without folding the message, and folds back', () => {
    stubWidths(4000, 400);
    const onToggle = vi.fn();
    render(<EmailSenderInfo email={MANY} variant="thread" expanded onToggle={onToggle} />);
    fireEvent.click(screen.getByTestId('recipients-toggle'));
    expect(onToggle).not.toHaveBeenCalled();
    expect(screen.getByTestId('recipient-lines').className).not.toContain('truncate');
    expect(screen.getByTestId('recipients-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('recipients-toggle').textContent).toBe('Show less');
    fireEvent.click(screen.getByTestId('recipients-toggle'));
    expect(screen.getByTestId('recipient-lines').className).toContain('truncate');
  });

  it('shows no toggle when the recipients fit on one line', () => {
    stubWidths(200, 400);
    render(<EmailSenderInfo email={EMAIL} variant="single" expanded={false} onToggle={vi.fn()} />);
    expect(screen.queryByTestId('recipients-toggle')).toBeNull();
  });

  it('folds again when the next message opens', () => {
    stubWidths(4000, 400);
    const { rerender } = render(<EmailSenderInfo email={MANY} variant="single" expanded={false} onToggle={vi.fn()} />);
    fireEvent.click(screen.getByTestId('recipients-toggle'));
    expect(screen.getByTestId('recipient-lines').className).not.toContain('truncate');
    rerender(<EmailSenderInfo email={{ ...MANY, uid: 2 }} variant="single" expanded={false} onToggle={vi.fn()} />);
    expect(screen.getByTestId('recipient-lines').className).toContain('truncate');
  });
});

// A phone shows who sent it by name, as Apple Mail does; the address waits behind a tap on the name.
describe('EmailSenderInfo on a narrow screen', () => {
  const NAMED = { ...EMAIL, from: { name: '„Swedbank“ Auksinė paslauga', address: 'auksinepaslauga@swedbank.lt' } };
  const narrow = matches => vi.stubGlobal('matchMedia', query => ({
    matches: matches && query.includes('max-width'), media: query,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  afterEach(() => vi.unstubAllGlobals());

  it('shows the name only until the name is tapped', () => {
    narrow(true);
    render(<EmailSenderInfo email={NAMED} variant="single" expanded={false} />);
    expect(screen.getByText('„Swedbank“ Auksinė paslauga')).toBeTruthy();
    expect(screen.queryByTestId('sender-address')).toBeNull();
    fireEvent.click(screen.getByText('„Swedbank“ Auksinė paslauga'));
    expect(screen.getByTestId('sender-address').textContent).toContain('auksinepaslauga@swedbank.lt');
  });

  it('keeps the address beside the name on a wide screen', () => {
    narrow(false);
    render(<EmailSenderInfo email={NAMED} variant="single" expanded={false} />);
    expect(screen.getByTestId('sender-address').textContent).toContain('auksinepaslauga@swedbank.lt');
  });
});

// The parsers fill a missing From: with a stand-in address on somebody's domain.
it('shows a mail without a From line as Unknown, with no address', () => {
  render(<EmailSenderInfo email={{ ...EMAIL, from: { name: 'Unknown', address: 'unknown@unknown.com' } }} variant="single" />);
  expect(screen.getByText('Unknown')).toBeTruthy();
  expect(document.body.textContent).not.toContain('unknown@unknown.com');
});

// Anybody can write the stand-in's address: only the whole stand-in hides it.
it('shows the address of a sender who wrote the stand-in address under a name', () => {
  render(<EmailSenderInfo email={{ ...EMAIL, from: { name: 'Swedbank', address: 'unknown@unknown.com' } }} variant="single" />);
  expect(document.body.textContent).toContain('unknown@unknown.com');
});

it('dates a mail without a Date line by when it arrived', () => {
  render(<EmailSenderInfo email={{ ...EMAIL, date: null, internalDate: EMAIL.date }} variant="single" />);
  expect(document.body.textContent).toContain('Sep 2, 2026');
});
