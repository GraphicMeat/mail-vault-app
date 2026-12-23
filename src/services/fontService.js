// ── fontService — Google Fonts and Nerd Fonts on demand, the app's half ──
//
// The daemon downloads a catalogue family once and keeps it
// (`fonts.download` / `fonts.list` / `fonts.read` / `fonts.remove`,
// src-daemon/src/handlers/fonts.rs). This module asks it, follows its
// `font-download` events into a small store the picker renders, and loads a
// downloaded family into this window with `new FontFace(family, bytes)`: no
// URL reaches the page, so the CSP needs no font host.
//
// Every window has its own copy (each webview has its own document.fonts), and
// so has every mail frame: attachMailFonts registers the families a received
// mail is written in into its frame's own document, downloading a catalogue
// family it does not have yet unless tracker blocking is on.
// A mail or a piece of HTML only ever gets Google Fonts; a Nerd Font is the app's own text only.
//
// A preview (`previewFont`) is a download of its own, kept a week by the daemon and never listed
// as installed. It draws under a name of its own until `clearFontPreviews`.
// Nothing here throws at a caller that did not ask to download: a family that
// cannot load leaves the stack's fallback drawing.

import { create } from 'zustand';
import { listen } from '@tauri-apps/api/event';
import { daemonCall } from './daemonClient';
import { findGoogleFont } from '../utils/googleFonts';
import { findDownloadableFont } from '../utils/downloadableFonts';
import { fontSourcesOf, mailFontFamilies } from '../utils/mailFonts';

export const FONT_EVENT = 'font-download';
// A download whose outcome event was lost still settles: the list is re-read
// on a reconnect or a lag, and every so often while one is pending.
const POLL_MS = 15_000;

// A preview's key in `progress`, `errors` and `pending`; an install's is the family itself.
export const previewKey = family => `preview:${family}`;
/** The name a previewed family's faces are registered under in this window. */
export const previewFamily = family => `${family} preview`;

/**
 * installed: families downloaded whole; progress: `{done, total}` per family
 * downloading; errors: the last failure's code per family. Both hold previews
 * too, under `previewKey`.
 */
export const useFontStore = create(() => ({ installed: [], progress: {}, errors: {} }));

/** `{state: 'idle' | 'downloading' | 'ready' | 'failed', done?, total?, errorCode?}` */
export function fontStatus(state, family) {
  if (state.progress[family]) return { state: 'downloading', ...state.progress[family] };
  if (state.installed.includes(family)) return { state: 'ready' };
  if (state.errors[family]) return { state: 'failed', errorCode: state.errors[family] };
  return { state: 'idle' };
}

const without = (map, key) => {
  if (!(key in map)) return map;
  const { [key]: _gone, ...rest } = map;
  return rest;
};
const fontError = code => Object.assign(new Error(code), { code });

function markDownloading(family, done = 0, total = 0) {
  useFontStore.setState(s => ({ progress: { ...s.progress, [family]: { done, total } }, errors: without(s.errors, family) }));
}
function markReady(family, preview = false) {
  useFontStore.setState(s => (preview ? {
    progress: without(s.progress, previewKey(family)),
    errors: without(s.errors, previewKey(family)),
  } : {
    installed: s.installed.includes(family) ? s.installed : [...s.installed, family].sort(),
    progress: without(s.progress, family),
    errors: without(s.errors, family),
  }));
}
function markFailed(family, code) {
  useFontStore.setState(s => ({ progress: without(s.progress, family), errors: { ...s.errors, [family]: code } }));
}

// family or previewKey -> { family, preview, promise, resolve, reject, answered }
const pending = new Map();
let poll = null;
let listed = null;

function settle(key, error) {
  const entry = pending.get(key);
  if (!entry) return;
  pending.delete(key);
  if (!pending.size) { clearInterval(poll); poll = null; }
  if (error) entry.reject(error);
  else if (entry.preview) {
    void loadPreviewFaces(entry.family).then(ok => {
      if (ok) return entry.resolve();
      markFailed(key, 'E_FONT_INVALID');
      return entry.reject(fontError('E_FONT_INVALID'));
    });
  } else void loadFontFaces(entry.family).finally(() => entry.resolve());
}

