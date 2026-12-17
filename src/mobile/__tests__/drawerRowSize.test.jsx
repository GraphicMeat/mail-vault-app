// @vitest-environment jsdom
// The drawer's rows are as easy to hit as the account switcher's: taller rows, larger glyphs and
// account avatars, the same text size. The switcher has no "Accounts" heading over its list (the
// sheet keeps the name for assistive tech). The app icon counts unread mail by default, as
// desktop's dock badge does.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, cleanup } from '@testing-library/react';
import { t } from '../i18n.js';

vi.mock('../transport.js', () => ({ daemonCall: vi.fn(async () => ({})), listen: vi.fn(() => () => {}) }));

const { default: AccountSwitcher } = await import('../AccountSwitcher.jsx');
const { PREF_DEFAULTS } = await import('../prefs.js');

afterEach(cleanup);

const css = readFileSync(resolve(__dirname, '../mobile.css'), 'utf8');
/** The declarations of the first rule whose selector list is exactly `selector`. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : '';
}
const px = (decls, prop) => {
  const m = decls.match(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([\\d.]+)px`));
  return m ? Number(m[1]) : null;
};

describe('drawer rows', () => {
  it('a drawer row is at least 52px tall (the switcher rows are 56px)', () => {
    expect(px(rule('.mv-folder'), 'min-height')).toBeGreaterThanOrEqual(52);
  });

  it('a group row in the drawer is as tall as a folder row', () => {
    expect(px(rule('.mv-group-item--split .mv-group'), 'min-height')).toBeGreaterThanOrEqual(52);
  });

  it("an account row's avatar is the switcher's, larger than the 20px small one", () => {
    // The drawer draws the switcher's row (AccountSwitcher.jsx AccountRow): the full avatar, no small one.
    const sizes = [...css.matchAll(/(?:^|\n)\.mv-avatar \{([^}]*)\}/g)].map((m) => px(m[1], 'width')).filter(Boolean);
    expect(Math.max(...sizes)).toBeGreaterThanOrEqual(28);
    expect(css).not.toMatch(/\.mv-acct[^{]*\.mv-avatar--small/);
  });

  it("a row's glyph grows with the text (em), past the 16px it was drawn at", () => {
    expect(rule('.mv-folder__icon svg')).toMatch(/width:\s*1\.\d+em/);
  });

  it("the drawer's text is the switcher's: neither row sets its own size", () => {
    expect(rule('.mv-folder')).not.toMatch(/font-size/);
    expect(rule('.mv-acct__main')).not.toMatch(/font-size/);
  });
});

describe('account switcher', () => {
  it('draws no "Accounts" heading, and the sheet keeps its name', () => {
    const a = { id: 'a1', email: 'ada@example.test', displayName: 'Ada' };
    render(<AccountSwitcher accounts={[a]} activeAccountId="a1" unread={{}} onSelect={() => {}} onAdd={() => {}} onClose={() => {}} />);
    expect(screen.queryByRole('heading', { name: t('mobile.switcher.title') })).toBe(null);
    expect(screen.getByRole('dialog', { name: t('mobile.switcher.title') })).toBeTruthy();
  });
});

describe('app icon badge', () => {
  it('is on by default, counting unread, as desktop', () => {
    expect(PREF_DEFAULTS.badgeEnabled).toBe(true);
    expect(PREF_DEFAULTS.badgeMode).toBe('unread');
  });
});
