// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { getEmailColors } from '../mailChrome';
import { darkReaderOptions } from '../darkReaderInject';

afterEach(() => {
  document.head.innerHTML = '';
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
});

it('ignores a blue shell tint for the dark reader', () => {
  document.documentElement.dataset.theme = 'dark';
  document.documentElement.dataset.palette = 'blue';
  document.head.innerHTML = '<style>html { --mail-bg: #11151c; --mail-text: #edf1f7; }</style>';
  expect(getEmailColors('dark', 'blue')).toEqual({ background: '#1c1c1e', text: '#efefef' });
  expect(getEmailColors('dark', 'teal').background).toBe('#1c1c1e');
});

// Dark Reader gives grey mail text the hue of its text pole: a tinted pole turns it blue.
it('lights grey mail text to white, not to the palette\'s tint', () => {
  expect(darkReaderOptions({ palette: 'blue' }).darkSchemeTextColor).toBe('#efefef');
});