function onEvent(payload) {
  const family = payload?.family;
  if (!findDownloadableFont(family)) return;
  const preview = !!payload.preview;
  const key = preview ? previewKey(family) : family;
  if (payload.state === 'downloading') markDownloading(key, payload.done || 0, payload.total || 0);
  else if (payload.state === 'ready') {
    markReady(family, preview);
    settle(key);
    // Downloaded in another window, for a font this one draws with.
    if (!preview && wanted.has(family)) void loadFontFaces(family);
  }
  else if (payload.state === 'failed') {
    const code = payload.errorCode || 'E_FONT_NETWORK';
    markFailed(key, code);
    settle(key, fontError(code));
  }
}

let wiring = null;
function wire() {
  if (!wiring) {
    wiring = (async () => {
      try {
        await listen(FONT_EVENT, e => onEvent(e.payload));
        await listen('daemon-reconnected', () => { void reconcile(); retryWanted(); });
        await listen('daemon-events-lagged', () => { void reconcile(); });
      } catch { /* no Tauri: nothing to hear */ }
    })();
  }
  return wiring;
}

function applyList(answer) {
  const installed = (answer?.fonts || []).map(font => font.family).filter(findDownloadableFont).sort();
  const downloading = [...(answer?.downloading || []).filter(findDownloadableFont),
    ...(answer?.previewing || []).filter(findDownloadableFont).map(previewKey)];
  useFontStore.setState(s => ({
    installed,
    progress: Object.fromEntries(downloading.map(family => [family, s.progress[family] || { done: 0, total: 0 }])),
  }));
  return { ready: [...installed, ...[...installed, ...(answer?.previews || [])].map(previewKey)], downloading };
}

/** Reads what the daemon holds and is downloading. `null` when it cannot say. */
export async function refreshFonts() {
  void wire();
  try {
    const answer = await daemonCall('fonts.list');
    applyList(answer);
    return answer;
  } catch {
    return null;
  }
}

async function reconcile() {
  if (!pending.size) return;
  let list;
  try { list = applyList(await daemonCall('fonts.list')); } catch { return; }
  for (const [key, entry] of [...pending]) {
    if (list.ready.includes(key)) { markReady(entry.family, entry.preview); settle(key); }
    // The daemon said it was downloading and no longer is, with no outcome
    // heard: it restarted, or the event was lost with a failure.
    else if (entry.answered && !list.downloading.includes(key)) {
      markFailed(key, 'E_FONT_NETWORK');
      settle(key, fontError('E_FONT_NETWORK'));
    }
  }
}

async function request(family, preview) {
  if (!findDownloadableFont(family)) throw fontError('E_FONT_UNKNOWN');
  const key = preview ? previewKey(family) : family;
  if (pending.has(key)) return pending.get(key).promise;
  await wire();
  if (pending.has(key)) return pending.get(key).promise;
  const entry = { family, preview, answered: false };
  entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }));
  pending.set(key, entry);
  // One already here answers `ready` at once: no spinner flash for it.
  if (!useFontStore.getState().installed.includes(family)) markDownloading(key);
  if (!poll) poll = setInterval(() => { void reconcile(); }, POLL_MS);

  let answer;
  try {
    answer = await daemonCall('fonts.download', preview ? { family, preview } : { family });
  } catch {
    answer = { state: 'failed', errorCode: 'E_FONT_NETWORK' };
  }
  if (answer?.state === 'downloading') entry.answered = true;
  else onEvent({ family, preview, state: answer?.state === 'ready' ? 'ready' : 'failed', errorCode: answer?.errorCode });
  return entry.promise;
}

/**
 * Downloads `family` once (the daemon answers at once for one it has) and
 * loads it into this window. Resolves when it is ready; rejects with an
 * Error whose `code` is the daemon's (`E_FONT_OFFLINE`, `E_FONT_NETWORK`, ...).
 */
export const downloadFont = family => request(family, false);

