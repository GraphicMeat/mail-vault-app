import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

// A lesson band (or month header) is drawn inside the next email's grid item
// (MailGrid `header`), so React Aria marks that whole item hovered while the
// pointer is on the band. Only the email's own face may light up.
it('lights an email cell only while the pointer is on the cell itself', () => {
  const css = readFileSync(resolve('src/ui/aria/mail-grid.css'), 'utf8');
  const hoverRules = css.match(/[^{}]*\[data-hovered\][^{}]*\.ios-face[^{}]*\{/g) || [];
  expect(hoverRules.length).toBeGreaterThan(0);
  for (const rule of hoverRules) expect(rule).toMatch(/\.ios-face:hover/);
});
