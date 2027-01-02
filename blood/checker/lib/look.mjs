// What is painted inside one element of a page, as plain numbers: the same shape packages/checker
// gives for a Blood node. Built on Chromium's own layout snapshot, so made-up elements (::before)
// and the words inside fields count too.

const STYLES = ['background-color', 'background-image', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius', 'box-shadow', 'opacity', 'visibility',
  'outline-width', 'outline-style', 'outline-color', 'outline-offset', 'color', 'font-family', 'font-weight', 'font-size', 'line-height', 'font-style',
  'stroke', 'fill', 'overflow-x', 'overflow-y', '-webkit-text-fill-color', 'text-transform', 'text-decoration-line', 'position', 'transform', 'filter'];

const round = n => Math.round(n * 100) / 100 + 0;

/** "rgb(1, 2, 3)", "rgba(...)", "color(srgb ...)" to [r, g, b, a] in 0..1. */
export function color(text) {
  let m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(text);
  if (m) return [m[1] / 255, m[2] / 255, m[3] / 255, m[4] === undefined ? 1 : +m[4]];
  m = /^color\(srgb ([-\d.e]+) ([-\d.e]+) ([-\d.e]+)(?: \/ ([\d.e-]+))?\)$/.exec(text);
  if (m) return [...[m[1], m[2], m[3]].map(n => Math.min(1, Math.max(0, +n))), m[4] === undefined ? 1 : +m[4]];
  if (text === 'none' || text === 'transparent') return [0, 0, 0, 0];
  throw new Error(`a color this tool can't read: ${text}`);
}
// Half a step goes up, also where the sum came out a hair below it.
const hex = c => '#' + c.slice(0, 3).map(n => Math.round(Math.min(1, Math.max(0, n)) * 255 + 1e-6).toString(16).padStart(2, '0')).join('');

// Lays `c` over `under`, both with the color already multiplied by its alpha.
const over = (under, c) => under.map((u, i) => c[i] + u * (1 - c[3]));
// A pressed control is darker as a whole: `filter: brightness(0.87)`.
function brightness(text) {
  if (!text || text === 'none') return 1;
  const m = /^brightness\(([\d.]+)\)$/.exec(text);
  if (!m) throw new Error(`a filter this tool can't read: ${text}`);
  return +m[1];
}
const thin = (c, alpha = 1) => [c[0] * c[3] * alpha, c[1] * c[3] * alpha, c[2] * c[3] * alpha, c[3] * alpha];

/** The color a person sees where `paints[at]` is, with everything see-through worked out. */
function seen(paints, at, tint, base) {
  const me = paints[at];
  const x = me.rect[0] + me.rect[2] / 2, y = me.rect[1] + me.rect[3] / 2;
  const inside = p => p.ground && p.rect[0] <= x && p.rect[1] <= y && p.rect[0] + p.rect[2] >= x && p.rect[1] + p.rect[3] >= y;
  const layers = [{ alpha: 1, light: 1, id: null, color: base }];
  const close = depth => { while (layers.length > depth) { const top = layers.pop(); layers.push({ ...layers.pop() }); const last = layers[layers.length - 1]; last.color = over(last.color, top.color.map((n, i) => n * top.alpha * (i < 3 ? top.light : 1))); } };
  for (let i = 0; i <= at; i++) {
    const p = paints[i], mine = i === at;
    if (!mine && !inside(p)) continue;
    let same = 0;
    while (same < p.groups.length && layers[same + 1]?.id === p.groups[same].id) same++;
    close(same + 1);
    for (const g of p.groups.slice(same)) layers.push({ ...g, color: [0, 0, 0, 0] });
    const last = layers[layers.length - 1];
    if (mine && tint !== p.ground && p.ground) last.color = over(last.color, thin(p.ground));
    last.color = over(last.color, thin(mine ? tint : p.ground));
  }
  close(1);
  return hex(layers[0].color);
}

// lucide-react writes trash2 where the icon is called trash-2.
const lucide = classes => /\blucide-([a-z0-9-]+)/.exec(classes)?.[1].replace(/([a-z])(\d)/g, '$1-$2');

