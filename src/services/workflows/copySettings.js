// ── workflows/copySettings: this device's settings to another by QR code, without its accounts ──
//
// The same on the computer and the phone: both keep their settings in the shared stores. The
// daemon (on the phone the engine) adds what only it holds (tags, custom fields, saved views, Auto
// Tag rules, contacts, the AI key), seals the bundle and draws the code, `transfer.settings_qr`;
// it opens a scanned one, `transfer.settings_open`, and nothing is applied until the person saw
// what each part would do (`reviewSettings`) and chose. An account is matched by its address.
// Never log a password, a frame or a bundle.

import { daemonCall } from '../daemonClient';
import { PER_ACCOUNT_MAPS, collectSettings, applySettings } from '../transfer/settingsTransfer';
import { pictureFitter } from '../transfer/phonePictures';
import { useSettingsStore } from '../../stores/settingsStore';

const emailKey = email => String(email || '').trim().toLowerCase();
const nonEmpty = value => Object.keys(value || {}).length > 0;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// What "Signatures and sender names" is, of an account's settings; the other maps are its look,
// group, folders and notifications.
const SENDER_MAPS = ['signatures', 'displayNames', 'sendAsAddresses', 'aliases', 'dismissedAliases'];
const LOOK_MAPS = [...PER_ACCOUNT_MAPS.filter(key => !SENDER_MAPS.includes(key)), 'folderIconColors', 'accountGroupColors', 'accountGroupIcons', 'notificationSettings'];
// Settings that name saved views by id.
const VIEW_MAPS = ['viewOverrides', 'viewNotifications'];
const VIEW_SETTINGS = ['hideViewMailViews', ...VIEW_MAPS];

/** Only what this device keeps, and never whether notifications are on: the system asks for that. */
async function portable(appSettings) {
  const { notificationSettings, ...rest } = appSettings;
  const { enabled: _enabled, ...notifications } = notificationSettings || {};
  const out = { ...rest, notificationSettings: notifications };
  if (!import.meta.env.ARIA_PHONE) return out;
  const { phoneSettings } = await import('../../preview/storage');
  return phoneSettings(out);
}

async function smallerPictures(bundle) {
  const own = bundle.accountSettings;
  const signatures = [...Object.values(own.signatures), ...Object.values(own.aliases).flat().map(alias => alias?.signature)].filter(sig => sig?.html);
  const brand = bundle.appSettings.socialExport?.brandImage;
  const fit = await pictureFitter([...signatures.map(sig => sig.html), ...Object.values(own.accountImages), brand]);
  const signed = sig => (sig?.html ? { ...sig, html: fit(sig.html) } : sig);
  const map = (values, change) => Object.fromEntries(Object.entries(values).map(([id, value]) => [id, change(value)]));
  return {
    ...bundle,
    accountSettings: {
      ...own,
      signatures: map(own.signatures, signed),
      aliases: map(own.aliases, list => (list || []).map(alias => (alias?.signature ? { ...alias, signature: signed(alias.signature) } : alias))),
      accountImages: map(own.accountImages, fit),
    },
    ...(brand ? { appSettings: { ...bundle.appSettings, socialExport: { ...bundle.appSettings.socialExport, brandImage: fit(brand) } } } : {}),
  };
}

/** The settings of `accounts` and the app, sealed: `{ frames: [svg], count, leftOut: [kind] }`. */
export async function settingsQr({ password, accounts }) {
  const settings = collectSettings(accounts.map(a => a.id));
  const bundle = await smallerPictures({
    accounts: accounts.map(({ id, email }) => ({ id, email })),
    ...settings,
    appSettings: await portable(settings.appSettings),
  });
  return daemonCall('transfer.settings_qr', { password, bundle });
}

/** The bundle of a scanned code; throws with the daemon's `E_*` text. Changes nothing here. */
export async function openSettingsCode({ password, frames }) {
  return daemonCall('transfer.settings_open', { password, frames });
}

/** `{ map: { <id there>: <id here> }, missing: [address] }` for the accounts of `bundle`. */
function matchAccounts(bundle, accounts) {
  const here = new Map(accounts.map(a => [emailKey(a.email), a.id]));
  const map = {};
  const missing = [];
  for (const { id, email } of bundle.accounts || []) {
    const found = here.get(emailKey(email));
    if (found) map[id] = found;
    else missing.push(email);
  }
  return { map, missing };
}

const newTemplates = (theirs, own) => (theirs || []).filter(tpl => tpl && typeof tpl.body === 'string'
  && !own.some(mine => mine.name === tpl.name && mine.body === tpl.body));

/**
 * What a scanned code holds for this device: `{ parts, missing }`. Each part `{ id, count, replaces }`:
 * `templates`, `views` (with tags, fields and rules) and `contacts` only add; `signatures` and
 * `accounts` name the addresses whose own settings here would be replaced, and `app` replaces the
 * look and behaviour (`replaces: true`). A part with nothing in it is left out.
 */
