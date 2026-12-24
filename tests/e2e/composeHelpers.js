/**
 * Shared helpers for the compose-window e2e specs.
 *
 * Harness facts these lean on (tests/e2e/helpers.js and the existing compose
 * specs are the references):
 *  - WebDriver never delivers Escape to the webview → `pressEscape()` dispatches
 *    a synthetic keydown. Character keys DO arrive (`browser.keys('c')` opens
 *    compose), so typing into the editor goes through `browser.keys`.
 *  - The editor toolbar acts on mousedown (so the editor keeps focus) —
 *    `.click()` on those buttons does nothing. Use `clickToolbar()`.
 *  - A native file drag cannot be driven through WebDriver, so `dropFiles()` /
 *    `dragFilesOver()` / `pasteFiles()` build a DataTransfer inside the page and
 *    dispatch the events themselves. That exercises the page's handlers (the
 *    code under test). The native half is one config line
 *    (tauri.conf.json `dragDropEnabled: false`) and is not provable here.
 *  - framer-motion exits never finish under the occluded E2E window → assert
 *    on state the app makes visible (attributes, counts, text), not on an
 *    animated element's absence.
 *  - `expect(value, 'message')` throws in this runner — one argument only.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pressKey } from './helpers.js';
import { appDataDir } from './mockImap.js';
import { isEmailSelector, pickEmail } from './emailSelectorHelpers.js';

export const MODAL = '[data-testid="compose-modal"]';
export const EDITOR = `${MODAL} .ProseMirror`;

// 1×1 transparent PNG — small enough to inline anywhere, a real image to the decoder.
export const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
export const PDF_STUB = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');

export const pngFile = (name = 'pixel.png') => ({ name, type: 'image/png', base64: PNG_1X1 });
export const pdfFile = (name = 'notes.pdf') => ({ name, type: 'application/pdf', base64: PDF_STUB });

// ---------------------------------------------------------------------------
// In-page DnD / clipboard tooling
// ---------------------------------------------------------------------------

/**
 * Install `window.__mvDnD` once per session. `browser.execute` serialises the
 * callback, so nothing from this module's scope is visible in the page — the
 * tools have to be defined inside the callback body.
 */
async function installDndTools() {
  await browser.execute(() => {
    if (window.__mvDnD) return;
    const toFile = (f) => {
      const bin = atob(f.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new File([bytes], f.name, { type: f.type });
    };
    const transfer = (files) => {
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(toFile(f));
      return dt;
    };
    // DragEvent's constructor honours `dataTransfer` in current WebKit; the
    // fallback defines it by hand for an engine that drops it.
    const fire = (el, type, dt, x, y) => {
      let ev = null;
      try {
        ev = new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt });
      } catch { ev = null; }
      if (!ev || !ev.dataTransfer) {
        ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
      }
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const point = (el, where) => {
      const r = el.getBoundingClientRect();
      if (where && typeof where === 'object') return { x: where.x, y: where.y };
      switch (where) {
        case 'top-left': return { x: r.left + 4, y: r.top + 4 };
        case 'bottom-right': return { x: r.right - 4, y: r.bottom - 4 };
        default: return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
    };
    window.__mvDnD = { transfer, fire, point };
  });
}

/**
 * Hover `files` over `selector`: dragenter + dragover, no drop. Returns
 * whether dragover was accepted (defaultPrevented).
 */
export async function dragFilesOver(selector, files, where = 'center') {
  await installDndTools();
  return browser.execute((sel, fs, wh) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false };
    const dt = window.__mvDnD.transfer(fs);
    const { x, y } = window.__mvDnD.point(el, wh);
    window.__mvDnD.fire(el, 'dragenter', dt, x, y);
    const accepted = window.__mvDnD.fire(el, 'dragover', dt, x, y);
    return { found: true, accepted };
  }, selector, files, where);
}

/** Leave `selector` with the drag still in progress (dragleave, no drop). */
export async function dragLeave(selector, files = [pngFile()]) {
  await installDndTools();
  return browser.execute((sel, fs) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const dt = window.__mvDnD.transfer(fs);
    const { x, y } = window.__mvDnD.point(el, 'center');
    window.__mvDnD.fire(el, 'dragleave', dt, x, y);
    return true;
  }, selector, files);
}