// family -> FontFace[]: the previews this window draws.
const previews = new Map();
// Up by one at each clear, so a preview still being read then is not registered after it.
let previewRound = 0;

/**
 * Has the daemon fetch `family` as a preview (at once for one it has, installed or previewed) and
 * registers it as `previewFamily(family)`. Rejects as `downloadFont` does.
 */
export const previewFont = async family => (previews.has(family) ? undefined : request(family, true));

async function loadPreviewFaces(family) {
  const round = previewRound;
  const read = await requestFaces({ family, preview: true });
  if (!read) return false;
  if (round !== previewRound || previews.has(family) || typeof FontFace !== 'function' || !document.fonts) return true;
  const made = read.map(face => new FontFace(previewFamily(family), face.data, face.descriptors));
  made.forEach(face => document.fonts.add(face));
  previews.set(family, made);
  return true;
}

/** Drops every previewed face and preview failure from this window. The files stay with the daemon. */
export function clearFontPreviews() {
  previewRound += 1;
  for (const faces of previews.values()) faces.forEach(face => document.fonts.delete(face));
  previews.clear();
  useFontStore.setState(s => ({ errors: Object.fromEntries(Object.entries(s.errors).filter(([key]) => !key.startsWith(previewKey('')))) }));
}

// family -> Promise<FontFace[] | null>; a failure is not kept.
const loaded = new Map();
// Every family this window asked to draw with. One that did not load (the
// daemon not up yet at launch, not downloaded yet) is asked again when the
// daemon connects, and when a download of it finishes.
const wanted = new Set();
// The family the app itself is set in.
let appFamily = null;

function retryWanted() {
  for (const family of wanted) if (!loaded.has(family)) void (family === appFamily ? loadAppFont(family) : loadFontFaces(family));
}

const bytesOf = base64 => Uint8Array.from(atob(base64), c => c.charCodeAt(0)).buffer;

// family -> Promise<{data: ArrayBuffer, descriptors}[] | null>: the decoded
// files, shared by this window and every mail frame (a thread of ten frames
// reads and decodes a family once). A failure is not kept.
const decoded = new Map();

async function requestFaces(params) {
  try {
    const answer = await daemonCall('fonts.read', params);
    const faces = (answer?.faces || []).map(face => ({
      data: bytesOf(face.data),
      descriptors: { weight: String(face.weight), style: face.style || 'normal', unicodeRange: face.unicodeRange },
    }));
    return faces.length ? faces : null;
  } catch {
    return null;
  }
}

function readFaces(family) {
  let read = decoded.get(family);
  if (!read) {
    read = requestFaces({ family });
    decoded.set(family, read);
    read.then(faces => { if (!faces && decoded.get(family) === read) decoded.delete(family); });
  }
  return read;
}

/**
 * Registers a downloaded family's faces in this window, once. `false` (never
 * a throw) when it is not in the catalogue, not downloaded, or the webview
 * has no FontFace.
 */
export function loadFontFaces(family) {
  if (!findDownloadableFont(family) || typeof FontFace !== 'function' || typeof document === 'undefined' || !document.fonts) {
    return Promise.resolve(false);
  }
  wanted.add(family);
  void wire();
  let faces = loaded.get(family);
  if (!faces) {
    faces = readFaces(family).then(read => {
      if (!read) return null;
      const made = read.map(face => new FontFace(family, face.data, face.descriptors));
      made.forEach(face => document.fonts.add(face));
      return made;
    }).catch(() => null);
    loaded.set(family, faces);
    faces.then(made => { if (!made) loaded.delete(family); });
  }
  return faces.then(made => !!made);
}

/**
 * The family the app is set in: loaded, or downloaded first when this device
 * does not hold it (settings brought from another one name it). A daemon that
 * cannot say yet is asked again when it connects.
 */
export async function loadAppFont(family) {
  appFamily = family;
  if (await loadFontFaces(family)) return;
  const answer = await refreshFonts();
  if (!answer || useFontStore.getState().installed.includes(family)) return;
  await downloadFont(family).catch(() => { /* the fallback draws; Settings shows the failure */ });
}