export function reviewSettings(bundle, accounts) {
  const s = useSettingsStore.getState();
  const { map, missing } = matchAccounts(bundle, accounts);
  const own = bundle.accountSettings || {};
  const emails = new Map(accounts.map(a => [a.id, a.email]));
  const notify = own.notificationSettings?.accounts || {};
  const mapOf = (settings, key) => (key === 'notificationSettings' ? settings.notificationSettings?.accounts : settings[key]) || {};
  // Which accounts here have something of `keys` in the code, and which of those lose their own.
  const touched = keys => {
    const has = [];
    const replaces = [];
    for (const [there, id] of Object.entries(map)) {
      const given = keys.filter(key => mapOf(own, key)[there] !== undefined);
      if (!given.length) continue;
      has.push(id);
      const lost = given.some(key => {
        const mine = mapOf(s, key)[id];
        if (mine === undefined || same(mine, mapOf(own, key)[there])) return false;
        // Aliases join the ones here; only one under the same address changes.
        return !['aliases', 'dismissedAliases'].includes(key);
      });
      if (lost) replaces.push(emails.get(id));
    }
    return { count: has.length, replaces };
  };
  const config = bundle.appConfig || {};
  const views = ['tags', 'fields', 'views', 'autoTagRules'].reduce((n, key) => n + (config[key]?.length || 0), 0);
  const look = touched([...PER_ACCOUNT_MAPS.filter(key => !SENDER_MAPS.includes(key)), 'notificationSettings']);
  const { emailTemplates: _templates, ...app } = bundle.appSettings || {};
  const parts = [
    { id: 'templates', count: newTemplates(bundle.appSettings?.emailTemplates, s.emailTemplates || []).length, replaces: [] },
    { id: 'signatures', ...touched(SENDER_MAPS) },
    { id: 'views', count: views, replaces: [] },
    { id: 'contacts', count: (config.contacts?.match(/^BEGIN:VCARD/gim) || []).length, replaces: [] },
    { id: 'accounts', ...look },
    { id: 'app', count: nonEmpty(app) ? 1 : 0, replaces: true },
  ].filter(part => part.count > 0);
  return { parts, missing: nonEmpty(own) || nonEmpty(notify) ? missing : [] };
}

/** Templates here, then the new ones; one whose name is taken is numbered, none is replaced. */
function joinedTemplates(theirs, own) {
  const out = [...own];
  for (const tpl of newTemplates(theirs, own)) {
    let name = tpl.name;
    for (let n = 2; out.some(mine => mine.name === name); n += 1) name = `${tpl.name} (${n})`;
    out.push({ ...tpl, name, id: !tpl.id || out.some(mine => mine.id === tpl.id) ? crypto.randomUUID() : tpl.id });
  }
  return out;
}

function joinedAliases(own, map, s) {
  const aliases = {};
  const dismissedAliases = {};
  for (const [there, id] of Object.entries(map)) {
    const theirs = own.aliases?.[there];
    if (theirs) {
      const given = new Set(theirs.map(alias => emailKey(alias?.address)));
      aliases[there] = [...(s.aliases?.[id] || []).filter(alias => !given.has(emailKey(alias.address))), ...theirs];
    }
    if (own.dismissedAliases?.[there]) dismissedAliases[there] = [...new Set([...(s.dismissedAliases?.[id] || []), ...own.dismissedAliases[there]])];
  }
  return { aliases, dismissedAliases };
}

/**
 * Apply the `chosen` parts (ids of `reviewSettings`) of `bundle`. Answers the soft failures
 * `{ settingsError, aiKeyError, contactsError }`; the caller reloads the page after.
 */
export async function applySettingsCode(bundle, { chosen, accounts }) {
  const s = useSettingsStore.getState();
  const take = id => chosen.includes(id);
  const { map } = matchAccounts(bundle, accounts);
  const config = bundle.appConfig || {};
  const app = take('app');
  const views = take('views');

  // First, and in one go: it throws before anything was written when it cannot be.
  const report = await daemonCall('transfer.apply_config', {
    appConfig: {
      ...(views ? { tags: config.tags, fields: config.fields, views: config.views, autoTagRules: config.autoTagRules } : {}),
      ...(take('contacts') && config.contacts ? { contacts: config.contacts } : {}),
    },
    accountMap: map,
    aiEndpointKey: (app && bundle.aiEndpointKey) || undefined,
  });

  const theirs = bundle.accountSettings || {};
  const own = { ...theirs, ...joinedAliases(theirs, map, s) };
  const accountSettings = Object.fromEntries([...(take('signatures') ? SENDER_MAPS : []), ...(take('accounts') ? LOOK_MAPS : [])]
    .filter(key => own[key] !== undefined).map(key => [key, own[key]]));

  const { emailTemplates, ...rest } = bundle.appSettings || {};
  let appSettings = {};
  if (app) {
    appSettings = await portable(rest);
    // A view named here goes by its id on this device; with the views left out there is none.
    const viewId = id => report?.viewIds?.[id];
    for (const key of VIEW_SETTINGS) if (!views) delete appSettings[key];
    if (appSettings.hideViewMailViews) appSettings.hideViewMailViews = appSettings.hideViewMailViews.map(viewId).filter(Boolean);
    for (const key of VIEW_MAPS) if (appSettings[key]) {
      appSettings[key] = { ...s[key], ...Object.fromEntries(Object.entries(appSettings[key])
        .flatMap(([id, value]) => (viewId(id) ? [[viewId(id), value]] : []))) };
    }
  }
  if (take('templates')) appSettings.emailTemplates = joinedTemplates(emailTemplates, s.emailTemplates || []);
  const { settingsError } = await applySettings(
    { accountSettings, appSettings, theme: app ? bundle.theme : null },
    map, { applyGlobal: app || take('templates'), existingIds: accounts.map(a => a.id) });
  return { settingsError, aiKeyError: !!report?.aiKeyError, contactsError: !!report?.contactsError };
}
