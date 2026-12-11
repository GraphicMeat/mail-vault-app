// @vitest-environment jsdom
// Desktop's Insights on the phone (featureParity `insights`): core's model answered by the engine
// (`mobile.insights.query` / `.messages`); totals, activity bars, senders; a sender's messages open.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [] }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.insights.query') {
      return { totals: { received: 3, sent: 1, both: 4 }, days: [{ date: '2026-03-09', value: 1 }, { date: '2026-03-10', value: 2 }],
        senders: [{ address: 'ana@example.test', name: 'Ana', count: 3, automationEvidence: [] }] };
    }
    if (method === 'mobile.insights.messages') return [{ key: 'k1', subject: 'Lunch', eventAt: '2026-03-10T12:00:00.000Z', copies: [{ accountId: 'a1', mailbox: 'INBOX', uid: 4 }] }];
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: Insights, insightsQuery } = await import('../Insights.jsx');

beforeEach(() => { engine.calls = []; });
afterEach(cleanup);

describe('insights', () => {
  it("desktop's query for a preset range ending today", () => {
    const q = insightsQuery({ range: '30d', now: new Date(2026, 2, 10, 12) });
    expect(q).toMatchObject({ startDate: '2026-02-09', endDate: '2026-03-10', direction: 'received', timelineBucket: 'day', accountIds: [] });
    expect(typeof q.timeZone).toBe('string');
  });

  it('totals and senders; a sender opens its messages; a message opens', async () => {
    const onOpen = vi.fn();
    render(<Insights onOpen={onOpen} onClose={() => {}} />);
    expect(await screen.findByText(t('insights.total', { count: 3 }))).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: t('insights.direction') }), { target: { value: 'both' } });
    expect(await screen.findByText(t('insights.total', { count: 4 }))).toBeTruthy();
    expect(engine.calls.at(-1)[1].query.direction).toBe('both');
    fireEvent.click(screen.getByText('Ana'));
    fireEvent.click(await screen.findByText('Lunch'));
    expect(onOpen).toHaveBeenCalledWith({ accountId: 'a1', folder: 'INBOX', uid: 4 });
    expect(engine.calls.find(([m]) => m === 'mobile.insights.messages')[1].selection).toEqual({ senderAddress: 'ana@example.test' });
  });
});
