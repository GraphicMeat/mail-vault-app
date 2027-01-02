// What floats over the text: the list under a typed "/" (SlashMenu.jsx) and the
// card over a link (RichTextEditor.jsx LinkCard). They live in the page, as the
// host can draw nothing above a web view. Their words come from the host:
// editor.run('words', {...}) with the app's catalog keys.
import { linkRangeAt, removeLink, removeLinkWithText } from './app/editorLinks';
import { slashItems } from './app/slashCommands';
import { SIGNATURE_HTML_SELECTOR } from './app/htmlSignature';

const GAP = 4;
const MARGIN = 8;
const CARD_STAYS = 300; // long enough for the pointer to travel from the link onto the card

// lucide, as the app draws them
const ICONS = {
  emoji: '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01M15 9h.01"/>',
  bulletList: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  numberedList: '<path d="M10 6h11M10 12h11M10 18h11M4 6h1v4M4 10h2M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"/>',
  quote: '<path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"/><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"/>',
  codeBlock: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="m10 10-2 2 2 2"/><path d="m14 14 2-2-2-2"/>',
  divider: '<path d="M5 12h14"/>',
  open: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="m15 3 6 0 0 6"/><path d="M10 14 21 3"/>',
  edit: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/>',
  remove: '<path d="m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71"/><path d="m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71"/><path d="M8 2v3M2 8h3M16 19v3M19 16h3"/>',
  removeWithText: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6M14 11v6"/>',
};
function icon(name, size) {
  const svg = new DOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`,
    'image/svg+xml',
  ).documentElement;
  return document.importNode(svg, true);
}
function element(tag, attributes, ...children) {
  const e = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) if (value != null) e.setAttribute(name, value);
  e.append(...children);
  return e;
}
/** Under the anchor, or over it when there is no room, and inside the page either way. */
function place(box, anchor) {
  box.style.maxHeight = `min(21rem, ${window.innerHeight - 2 * MARGIN}px)`;
  const { offsetWidth: w, offsetHeight: h } = box;
  let top = anchor.bottom + GAP;
  if (top + h > window.innerHeight - MARGIN && anchor.top - GAP - h >= MARGIN) top = anchor.top - GAP - h;
  box.style.top = `${Math.max(MARGIN, Math.min(top, window.innerHeight - MARGIN - h))}px`;
  box.style.left = `${Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - MARGIN - w))}px`;
}

export function menus({ getEditor, post }) {
  let words = {};
  const t = key => words[key] ?? key;

  // ---- The "/" menu. The editor owns the keyboard: focus never leaves the text. ----
  let slash = null, items = [], index = 0, list = null;
  const pick = item => item?.run(getEditor(), { from: slash.from, to: slash.to });
  function light(to) {
    index = to;
    [...list.children].forEach((row, i) => row.setAttribute('aria-selected', String(i === index)));
    list.children[index].scrollIntoView({ block: 'nearest' });
  }
  function onSlash(next) {
    list?.remove();
    list = null;
    slash = next;
    items = next ? slashItems(next.query, t) : [];
    index = 0;
    if (!items.length) return;
    closeCard();
    list = element('div', { class: 'floating slash', role: 'listbox', 'aria-label': t('editor.slash.label') }, ...items.map((item, i) => {
      const row = element('button', { type: 'button', role: 'option', tabindex: '-1', 'aria-selected': String(i === 0) },
        item.kind === 'emoji' ? element('span', { class: 'emoji', 'aria-hidden': 'true' }, item.char) : icon(item.id, 16),
        element('span', { class: 'words' }, element('span', {}, item.label), ...(item.hint ? [element('small', {}, item.hint)] : [])));
      row.addEventListener('mousedown', event => { event.preventDefault(); pick(item); });
      row.addEventListener('mousemove', () => { if (index !== i) light(i); });
      return row;
    }));
    document.body.append(list);
    place(list, next.box);
  }
  function onSlashKey(name) {
    if (!list) return false;
    if (name === 'down') light((index + 1) % items.length);
    else if (name === 'up') light((index + items.length - 1) % items.length);
    else if (name === 'enter') pick(items[index]);
    else getEditor().commands.dismissSlashMenu();
    return true;
  }
  // A press anywhere else closes it, as the app's Popover does.
  document.addEventListener('mousedown', event => {
    if (list && !list.contains(event.target)) getEditor().commands.dismissSlashMenu();
    if (card && !card.box.contains(event.target)) closeCard();
  }, true);

  // ---- The card over a link ----
  let card = null, timer = null;
  function closeCard() { clearTimeout(timer); card?.box.remove(); card = null; }
  const closeSoon = () => { clearTimeout(timer); timer = setTimeout(closeCard, CARD_STAYS); };
  // Not a link in an HTML signature: it is no link mark the card could edit.
  const linkOf = event => {
    const a = event.target.closest?.('.tiptap a[href]');
    return a && !a.closest(SIGNATURE_HTML_SELECTOR) ? a : null;
  };
  function act(action) {
    const { a } = card;
    const href = a.getAttribute('href') || '';
    closeCard();
    if (action === 'open') { post({ type: 'open', href }); return; }
    const editor = getEditor();
    const link = a.isConnected ? linkRangeAt(editor, editor.view.posAtDOM(a, 0)) : null;
    if (!link) return;
    if (action === 'edit') {
      // The host's link form edits the link the caret is in.
      editor.commands.setTextSelection({ from: link.from, to: link.to });
      post({ type: 'editLink', href: link.href, text: link.text });
      return;
    }
    (action === 'remove' ? removeLink : removeLinkWithText)(editor, link);
    editor.commands.focus();
  }
  function openCard(a) {
    closeCard();
    const href = a.getAttribute('href') || '';
    const row = (action, disabled) => {
      const button = element('button', { type: 'button', role: 'menuitem', 'data-link-action': action, class: action === 'removeWithText' ? 'danger' : null, disabled: disabled ? '' : null },
        icon(action, 14), t(`editor.link.${action}`));
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => act(action));
      return button;
    };
    const box = element('div', { class: 'floating card', role: 'menu', 'aria-label': href },
      element('div', { class: 'address', title: href }, href),
      row('open', !/^(https?:|mailto:)/i.test(href)), row('edit'), row('remove'), row('removeWithText'));
    box.addEventListener('mouseenter', () => clearTimeout(timer));
    box.addEventListener('mouseleave', closeSoon);
    card = { a, box };
    document.body.append(box);
    place(box, a.getBoundingClientRect());
  }
  document.addEventListener('mouseover', event => {
    const a = linkOf(event);
    if (!a || list) return;
    clearTimeout(timer);
    if (card?.a !== a) openCard(a);
  });
  document.addEventListener('mouseout', event => {
    const a = linkOf(event);
    if (a && !a.contains(event.relatedTarget)) closeSoon();
  });
  document.addEventListener('scroll', event => { if (event.target === document || event.target.contains?.(getEditor().view.dom)) closeCard(); }, true);

  return {
    onSlash, onSlashKey, closeCard,
    setWords(next) { words = { ...words, ...next }; if (slash) onSlash(slash); },
    /** Escape closes what floats first; true when it did. */
    escape() {
      if (list) return onSlashKey('escape');
      if (!card) return false;
      closeCard();
      return true;
    },
  };
}