/**
 * Drop `files` on `selector` at `where` ('center' | 'top-left' |
 * 'bottom-right' | {x, y}): dragenter → dragover → drop, all on the same
 * element, the way WebKit sequences a real drop. Returns whether the drop was
 * claimed (defaultPrevented) — an unclaimed drop is what makes WebKit navigate
 * to the file.
 */
export async function dropFiles(selector, files, where = 'center') {
  await installDndTools();
  const result = await browser.execute((sel, fs, wh) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false };
    const dt = window.__mvDnD.transfer(fs);
    const { x, y } = window.__mvDnD.point(el, wh);
    window.__mvDnD.fire(el, 'dragenter', dt, x, y);
    window.__mvDnD.fire(el, 'dragover', dt, x, y);
    const claimed = window.__mvDnD.fire(el, 'drop', dt, x, y);
    return { found: true, claimed, x, y };
  }, selector, files, where);
  // FileReader + React state: give the handlers a beat to land.
  await browser.pause(400);
  return result;
}

/** Paste `files` into the editor as a clipboard event. */
export async function pasteFiles(files) {
  await installDndTools();
  const result = await browser.execute((sel, fs) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false };
    el.focus();
    const dt = window.__mvDnD.transfer(fs);
    let ev = null;
    try {
      ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
    } catch { ev = null; }
    if (!ev || !ev.clipboardData) {
      ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: dt });
    }
    el.dispatchEvent(ev);
    return { found: true, claimed: ev.defaultPrevented };
  }, EDITOR, files);
  await browser.pause(400);
  return result;
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

export const editorHtml = () => browser.execute((sel) => document.querySelector(sel)?.innerHTML ?? null, EDITOR);
export const editorText = () => browser.execute((sel) => document.querySelector(sel)?.innerText ?? null, EDITOR);
export const editorImages = () => browser.execute((sel) =>
  [...(document.querySelector(sel)?.querySelectorAll('img') || [])]
    .map((img) => ({ src: (img.getAttribute('src') || '').slice(0, 40), alt: img.getAttribute('alt') || '' })), EDITOR);

/**
 * Put `text` into the editor the way a keyboard would, as far as ProseMirror
 * can tell. `browser.keys()` is NOT that: under tauri-wd the key events drive
 * the app's shortcuts but never produce text in a contenteditable — the editor
 * stayed at its placeholder in every spec that typed this way (2026-08-21).
 * `execCommand('insertText')` goes through WebKit's editing pipeline
 * (beforeinput/input + DOM mutation), which ProseMirror reads back as a typed
 * transaction: undoable, grouped like typing. A plain-text paste is the
 * fallback for an engine that refuses the command.
 */
export async function typeInBody(text) {
  const result = await browser.execute((sel, value) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false };
    el.focus();
    // Caret at the end of the last block so the text appends.
    const last = el.lastElementChild || el;
    const range = document.createRange();
    range.selectNodeContents(last);
    range.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
    let ok = false;
    try { ok = document.execCommand('insertText', false, value); } catch { ok = false; }
    if (!ok) {
      const dt = new DataTransfer();
      dt.setData('text/plain', value);
      let ev = null;
      try { ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }); } catch { ev = null; }
      if (!ev || !ev.clipboardData) {
        ev = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clipboardData', { value: dt });
      }
      el.dispatchEvent(ev);
    }
    return { found: true, ok };
  }, EDITOR, text);
  if (!result.found) throw new Error(`typeInBody: no editor at ${EDITOR}`);
  await browser.pause(250);
  const now = await editorText();
  // The editor makes a paragraph of each line, and how many line breaks innerText writes between two
  // paragraphs is WebKit's: one on macOS 26, two on macOS 27. The lines and their order are the text.
  const lines = (s) => (s || '').replace(/\n+/g, '\n');
  if (!lines(now).includes(lines(text))) {
    throw new Error(
      `typeInBody: "${text}" never landed in the editor (execCommand ok=${result.ok}) — ` +
      `ProseMirror did not read the DOM change back. Editor holds ${JSON.stringify(now)}`,
    );
  }
}

/**
 * Press Enter (or Shift+Enter) in the editor. ProseMirror's keymap acts on
 * keydown and never checks isTrusted, and `browser.keys()` does not reach a
 * contenteditable under tauri-wd (see typeInBody). A key the keymap handled
 * has its default prevented, which is how a press that did nothing fails here
 * instead of three assertions later.
 */
