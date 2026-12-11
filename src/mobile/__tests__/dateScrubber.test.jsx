// @vitest-environment jsdom
// Desktop's date scrubber on the phone (DateScrubber.jsx): a rail on the list's trailing edge,
// dragged or stepped by month, from the engine's month counts (`mobile.messages.months`).
import { describe, it, expect, vi, afterEach } from 'vitest';
import React, { createRef } from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

const transport = vi.hoisted(() => ({ daemonCall: vi.fn() }));
vi.mock('../transport.js', () => transport);

const { default: DateScrubber, monthStarts, monthAt } = await import('../DateScrubber.jsx');
const { t } = await import('../i18n.js');

afterEach(() => { cleanup(); transport.daemonCall.mockReset(); });

const months = [{ year: 2026, month: 12, count: 30 }, { year: 2026, month: 10, count: 10 }, { year: 2025, month: 1, count: 60 }];

describe('month maths', () => {
  it('each month starts after the rows of the months above it', () => {
    expect(monthStarts(months).map((m) => m.index)).toEqual([0, 30, 40]);
    expect(monthAt(months, 0)).toMatchObject({ year: 2026, month: 12 });
    expect(monthAt(months, 35)).toMatchObject({ year: 2026, month: 10 });
    expect(monthAt(months, 99)).toMatchObject({ year: 2025, month: 1 });
    expect(monthAt([], 3)).toBe(null);
  });
});

describe('DateScrubber', () => {
  it('a slider named Timeline that steps by month and scrolls the list there', async () => {
    transport.daemonCall.mockResolvedValue({ months });
    const scrollRef = createRef();
    const el = document.createElement('div');
    scrollRef.current = el;
    await act(async () => {
      render(<DateScrubber accountId="a" folder="INBOX" threads={false} total={100} rowHeight={10} scrollRef={scrollRef} version={1} />);
    });
    expect(transport.daemonCall).toHaveBeenCalledWith('mobile.messages.months', expect.objectContaining({ accountId: 'a', folder: 'INBOX', threads: false }));
    const rail = screen.getByRole('slider', { name: t('list.timeline') });
    fireEvent.keyDown(rail, { key: 'ArrowDown' });
    expect(el.scrollTop).toBe(300);
    fireEvent.keyDown(rail, { key: 'ArrowDown' });
    expect(el.scrollTop).toBe(400);
    fireEvent.keyDown(rail, { key: 'ArrowUp' });
    expect(el.scrollTop).toBe(300);
    expect(rail.getAttribute('aria-valuetext')).toMatch(/2026/);
  });

  it('shows nothing for a list of one month', async () => {
    transport.daemonCall.mockResolvedValue({ months: [{ year: 2026, month: 12, count: 4 }] });
    const scrollRef = createRef();
    await act(async () => {
      render(<DateScrubber accountId="a" folder="INBOX" total={4} rowHeight={10} scrollRef={scrollRef} version={1} />);
    });
    expect(screen.queryByRole('slider')).toBeNull();
  });
});
