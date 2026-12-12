// @vitest-environment jsdom
//
// Lessons 13-25. Seven of them change settings with options (13 after a delete, 14 shortcuts,
// 17 attachment search, 18 the explorer, 19 views, 22 account groups, 24 the warning signs), the
// other six explain with points, operator chips, keys and action buttons (one generic explainer
// body: 15 search, 16 filters, 20 keep in bubble, 21 templates, 23 unsubscribe, 25 network
// activity); the option lessons carry the same explainer parts above their options. None is
// delivered yet: each renders from the registry directly. Every Settings link a lesson has goes
// through lessonSettingsRequest, so an Advanced-only page opens in Advanced for that visit.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { setLocale, t } from '../../../i18n/index.js';
import en from '../../../i18n/locales/en.json';
import de from '../../../i18n/locales/de.json';
import es from '../../../i18n/locales/es.json';
import fr from '../../../i18n/locales/fr.json';
import it_ from '../../../i18n/locales/it.json';
import ja from '../../../i18n/locales/ja.json';
import ko from '../../../i18n/locales/ko.json';
import ptBR from '../../../i18n/locales/pt-BR.json';
import zhHans from '../../../i18n/locales/zh-Hans.json';

vi.mock('../../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
}));
vi.mock('../../../services/billingApi', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchPricing: vi.fn().mockRejectedValue(new Error('offline')),
}));
vi.mock('../../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../../TagChips', () => ({ TagChips: () => null }));
vi.mock('../../email/BimiLogo', () => ({ BimiLogo: () => null }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useLifecycleStore } = await import('../../../stores/lifecycleStore');
const { TIP_SETTINGS } = await import('../tipSettings');
const { TIPS, TIPS_READY, tipForRow } = await import('../../../data/tips.js');
const { lessonSettingsRequest, needsAdvanced } = await import('../../settings/settingsManifest');
const { TipMessageView, TipBody } = await import('../TipMessageView');

const S = () => useSettingsStore.getState();
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const LOCALES = { en, de, es, fr, it: it_, ja, ko, 'pt-BR': ptBR, 'zh-Hans': zhHans };

const IDS = ['after-delete', 'keyboard-shortcuts', 'search', 'filters', 'attachment-search', 'explorer-years', 'views',
  'keep-in-bubble', 'templates', 'account-groups', 'unsubscribe', 'safety-signs', 'network-activity'];
// The option lessons: each group's setting and its options' values, in order.
const OPTIONS = {
  13: { deletedRetentionDays: ['1', '3', '7', '14', '30'], afterDeleteSelect: ['none', 'next', 'previous'] },
  14: { keyboardShortcutsEnabled: ['true', 'false'] },
  17: { searchIndexAttachments: ['true', 'false'], searchIndexImageText: ['true', 'false'] },
  18: { emailListView: ['list', 'explorer'], explorerDateDepth: ['month', 'day'] },
  19: { sidebarViews: ['show', 'hide'] },
  22: { sidebarGroupStyle: ['tinted', 'bubble', 'trailing'] },
  24: { linkSafetyClickConfirm: ['true', 'false'], trackerBlockingEnabled: ['true', 'false'], holdExternalContent: ['false', 'true'] },
};
const EXPLAINERS = [15, 16, 20, 21, 23, 25];
// The setting as the stores hold it, in the options' terms.
const READ = {
  deletedRetentionDays: () => String(S().deletedRetentionDays),
  afterDeleteSelect: () => S().afterDeleteSelect,
  keyboardShortcutsEnabled: () => String(S().keyboardShortcutsEnabled),
  searchIndexAttachments: () => String(S().searchIndexAttachments),
  searchIndexImageText: () => String(S().searchIndexImageText),
  emailListView: () => S().emailListView,
  explorerDateDepth: () => S().explorerDateDepth,
  sidebarViews: () => (S().sidebarHidden.views ? 'hide' : 'show'),
  sidebarGroupStyle: () => S().sidebarGroupStyle,
  linkSafetyClickConfirm: () => String(S().linkSafetyClickConfirm),
  trackerBlockingEnabled: () => String(S().trackerBlockingEnabled),
  holdExternalContent: () => String(S().holdExternalContent),
};
// The stored field each setting is, for Reset.
const FIELD = {
  deletedRetentionDays: 'deletedRetentionDays', afterDeleteSelect: 'afterDeleteSelect', keyboardShortcutsEnabled: 'keyboardShortcutsEnabled',
  searchIndexAttachments: 'searchIndexAttachments', searchIndexImageText: 'searchIndexImageText', emailListView: 'emailListView',
  explorerDateDepth: 'explorerDateDepth', sidebarViews: 'sidebarHidden', sidebarGroupStyle: 'sidebarGroupStyle',
  linkSafetyClickConfirm: 'linkSafetyClickConfirm', trackerBlockingEnabled: 'trackerBlockingEnabled', holdExternalContent: 'holdExternalContent',
};

const tipRow = (n) => ({ id: `tip:${n}`, kind: 'tip', atMs: Date.UTC(2026, 11, 10, 9), seen: false, dismissed: false });
const present = (el, what) => { expect(el, what).toBeTruthy(); return el; };
const tip = (n) => TIPS[n - 1];
function openTip(n, props = {}) {
  return render(<TipMessageView row={tipRow(n)} tip={tip(n)} onOpenSettings={props.onOpenSettings || vi.fn()} />);
}
const groupOf = (n, setting) => tip(n).groups.find((g) => g.setting === setting);
function showGroup(n, setting) {
  if (document.querySelector(`[data-testid="tip-group"][data-setting="${setting}"]`)) return;
  const key = groupOf(n, setting)?.tabKey;
  const tab = key && screen.queryByRole('tab', { name: t(key) });
  if (tab) fireEvent.click(tab);
}
const option = (n, setting, value) => {
  showGroup(n, setting);
  return document.querySelector(`[data-testid="tip-option"][data-setting="${setting}"][data-value="${value}"]`);
};
const pick = (n, setting, value) => fireEvent.click(present(option(n, setting, value), `${setting}=${value}`));
const press = (testId) => fireEvent.click(present(screen.queryByTestId(testId), testId));
const settle = () => act(async () => {});

/** Every catalog key a registry entry names (any field ending in `Key`), nested ones too. */
function keysOf(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k.endsWith('Key') && typeof v === 'string') out.push(v);
      else if (k !== 'art' && k !== 'still') keysOf(v, out);
    }
  }
  return out;
}
const inCatalog = (catalog, key) => catalog[key] ?? catalog[`${key}_other`];