export async function pressInBody(key, { shift = false } = {}) {
  const handled = await browser.execute((sel, k, withShift) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    el.focus();
    const event = new KeyboardEvent('keydown', { key: k, code: k, shiftKey: withShift, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  }, EDITOR, key, shift);
  if (handled === null) throw new Error(`pressInBody: no editor at ${EDITOR}`);
  if (!handled) throw new Error(`pressInBody: ProseMirror did not handle ${shift ? 'Shift+' : ''}${key}`);
  await browser.pause(150);
}

/** Focus the editor and select everything in it (ProseMirror follows the DOM selection). */
export async function selectAllInBody() {
  await browser.execute((sel) => {
    const el = document.querySelector(sel);
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  }, EDITOR);
  await browser.pause(150);
}

/** Press a toolbar button by its `title` prefix ('Bold', 'Undo', 'Insert Link', …). */
export async function clickToolbar(titlePrefix) {
  const hit = await browser.execute((sel, prefix) => {
    const btn = [...document.querySelectorAll(`${sel} button[title]`)]
      .find((b) => b.getAttribute('title').startsWith(prefix));
    if (!btn) return { found: false };
    const disabled = btn.disabled;
    btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    return { found: true, disabled, active: btn.className.includes('text-mail-accent') };
  }, MODAL, titlePrefix);
  await browser.pause(150);
  return hit;
}

export const toolbarState = (titlePrefix) => browser.execute((sel, prefix) => {
  const btn = [...document.querySelectorAll(`${sel} button[title]`)]
    .find((b) => b.getAttribute('title').startsWith(prefix));
  return btn ? { disabled: btn.disabled, active: btn.className.includes('text-mail-accent') } : null;
}, MODAL, titlePrefix);

// ---------------------------------------------------------------------------
// Fields, attachments, modal state
// ---------------------------------------------------------------------------

/** Set a React-controlled input/select by data-testid (value setter + input/change). */
export async function setField(testid, value) {
  if (await isEmailSelector(`[data-testid="${testid}"]`)) return pickEmail(`[data-testid="${testid}"]`, value);
  const ok = await browser.execute((id, v) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return false;
    const proto = el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, testid, String(value));
  await browser.pause(150);
  return ok;
}

// A recipient field (chips) keeps its whole comma-joined string in data-value;
// its input only holds the draft being typed.
export const fieldValue = (testid) => browser.execute((id) => {
  const el = document.querySelector(`[data-testid="${id}"]`);
  return el?.dataset?.value ?? el?.value ?? null;
}, testid);

/** Press a key inside a field (keydown only — enough for the form's Enter/Shift+Enter handling). */
export async function keyInField(testid, key, init = {}) {
  await browser.execute((id, k, extra) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    el?.focus();
    el?.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
  }, testid, key, init);
  await browser.pause(200);
}

export const attachments = () => browser.execute(() =>
  [...document.querySelectorAll('[data-testid="compose-attachment"]')].map((el) => el.dataset.filename));

export async function removeAttachment(filename) {
  const ok = await browser.execute((name) => {
    const row = [...document.querySelectorAll('[data-testid="compose-attachment"]')]
      .find((el) => el.dataset.filename === name);
    const btn = row?.querySelector('button[title="Remove attachment"]');
    if (!btn) return false;
    btn.click();
    return true;
  }, filename);
  await browser.pause(150);
  return ok;
}

/** Attach through the paperclip's hidden input (what the "Attach files" button drives). */
export async function attachViaInput(files) {
  await installDndTools();
  const ok = await browser.execute((fs) => {
    const input = document.querySelector('[data-testid="compose-attach-input"]');
    if (!input) return false;
    input.files = window.__mvDnD.transfer(fs).files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, files);
  await browser.pause(400);
  return ok;
}

/**
 * What sticks out of the compose window: the attachment chip's right edge
 * against the modal's, and every element inside the modal that scrolls (or
 * would show) sideways. An unbounded chip widens its strip and everything up
 * to the nearest scroller, so the strip alone never shows it.
 */
export const composeOverflow = () => browser.execute((sel) => {
  const modal = document.querySelector(sel);
  const chip = modal?.querySelector('[data-testid="compose-attachment"]');
  if (!chip) return { found: false };
  const sideways = [...modal.querySelectorAll('*'), modal]
    .filter((el) => el.scrollWidth > el.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(el).overflowX))
    .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ').slice(0, 3).join('.')} ${el.scrollWidth}>${el.clientWidth}`);
  return {
    found: true,
    chipPastModal: Math.round(chip.getBoundingClientRect().right - Math.min(modal.getBoundingClientRect().right, window.innerWidth)),
    sideways,
  };
}, MODAL);