// Runs in the page. Marks each field with where its words, or its hint, are drawn.
function wordsInFields() {
  const pen = document.createElement('canvas').getContext('2d');
  for (const el of document.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea')) {
    const text = el.value || el.placeholder;
    if (!text) { el.removeAttribute('data-words'); continue; }
    const st = getComputedStyle(el), px = name => parseFloat(st[name]) || 0;
    pen.font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
    pen.letterSpacing = st.letterSpacing === 'normal' ? '0px' : st.letterSpacing;
    const lines = text.split('\n'), size = pen.measureText(text);
    const w = Math.max(...lines.map(l => pen.measureText(l).width)), h = Math.round(size.fontBoundingBoxAscent) + Math.round(size.fontBoundingBoxDescent);
    const left = px('borderLeftWidth') + px('paddingLeft'), room = el.offsetWidth - left - px('borderRightWidth') - px('paddingRight');
    const top = px('borderTopWidth') + px('paddingTop'), pitch = parseFloat(st.lineHeight) || h;
    const high = el.offsetHeight - top - px('borderBottomWidth') - px('paddingBottom');
    const x = left + { center: (room - w) / 2, right: room - w, end: room - w }[st.textAlign] || left;
    const y = el.tagName === 'TEXTAREA' ? top + (pitch - h) / 2 : top + (high - h) / 2;
    el.setAttribute('data-words', JSON.stringify({ text, lines: lines.length, ink: el.value ? st.color : getComputedStyle(el, '::placeholder').color, rect: [x, y, w, (lines.length - 1) * pitch + h] }));
  }
}

export async function shoot(cdp) {
  await cdp.send('Runtime.evaluate', { expression: `(${wordsInFields})()` });
  const shot = await cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: STYLES, includePaintOrder: true });
  return read(shot);
}

function read({ documents: [doc], strings }) {
  const s = i => (i >= 0 ? strings[i] : '');
  const { nodes, layout, textBoxes } = doc;
  const pseudo = new Map((nodes.pseudoType?.index || []).map((n, i) => [n, s(nodes.pseudoType.value[i])]));
  const attrs = i => { const out = {}, a = nodes.attributes[i] || []; for (let k = 0; k < a.length; k += 2) out[s(a[k])] = s(a[k + 1]); return out; };
  const laid = new Map();
  layout.nodeIndex.forEach((n, i) => { if (!laid.has(n)) laid.set(n, i); });
  const words = new Map();
  textBoxes.layoutIndex.forEach((l, i) => { if (!words.has(l)) words.set(l, []); words.get(l).push({ rect: textBoxes.bounds[i], start: textBoxes.start[i], length: textBoxes.length[i] }); });
  const boxes = layout.nodeIndex.map((n, i) => ({
    i, node: n, rect: layout.bounds[i].slice(), text: s(layout.text[i]), order: layout.paintOrders[i],
    style: Object.fromEntries(STYLES.map((name, k) => [name, s(layout.styles[i][k])])), lines: words.get(i) || [],
  }));
  return { boxes, laid, parent: nodes.parentIndex, name: i => s(nodes.nodeName[i]), attrs, pseudo, scroll: [doc.scrollOffsetX || 0, doc.scrollOffsetY || 0] };
}

