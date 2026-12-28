// A focus ring that stands out of a box with overflow hidden loses an edge.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (file) => readFileSync(file, 'utf8');

it('keeps room above the settings search field for its ring', () => {
  expect(read('src/styles/settings-usability.css')).toMatch(/\.settings-sidebar \.settings-navigation \{[^}]*padding: 4px 0 0;/);
  // The desk skin once took that room back.
  expect(read('src/ui/mail/workspace.css')).not.toMatch(/\.settings-navigation\s*\{[^}]*padding/);
});

it.each([
  ['the vault line under the mail list', 'src/ui/mail/list.css', '.desk-storage:focus-visible'],
  ['a mail row', 'src/styles/workspace-rows.css', '.virtual-row:focus-visible'],
  ["a tag's remove button", 'src/styles/labels-fields.css', '.local-mail-label button:focus-visible'],
  ['an account of the folded sidebar', 'src/styles/sidebar-navigation.css', '.sidebar-collapsed-accounts button:focus-visible'],
  ['a country of the network map', 'src/styles/settings.css', '.network-map-places button:focus-visible'],
])('draws the ring of %s inside it', (_, file, selector) => {
  const css = read(file);
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThan(-1);
  expect(css.slice(start, css.indexOf('}', start))).toMatch(/outline-offset: -\dpx/);
});
