// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { getEmailColors } from '../mailChrome';
import { darkReaderOptions } from '../darkReaderInject';

afterEach(() => {
  document.head.innerHTML = '';
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
});

// A build can re-tint a palette (the phone's blue, ui/workspace/responsive.css): a message
// takes the colours the app is drawn in, so it sits on the same ground as the list around it.
it('paints a dark message in the app\'s own colours when the app shows that palette', () => {
  document.documentElement.dataset.theme = 'dark';
  document.documentElement.dataset.palette = 'blue';
  document.head.innerHTML = '<style>html { --mail-bg: #11151c; --mail-text: #edf1f7; }</style>';
  expect(getEmailColors('dark', 'blue')).toEqual({ background: '#11151c', text: '#edf1f7' });
  // Another palette than the app's keeps its own table.
  expect(getEmailColors('dark', 'teal').background).toBe('#0a1517');
});

// Dark Reader gives grey mail text the hue of its text pole: a tinted pole turns it blue.
it('lights grey mail text to white, not to the palette\'s tint', () => {
  expect(darkReaderOptions({ palette: 'blue' }).darkSchemeTextColor).toBe('#f5f5f5');
});
