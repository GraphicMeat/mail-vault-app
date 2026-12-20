import { customChatLinks, customEmailColors } from './customPalette';

// Keep the dark reader neutral across built-in palettes. An explicitly
// customized reader keeps the user's own background and foreground.
const DARK_EMAIL_COLORS = { background: '#1c1c1e', text: '#efefef' };
const LIGHT_EMAIL_COLORS = { background: '#ffffff', text: '#333333' };

// Custom: the colours last applied (utils/customPalette.js applyCustomPalette).
export function getEmailColors(theme = 'dark', palette = 'indigo') {
  if (theme !== 'dark') return LIGHT_EMAIL_COLORS;
  if (palette === 'custom') return customEmailColors();
  return DARK_EMAIL_COLORS;
}

/** `hex` as the grey of its own lightness. Dark Reader gives grey mail text the hue of its text
 *  colour, so a tinted one turned plain text blue; a grey one keeps it white. */
export function neutralText(hex) {
  const n = parseInt(hex.slice(1), 16);
  const rgb = [n >> 16, (n >> 8) & 255, n & 255];
  const g = Math.round((Math.max(...rgb) + Math.min(...rgb)) / 2).toString(16).padStart(2, '0');
  return `#${g}${g}${g}`;
}

// Default fallbacks for the chat frame's live CSS tokens.
export const MAIL_DARK_BG = '#0a0a12';
export const MAIL_DARK_TEXT = '#e8e8ef';

// Chat bubble links live in an isolated frame, so they cannot read the app's
// tokens. Indigo and graphite keep the original indigo links; teal and the
// muted palettes get links that stay readable on their own bubbles (sent: on
// the accent fill; received: the accent text, dark or light; see
// chatLinkColors.test.js).
const INDIGO_CHAT_LINKS = { sent: '#c7d2fe', received: '#6366f1' };
const PALETTE_CHAT_LINKS = {
  teal: { sent: '#b6ecf2', dark: '#86dfe9', light: '#08596b' },
  mono: { sent: '#f1f1f1', dark: '#e2e2e2', light: '#3a3a3a' },
  slate: { sent: '#e2e6ec', dark: '#c5cdd8', light: '#465260' },
  stone: { sent: '#ebe5dd', dark: '#d6cbbb', light: '#5d5143' },
  sage: { sent: '#e6eadf', dark: '#cdd4bf', light: '#4f5741' },
  blue: { sent: '#e1f3ff', dark: '#acdaff', light: '#084683' },
  clay: { sent: '#efe2dc', dark: '#dfc4b8', light: '#764f42' },
};
export function getChatLinkColors(palette, theme = 'dark') {
  if (palette === 'custom') return customChatLinks(theme);
  const links = PALETTE_CHAT_LINKS[palette];
  if (!links) return INDIGO_CHAT_LINKS;
  return { sent: links.sent, received: theme === 'dark' ? links.dark : links.light };
}