// The daemon's list, read once. A failed read (the daemon not up yet) is
// asked again next time rather than kept as "nothing installed".
function listOnce() {
  if (!listed) {
    const read = refreshFonts();
    listed = read;
    read.then(answer => { if (!answer && listed === read) listed = null; });
  }
  return listed;
}

// The first family a style names: the one the author chose.
const STYLE_FAMILY = /font-family\s*:\s*(?:&quot;|&#39;|["'])?([^,;"'&]+)/gi;

/** Loads every downloaded Google family a piece of HTML is drawn in. */
export async function loadFontFacesForHtml(html) {
  if (typeof html !== 'string' || !html.includes('font-family')) return;
  const families = [...new Set([...html.matchAll(STYLE_FAMILY)].map(m => m[1].trim()))].filter(findGoogleFont);
  if (!families.length) return;
  await listOnce();
  const { installed } = useFontStore.getState();
  await Promise.all(families.filter(family => installed.includes(family)).map(loadFontFaces));
}

/** Deletes a downloaded family, and its faces from this window. */
export async function removeFont(family) {
  if (!findDownloadableFont(family)) return false;
  let answer;
  try {
    answer = await daemonCall('fonts.remove', { family });
  } catch {
    return false;
  }
  if (answer?.errorCode) return false;
  const faces = await loaded.get(family);
  loaded.delete(family);
  decoded.delete(family);
  faces?.forEach(face => document.fonts.delete(face));
  wanted.delete(family);
  useFontStore.setState(s => ({ installed: s.installed.filter(f => f !== family), errors: without(s.errors, family) }));
  return true;
}

// Families a mail asked for whose download failed this session: asked once,
// so a font that cannot be fetched is not fetched again on every open. Offline
// is not a failure of the font; it is asked again.
const mailFailed = new Set();

export async function familyForMail(family, blocking) {
  if (useFontStore.getState().installed.includes(family)) return true;
  if (blocking() || mailFailed.has(family)) return false;
  try {
    await downloadFont(family);
    return true;
  } catch (e) {
    if (e?.code !== 'E_FONT_OFFLINE') mailFailed.add(family);
    return false;
  }
}

async function drawMailFonts(iframe, doc, blocking, onFonts) {
  try {
    const view = doc.defaultView;
    if (typeof view?.FontFace !== 'function' || !doc.fonts) return;
    const families = mailFontFamilies(...fontSourcesOf(doc));
    if (!families.length) return;
    await listOnce();
    const added = await Promise.all(families.map(async family => {
      if (!(await familyForMail(family, blocking))) return [];
      const read = await readFaces(family);
      // The srcDoc may have been replaced (or the frame removed) meanwhile.
      if (!read || iframe.contentDocument !== doc) return [];
      const faces = read.map(face => new view.FontFace(family, face.data, face.descriptors));
      faces.forEach(face => doc.fonts.add(face));
      return faces;
    }));
    const faces = added.flat();
    if (!faces.length || !onFonts) return;
    await Promise.all(faces.map(face => Promise.resolve(face.loaded).catch(() => null)));
    if (iframe.contentDocument === doc) onFonts();
  } catch { /* the stack's fallback draws */ }
}

/**
 * Draws a mail frame in the Google Fonts its mail chose: on every document the
 * frame loads (and the one it shows now), the catalogue families its rendered
 * styles name first are registered into that document's own fonts, downloaded
 * by the daemon first unless `blocking()` is true. `onFonts` runs once a
 * document's faces are in (text metrics changed). Returns a detach function.
 * All after load: opening a message never waits for a font.
 */
export function attachMailFonts(iframe, { blocking = () => false, onFonts } = {}) {
  if (!iframe) return () => {};
  const seen = new WeakSet();
  const run = () => {
    let doc;
    try { doc = iframe.contentDocument; } catch { return; }
    if (!doc || seen.has(doc) || doc.readyState === 'loading') return;
    seen.add(doc);
    void drawMailFonts(iframe, doc, blocking, onFonts);
  };
  iframe.addEventListener('load', run);
  run();
  return () => iframe.removeEventListener('load', run);
}
