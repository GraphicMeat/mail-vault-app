// Small things the iPhone Duo pass found, each pinned where its rule lives.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path) => readFileSync('src/' + path, 'utf8');

it('starts every line of a mail row at the same edge, whatever its script', () => {
  // `dir=auto` orders the words; the subject alone filled its line and went to the right.
  expect(read('ui/aria/mail-cell.css')).toMatch(/\.ios-sender,\s*\.ios-subject,\s*\.ios-preview \{[^}]*text-align: match-parent;/);
  expect(read('ui/aria/MailCell.jsx')).toMatch(/className="ios-preview" dir="auto"/);
});

it('shows a long subject in full on a phone, where the email scrolls as one', () => {
  expect(read('preview/phone.css')).toMatch(/:is\(\.reader-thread-heading, \.email-reader\) h1 \{\s*max-height: none;/);
});

it('lets an email run to the bottom edge of a foldable', () => {
  // The scroll content keeps the room for the home indicator (preview/phone.css).
  const reader = read('styles/fold.css').match(/:root\[data-fold\] \[data-mail-reader\] \{[^}]*\}/)[0];
  expect(reader).not.toContain('padding-bottom');
});

it('gives the group editor its width, its name an ellipsis and its colors a finger', () => {
  expect(read('styles/groups-settings.css')).toMatch(/\.groups-name-input \{[^}]*text-overflow: ellipsis;/);
  const phone = read('ui/workspace/mobile-settings.css');
  expect(phone).toMatch(/& \.groups-settings \{ max-width: none;/);
  expect(phone).toMatch(/& \.review-tones \{[^}]*grid-auto-rows: 44px;/);
  expect(phone).toMatch(/& \.review-color-option \{ max-width: 34px;/);
});

it('lines up the two account pickers and the title of the fields page', () => {
  expect(read('components/settings/views/fields.css')).toMatch(/\.fields-settings \.fields-copy > button \{/);
  expect(read('components/settings/views/fields.css')).toMatch(/\.fields-settings > \.sidebar-section-heading \{\s*padding-inline: 0;/);
});

it('keeps the letter in reach with the original shown', () => {
  const css = readFileSync('src/preview/phone.css', 'utf8');
  // Room for two: side by side. Else the original follows the letter in one scroll, Send always in sight.
  expect(css).toMatch(/@media \(min-width: 700px\) \{[^@]*:has\(\.compose-context-aside\) \{ flex-direction: row; \}[^@]*\.compose-context-aside \{ width: 50% !important; height: auto;/);
  expect(css).toMatch(/@media \(max-width: 699\.98px\) \{[^@]*:has\(\.compose-context-aside\) \{ overflow-y: auto; \}[^@]*\.compose-footer \{ position: sticky; bottom: 0;/);
  expect(css).toMatch(/\.compose-context-aside \.reader-thread-heading \{ padding: 0 16px 8px; \}/);
});

it('gives a long list count a second line, in a header no higher for it', () => {
  // "302 of 673 loaded" ended in "load..." over the list of an open foldable.
  const fold = read('styles/fold.css');
  expect(fold).toMatch(/:root\[data-fold\] \[data-fold-slot=lead-bar\] \[data-testid=email-list-count\] \{\s*white-space: normal;\s*text-wrap: balance;\s*line-height: 1\.2;/);
  expect(fold).toMatch(/:root\[data-fold\] \[data-fold-slot=lead-bar\] :has\(> \.mail-list-summary\) \{\s*margin-block: -6px;/);
  // A plain phone has the width: its header stays as it was.
  expect(read('preview/phone.css')).not.toContain('email-list-count');
});

it('draws the list header\'s buttons on a foldable as the folders button beside them', () => {
  const fold = readFileSync('src/styles/fold.css', 'utf8');
  expect(fold).toMatch(/:root\[data-fold\]\[data-shell=mobile\] :is\([^{]*\[data-fold-slot=lead-bar\] \.desk-list-tools button:not\(\.is-active, \[aria-pressed=true\]\)[^{]*\) \{[^}]*background: var\(--fold-glass\);[^}]*box-shadow: var\(--fold-glass-edge\);/);
  // One that is on keeps its accent, in the same circle and with the icon as large.
  expect(fold).toMatch(/\[data-fold-slot=lead-bar\] \.desk-list-tools :is\(\.desk-icon, \.mail-toolbar-button\) \{\s*width: 44px;\s*height: 44px;\s*border-radius: 50%;\s*& svg \{ width: var\(--nav-button-symbol\);/);
});