export const modalCount = () => browser.execute((sel) => document.querySelectorAll(sel).length, MODAL);
export const modalOpen = () => browser.execute((sel) => {
  const m = document.querySelector(sel);
  return !!m && m.offsetHeight > 0;
}, MODAL);
export const modalAttr = (name) => browser.execute((sel, n) =>
  document.querySelector(sel)?.getAttribute(n) ?? null, MODAL, name);
export const modalTitle = () => browser.execute((sel) =>
  document.querySelector(`${sel} h2`)?.textContent.trim() ?? null, MODAL);
export const testidPresent = (testid) => browser.execute((id) => {
  const el = document.querySelector(`[data-testid="${id}"]`);
  return !!el && el.offsetHeight > 0;
}, testid);
export const testidText = (testid) => browser.execute((id) =>
  document.querySelector(`[data-testid="${id}"]`)?.textContent.trim() ?? null, testid);
/**
 * Body text of the quoted original. In the app window it is a read-only thread
 * with the replied message open, and only the open message renders a body: an
 * HTML one in a same-origin frame (read its document), a plain-text one in
 * `.email-plain-body`. Folded rows' snippets and the header are never read, so
 * the wrong message open cannot pass. The detached window shows one frame.
 * Null until a body has loaded.
 */
export const quotedText = () => browser.execute(() => {
  const box = document.querySelector('[data-testid="compose-quoted"]');
  return box?.querySelector('iframe')?.contentDocument?.body?.textContent.trim()
    || box?.querySelector('.email-plain-body')?.textContent.trim()
    || null;
});

/**
 * The in-app pane's own header for the quoted original: the thread's subject
 * (its h1) and the open message's sender line, as text. The pane is a
 * read-only thread, so these carry what the old quote's "From:/Subject:" block
 * did. Nulls until the pane has rendered.
 */
export const quotedHeader = () => browser.execute(() => {
  const box = document.querySelector('[data-testid="compose-quoted"]');
  const senders = [...(box?.querySelectorAll('[data-testid="sender-header"]') || [])];
  return {
    subject: box?.querySelector('h1')?.textContent.trim() ?? null,
    sender: senders.map(el => el.textContent).join('\n') || null,
  };
});

/** Click a button inside the modal (or inside `scope`) by its exact trimmed text. */
export async function clickButtonText(text, scope = MODAL) {
  const ok = await browser.execute((sel, wanted) => {
    const root = sel ? document.querySelector(sel) : document;
    if (!root) return false;
    for (const btn of root.querySelectorAll('button')) {
      if (btn.offsetHeight > 0 && btn.textContent.trim() === wanted) { btn.click(); return true; }
    }
    return false;
  }, scope, text);
  await browser.pause(250);
  return ok;
}

/** Click a button inside the modal by its `title` attribute. */
export async function clickButtonTitle(title, scope = MODAL) {
  const ok = await browser.execute((sel, wanted) => {
    const root = sel ? document.querySelector(sel) : document;
    const btn = root?.querySelector(`button[title="${wanted}"]`);
    if (!btn || btn.offsetHeight === 0) return false;
    btn.click();
    return true;
  }, scope, title);
  await browser.pause(250);
  return ok;
}

/** Click the translucent backdrop (outside the modal box). */
export async function clickBackdrop() {
  await browser.execute((sel) => {
    const backdrop = document.querySelector(sel)?.parentElement;
    if (!backdrop) return;
    const r = backdrop.getBoundingClientRect();
    const at = { clientX: r.left + 8, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
    // The mousedown is load-bearing, not decoration: the modal only treats a
    // click as "clicked away" when the gesture also STARTED on the backdrop,
    // which is what keeps a text selection dragged out of the window from
    // dismissing it. A click with no press behind it is not a gesture a mouse
    // can produce.
    backdrop.dispatchEvent(new MouseEvent('mousedown', at));
    backdrop.dispatchEvent(new MouseEvent('mouseup', at));
    backdrop.dispatchEvent(new MouseEvent('click', at));
  }, MODAL);
  await browser.pause(300);
}

/**
 * Escape as the app sees it. WebDriver's Escape never reaches the webview, so
 * dispatch on the focused element (bubbles to document + window, where every
 * compose Escape handler lives).
 */
export async function pressEscape() {
  await browser.execute(() => {
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true,
    }));
  });
  await browser.pause(300);
}