const realPlatform = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
const onMac = (yes) => Object.defineProperty(window.navigator, 'platform', { value: yes ? 'MacIntel' : 'Win32', configurable: true });

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useSettingsStore.setState({ billingProfile: PREMIUM });
  useThemeStore.setState(useThemeStore.getInitialState(), true);
  useLifecycleStore.setState({ rows: [], openId: null, peek: null });
  onMac(true);
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'ann@example.com', name: 'Ann Lee' }],
    activeAccountId: 'acct-1', activeMailbox: 'INBOX', unifiedInbox: false, viewMode: 'all',
    sortedEmails: [], localEmails: [], archivedEmailIds: new Set(), serverUids: { uids: new Set(), complete: true },
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }],
    selectEmail: vi.fn(), setViewMode: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  if (realPlatform) Object.defineProperty(window.navigator, 'platform', realPlatform);
  else delete window.navigator.platform;
});

describe('the registry: lessons 13-25', () => {
  it('has 25 lessons, 13-25 in order with their ids, art and still, none ready', () => {
    expect(TIPS).toHaveLength(25);
    IDS.forEach((id, i) => {
      const entry = tip(13 + i);
      expect(entry, `lesson ${13 + i}`).toMatchObject({ n: 13 + i, id, ready: false });
      expect(entry.art, id).toMatch(new RegExp(`tip-${13 + i}-${id}`));
      expect(entry.still, id).toMatch(new RegExp(`tip-${13 + i}-${id}-still`));
      expect(tipForRow(tipRow(13 + i))).toBeNull();
    });
    expect(TIPS_READY).toBeLessThan(13);
  });

  it('gives each option lesson its settings and options, and each explainer its actions and no options', () => {
    for (const [n, groups] of Object.entries(OPTIONS)) {
      const entry = tip(Number(n));
      const withSetting = entry.groups.filter((g) => g.setting);
      expect(withSetting.map((g) => g.setting), `lesson ${n}`).toEqual(Object.keys(groups));
      for (const group of withSetting) {
        expect(group.options.map((o) => String(o.value)), `lesson ${n} ${group.setting}`).toEqual(groups[group.setting]);
        expect(TIP_SETTINGS[group.setting], group.setting).toBeTruthy();
      }
      // The Explorer's switches live in the list's toolbar only: lesson 18 has no Settings page to name.
      if (Number(n) === 18) expect(entry.settingsAt).toBeUndefined();
      else expect(entry.settingsAt, `lesson ${n}`).toBeTruthy();
    }
    for (const n of EXPLAINERS) {
      expect(tip(n).groups, `lesson ${n}`).toBeUndefined();
      expect(tip(n).actions?.length, `lesson ${n}`).toBeGreaterThan(0);
      expect(tip(n).actions.at(-1).kind, `lesson ${n}`).toBe('done');
    }
  });

  it('has its copy in all 9 locales, no em dashes, and a lower-case teaser', () => {
    for (let n = 13; n <= 25; n++) {
      const keys = keysOf(tip(n));
      expect(keys, `lesson ${n}`).toContain(`tips.t${n}.title`);
      expect(tip(n).teaserKey).toBe(`tips.t${n}.teaser`);
      for (const [locale, catalog] of Object.entries(LOCALES)) {
        for (const key of keys) {
          const text = inCatalog(catalog, key);
          expect(text, `${locale} ${key}`).toBeTruthy();
          expect(text, `${locale} ${key}`).not.toMatch(/—/);
        }
      }
      const teaser = en[tip(n).teaserKey];
      expect(teaser[0], `lesson ${n} teaser`).toBe(teaser[0].toLowerCase());
    }
    // Every locale has every key English has for lessons 13-25, and no em dash in them.
    const ours = Object.keys(en).filter((key) => /^tips\.t(1[3-9]|2[0-5])\./.test(key));
    expect(ours.length).toBeGreaterThan(100);
    for (const [locale, catalog] of Object.entries(LOCALES)) {
      for (const key of ours) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(catalog[key], `${locale} ${key}`).not.toMatch(/—/);
      }
    }
  });

  it('carries the copy the features built since ask for', () => {
    expect(keysOf(tip(13)).map((key) => en[key]).join(' ')).toMatch(/Put back on server/);
    expect(tip(15).chips.map((c) => c.code)).toEqual(expect.arrayContaining(['subject:invoice', 'is:starred']));
    expect(keysOf(tip(16)).map((key) => en[key]).join(' ')).toMatch(/Starred/);
    expect(tip(16).chips.map((c) => c.code).join(' ')).toMatch(/is:starred/);
    expect(keysOf(tip(19)).map((key) => en[key]).join(' ')).toMatch(/3 views of your own/);
    expect(keysOf(tip(21)).map((key) => en[key]).join(' ')).toMatch(/\{first name\}/);
    expect(keysOf(tip(20)).map((key) => en[key]).join(' ')).toMatch(/Keep in bubble/);
  });
});