/** Everything painted in the page, bottom to top, with the node it belongs to. */
function paint(shot) {
  const { boxes, laid, parent, name, attrs } = shot;
  const styleOf = n => (laid.has(n) ? boxes[laid.get(n)].style : null);
  const paints = [];
  for (const box of [...boxes].sort((a, b) => a.order - b.order || a.i - b.i)) {
    // Text has its parent's style; everything above it can fade, hide or cut it.
    if (name(box.node) === '#document') continue;
    const isText = name(box.node) === '#text';
    const style = Object.keys(box.style).length && !isText ? box.style : styleOf(parent[box.node]) || box.style;
    const groups = [];
    let underline = false;
    let clip = null, hidden = style.visibility === 'hidden', picture = null, place = 'static';
    for (let n = box.node; n >= 0; n = parent[n]) {
      const st = styleOf(n);
      if (!st?.opacity || name(n) === '#text') continue;
      if (isText && st['text-decoration-line'] === 'underline') underline = true;
      const light = brightness(st.filter);
      if (+st.opacity < 1 || light !== 1) groups.unshift({ id: n, alpha: +st.opacity, light });
      if (n !== box.node && name(n).toLowerCase() === 'svg') picture = n;
      // A fixed or absolute box is cut only by what it is placed in.
      const holds = place === 'static' || st.position !== 'static' || st.transform !== 'none';
      if (n !== box.node && holds && place !== 'fixed' && st['overflow-x'] !== 'visible') {
        const r = boxes[laid.get(n)].rect;
        clip = clip ? cut(clip, r) : r;
      }
      if (st.position === 'fixed' || (holds && place !== 'fixed')) place = ['fixed', 'absolute'].includes(st.position) ? st.position : 'static';
    }
    if (hidden || picture !== null || groups.some(g => g.alpha === 0)) continue;
    const item = { node: box.node, groups, style, clip, underline };
    const shown = clip ? cut(box.rect, clip) : box.rect;
    if (name(box.node).toLowerCase() === 'svg') {
      const a = attrs(box.node);
      const icon = lucide(a.class || '');
      const inks = boxes.filter(b => b.node !== box.node && within(parent, b.node, box.node)).flatMap(b => [b.style.stroke, b.style.fill]).filter(c => c && c !== 'none');
      paints.push({ ...item, kind: icon ? 'icon' : 'drawing', name: icon, rect: box.rect, inks: icon ? [style.stroke === 'none' ? style.color : style.stroke] : [...new Set(inks)] });
      continue;
    }
    if (name(box.node) === 'IMG') {
      if (shown[2] > 1 && shown[3] > 1) paints.push({ ...item, kind: 'picture', rect: box.rect });
      continue;
    }
    if (isText || box.lines.length) {
      const lines = box.lines.filter(l => l.length && l.rect[2] > 0);
      const text = lines.map(l => box.text.slice(l.start, l.start + l.length)).join('').trim();
      if (!text) continue;
      const rect = lines.map(l => l.rect).reduce(union);
      if (clip && !(cut(rect, clip)[2] > 0 && cut(rect, clip)[3] > 0)) continue;
      paints.push({ ...item, kind: 'text', text, rect, lines: new Set(lines.map(l => Math.round(l.rect[1]))).size });
      continue;
    }
    // Nothing to see, or kept for screen readers only in a box of one point.
    if (!(shown[2] > 0 && shown[3] > 0) || (clip && clip[2] <= 1 && clip[3] <= 1)) continue;
    const ground = color(style['background-color']);
    const edge = ['top', 'right', 'bottom', 'left'].map(side => {
      const width = style[`border-${side}-style`] === 'none' ? 0 : parseFloat(style[`border-${side}-width`]);
      return { width, color: color(style[`border-${side}-color`]), dashed: style[`border-${side}-style`] };
    }).map(e => (e.color[3] ? e : { ...e, width: 0 }));
    const even = edge.every(e => e.width === edge[0].width && e.color.join() === edge[0].color.join());
    const shadow = style['box-shadow'] === 'none' ? '' : style['box-shadow'];
    const gradient = style['background-image'] === 'none' ? '' : style['background-image'];
    const corner = ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map(c => radius(style[`border-${c}-radius`], box.rect));
    if (ground[3] || shadow || gradient || (even && edge[0].width))
      paints.push({ ...item, kind: 'box', rect: box.rect, ground, border: even && edge[0].width ? edge[0] : null, shadow, gradient, corner });
    // A hairline on one side is its own thin box, as Blood draws it.
    if (!even) edge.forEach((e, k) => {
      if (!e.width) return;
      const [x, y, w, h] = box.rect;
      paints.push({ ...item, kind: 'box', corner: [0, 0, 0, 0], ground: e.color, shadow: '', rect: [[x, y, w, e.width], [x + w - e.width, y, e.width, h], [x, y + h - e.width, w, e.width], [x, y, e.width, h]][k] });
    });
    const ring = style['outline-style'] === 'none' ? 0 : parseFloat(style['outline-width']);
    if (ring && color(style['outline-color'])[3]) {
      const out = ring + parseFloat(style['outline-offset']);
      const [x, y, w, h] = box.rect;
      paints.push({ ...item, kind: 'box', rect: [x - out, y - out, w + 2 * out, h + 2 * out], ground: null, border: { width: ring, color: color(style['outline-color']) }, corner: corner.map(c => (c ? c + out : 0)), shadow: '' });
    }
    // The words in a field, measured by wordsInFields: Chromium keeps them out of the snapshot.
    const words = attrs(box.node)['data-words'];
    if (words) {
      const { ink, rect: [x, y, w, h], ...rest } = JSON.parse(words);
      paints.push({ ...item, kind: 'text', ...rest, rect: [box.rect[0] + x, box.rect[1] + y, w, h], ink });
    }
  }
  return paints;
}