// ---------------------------------------------------------------------------
// Bubbles / outbox
// ---------------------------------------------------------------------------

export const bubbles = () => browser.execute(() =>
  [...document.querySelectorAll('[data-testid="compose-bubble"]')]
    .map((b) => (b.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean)));

export async function clickBubble(index = 0) {
  const ok = await browser.execute((i) => {
    const b = document.querySelectorAll('[data-testid="compose-bubble"]')[i]?.querySelector('[role="button"]');
    if (!b) return false;
    b.click();
    return true;
  }, index);
  await browser.pause(400);
  return ok;
}

/** The bubble's X. A draft with words in it comes back to ask (compose-discard-dialog); `discard` answers. */
export async function closeBubble(index = 0, { discard = false } = {}) {
  const ok = await browser.execute((i) => {
    const b = document.querySelectorAll('[data-testid="compose-bubble"]')[i];
    const btn = b?.querySelector('button');
    if (!btn) return false;
    btn.click();
    return true;
  }, index);
  await browser.pause(300);
  if (!ok || !discard) return ok;
  await browser.waitUntil(() => testidPresent('compose-discard-dialog'), { timeout: 10_000, timeoutMsg: 'The bubble X did not ask' });
  return clickButtonText('Discard', '[data-testid="compose-discard-dialog"]');
}

export const outboxStatuses = () => browser.execute(() =>
  [...document.querySelectorAll('[data-testid^="outbox-bubble-"]')]
    .map((el) => el.getAttribute('data-testid').replace('outbox-bubble-', '')));

/** Store-side outbox state — the DOM bubble may still be animating. */
export const outboxItems = () => browser.execute(() =>
  (window.__MAIL_STORE__.getState().outboxItems || []).map(({ id, status, error }) => ({ id, status, error })));

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/**
 * Tear everything compose-related down without going through any animation:
 * close each modal through its own Close button (confirming the discard dialog
 * when it appears), close every bubble, then clear pending/outbox sends in the
 * store — the outbox buttons RESTORE the draft, which is not a cleanup.
 */
export async function closeComposeHard() {
  // A bubble's X brings its window back to ask: open them all first.
  await browser.execute(() => {
    for (const b of document.querySelectorAll('[data-testid="compose-bubble"]')) b.querySelector('button')?.click();
  });
  await browser.pause(300);
  for (let i = 0; i < 8; i++) {
    const closed = await browser.execute((sel) => {
      const modal = document.querySelector(sel);
      if (!modal || modal.offsetHeight === 0) return false;
      modal.querySelector('[data-testid="compose-discard"]')?.click();
      return true;
    }, MODAL);
    if (!closed) break;
    await browser.pause(200);
    await browser.execute(() => {
      const dialog = document.querySelector('[data-testid="compose-discard-dialog"]');
      for (const btn of dialog?.querySelectorAll('button') || []) {
        if (btn.textContent.trim() === 'Discard') btn.click();
      }
    });
    await browser.pause(200);
  }
  await browser.execute(() => {
    const s = window.__MAIL_STORE__?.getState?.();
    if (!s) return;
    for (const p of s.pendingSends || []) s.cancelPendingSend?.(p.id);
    for (const item of s.outboxItems || []) s.dismissOutbox?.(item.id);
  });
  await browser.pause(300);
}

/** Start from a clean slate and open a new compose window. */
export async function openComposeFresh() {
  await closeComposeHard();
  await pressKey('c');
  try {
    await browser.waitUntil(modalOpen, { timeout: 10_000, interval: 200 });
  } catch {
    const why = await browser.execute(() => {
      const name = (el) => el && `<${el.tagName.toLowerCase()} ${[...el.attributes].map((a) => `${a.name}="${a.value.slice(0, 60)}"`).join(' ')}>`;
      return {
        focus: name(document.activeElement),
        layers: [...document.querySelectorAll('[aria-modal="true"], [role="dialog"], [role="alertdialog"]')].map(name),
        shortcuts: window.__SETTINGS_STORE__?.getState().keyboardShortcutsEnabled,
      };
    });
    throw new Error(`compose modal did not open on "c": ${JSON.stringify(why)}`);
  }
  await browser.pause(300);
}

/** Wait for a compose window of its own next to main; resolves with its handle. */
export async function waitForNativeCompose(mainHandle, timeoutMsg) {
  await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 2, {
    timeout: 15_000, interval: 200, timeoutMsg,
  });
  return (await browser.getWindowHandles()).find((handle) => handle !== mainHandle);
}