describe('each new lesson setting reads, writes and resets as its store has it', () => {
  for (const [n, groups] of Object.entries(OPTIONS)) {
    for (const [setting, values] of Object.entries(groups)) {
      it(`${setting} (lesson ${n})`, async () => {
        openTip(Number(n));
        for (const value of [...values].reverse()) {
          pick(Number(n), setting, value);
          await settle();
          expect(READ[setting](), `${setting} ${value}`).toBe(value);
          expect(option(Number(n), setting, value).getAttribute('aria-pressed')).toBe('true');
        }
        const entry = TIP_SETTINGS[setting];
        entry.reset();
        await settle();
        expect(S()[FIELD[setting]], setting).toEqual(useSettingsStore.getInitialState()[FIELD[setting]]);
      });
    }
  }

  it('a new install hides the Views section: its Reset gives Hide', () => {
    S().setSidebarHidden('views', false);
    TIP_SETTINGS.sidebarViews.reset();
    expect(TIP_SETTINGS.sidebarViews.read(S())).toBe('hide');
  });

  it('Reset on an option lesson puts every setting back, the hidden tabs too', async () => {
    openTip(13);
    pick(13, 'deletedRetentionDays', '30');
    pick(13, 'afterDeleteSelect', 'previous');
    press('tip-reset');
    await settle();
    expect(S().deletedRetentionDays).toBe(1);
    expect(S().afterDeleteSelect).toBe('none');
  });

  it('image text is a Mac\'s only, and waits for attachment search', () => {
    onMac(false);
    openTip(17);
    expect(document.querySelector('[data-testid="tip-group"][data-setting="searchIndexImageText"]')).toBeNull();
    cleanup();
    onMac(true);
    S().setSearchIndexAttachments(false);
    openTip(17);
    expect(present(option(17, 'searchIndexImageText', 'true'), 'image text on').disabled).toBe(true);
  });

  it('the Explorer\'s settings are the Email view\'s', () => {
    useSettingsStore.setState({ viewStyle: 'chat' });
    openTip(18);
    expect(present(option(18, 'emailListView', 'explorer'), 'explorer').disabled).toBe(true);
  });
});

