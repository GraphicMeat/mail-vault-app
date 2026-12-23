// @vitest-environment node
// Desktop's settings views on a 375pt phone (src/mobile/Settings.jsx, `.mv-shared-ui`): long
// unbroken text (a host, an address) wraps or truncates instead of running past the screen, wide
// tables become one card per row, every control is styled and a finger's size, and none of it
// reaches desktop (no rule here applies outside `.mv-shared-ui`). Read from the stylesheets the
// phone builds (src/mobile/main.jsx: shared-ui.css, mobile.css) and the views' own markup.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A sheet with its relative `@import`s inlined, as the bundle builds it. */
const readStyleSheet = (file) => {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  return readFileSync(path, 'utf8').replace(/@import\s+'(\.{1,2}\/[^']+\.css)';/g, (_, rel) => readStyleSheet(resolve(dirname(path), rel)));
};

const phone = readStyleSheet(new URL('../shared-ui.css', import.meta.url)) + readFileSync(new URL('../mobile.css', import.meta.url), 'utf8');
const desktop = readStyleSheet(new URL('../../styles/index.css', import.meta.url));
const view = (name) => readFileSync(new URL(`../../components/settings/views/${name}`, import.meta.url), 'utf8');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The declarations of the first rule whose selector list is exactly `selector`. */
const rule = (css, selector) => css.match(new RegExp(`(?:^|[\\n}])\\s*${esc(selector)}\\s*\\{([^}]*)\\}`))?.[1] ?? '';

// Both phone shells: src/mobile/Settings.jsx, and the desktop Settings the iPhone app runs
// (`.settings-phone`), whose tables ran off the screen with their buttons.
const PHONE = ':is(.mv-shared-ui, .settings-phone)';