/**
 * openComposeFresh once Compose opens in a window of its own: `c` opens a
 * second native window. Waits on the window handle, never on `modalOpen`: the
 * hidden modal that hands the draft over still has a height.
 */
export async function openComposeFreshNative(mainHandle) {
  await closeComposeHard();
  await pressKey('c');
  return waitForNativeCompose(mainHandle, 'compose did not open a window of its own on "c"');
}

/** True while main shows a compose over the mail; one handing its draft to a window is hidden. */
export const inlineComposeShown = () => browser.execute((sel) =>
  [...document.querySelectorAll(sel)].some((m) => getComputedStyle(m).visibility !== 'hidden'), MODAL);

/**
 * Close the native compose window in focus (its draft returns to main as a
 * bubble), then wait until main takes a shortcut again: one window left, and
 * no modal still handing a draft over, which swallows every key while mounted.
 */
export async function closeNativeCompose(mainHandle) {
  await browser.closeWindow();
  await browser.switchToWindow(mainHandle);
  try {
    await browser.waitUntil(async () => (await browser.getWindowHandles()).length === 1, { timeout: 15_000, interval: 200 });
  } catch {
    const left = (await browser.getWindowHandles()).find((handle) => handle !== mainHandle);
    await browser.switchToWindow(left);
    const shows = await browser.execute(() => (document.body.innerText || '').replace(/\s*\n\s*/g, ' | ').slice(0, 600));
    await browser.switchToWindow(mainHandle);
    throw new Error(`the native compose window did not close; it shows: ${shows}`);
  }
  await browser.waitUntil(() => browser.execute((sel) => !document.querySelector(`${sel}[aria-busy="true"]`), MODAL), {
    timeout: 10_000, interval: 200, timeoutMsg: 'main still holds the modal that handed its draft to a window',
  });
}

// ---------------------------------------------------------------------------
// The staged .eml on disk — what compose actually hands to the wire
// ---------------------------------------------------------------------------
//
// A real Send builds the MIME and stages a `.eml` under
// `Maildir/<accountId>/Sent/cur/` BEFORE it reaches SMTP. That staged file is
// the one end-to-end proof of what left the compose window — and it is only
// observable while the send has not succeeded, so every case that reads it
// addresses `SEND_REFUSED_TO` (mockImap.js) and lets the send fail.

export const sentDir = (accountId) =>
  join(appDataDir(browser.testDataDir), 'Maildir', accountId, 'Sent', 'cur');

export const listSent = (accountId) => {
  const dir = sentDir(accountId);
  return existsSync(dir) ? readdirSync(dir) : [];
};

/** Every mailbox the vault holds for this account — names the layer when Sent is empty. */
export const vaultTree = (accountId) => {
  const root = join(appDataDir(browser.testDataDir), 'Maildir', accountId);
  if (!existsSync(root)) return `<no Maildir for ${accountId} at ${root}>`;
  return JSON.stringify(readdirSync(root));
};

/** Click the real Send button (submit) — not the form, so the disabled state counts. */
export const clickSend = () => browser.execute(() => {
  const btn = document.querySelector('[data-testid="compose-send"]');
  if (!btn || btn.disabled) return false;
  btn.click();
  return true;
});

/**
 * Wait for the `.eml` this send staged and return its raw text.
 *
 * Matched on the unique subject rather than "some new file": a file that
 * exists is not necessarily written through, and sibling cases stage into the
 * same directory.
 */
export async function readStagedEml(accountId, before, subject) {
  let raw = null;
  try {
    await browser.waitUntil(() => {
      for (const name of listSent(accountId)) {
        if (before.has(name)) continue;
        let text = '';
        try {
          text = readFileSync(join(sentDir(accountId), name), 'utf8');
        } catch { continue; }
        if (text.includes(subject)) { raw = text; return true; }
      }
      return false;
    }, {
      timeout: 30_000,
      interval: 500,
      timeoutMsg: `no staged .eml for "${subject}" appeared in ${sentDir(accountId)}`,
    });
  } catch {
    throw new Error(
      `Send never staged a .eml for "${subject}" in ${sentDir(accountId)} — the ` +
      `compose flow died before maildir_store (build_mime failure, or the Sent ` +
      `mailbox resolved elsewhere). Dir holds ${JSON.stringify(listSent(accountId))}; ` +
      `account mailboxes: ${vaultTree(accountId)}`,
    );
  }
  return raw;
}