describe('the generic explainer', () => {
  it('draws its points, chips and buttons from the registry', () => {
    openTip(15);
    const body = present(screen.queryByTestId('tip-explainer'), 'explainer');
    for (const point of tip(15).points) {
      expect(body.textContent).toContain(t(point.titleKey));
      expect(body.textContent).toContain(t(point.textKey));
    }
    const chips = within(body).getAllByTestId('tip-chip');
    expect(chips.map((c) => c.querySelector('code').textContent)).toEqual(tip(15).chips.map((c) => c.code));
    const buttons = within(body).getAllByTestId('tip-action');
    expect(buttons.map((b) => b.textContent)).toEqual(tip(15).actions.map((a) => t(a.labelKey)));
    // No options, no Reset: an explainer changes nothing by itself.
    expect(screen.queryByTestId('tip-options')).toBeNull();
    expect(screen.queryByTestId('tip-reset')).toBeNull();
  });

  it('lesson 14 shows each key as it is bound now, a changed one too', () => {
    useSettingsStore.setState({ keyboardShortcuts: { ...S().keyboardShortcuts, nextEmail: 'n' } });
    openTip(14);
    const keys = within(present(screen.queryByTestId('tip-explainer'), 'explainer')).getAllByTestId('tip-key');
    expect(keys).toHaveLength(tip(14).keys.length);
    const next = keys[tip(14).keys.indexOf('nextEmail')];
    expect(next.querySelector('kbd').textContent).toBe('n');
    const reply = keys[tip(14).keys.indexOf('reply')];
    expect(reply.querySelector('kbd').textContent).toBe('r');
  });

  it('Got it closes the lesson, as lesson 1\'s does', () => {
    const close = vi.fn();
    useLifecycleStore.setState({ close });
    openTip(20);
    fireEvent.click(screen.getByRole('button', { name: t('tips.t1.gotIt') }));
    expect(close).toHaveBeenCalled();
  });

  it('Try a search goes to the search field', () => {
    const input = document.createElement('input');
    input.setAttribute('data-testid', 'mail-search-input');
    document.body.appendChild(input);
    openTip(15);
    fireEvent.click(screen.getByRole('button', { name: t(tip(15).actions[0].labelKey) }));
    expect(document.activeElement).toBe(input);
  });

  it('Open filters opens search with its filters panel', async () => {
    const input = document.createElement('input');
    input.setAttribute('data-testid', 'mail-search-input');
    const filters = document.createElement('button');
    filters.setAttribute('data-testid', 'search-filters-toggle');
    const clicked = vi.fn();
    filters.addEventListener('click', clicked);
    document.body.append(input, filters);
    openTip(16);
    fireEvent.click(screen.getByRole('button', { name: t(tip(16).actions[0].labelKey) }));
    await waitFor(() => expect(clicked).toHaveBeenCalledTimes(1));
  });

  for (const n of [21, 23, 25]) {
    it(`lesson ${n}'s Settings button opens its page through the lesson helper (Advanced for the visit)`, () => {
      const onOpenSettings = vi.fn();
      openTip(n, { onOpenSettings });
      const action = tip(n).actions.find((a) => a.kind === 'settings');
      fireEvent.click(screen.getByRole('button', { name: t(action.labelKey) }));
      expect(needsAdvanced(action.at.tab, action.at.section)).toBe(true);
      expect(onOpenSettings).toHaveBeenCalledWith({ ...action.at, sessionAdvanced: true });
    });
  }

  it('a user already in Advanced gets the page as it is', () => {
    useSettingsStore.setState({ settingsAdvanced: true });
    const onOpenSettings = vi.fn();
    openTip(21, { onOpenSettings });
    const action = tip(21).actions.find((a) => a.kind === 'settings');
    fireEvent.click(screen.getByRole('button', { name: t(action.labelKey) }));
    expect(onOpenSettings).toHaveBeenCalledWith(action.at);
  });

  it('a preview\'s buttons do nothing', () => {
    const close = vi.fn();
    useLifecycleStore.setState({ close });
    render(<TipBody tip={tip(20)} readOnly onDone={close} />);
    fireEvent.click(screen.getByRole('button', { name: t('tips.t1.gotIt') }));
    expect(close).not.toHaveBeenCalled();
  });

  it('an option lesson carries its explainer parts above the options', () => {
    openTip(13);
    const explainer = present(screen.queryByTestId('tip-explainer'), 'explainer');
    const options = present(screen.queryByTestId('tip-cards'), 'options');
    expect(explainer.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const point of tip(13).points) expect(explainer.textContent).toContain(t(point.titleKey));
  });

  it('lesson 24\'s Sender tab explains its signs and has no options', () => {
    openTip(24);
    const sender = tip(24).groups.find((g) => !g.setting);
    fireEvent.click(screen.getByRole('tab', { name: t(sender.tabKey) }));
    const signs = screen.getAllByTestId('tip-sign');
    expect(signs.map((s) => s.textContent)).toEqual(sender.points.map((p) => t(p.titleKey) + t(p.textKey)));
    expect(document.querySelectorAll('[data-testid="tip-option"]')).toHaveLength(0);
  });
});

