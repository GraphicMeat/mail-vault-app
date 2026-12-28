// The on-screen keyboard of a device frame (mobile.html). A frame has no keyboard of its own, so
// the phone's keyboard layout (phone.css `data-phone-keyboard`, `--phone-height`) would never
// show. This draws one while a text field has focus and reports the shorter viewport through the
// same watcher the phone uses, so the app moves exactly as it does there. The keys type.
import { watchPhoneViewport } from '../preview/phoneViewport';

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const typing = (node) => node?.isContentEditable
  || node?.tagName === 'TEXTAREA'
  || (node?.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|range|color|file)$/.test(node.type));

export function installDeviceKeyboard(root = document.documentElement) {
  const doc = root.ownerDocument;
  const viewport = Object.assign(new EventTarget(), { scale: 1, offsetTop: 0, height: window.innerHeight });
  const board = doc.createElement('div');
  board.className = 'demo-keyboard';
  board.hidden = true;
  board.setAttribute('aria-hidden', 'true');
  const key = (label, text, className = '') => `<button type="button" tabindex="-1" class="${className}" data-key="${text}">${label}</button>`;
  board.innerHTML = ROWS.map((row, index) => `<div>${index === 2 ? key('⌫', 'delete', 'wide') : ''}${[...row].map((c) => key(c, c)).join('')}</div>`).join('')
    + `<div>${key('space', ' ', 'space')}${key('return', 'return', 'wide')}</div>`;
  doc.body.appendChild(board);

  let pressed = false;
  const layout = () => {
    if (pressed) return;
    const open = typing(doc.activeElement);
    const search = doc.activeElement?.enterKeyHint === 'search';
    const enter = board.querySelector('[data-key="return"]');
    board.toggleAttribute('data-search', search);
    enter.textContent = search
      ? doc.activeElement.form?.querySelector('[type=submit]')?.getAttribute('aria-label') || 'Search'
      : 'return';
    board.hidden = !open;
    // About what iOS takes: 336pt upright, less on a short screen on its side.
    const height = open ? Math.min(336, Math.round(window.innerHeight * 0.45)) : 0;
    board.style.height = height + 'px';
    viewport.height = window.innerHeight - height;
    viewport.dispatchEvent(new Event('resize'));
  };
  // Keep the field's focus and caret: the press must not move focus to the key.
  board.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    const text = event.target.closest('[data-key]')?.dataset.key;
    if (!text) return;
    if (text === 'return' && doc.activeElement?.enterKeyHint === 'search' && doc.activeElement.form) {
      doc.activeElement.form.requestSubmit();
      return;
    }
    if (text === 'delete') doc.execCommand('delete');
    else if (text === 'return') doc.execCommand(doc.activeElement?.tagName === 'INPUT' ? 'insertText' : 'insertParagraph', false, '');
    else doc.execCommand('insertText', false, text);
  });
  // A phone moves focus after the finger lifts; a mouse moves it on the press. A keyboard that
  // moved then would slide the page away under the press, and the click would miss.
  const press = (down) => () => { pressed = down; if (!down) setTimeout(layout); };
  window.addEventListener('pointerdown', press(true), true);
  window.addEventListener('pointerup', press(false), true);
  window.addEventListener('pointercancel', press(false), true);
  doc.addEventListener('focusin', layout);
  // After the next field has taken focus, so moving between two fields keeps the keyboard up.
  doc.addEventListener('focusout', () => setTimeout(layout));
  window.addEventListener('resize', layout);
  watchPhoneViewport(viewport, root, { keyBar: 0 });
}
