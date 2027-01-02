// Colours and code look, from MailVault src/utils/{mailChrome,darkReaderInject,codeLook}.js (see README).

const DARK_EMAIL_COLORS = {
  indigo: { background: '#0a0a12', text: '#e8e8ef' },
  graphite: { background: '#121313', text: '#edece7' },
  teal: { background: '#0a1517', text: '#e6f1f2' },
  mono: { background: '#111111', text: '#ececec' },
  slate: { background: '#101317', text: '#e6e9ee' },
  stone: { background: '#141311', text: '#ece8e2' },
  sage: { background: '#121411', text: '#e7ebe4' },
  blue: { background: '#0b1525', text: '#eaf3ff' },
  clay: { background: '#151312', text: '#eee7e4' },
};

/** `hex` as the grey of its own lightness: Dark Reader gives grey mail text the hue of its text colour. */
function neutralText(hex) {
  const n = parseInt(hex.slice(1), 16);
  const rgb = [n >> 16, (n >> 8) & 255, n & 255];
  const g = Math.round((Math.max(...rgb) + Math.min(...rgb)) / 2).toString(16).padStart(2, '0');
  return `#${g}${g}${g}`;
}

/** Dark Reader's options for a palette name, or for the program's own { background, text }. */
export function darkColors(palette) {
  const colors = typeof palette === 'string' ? DARK_EMAIL_COLORS[palette] || DARK_EMAIL_COLORS.indigo : palette;
  for (const c of [colors?.background, colors?.text]) {
    if (!/^#[0-9a-f]{6}$/i.test(c)) throw new Error('mailPage: palette is a name or { background, text } as #rrggbb');
  }
  return { brightness: 100, contrast: 100, sepia: 0, darkSchemeBackgroundColor: colors.background, darkSchemeTextColor: neutralText(colors.text) };
}

// Code the sender did not style still reads as code. :where() has no specificity, so any style the sender wrote wins.
export const CODE_CSS = `:where(code, pre) { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace; font-size: 0.9em; }
      :where(code) { background-color: rgba(127, 127, 127, 0.18); border-radius: 4px; padding: 1px 4px; }
      :where(pre) { background-color: rgba(127, 127, 127, 0.14); border-radius: 6px; padding: 8px 12px; }
      :where(pre code) { background-color: transparent; padding: 0; border-radius: 0; }`;