describe('Settings links of the option lessons', () => {
  for (const n of Object.keys(OPTIONS).map(Number).filter((k) => k !== 18)) {
    it(`lesson ${n}: More like this goes through the lesson helper`, () => {
      const onOpenSettings = vi.fn();
      openTip(n, { onOpenSettings });
      press('tip-more-settings');
      expect(onOpenSettings).toHaveBeenCalledWith(lessonSettingsRequest(tip(n).settingsAt, false));
      expect(onOpenSettings.mock.calls[0][0].sessionAdvanced).toBe(needsAdvanced(tip(n).settingsAt.tab, tip(n).settingsAt.section) || undefined);
    });
  }
});

describe('Premium options in lessons 17 and 24', () => {
  it('flags attachment search, image text and tracker blocking as Premium, and nothing else', () => {
    const flagged = TIPS.slice(12).flatMap((entry) => (entry.groups || []).flatMap((g) => (g.options || [])
      .filter((o) => o.premium).map((o) => `${g.setting}=${o.value}`)));
    expect(flagged.sort()).toEqual(['searchIndexAttachments=true', 'searchIndexImageText=true', 'trackerBlockingEnabled=true']);
  });

  it('a free user sees the badges, the Premium line and the plans; a Premium user none', () => {
    useSettingsStore.setState({ billingProfile: null });
    openTip(17);
    expect(present(option(17, 'searchIndexAttachments', 'true'), 'on').querySelector('[data-testid="tip-option-premium"]')).toBeTruthy();
    expect(option(17, 'searchIndexAttachments', 'false').querySelector('[data-testid="tip-option-premium"]')).toBeNull();
    expect(screen.queryByTestId('tip-premium-badge')).toBeTruthy();
    expect(screen.queryByTestId('tip-premium-plans')).toBeTruthy();
    expect(present(screen.queryByTestId('tip-premium-nudge'), 'nudge').textContent).toContain(t(tip(17).premiumNudgeKey));
    cleanup();
    openTip(24);
    expect(present(option(24, 'trackerBlockingEnabled', 'true'), 'block').querySelector('[data-testid="tip-option-premium"]')).toBeTruthy();
    expect(screen.queryByTestId('tip-premium-plans')).toBeTruthy();
    cleanup();
    useSettingsStore.setState({ billingProfile: PREMIUM });
    openTip(17);
    expect(document.querySelectorAll('[data-testid="tip-option-premium"]')).toHaveLength(0);
    expect(screen.queryByTestId('tip-premium-plans')).toBeNull();
  });

  it('a free user\'s attachment search pick is kept and waits for Premium', () => {
    useSettingsStore.setState({ billingProfile: null, searchIndexAttachments: false });
    openTip(17);
    pick(17, 'searchIndexAttachments', 'true');
    expect(S().searchIndexAttachments).toBe(true);
    expect(present(screen.queryByTestId('tip-pending-schedule'), 'pending line').textContent).toContain(t(tip(17).premium.pendingKey));
  });

  it('a free user who picked nothing is told nothing was saved: attachment search is on by default', () => {
    useSettingsStore.setState({ billingProfile: null, searchIndexAttachments: true });
    openTip(17);
    expect(screen.queryByTestId('tip-pending-schedule')).toBeNull();
    pick(17, 'searchIndexAttachments', 'false');
    expect(screen.queryByTestId('tip-pending-schedule')).toBeNull();
    pick(17, 'searchIndexAttachments', 'true');
    expect(present(screen.queryByTestId('tip-pending-schedule'), 'pending line').textContent).toContain(t(tip(17).premium.pendingKey));
  });

  it('tracker blocking needs Premium, as Settings: a free user\'s Block is off and says why', () => {
    useSettingsStore.setState({ billingProfile: null });
    openTip(24);
    const on = present(option(24, 'trackerBlockingEnabled', 'true'), 'block');
    expect(on.disabled).toBe(true);
    expect(option(24, 'trackerBlockingEnabled', 'false').getAttribute('aria-pressed')).toBe('true');
  });
});
