// @vitest-environment jsdom
//
// The phone reads the desktop's own lessons (data/tips.js), less the ones about what only a
// computer has, in its own words (`mobile.tips.*` over `tips.*`).
import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('../../../services/api', async (orig) => ({
  ...(await orig()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
}));
vi.mock('../../../services/billingApi', async (orig) => ({
  ...(await orig()),
  fetchPricing: vi.fn().mockRejectedValue(new Error('offline')),
}));
vi.mock('../../RowQuickActions', () => ({ RowQuickActions: () => null }));

const LOCALES = import.meta.glob('../../../i18n/locales/*.json', { eager: true, import: 'default' });
const en = LOCALES['../../../i18n/locales/en.json'];
const POINTER = /\b(double-)?click(s|ed|ing)?\b|\bhover\b|\bmouse\b|\btrackpad\b|\bcomputers?\b|\bpress (\/|\?|⌘)|⌘|Alt\+/i;

let tips;
let TipBody;
let TipsQuiz;
let desktopTips;
beforeAll(async () => {
  desktopTips = (await import('../../../data/tips.js')).TIPS;
  vi.resetModules();
  vi.stubEnv('ARIA_PHONE', 'true');
  await import('../../../services/workflows/bindStoreActions');
  tips = await import('../../../data/tips.js');
  ({ TipBody } = await import('../TipMessageView'));
  ({ TipsQuiz } = await import('../TipsQuiz'));
});
afterAll(() => vi.unstubAllEnvs());
afterEach(cleanup);

describe('the lessons on the phone', () => {
  it('are the desktop lessons, in order, less the four about a computer, numbered from 1', () => {
    const skipped = ['reading-pane', 'backups', 'keyboard-shortcuts', 'attachment-search'];
    expect(tips.TIPS.map((tip) => tip.id)).toEqual(desktopTips.map((tip) => tip.id).filter((id) => !skipped.includes(id)));
    expect(tips.TIPS.map((tip) => tip.n)).toEqual(tips.TIPS.map((_, i) => i + 1));
    expect(tips.TIPS_READY).toBe(21);
    expect(tips.tipForRow({ kind: 'tip', id: 'tip:1' }).id).toBe('archive-vault');
  });

  it('link back to the right lesson, whatever its number', () => {
    for (const { remind } of tips.TIPS) if (remind) expect(tips.TIPS[remind.n - 1].id).toBe('archive-vault');
  });

  it('say tap, not click, and name no computer or key', () => {
    const wrong = [];
    for (const tip of tips.TIPS) {
      const { container, unmount } = render(<TipBody tip={tip} onOpenSettings={() => {}} />);
      const told = container.textContent;
      if (POINTER.test(told)) wrong.push(`${tip.id}: ${told.match(new RegExp(`.{0,60}(${POINTER.source}).{0,40}`, 'i'))[0]}`);
      unmount();
    }
    expect(wrong).toEqual([]);
  });

  it('offer the new-mail sound, which the phone plays too', () => {
    render(<TipBody tip={tips.TIPS.find((tip) => tip.id === 'notifications')} onOpenSettings={() => {}} />);
    expect(screen.getAllByTestId('tip-group').map((el) => el.dataset.setting)).toContain('notificationSound');
  });

  it('sell no web plan: Premium opens Billing, as in the App Store build', () => {
    render(<TipBody tip={tips.TIPS.find((tip) => tip.id === 'safety-signs')} onOpenSettings={() => {}} />);
    expect(screen.queryByTestId('tip-premium-plans')).toBeNull();
    expect(screen.getByTestId('tip-see-premium')).toBeTruthy();
  });

  it('the quiz asks nothing about a reading pane', () => {
    render(<TipsQuiz />);
    expect(screen.getByTestId('quiz-step').textContent).toMatch(/5/);
  });
});

describe('the phone words', () => {
  it('each replace a string of a lesson or a note that is there, with the same variables', () => {
    const vars = (s) => (s.match(/\{\{\w+\}\}|<\d>/g) || []).sort();
    for (const [file, catalog] of Object.entries(LOCALES)) {
      for (const key of Object.keys(catalog).filter((k) => /^mobile\.(tips|lifecycle)\./.test(k))) {
        const own = key.slice('mobile.'.length);
        expect(en[own], `${file} ${key}`).toBeTruthy();
        expect(vars(catalog[key]), `${file} ${key}`).toEqual(vars(catalog[own]));
      }
    }
  });
});
