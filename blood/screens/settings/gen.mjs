// Writes manifest_data.blood from today's settingsManifest.js, as packages/looks/palettes.py does for colors:
//   node screens/settings/gen.mjs <mail-vault-app>
import { readFileSync, writeFileSync } from 'node:fs';

const app = process.argv[2] || '/home/user/mail-vault-app';
let source = readFileSync(`${app}/src/components/settings/settingsManifest.js`, 'utf8');
const icons = source.match(/import\s*\{([^}]*)\}\s*from 'lucide-react'/)[1].split(',').map(s => s.trim()).filter(Boolean);
source = source.replace(/^import[\s\S]*?from\s*'[^']*';\s*$/gm, '');
const prelude = icons.map(n => `const ${n} = '${n}';`).join('') + 'const IS_APPSTORE_BUILD = false;\n';
const m = await import('data:text/javascript,' + encodeURIComponent(prelude + source));

const kebab = n => n.replace(/(?<=[a-z])(?=[A-Z0-9])|(?<=[A-Z0-9])(?=[A-Z][a-z])|(?<=[0-9])(?=[A-Z])/g, '-');
const icon = n => `looks.ICON_${kebab(n).replaceAll('-', '_').toUpperCase()}`;
const q = s => JSON.stringify(s ?? '').replaceAll('$', '$$$$');
const list = (name, type, rows) => `pub const ${name}: [${type}; ${rows.length}] = [\n${rows.map(r => `    ${r}`).join('\n')}\n]\n`;

const tabs = m.allTabs.map(t => `PageDef { id: ${q(t.id)}, label: ${q(t.labelKey)}, about: ${q(t.descriptionKey)}, icon: ${icon(t.icon)}, tile: 0x${m.settingsTileColor(t.id).slice(1)} }`);
const hosts = Object.entries(m.settingsHosts).map(([id, h]) => `PageDef { id: ${q(id)}, label: ${q(h.labelKey)}, about: "", icon: ${icon(h.icon)}, tile: 0x${m.settingsTileColor(id).slice(1)} }`);
const hosted = Object.entries(m.settingsHosts).flatMap(([id, h]) => h.pages.map(p => `(${q(p)}, ${q(id)})`));
const nav = (sections, footer) => [...sections.flatMap(s => s.tabs.map(t => `Nav { id: ${q(t.id)}, label: ${q(t.labelKey)}, section: ${q(s.labelKey)} }`)),
  ...footer.map(t => `Nav { id: ${q(t.id)}, label: ${q(t.labelKey)}, section: "" }`)];
const entry = p => `Entry { page: ${q(p.id)}, section: ${q(p.section)}, section_key: ${q(p.sectionKey)}, label: ${q(p.labelKey)}, words: ${q(p.keywords)}, icon: ${icon(p.icon)}, advanced: ${m.isAdvancedResult(p)} }`;

writeFileSync(new URL('manifest_data.blood', import.meta.url), `/// Written by gen.mjs from MailVault's settingsManifest.js. Do not edit.
namespace settings

pub struct PageDef { pub id: str, pub label: str, pub about: str, pub icon: str, pub tile: u32 }
pub struct Nav { pub id: str, pub label: str, pub section: str }
pub struct Entry { pub page: str, pub section: str, pub section_key: str, pub label: str, pub words: str, pub icon: str, pub advanced: bool }

${list('TABS', 'PageDef', tabs)}
${list('HOSTS', 'PageDef', hosts)}
/// A page and the host it is a tab of.
${list('HOSTED', '(str, str)', hosted)}
${list('ADVANCED_NAV', 'Nav', nav(m.settingsSections, m.footerTabs))}
${list('REGULAR_NAV', 'Nav', nav(m.regularSections, m.regularFooterTabs))}
/// Every place search can go: pages, hosts under their names, and settings.
${list('ENTRIES', 'Entry', m.searchPages.map(entry))}
/// Settings that Regular pages show.
${list('REGULAR_SETTINGS', 'str', [...m.REGULAR_SETTINGS].map(q))}
/// The sections a Regular page shows whole.
${list('REGULAR_SECTIONS', '(str, str)', Object.entries(m.REGULAR_SECTIONS).flatMap(([id, s]) => (s.length ? s : ['']).map(x => `(${q(id)}, ${q(x)})`)))}
`);

// The fonts that can be downloaded, by name; the daemon has the files' addresses.
const fonts = n => JSON.parse(readFileSync(`${app}/src/data/${n}.json`, 'utf8')).families;
const names = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
const codes = []; for (let a = 65; a < 91; a++) for (let b = 65; b < 91; b++) { const c = String.fromCharCode(a, b); if (names.of(c) && new Intl.Locale(`und-${c}`).region === c && !['EU', 'EZ', 'UN', 'ZZ', 'QO', 'XA', 'XB'].includes(c)) codes.push(c); }
writeFileSync(new URL('fonts_data.blood', import.meta.url), `/// Written by gen.mjs from MailVault's googleFonts.json and nerdFonts.json. Do not edit.
namespace settings

/// A family and its kind.
${list('GOOGLE_FONTS', '(str, str)', fonts('googleFonts').map(f => `(${q(f.family)}, ${q(f.category)})`))}
/// A family, and what it was made from with its license.
${list('NERD_FONTS', '(str, str)', fonts('nerdFonts').map(f => `(${q(f.family)}, ${q(`${f.original} · ${f.license}`)})`))}
`);

// Countries by their code: the name in each of the app's languages.
const order = ['en', 'es', 'fr', 'it', 'de', 'pt-BR', 'ja', 'ko', 'zh-Hans'];
writeFileSync(new URL('countries_data.blood', import.meta.url), `/// Written by gen.mjs from Intl.DisplayNames. Do not edit.
namespace settings

/// A line of "code name" for every country, by the language.
pub const COUNTRIES: [(str, str); ${order.length}] = [
${order.map(l => { const n = new Intl.DisplayNames(l, { type: 'region' }); return `    (${q(l)}, ${q(codes.map(c => `${c} ${n.of(c)}`).join('\n'))})`; }).join('\n')}
]
`);