const radius = (text, [, , w, h]) => { const r = text.split(' ')[0]; return Math.min(r.endsWith('%') ? (parseFloat(r) / 100) * Math.min(w, h) : parseFloat(r), w / 2, h / 2); };
const union = (a, b) => { const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]); return [x, y, Math.max(a[0] + a[2], b[0] + b[2]) - x, Math.max(a[1] + a[3], b[1] + b[3]) - y]; };
const cut = (a, b) => { const x = Math.max(a[0], b[0]), y = Math.max(a[1], b[1]); return [x, y, Math.min(a[0] + a[2], b[0] + b[2]) - x, Math.min(a[1] + a[3], b[1] + b[3]) - y]; };
const within = (parent, n, root) => { for (; n >= 0; n = parent[n]) if (n === root) return true; return false; };

/** Each shadow of a `box-shadow` that can be seen. */
const shadows = text => (text ? text.split(/,(?![^(]*\))/) : []).map(one => {
  const c = /(rgba?\([^)]*\)|color\([^)]*\))/.exec(one)[0];
  const [x, y, blur, spread] = one.replace(c, '').match(/-?[\d.]+(?=px)/g).map(Number);
  return { inset: one.includes('inset'), color: color(c), x, y, blur, spread };
}).filter(s => s.color[3] && (s.x || s.y || s.blur || s.spread));
// Without blur or offset it is no shadow but a line along the edge.
const isLine = s => !s.x && !s.y && !s.blur && s.spread > 0;
/** "down blur #color alpha"; several joined by ", ". */
const shade = list => list.map(s => `${s.inset ? 'inset ' : ''}${s.x ? s.x + ' ' : ''}${s.y} ${s.blur}${s.spread ? ' ' + s.spread : ''} ${hex(s.color)} ${round(s.color[3])}`).join(', ');

