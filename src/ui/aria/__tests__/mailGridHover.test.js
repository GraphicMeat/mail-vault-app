// @vitest-environment jsdom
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

it('keeps unselected dark mail rows on the viewer background even on hover', () => {
  const css = readFileSync(resolve('src/ui/aria/mail-grid.css'), 'utf8');
  // Simulate pointer hover in jsdom and resolve the palette to distinct colors.
  document.head.innerHTML = `<style>${css.replaceAll(':hover', '.hover')
    .replaceAll('var(--mail-bg)', 'black')
    .replaceAll('var(--mail-surface)', 'gray')
    .replaceAll('var(--mail-surface-hover)', 'silver')
    .replaceAll('var(--mail-accent-tint)', 'blue')}</style>`;
  document.body.innerHTML = `<div data-theme="dark"><div class="ios-mail" data-highlight="hover">
    <div class="ios-row"><div class="ios-face"></div></div>
  </div></div>`;
  const theme = document.querySelector('[data-theme]');
  const face = document.querySelector('.ios-face');
  const background = () => getComputedStyle(face).backgroundColor;
  expect(background()).toBe('rgb(0, 0, 0)');
  face.parentElement.setAttribute('data-hovered', '');
  face.classList.add('hover');
  expect(background()).toBe('rgb(0, 0, 0)');
  theme.dataset.theme = 'light';
  expect(background()).toBe('rgb(192, 192, 192)');
  theme.dataset.theme = 'dark';
  face.parentElement.setAttribute('data-current', '');
  expect(background()).toBe('rgb(0, 0, 255)');
});

// Settings, Reading, "Highlighting": "Rows light up under the mouse", or "The open message stays
// filled, its thread stays light".
it.each(['light', 'dark'])('the desktop list marks what the Highlighting setting names (%s)', (theme) => {
  const css = ['src/ui/mail/list.css', 'src/ui/aria/mail-grid.css'].map((file) => readFileSync(resolve(file), 'utf8')).join('\n');
  document.head.innerHTML = `<style>${css.replaceAll(':hover', '.hover')
    .replaceAll('var(--mail-row-selected, var(--mail-accent-tint))', 'var(--mail-row-selected)')
    .replaceAll('var(--desk-list)', 'black').replaceAll('var(--mail-bg)', 'black').replaceAll('var(--mail-surface)', 'black')
    .replaceAll('var(--mail-surface-hover)', 'silver').replaceAll('var(--mail-accent-tint)', 'blue')
    .replaceAll('var(--mail-row-selected)', 'gray').replaceAll('var(--mail-row-related)', 'white')}</style>`;
  const paint = (highlight) => {
    document.body.innerHTML = `<div data-desk data-theme="${theme}"><div class="mail-list"><div class="ios-mail" data-highlight="${highlight}">
      <div class="ios-row" data-current="true"><div class="ios-face"></div></div>
      <div class="ios-row" data-related="true"><div class="ios-face"></div></div>
      <div class="ios-row" data-hovered="true"><div class="ios-face hover"></div></div>
      <div class="ios-row"><div class="ios-face"></div></div>
    </div></div></div>`;
    return [...document.querySelectorAll('.ios-face')].map((face) => getComputedStyle(face).backgroundColor);
  };
  const [plain, silver, blue, gray, white] = ['rgb(0, 0, 0)', 'rgb(192, 192, 192)', 'rgb(0, 0, 255)', 'rgb(128, 128, 128)', 'rgb(255, 255, 255)'];
  expect(paint('hover')).toEqual([blue, plain, silver, plain]);
  expect(paint('selection')).toEqual([gray, white, plain, plain]);
});
