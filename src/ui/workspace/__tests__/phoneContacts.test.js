// Contacts on a phone: the list and the card stand side by side while the pane has room (an open
// foldable), else over each other. The pane's own width decides, not the device.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = readFileSync('src/ui/workspace/responsive.css', 'utf8');
const start = css.indexOf('@container contacts (max-width: 600px)');
const narrow = start < 0 ? '' : css.slice(start, css.indexOf('@container mail-list', start));

it('stacks the list over the card only in a narrow pane', () => {
  expect(css).toMatch(/\[data-testid='contacts-view'\] \{\s*container: contacts \/ inline-size;/);
  expect(narrow).toMatch(/section\.w-80\) \{\s*flex-direction: column;/);
  expect(css.replace(narrow, '')).not.toMatch(/section\.w-80\)[^{]*\{\s*flex-direction: column;/);
});

it('keeps Import and Export on the title line there, as icons that still say their names', () => {
  expect(narrow).toMatch(/> header button > span \{\s*position: absolute;/);
  for (const file of ['ContactsView', 'ExportButton']) {
    expect(readFileSync(`src/components/contacts/${file}.jsx`, 'utf8')).toMatch(/<span>\{t\('contacts\.(import|export)'\)\}<\/span>/);
  }
});