/** The part that `marker` (an attribute name) marks in the snapshot: its size and everything drawn in it. */
export function part(shot, marker) {
  const { boxes, laid, parent, attrs } = shot;
  const root = [...laid.keys()].find(n => marker in attrs(n));
  if (root === undefined) return null;
  const paints = shot.paints || (shot.paints = paint(shot));
  const [left, top, w, h] = boxes[laid.get(root)].rect;
  const base = shot.base || (shot.base = [...thinBase(shot), 1]);
  const draws = [];
  paints.forEach((p, at) => {
    if (!within(parent, p.node, root)) return;
    const out = { kind: p.kind, x: round(p.rect[0] - left), y: round(p.rect[1] - top), w: round(p.rect[2]), h: round(p.rect[3]) };
    const alpha = p.groups.reduce((a, g) => a * g.alpha, 1);
    if (p.kind === 'text') {
      const ink = color(p.ink || p.style['-webkit-text-fill-color'] || p.style.color);
      if (!ink[3]) return;
      if (p.underline) out.underline = true;
      Object.assign(out, { text: p.style['text-transform'] === 'uppercase' ? p.text.toUpperCase() : p.text, color: seen(paints, at, ink, base),
        face: p.style['font-family'].split(',')[0].replace(/["']/g, ''), weight: +p.style['font-weight'], size: round(parseFloat(p.style['font-size'])),
        line: round(parseFloat(p.style['line-height'])) || 0, lines: p.lines });
    } else if (p.kind === 'icon' && !color(p.inks[0])[3]) return;
    else if (p.kind === 'icon') Object.assign(out, { name: p.name, color: seen(paints, at, color(p.inks[0]), base) });
    else if (p.kind === 'picture') { /* Its place and size say all: the picture itself is not compared. */ }
    else if (p.kind === 'drawing') out.colors = p.inks.map(c => seen(paints, at, color(c), base)).sort();
    else {
      if (p.ground?.[3]) out.ground = seen(paints, at, p.ground, base);
      const all = shadows(p.shadow), edges = [];
      if (p.border) { out.border = seen(paints, at, p.border.color, base); out.border_width = round(p.border.width); }
      if (p.corner.some(Boolean)) out.corner = p.corner.every(c => c === p.corner[0]) ? round(p.corner[0]) : p.corner.map(round).join(' ');
      if (shade(all.filter(s => !isLine(s)))) out.shadow = shade(all.filter(s => !isLine(s)));
      // A line next to the border and in its color makes the border wider; one in another color is a box of its own.
      for (const s of all.filter(isLine)) {
        const ink = seen(paints, at, s.color, base), grow = s.inset ? 0 : s.spread, deep = s.inset ? out.border_width || 0 : 0;
        if (!out.border || out.border === ink) {
          out.border = ink; out.border_width = round((out.border_width || 0) + s.spread);
          out.x = round(out.x - grow); out.y = round(out.y - grow); out.w = round(out.w + 2 * grow); out.h = round(out.h + 2 * grow);
          if (out.corner) out.corner += grow;
        } else edges.push({ kind: 'box', x: round(out.x + deep - grow), y: round(out.y + deep - grow), w: round(out.w - 2 * deep + 2 * grow), h: round(out.h - 2 * deep + 2 * grow),
          border: ink, border_width: s.spread, ...(typeof out.corner === 'number' ? { corner: Math.max(0, out.corner - deep + grow) } : {}) });
      }
      out.edges = edges;
      if (p.gradient) out.gradient = p.gradient.replace(/\s+/g, ' ').slice(0, 120);
      if (!out.ground && !out.border && !out.shadow && !out.gradient) return;
    }
    if (alpha < 1) out.opacity = round(alpha);
    // Colors that were worked out from a see-through one: Chromium itself paints those up to two steps off.
    const seeThrough = c => c && c[3] > 0 && c[3] < 1, grouped = p.groups.length > 0;
    const mixed = [['ground', p.kind === 'box' && p.ground], ['border', p.border?.color || (p.kind === 'box' && shadows(p.shadow).find(isLine)?.color)], ['color', p.kind === 'text' ? color(p.ink || p.style['-webkit-text-fill-color'] || p.style.color) : p.inks && color(p.inks[0])], ['colors', p.kind === 'drawing' && [0, 0, 0, p.inks.every(c => color(c)[3] === 1) ? 1 : 0.5]]]
      .filter(([name, c]) => out[name] && (grouped || seeThrough(c))).map(([name]) => name);
    if (mixed.length) out.mixed = mixed.join(' ');
    const { edges = [], ...plain } = out;
    draws.push(plain, ...edges);
  });
  // The color the part lies on: what is seen in its middle before anything of it is painted.
  const first = paints.findIndex(p => within(parent, p.node, root));
  const middle = { rect: [left, top, w, h], groups: [], ground: null };
  const under = seen([...paints.slice(0, Math.max(first, 0)), middle], Math.max(first, 0), [0, 0, 0, 0], base);
  return { w: round(w), h: round(h), under, draws };
}

// The ground under everything: the page's own.
function thinBase({ boxes, laid, name }) {
  for (const tag of ['BODY', 'HTML']) for (const n of laid.keys()) if (name(n) === tag) {
    const c = color(boxes[laid.get(n)].style['background-color']);
    if (c[3] === 1) return c.slice(0, 3);
  }
  return [1, 1, 1];
}
