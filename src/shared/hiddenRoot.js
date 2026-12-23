// A mail's own CSS can hide the whole page (`body{display:none}`, often a tracker or a broken
// template) and the reader would open blank. This gives the rules that take back only that: for
// each way the page itself (<html> or <body>) is hidden, the one property that shows it again. The
// mail's other styling, and anything it hides inside the page (a preheader), stays. Desktop
// (utils/emailIframeTemplate.js) and phone (mobile/mailFrame.js) both use it.

// The text is the sender's and this runs on the UI thread: every scan below passes over it once
// (a pattern that looks for an end that is not there, from every start, took seconds), and only
// this much of it is read. A page is hidden in its first rules, not after a megabyte.
const MAX_READ = 1_000_000;
const MAX_NAMES = 50;

/** The attributes of every <html> and <body> tag. */
function* rootTags(html) {
  const open = /<(?:html|body)\b/gi;
  while (open.exec(html)) {
    const start = open.lastIndex;
    const step = /[>"']/g;
    step.lastIndex = start;
    let m = step.exec(html);
    while (m && m[0] !== '>') {
      const close = html.indexOf(m[0], step.lastIndex);
      if (close < 0) return; // an open quote takes the rest of the mail with it
      step.lastIndex = close + 1;
      m = step.exec(html);
    }
    if (!m) return;
    yield html.slice(start, m.index);
    open.lastIndex = step.lastIndex;
  }
}

/** The text of every closed <style>; one the read limit cut counts as far as it was read. */
function* styles(html, cut) {
  const open = /<style\b/gi;
  const close = /<\/style\s*>/gi;
  while (open.exec(html)) {
    const start = html.indexOf('>', open.lastIndex) + 1;
    if (!start) return;
    close.lastIndex = start;
    const end = close.exec(html);
    if (!end && !cut) return;
    yield html.slice(start, end ? end.index : html.length);
    if (!end) return;
    open.lastIndex = close.lastIndex;
  }
}

function withoutComments(css) {
  let out = '';
  let from = 0;
  for (;;) {
    const at = css.indexOf('/*', from);
    const end = at < 0 ? -1 : css.indexOf('*/', at + 2);
    if (end < 0) return out + css.slice(from);
    out += css.slice(from, at);
    from = end + 2;
  }
}

/** `[selectors, declarations]` of every innermost block. */
function* rules(css) {
  let start = 0;
  let selectors = null;
  for (const { 0: mark, index } of css.matchAll(/[{};]/g)) {
    if (mark === '{') selectors = css.slice(start, index);
    else if (mark === '}') {
      if (selectors) yield [selectors, css.slice(start, index)];
      selectors = null;
    } else if (selectors !== null) continue;
    start = index + 1;
  }
}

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
export function revealRootCss(source) {
  const html = source?.slice(0, MAX_READ);
  if (!html || !/<style|<(?:html|body)\b/i.test(html)) return '';
  const found = new Set();
  const called = new Set(); // what else a selector can call the root by: its classes and ids
  for (const attrs of rootTags(html)) {
    collect(attrOf(attrs, 'style'), found);
    const id = attrOf(attrs, 'id').trim();
    if (id) called.add(`#${id}`);
    for (const c of attrOf(attrs, 'class').split(/\s+/)) if (c) called.add(`.${c}`);
  }
  const names = [...called].slice(0, MAX_NAMES);
  // The last compound of a selector is what it styles.
  const isRoot = (selector) => {
    const last = selector.trim().split(/[\s>+~]+/).pop();
    return /^(?:html|body|:root)(?![\w-])/i.test(last)
      || names.some((n) => last.startsWith(n) && !/^[\w-]/.test(last.slice(n.length)));
  };
  for (const css of styles(html, source.length > html.length)) {
    for (const [selectors, decls] of rules(withoutComments(css))) {
      if (selectors.split(',').some(isRoot)) collect(decls, found);
    }
  }
  if (!found.size) return '';
  // Three ids no page has: it outranks the mail's own !important, wherever it sits.
  const top = ':root:not(#mv-a):not(#mv-b):not(#mv-c)';
  return `${top},${top}>body{${[...found].map((d) => `${d}!important`).join(';')}}`;
}
