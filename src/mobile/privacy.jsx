// Desktop's privacy mode on the phone: people's names, addresses and numbers masked with filler
// text ("xxxx", never a blur over the real text) on the list rows, the reader's header and the mail
// itself, for screen recordings and reading in public. Desktop's pure detector does the finding
// (utils/privacy/piiDetector.js, redactDom.js), so a fix there reaches both apps.
//
// Turning it on is Premium; keeping it is not. A lapse never switches it off, because that would
// unmask the screen in the middle of a recording (desktop's privacyStore rule). The choice is the
// phone's own (localStorage), like desktop's per-machine setting.
//
// Names: a party's name or address is masked whole wherever it shows (`kind` name or email);
// free text (subjects, previews, the mail) is masked where it names someone the dictionary knows:
// the phone's contacts (`mobile.contacts.top`), its accounts' names, and the open message's own
// parties (Viewer.jsx adds them). Addresses and phone numbers are found by pattern everywhere.
import React from 'react';
import { create } from 'zustand';
import { Shield, ShieldCheck } from 'lucide-react';
import { buildNameDictionary, EMPTY_DICTIONARY, maskString, maskText, unionDictionaries } from '../utils/privacy/piiDetector.js';
import { redactTree } from '../utils/privacy/redactDom.js';
import { daemonCall } from './transport.js';
import { useMobileStore } from './store.js';
import { openPaywall } from './premium.js';
import { useT } from './i18n.js';

const KEY = 'mv-privacy-mode';
const remembered = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };

let dict = EMPTY_DICTIONARY;
export const usePrivacy = create(() => ({ enabled: remembered(), version: 0 }));

/** Turns privacy mode on or off. 'premium' (and nothing changes) when turning on without Premium. */
export function setPrivacy(on, premium) {
  if (on && !premium) return 'premium';
  usePrivacy.setState({ enabled: Boolean(on) });
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* private browsing: this session only */ }
  return 'ok';
}

export const getPrivacyDict = () => dict;

/** Rebuilds the name dictionary from the phone's contacts, its accounts and `extra` people. */
export async function loadPrivacyNames(extra = []) {
  let lists = null;
  try { lists = await daemonCall('mobile.contacts.top', { accountId: null, limit: 200 }); } catch { /* the rest still counts */ }
  const names = [];
  for (const list of Object.values(lists || {})) if (Array.isArray(list)) for (const c of list) if (c?.name) names.push(c.name);
  for (const a of useMobileStore.getState().accounts || []) for (const n of [a?.name, a?.displayName]) if (n) names.push(n);
  for (const p of extra) if (p?.name) names.push(p.name);
  dict = buildNameDictionary({ names });
  usePrivacy.setState((s) => ({ version: s.version + 1 }));
}

/** The dictionary with a message's own parties on top (the open message is covered at once). */
export function withParties(base, parties) {
  const names = (parties || []).map((p) => p?.name).filter(Boolean);
  return names.length ? unionDictionaries(base, buildNameDictionary({ names })) : base;
}

/** `value` as privacy mode shows it: a name or address masked whole, free text where it names someone. */
export function maskValue(value, kind = 'text', d = dict) {
  if (value == null || value === '') return value;
  return kind === 'name' || kind === 'email' ? maskText(value) : maskString(value, d);
}

/** The mail with its people masked, before the frame is built (mailFrame.js cleans the result as any mail). */
export function redactMail({ html, text }, d = dict) {
  const out = {};
  if (typeof text === 'string') out.text = maskString(text, d);
  if (typeof html === 'string' && html.trim() !== '') {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    redactTree(doc.documentElement, d);
    out.html = `<!DOCTYPE html>${doc.documentElement.outerHTML}`;
  } else if (html != null) out.html = html;
  return out;
}

/** True while privacy mode masks; components re-render when it or the dictionary changes. */
export function usePrivacyOn() {
  return usePrivacy((s) => s.enabled);
}

/** `mask(value, kind)` for a component: the value itself while privacy mode is off. */
export function useMask() {
  const on = usePrivacy((s) => s.enabled);
  usePrivacy((s) => s.version);
  return on ? maskValue : (v) => v;
}

/** The drawer's switch, labelled like desktop's sidebar button; without Premium it opens the paywall. */
export function PrivacyToggle() {
  const t = useT();
  const on = usePrivacyOn();
  const Icon = on ? ShieldCheck : Shield;
  return (
    <button
      type="button"
      className="mv-folder"
      data-mv-privacy
      aria-pressed={on}
      aria-label={t('privacy.title')}
      title={t(on ? 'privacy.on' : 'privacy.off')}
      onClick={() => { if (setPrivacy(!on, useMobileStore.getState().premium.premium) === 'premium') openPaywall('privacyMode'); }}
    >
      <span className="mv-folder__icon"><Icon size={16} aria-hidden="true" /></span>
      <span className="mv-folder__name" aria-hidden="true">{t('privacy.title')}</span>
    </button>
  );
}