/**
 * Undo quoted-printable soft line breaks before searching the body.
 * lettre picks QP for any part with a line >= 76 chars, and a soft break can
 * land in the middle of a token — a raw substring search would then quietly
 * report the wrong answer.
 */
export const flatten = (raw) => raw.replace(/=\r?\n/g, '');

/**
 * Wait for the outbox to report a failed send.
 *
 * Only a send addressed to `SEND_REFUSED_TO` fails now — the mock SMTP server
 * delivers everything else. A case that wants this waiter has to ask for the
 * refusal on its To line.
 */
export async function waitForOutboxError(subject) {
  try {
    await browser.waitUntil(async () => (await outboxItems()).some((i) => i.status === 'error'), {
      timeout: 90_000,
      interval: 1000,
      timeoutMsg: `outbox never reported an error for "${subject}"`,
    });
  } catch {
    throw new Error(
      `The send of "${subject}" never reported an error. The mock SMTP server ` +
      `only refuses SEND_REFUSED_TO — check the To line: any other recipient ` +
      `is DELIVERED now. Items: ${JSON.stringify(await outboxItems())}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Tauri / store access
// ---------------------------------------------------------------------------

/**
 * `browser.execute()` serialises the return value before a Promise settles, so
 * a Tauri invoke has to go through the execute/async endpoint.
 */
export function invoke(cmd, args) {
  return browser.executeAsync((c, a, done) => {
    window.__TAURI__.core.invoke(c, a)
      .then((r) => done({ ok: true, value: r }))
      .catch((e) => done({ ok: false, error: String((e && e.message) || e) }));
  }, cmd, args);
}

export const settingsCall = (method, ...args) => browser.execute((m, a) => {
  const r = window.__SETTINGS_STORE__.getState()[m](...a);
  return r === undefined ? null : JSON.parse(JSON.stringify(r));
}, method, args);

export const mailStoreSet = (patch) => browser.execute((p) => {
  window.__MAIL_STORE__.setState(p);
  return true;
}, patch);

export const firstAccount = () => browser.execute(() => {
  const a = window.__MAIL_STORE__.getState().accounts[0];
  return a ? JSON.parse(JSON.stringify(a)) : null;
});

// ---------------------------------------------------------------------------
// Selection drags, and the local Drafts vault
// ---------------------------------------------------------------------------

/**
 * A text drag-selection that starts inside the modal and releases on the
 * backdrop — what a user does when they sweep past the window edge to select
 * a line.
 *
 * The event sequence is the browser's, not an invention: `click` is dispatched
 * on the nearest common ancestor of the mousedown and mouseup targets, so a
 * press inside the modal released over the backdrop fires `click` ON THE
 * BACKDROP. The modal's own `onClick` stopPropagation never runs — the event
 * is not dispatched inside it at all.
 */
export async function dragSelectOntoBackdrop(startSelector = EDITOR) {
  const done = await browser.execute((start, modalSel) => {
    const from = document.querySelector(start);
    const backdrop = document.querySelector(modalSel)?.parentElement;
    if (!from || !backdrop) return false;
    const r = backdrop.getBoundingClientRect();
    const out = { clientX: r.left + 8, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
    from.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    backdrop.dispatchEvent(new MouseEvent('mousemove', out));
    backdrop.dispatchEvent(new MouseEvent('mouseup', out));
    backdrop.dispatchEvent(new MouseEvent('click', out));
    return true;
  }, startSelector, MODAL);
  if (!done) throw new Error(`dragSelectOntoBackdrop: no element at ${startSelector} or no backdrop`);
  await browser.pause(400);
}

/** The account's local Drafts vault — where the autosaved draft has to land. */
export const draftsDir = (accountId) =>
  join(appDataDir(browser.testDataDir), 'Maildir', accountId, 'Drafts', 'cur');

export const listDrafts = (accountId) => {
  const dir = draftsDir(accountId);
  return existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith('.')) : [];
};

/** Raw text of every .eml in the account's local Drafts vault. */
export const readDrafts = (accountId) =>
  listDrafts(accountId).map((name) => readFileSync(join(draftsDir(accountId), name), 'utf8'));

/** The Drafts index entries for a mailbox, read from the app's custody store (the metadata the Drafts list renders from). */
export async function localIndex(accountId, mailbox) {
  const r = await invoke('daemon_rpc', { method: 'local_index_read', params: { accountId, mailbox } });
  // A store that is closed or would not open answers with an error. Swallowing
  // it would turn every `.not.toContain` assertion green against nothing.
  if (!r.ok) throw new Error(`local_index_read failed for ${accountId}/${mailbox}: ${r.error}`);
  return r.value ? JSON.parse(r.value) : [];
}

/**
 * Everything the app wrote for one draft: its index entry and the raw bytes of
 * its .eml, base64'd the way `maildir_store` takes them back.
 *
 * Nothing here is a fixture — the .eml is whatever `smtp_build_draft_mime`
 * actually produced, so a spec that puts it back is not asserting against a
 * hand-written MIME that can drift away from the real one.
 */
export async function snapshotDraft(accountId, subject) {
  const entries = await localIndex(accountId, 'Drafts');
  const entry = entries.find((e) => e.subject === subject);
  if (!entry) {
    throw new Error(
      `No local-index entry for draft "${subject}" in ${accountId} — index holds ` +
      JSON.stringify(entries.map((e) => e.subject)),
    );
  }
  const name = listDrafts(accountId).find((f) =>
    flatten(readFileSync(join(draftsDir(accountId), f), 'utf8')).includes(subject));
  if (!name) {
    throw new Error(`Draft "${subject}" is indexed for ${accountId} but has no .eml in ${draftsDir(accountId)}`);
  }
  return { entry, rawBase64: readFileSync(join(draftsDir(accountId), name)).toString('base64') };
}

/**
 * Put a snapshotted draft back into the vault with no compose window owning it
 * — the state the app boots into when a draft outlives the session that wrote
 * it. Bytes and index entry are the originals, so this reconstructs a restart
 * rather than imitating one.
 */
export async function restoreDraft(accountId, { entry, rawBase64 }) {
  // Task 2.8 (maildir_store) and Task 2.9b (local_index_append): both live in
  // the daemon now, so both go through daemon_rpc under their own name.
  const stored = await invoke('daemon_rpc', {
    method: 'maildir_store',
    params: {
      accountId,
      mailbox: 'Drafts',
      uid: entry.uid,
      rawSourceBase64: rawBase64,
      flags: ['archived', 'seen', 'draft'],
    },
  });
  if (!stored.ok) throw new Error(`maildir_store failed re-seeding draft ${entry.uid}: ${stored.error}`);
  const indexed = await invoke('daemon_rpc', {
    method: 'local_index_append',
    params: { accountId, mailbox: 'Drafts', entriesJson: JSON.stringify([entry]) },
  });
  if (!indexed.ok) throw new Error(`local_index_append failed re-seeding draft ${entry.uid}: ${indexed.error}`);
}

/**
 * Wait for the autosave to put `subject` in the account's local Drafts vault.
 * Returns the raw .eml text.
 */
export async function waitForLocalDraft(accountId, subject, timeout = 15_000) {
  let raw = null;
  try {
    await browser.waitUntil(() => {
      raw = readDrafts(accountId).find((text) => flatten(text).includes(subject)) || null;
      return !!raw;
    }, { timeout, interval: 300, timeoutMsg: 'not yet' });
  } catch {
    throw new Error(
      `No autosaved draft for "${subject}" in ${draftsDir(accountId)} — ` +
      `dir holds ${JSON.stringify(listDrafts(accountId))}; ` +
      `account mailboxes: ${vaultTree(accountId)}`,
    );
  }
  return raw;
}


/** Real daemon calls used to inspect native compose state and seed crash boundaries. */
export async function nativeComposeRpc(method, params = {}) {
  const result = await invoke('daemon_rpc', { method, params });
  if (!result.ok) throw new Error(`${method}: ${result.error}`);
  return result.value;
}

export async function persistedComposeData(subject) {
  let data;
  await browser.waitUntil(async () => {
    const settings = await nativeComposeRpc('settings.get', { keys: ['mailvault-compose-session'] });
    data = (settings.values['mailvault-compose-session'] || []).map(window => window.snapshot || window.initialData)
      .find(snapshot => snapshot?.subject === subject);
    return Boolean(data?._draftId && data._draftContent && data._draftRevision === data._draftAcceptedRevision);
  }, { timeout: 15_000, interval: 200, timeoutMsg: `Complete compose session for ${subject} did not reach native settings` });
  return data;
}
