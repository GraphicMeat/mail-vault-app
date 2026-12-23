// A mail's own CSS can hide the whole page (`body{display:none}`, often a tracker or a broken
// template) and the reader would open blank. This gives the rules that take back only that: for
// each way the page itself (<html> or <body>) is hidden, the one property that shows it again. The
// mail's other styling, and anything it hides inside the page (a preheader), stays. Desktop
// (utils/emailIframeTemplate.js) and phone (mobile/mailFrame.js) both use it.

const STYLE = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
const ROOT_TAG = /<(html|body)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const attrOf = (attrs, name) => {
  const m = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? m[1] ?? m[2] ?? m[3] : '';
};
const ZERO = /^(?:0+(?:\.0*)?|\.0+)(?:[a-z]+|%)?$/i;
const HIDES = {
  display: [/^none$/i, 'display:block'],
  visibility: [/^(?:hidden|collapse)$/i, 'visibility:visible'],
  opacity: [ZERO, 'opacity:1'],
  height: [ZERO, 'height:auto'],
  'max-height': [ZERO, 'max-height:none'],
  width: [ZERO, 'width:auto'],
  'max-width': [ZERO, 'max-width:100%'],
};

function collect(decls, found) {
  for (const decl of decls.split(';')) {
    const at = decl.indexOf(':');
    const [hides, shows] = HIDES[decl.slice(0, at).trim().toLowerCase()] || [];
    const value = decl.slice(at + 1).replace(/!\s*important/i, '').trim();
    if (value && hides?.test(value)) found.add(shows);
  }
}

/** Whether a `style` attribute's declarations hide the element. */
export function hidesElement(style) {
  const found = new Set();
  collect(style || '', found);
  return found.size > 0;
}

/** The rules that show a page its own mail hides, or '' (nearly every mail). */
export function revealRootCss(html) {
  if (!html || !/<style|<(?:html|body)\b/i.test(html)) return '';
  const found = new Set();
  const names = []; // what else a selector can call the root by: its classes and ids
  for (const [, , attrs] of html.matchAll(ROOT_TAG)) {
    collect(attrOf(attrs, 'style'), found);
    for (const c of attrOf(attrs, 'class').split(/\s+/)) if (c) names.push(`.${c}`);
    const id = attrOf(attrs, 'id').trim();
    if (id) names.push(`#${id}`);
  }
  // The last compound of a selector is what it styles.
  const isRoot = (selector) => {
    const last = selector.trim().split(/[\s>+~]+/).pop();
    return /^(?:html|body|:root)(?![\w-])/i.test(last)
      || names.some((n) => last.startsWith(n) && !/^[\w-]/.test(last.slice(n.length)));
  };
  for (const [, css] of html.matchAll(STYLE)) {
    for (const [, selectors, decls] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
      if (selectors.split(',').some(isRoot)) collect(decls, found);
    }
  }
  if (!found.size) return '';
  // Three ids no page has: it outranks the mail's own !important, wherever it sits.
  const top = ':root:not(#mv-a):not(#mv-b):not(#mv-c)';
  return `${top},${top}>body{${[...found].map((d) => `${d}!important`).join(';')}}`;
}