describe('shared settings views at phone width', () => {
  it('Network Activity: the log is one card per connection, its host wrapping anywhere', () => {
    expect(rule(desktop, `${PHONE} .net-activity-table, ${PHONE} .net-activity-table tbody`)).toMatch(/display: block/);
    expect(rule(desktop, `${PHONE} .net-activity-table tr`)).toMatch(/flex-wrap: wrap/);
    expect(rule(desktop, `${PHONE} .net-activity-table td.net-activity-host`)).toMatch(/overflow-wrap: anywhere/);
    expect(view('NetworkActivityView.jsx')).toMatch(/className="net-activity-table /);
    expect(view('NetworkActivityView.jsx')).toMatch(/net-activity-host/);
  });

  it('Network Activity: a failed connection keeps the danger colour', () => {
    expect(view('NetworkActivityView.jsx')).toMatch(/RESULT_KEYS\[e\.result\] \? '' : 'text-mail-danger'/);
  });

  it('Network Activity: a filter shrinks with the screen instead of pushing past it', () => {
    expect(rule(desktop, `${PHONE} .net-activity-filters > :is(select, label)`)).toMatch(/min-width: 0;[^}]*max-width: 100%/);
  });

  it('Move to another computer: a long address truncates inside its row', () => {
    const src = view('TransferExportView.jsx');
    expect(src).toMatch(/<label key=\{a\.id\} className="[^"]*\bmin-w-0\b/);
    expect(src).toMatch(/<span className="truncate min-w-0">/);
    // A fieldset's own minimum is its widest row: it must be allowed to shrink too.
    expect(src).toMatch(/<fieldset className="min-w-0">/);
  });

  it('Fields: a field row wraps, and its fields and buttons are settings controls at 44px', () => {
    expect(rule(phone, '.mv-shared-ui .fields-row')).toMatch(/flex-wrap: wrap/);
    expect(phone).toMatch(/\.mv-shared-ui :is\(\.field-option > input:not\(\[type="color"\]\)[^{]*\{[^}]*min-height: 44px;[^}]*background: var\(--mail-input-bg\)/);
  });

  it('Unsubscribe and Deleted emails: each row wraps under its first cell on the phone only', () => {
    for (const table of ['unsubscribe-table', 'deleted-table']) {
      expect(rule(desktop, `${PHONE} .${table} tr`)).toMatch(/flex-wrap: wrap/);
      expect(desktop).not.toMatch(new RegExp(`(^|[\\n}])\\s*\\.${table} tr\\s*\\{`));
    }
  });

  it('Auto Tags: a rule keeps its switch and buttons under its name', () => {
    expect(rule(desktop, `${PHONE} .auto-tag-rule`)).toMatch(/flex-wrap: wrap/);
  });

  it('an icon button grown to 44px keeps its icon in the middle', () => {
    // Quick actions chips and Templates drew the icon in the button's corner.
    expect(rule(desktop, `${PHONE} :is(.quick-actions-chip-grip, .quick-actions-remove, button[class~="p-1.5"]) > svg`)).toMatch(/margin: auto/);
  });

  it('Quick actions: the view it applies to goes under its switch instead of cutting it', () => {
    expect(rule(readStyleSheet(new URL('../../styles/quick-actions.css', import.meta.url)), '.quick-actions-settings-simple .quick-actions-scope')).toMatch(/flex-wrap: wrap/);
  });

  it('touch sizes apply to the phone only, and leave the tab bar\'s pills their own height', () => {
    const coarse = phone.slice(phone.indexOf('@media (pointer: coarse)'));
    expect(coarse).toMatch(/:is\(\.mv-shared-ui, \.settings-phone\) :is\(button, select/);
    expect(desktop.match(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/g)?.join('\n') ?? '').not.toMatch(/(^|[\s,{])\.(settings-nav-item|tab-bar)/);
    expect(coarse).toMatch(/:not\(\.tab-bar > button\)/);
    expect(coarse).toMatch(/\.toggle-switch::before/);
  });

  it('the text field, the chat sample and TomSelect are styled on the phone as on desktop', () => {
    expect(rule(phone, '.settings-input')).toMatch(/background-color: var\(--mail-input-bg\)/);
    expect(rule(phone, '.sample-chat')).toMatch(/background: var\(--mail-bg\)/);
    expect(phone).toMatch(/:is\(\.settings-window, \.mv-shared-ui\) \.ts-wrapper\.single \.ts-control/);
  });

  it('the settings search shows one clear button', () => {
    expect(rule(phone, '.settings-search input::-webkit-search-cancel-button')).toMatch(/appearance: none/);
  });

  it('a chip in a list row gives way instead of being cut', () => {
    expect(rule(phone, '.mv-row .local-mail-label:last-child')).toMatch(/min-width: 0/);
    expect(readFileSync(new URL('../../styles/labels-fields.css', import.meta.url), 'utf8')).toMatch(/\.local-mail-label > span \{[^}]*text-overflow: ellipsis/);
  });
});

describe('settings cards on the phone (settingsCards.test.jsx finds every setting on one)', () => {
  const SURFACE = /background: var\(--mail-surface\);[^}]*border: 1px solid var\(--mail-border\);[^}]*border-radius: 12px/;
  it('desktop\'s cards are surfaces on the phone', () => {
    expect(rule(phone, '.settings-section')).toMatch(/background: var\(--mail-surface\); border: 1px solid var\(--mail-border\); border-radius: 12px/);
    expect(rule(phone, '.settings-editor-section')).toMatch(/border: 1px solid var\(--mail-border\); border-radius: 12px; background: var\(--mail-surface\)/);
  });

  it('Appearance\'s groups, an account\'s header and sections and the account list are cards on the phone only, in tokens', () => {
    for (const selector of ['.mv-shared-ui .settings-preference-group', '.mv-shared-ui .account-settings-detail .settings-section', '.mv-shared-ui .account-settings-list', '.mv-shared-ui .account-settings-identity']) {
      const decl = rule(phone, selector);
      expect(decl, selector).toMatch(SURFACE);
      expect(decl, selector).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
    // Desktop keeps its quiet Appearance (no card) and its flat account detail.
    expect(rule(desktop, '.settings-preference-group')).toBe('');
    expect(desktop).not.toMatch(/\.mv-shared-ui \.settings-preference-group/);
    // Cards stand apart by a gap, not a rule inside the next card.
    expect(rule(phone, '.mv-shared-ui .settings-preference-group + .settings-preference-group')).toMatch(/margin-top: 16px;[^}]*padding-top: 16px/);
  });
});

describe('the list sample (Appearance > Layout) keeps its place', () => {
  it('the sample is as tall as its tallest state, in both apps', () => {
    for (const css of [phone, desktop]) {
      expect(rule(css, '.preview-list-sample')).toMatch(/display: grid/);
      expect(rule(css, '.preview-list-sample > *')).toMatch(/grid-area: 1 \/ 1/);
      expect(rule(css, '.preview-list-sample-tallest')).toMatch(/visibility: hidden/);
    }
  });

  it('a hint that follows the choice is as tall as its longest', () => {
    for (const css of [phone, desktop]) {
      expect(rule(css, '.setting-hint-stack')).toMatch(/display: grid/);
      expect(rule(css, '.setting-hint-stack > *')).toMatch(/grid-area: 1 \/ 1/);
      expect(rule(css, '.setting-hint-stack > [aria-hidden="true"]')).toMatch(/visibility: hidden/);
    }
  });

  it('the phone\'s sample rows stand in the page, not placed by a list', () => {
    expect(rule(phone, '.mv-list-sample .mv-row-slot')).toMatch(/position: relative/);
  });
});
