#!/usr/bin/env node
/**
 * website/src/help/*.json -> website/help/*.html and website/<locale>/help/*.html.
 * App labels come from the app's own catalog of each language, all other text from
 * website/src/help/i18n/<locale>/*.json (English text -> translation).
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LOCALES } from '../website/i18n/i18n.mjs';

const at = rel => fileURLToPath(new URL('../' + rel, import.meta.url));
const json = rel => JSON.parse(readFileSync(at(rel), 'utf8'));
const catalog = json('src/i18n/locales/en.json');
const escape = value => String(value).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** The language being written: its folder on the website, the app's labels and the translated texts. */
const ENGLISH = { dir: '', app: 'en', prefix: '', labels: catalog, words: null };
let tongue = ENGLISH;
const tongues = {};
export const LANGUAGES = LOCALES.map(l => l.dir);
export function speak(dir = '') {
  if (!dir) return (tongue = ENGLISH);
  return (tongue = tongues[dir] ??= {
    dir, prefix: '/' + dir, app: LOCALES.find(l => l.dir === dir).app,
    labels: json(`src/i18n/locales/${LOCALES.find(l => l.dir === dir).app}.json`),
    words: Object.assign({}, ...(existsSync(at(`website/src/help/i18n/${dir}`)) ? readdirSync(at(`website/src/help/i18n/${dir}`)).sort() : [])
      .filter(f => f.endsWith('.json') && f !== '_mail.json').map(f => json(`website/src/help/i18n/${dir}/${f}`))),
  });
}
const onlyLabels = text => /^(\{[\w.]+\}[\s,>]*)*$/.test(text);
/** A text of the help in the current language. */
const say = text => {
  if (!text || tongue === ENGLISH || onlyLabels(text)) return text;
  if (tongue.missing) { tongue.missing.add(text); return text; }
  if (!tongue.words[text]) throw Error(`No ${tongue.dir} translation: ${text}`);
  return tongue.words[text];
};
/** Every text a page (or the hub, without one) needs translated. */
export function texts(page) {
  tongue = { ...ENGLISH, missing: new Set() };
  const { missing } = tongue;
  try { if (page) renderPage(page, null); else renderHub(null); } finally { tongue = ENGLISH; }
  return [...missing];
}
/** What a translation must carry over unchanged: labels and links. */
const carried = text => (text.match(/\{[\w.]+\}|\]\([\w-]+\)/g) || []).sort().join(' ');
export function lintWords(dir, wanted) {
  const { words } = speak(dir);
  speak();
  return wanted.flatMap(text => !words[text] ? ['Not translated: ' + text]
    : carried(words[text]) !== carried(text) ? [`Labels or links differ: ${text} -> ${words[text]}`] : []);
}

let loaded;
export function loadHelp() {
  return (loaded ??= {
    map: json('website/src/help/map.json'),
    pages: readdirSync(at('website/src/help'))
      .filter(f => f.endsWith('.json') && f !== 'map.json').sort()
      .map(f => json('website/src/help/' + f)),
  });
}
const place = slug => {
  for (const section of loadHelp().map.sections) {
    const page = section.pages.find(p => p.slug === slug);
    if (page) return { section, page };
  }
  throw Error('Not on the help map: ' + slug);
};
const written = slug => loadHelp().pages.some(p => p.slug === slug);

/** {catalog.key} -> the label as the app shows it. */
export const labels = (text, wrap = label => label) => text.replace(/\{([\w.]+)\}/g, (_, key) => {
  if (!catalog[key]) throw Error('Not a label in the app: ' + key);
  return wrap(tongue.labels[key] || catalog[key], key);
});

/** `code`, {label} and [text](slug), on escaped text. */
function rich(text) {
  return labels(escape(say(text)), (label, key) => `<b data-app-label="${key}">${escape(label)}</b>`)
    .replace(/`([^`]+)`/g, '<code translate="no">$1</code>')
    .replace(/\[([^\]]+)\]\(([\w-]+)\)/g, (_, words, slug) => link(slug, words));
}
/** A page that is not written yet is named, not linked. */
const link = (slug, words = escape(say(place(slug).page.title))) => {
  place(slug);
  return written(slug) ? `<a href="${tongue.prefix}/help/${slug}.html">${words}</a>` : `<span class="hp-soon">${words}</span>`;
};

/** Every selector of a task: pictures are taken in nine languages, so its interface text is a {catalog.key}. */
const selectors = t => [t.expect, ...(t.shot?.before || []).map(b => b.selector), ...t.steps.flatMap(s => [s.mark, ...(s.do || []).map(d => d.selector)])].filter(Boolean);

const FORBIDDEN = /\b(simply|just|easily|powerful|seamless|instantly|please|click|tap)\b/i;
export function lint(page) {
  const found = [];
  const strings = [page.summary, page.for, ...(page.notes || []), ...(page.settings || []).map(s => s[2]), ...(page.problems || []).map(p => p[1]),
    ...page.tasks.flatMap(t => [t.title, t.intro, t.after, ...t.steps.map(s => s.text), ...(t.table?.rows.flat() || [])])].filter(Boolean);
  for (const text of strings) {
    const plain = labels(text).replace(/[`[\]]|\([\w-]+\)/g, ' ');
    const word = text.replace(/\{[\w.]+\}/g, ' ').match(FORBIDDEN);
    if (word) found.push(`Forbidden word "${word[0].toLowerCase()}": ${text}`);
    for (const sentence of plain.split(/[.!?:](?:\s|$)/)) {
      if (sentence.trim().split(/\s+/).length > 22) found.push('Sentence over 22 words: ' + sentence.trim());
    }
  }
  for (const task of page.tasks) {
    if (/^(how|what|why|when|where|can|does|is)\b|\?$/i.test(task.title)) found.unshift('Heading is a question: ' + task.title);
    for (const selector of selectors(task)) for (const [, text] of selector.matchAll(/"([^"]+)"/g)) {
      const keys = Object.keys(catalog).filter(key => catalog[key] === text);
      if (keys.length) found.push(`Selector works in English only, use {${keys.join('} or {')}}: ${selector}`);
    }
    if (task.steps.length > 7) found.push('More than 7 steps: ' + task.title);
  }
  if ((page.notes || []).length > 5) found.push('More than 5 notes');
  if (!page.evidence?.length) found.push('No evidence');
  const words = strings.map(s => labels(s)).join(' ').split(/\s+/).length;
  if (words > 600) found.push(`${words} words, split the page`);
  return found;
}

const table = (head, rows, cls = '') => `<div class="hp-scroll"><table class="hp-table${cls}"><thead><tr>${head.map(h => `<th scope="col">${escape(say(h))}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${rich(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

function picture(slug, shot, device, alt) {
  const { nextVersion } = loadHelp().map;
  const base = `/assets/help${tongue.prefix}/${slug}/${shot.id}-${device}`;
  const [width, height] = device === 'phone' ? [786, 1701] : shot.clip ? shot.clip.slice(2).map(n => n * 2) : [2000, 1280];
  const label = `MailVault version ${nextVersion}`;
  const words = `${say(alt)}, ${say(device === 'phone' ? 'on the phone' : 'on the computer')} · ${label}`;
  return `<a class="hp-shot hp-${device}" data-help-image aria-haspopup="dialog" href="${base}-light.webp"><picture><source data-shot-dark media="(prefers-color-scheme: dark)" srcset="${base}-dark.webp"><img src="${base}-light.webp" width="${width}" height="${height}" loading="lazy" decoding="async" alt="${escape(words)}" title="${label}" data-mailvault-version="${nextVersion}" data-mailvault-version-kind="capture"></picture></a>`;
}

/** A task that exists on one of the two says so: "devices": ["computer"]. */
export const devices = task => task.devices || ['computer', 'phone'];
/** Where its picture is taken: the screens of a task can differ more than its words. */
export const pictured = task => task.shot?.devices || task.performed || devices(task);

function task(page, t) {
  const steps = t.steps.length ? `<ol class="hp-steps">${t.steps.map(s => `<li><span>${rich(s.text)}</span></li>`).join('')}</ol>` : '';
  const shot = t.shot ? `<figure class="hp-figure${pictured(t).length > 1 ? '' : ' hp-single'}"><div>${pictured(t).map(d => picture(page.slug, t.shot, d, t.shot.alt)).join('')}</div><figcaption>${say(pictured(t).length > 1 ? 'On the computer and on the phone.' : pictured(t)[0] === 'phone' ? 'On the phone.' : 'On the computer.')}${t.steps.some(s => s.mark) ? ' ' + say('The numbers match the steps.') : ''} <span translate="no">MailVault version ${loadHelp().map.nextVersion}</span></figcaption></figure>` : '';
  return `<section class="hp-task" id="${t.id}"><h2>${escape(say(t.title))}</h2>${t.intro ? `<p>${rich(t.intro)}</p>` : ''}${steps}${t.after ? `<p class="hp-after">${rich(t.after)}</p>` : ''}${shot}${t.table ? table(t.table.head, t.table.rows) : ''}</section>`;
}

function sidebar(slug) {
  return `<details class="mv-help-sidebar hp-side" open><summary>${say('All help topics')}</summary><nav aria-label="${say('Help topics')}"><a href="${tongue.prefix}/help/" class="mv-help-home"><img src="/icon-128.webp" width="28" height="28" alt="">${say('MailVault help')}</a>${loadHelp().map.sections.map(s => {
    const here = s.pages.some(p => p.slug === slug);
    return `<details${here ? ' open' : ''}><summary>${escape(say(s.title))}</summary>${s.pages.map(p => written(p.slug) ? `<a href="${tongue.prefix}/help/${p.slug}.html"${p.slug === slug ? ' aria-current="page"' : ''}>${escape(say(p.title))}</a>` : `<span class="hp-soon">${escape(say(p.title))}</span>`).join('')}</details>`;
  }).join('')}</nav></details>`;
}
const search = () => `<form class="hp-search" action="${tongue.prefix}/docs.html" method="get" role="search"><label for="help-q">${say('Search help')}</label><input id="help-q" type="search" name="q" placeholder="${escape(say('What do you want to do?'))}" required><button type="submit">${say('Search')}</button></form>`;

/** Header, footer and scripts are the ones of a page the site already has. */
function shell({ file, title, description, slug, content }) {
  const source = readFileSync(at(`website${tongue.prefix}/faq/scheduled-send.html`), 'utf8');
  const text = value => escape(value);
  const to = `/help/${file === 'index.html' ? '' : file}`;
  const head = source.slice(0, source.indexOf('</head>'))
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>\s*/g, '')
    .replace(/<title>[^<]*/, `<title>${text(title)} | ${say('MailVault help')}`)
    .replace(/((?:og|twitter):title" content=")[^"]*/g, `$1${text(title)} | ${say('MailVault help')}`)
    .replace(/((?:name="|og:|twitter:)description" content=")[^"]*/g, `$1${text(description)}`)
    .replaceAll('/faq/scheduled-send.html', to);
  const before = source.slice(source.indexOf('</head>'), source.indexOf('<!-- help-shell:start -->'))
    .replaceAll('/faq/scheduled-send.html', to)
    .replace(/(<a href="[^"]*\/faq\.html") aria-current="true"/g, '$1');
  const after = source.slice(source.indexOf('<!-- help-shell:end -->') + '<!-- help-shell:end -->'.length);
  return `${head}${before}<div class="mv-wrap mv-help-layout">${sidebar(slug)}<main id="main" class="mv-help-main hp-main">${content}</main></div>${after}`;
}

/** The phone apps and the Mac App Store version: false until the stores have them. */
export const STORES_LIVE = false;
const IN_STORES = ['iPhone', 'Android'];
const worksOn = ({ platforms }) => STORES_LIVE || !platforms.includes('iPhone') ? platforms.join(', ')
  : `${platforms.filter(p => !IN_STORES.includes(p)).join(', ')}<br>${say('iPhone and Android: coming soon')}`;

const forVersion = () => `<p class="hp-version">${say('These steps and pictures are for MailVault VERSION. An older version can look different.').replace('VERSION', loadHelp().map.nextVersion)}</p>`;

/** `dir` is a language's folder on the website; none is English. */
export function renderPage(page, dir = '') {
  if (dir !== null) speak(dir);
  const { section, page: spot } = place(page.slug);
  const contents = page.tasks.length > 2 ? `<nav class="hp-contents" aria-label="${say('On this page')}"><ul>${page.tasks.map(t => `<li><a href="#${t.id}">${escape(say(t.title))}</a></li>`).join('')}</ul></nav>` : '';
  const content = `<nav class="mv-help-breadcrumb" aria-label="${say('Breadcrumb')}"><a href="${tongue.prefix}/help/">${say('Help')}</a> / ${escape(say(section.title))}</nav>
<h1>${escape(say(spot.title))}</h1>
<p class="hp-summary">${rich(page.summary)}</p>${!STORES_LIVE && page.slug === 'phone-setup' ? `
<p><strong>${say('The phone app is coming soon.')}</strong> ${say('It is not in the App Store or on Google Play yet. This page shows how it works once you have it.')}</p>` : ''}${!STORES_LIVE && page.slug === 'premium' ? `
<p><strong>${say('The phone apps and the Mac App Store version are coming soon.')}</strong> ${say('What this page says about them is how it works once you have them.')}</p>` : ''}
<dl class="hp-facts"><div><dt>${say('Use it when')}</dt><dd>${rich(page.for)}</dd></div><div><dt>${say('Price')}</dt><dd>${rich(page.plan)}${STORES_LIVE && page.platforms.includes('iPhone') ? `${/[.。]$/.test(say(page.plan)) ? '' : '.'} ${say('The phone app and the Mac App Store version need Premium or its free trial.')}` : ''}</dd></div><div><dt>${say('Works on')}</dt><dd>${worksOn(page)}</dd></div></dl>
${forVersion()}
${contents}
${page.tasks.map(t => task(page, t)).join('\n')}
${page.notes?.length ? `<section class="hp-task" id="good-to-know"><h2>${say('Good to know')}</h2><ul class="hp-notes">${page.notes.map(n => `<li>${rich(n)}</li>`).join('')}</ul></section>` : ''}
${page.problems?.length ? `<section class="hp-task" id="problems"><h2>${say('Fix a problem')}</h2>${table(['MailVault says', 'Do this'], page.problems)}</section>` : ''}
${page.settings?.length ? `<section class="hp-task" id="${page.tasks.some(t => t.id === 'settings') ? 'settings-table' : 'settings'}"><h2>${say('Settings')}</h2>${table(['Setting', 'Where', 'What it does'], page.settings, ' hp-stack')}</section>` : ''}
${page.shortcuts?.length ? `<section class="hp-task" id="shortcuts"><h2>${say('Keyboard')}</h2><p>${page.shortcuts.map(([key, does]) => `<kbd>${escape(key)}</kbd> ${rich(does)}`).join('<br>')}</p></section>` : ''}
<nav class="hp-related" aria-label="${say('Related pages')}"><h2>${say('Next')}</h2><ul>${page.related.map(slug => `<li>${link(slug)}</li>`).join('')}</ul></nav>`;
  return shell({ file: page.slug + '.html', title: say(spot.title), description: labels(say(page.summary)), slug: page.slug, content });
}

export function renderHub(dir = '') {
  if (dir !== null) speak(dir);
  const { map } = loadHelp();
  const words = p => [p.title, p.line, ...(loadHelp().pages.find(q => q.slug === p.slug)?.aliases || [])].map(say).join(' ').toLowerCase();
  const row = p => `<li data-k="${escape(words(p))}">${link(p.slug)}<small>${escape(say(p.line))}</small></li>`;
  const content = `<h1>${say('What do you want to do?')}</h1>${search()}
${forVersion()}
<p class="hp-none" role="status" hidden>${say('No help page has these words. Press Enter to search every article.')}</p>
<section class="hp-hub hp-top"><h2>${say('Most used')}</h2><ul>${map.top.map(slug => row(place(slug).page)).join('')}</ul></section>
<div class="hp-sections">${map.sections.map(s => `<section class="hp-hub"><h2>${escape(say(s.title))}</h2><ul>${s.pages.map(row).join('')}</ul></section>`).join('')}</div>`;
  return shell({ file: 'index.html', title: say('Help topics'), description: say('Short steps with pictures for everything MailVault does, on the computer and the phone.'), slug: null, content })
    .replace('</body>', '<script defer src="/assets/help-pages.js?v=2"></script>\n</body>');
}

/** May the pages be on the website at this version? */
export function isDue(version, next = loadHelp().map.liveFrom) {
  const [a, b] = [version, next].map(v => v.split('.').map(Number));
  const i = a.findIndex((n, at) => n !== b[at]);
  return i < 0 || a[i] > b[i];
}

/**
 * node scripts/build-help.mjs <version>    writes website/help/ from `liveFrom` in map.json on (bump-version.sh)
 * node scripts/build-help.mjs --preview <dir>    writes the pages to look at them before the release
 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [first, folder] = process.argv.slice(2);
  const dir = first === '--preview' ? folder : 'website';
  if (!dir || !first) throw Error('usage: build-help.mjs <version> | --preview <dir>');
  if (first !== '--preview' && !isDue(first)) {
    console.log(`Help pages wait for ${loadHelp().map.liveFrom}.`);
  } else {
    // website/help and website/<locale>/help; a preview keeps the same shape below its folder.
    const only = process.env.HELP_LANGS?.split(',');
    for (const lang of ['', ...LANGUAGES].filter(l => !only || only.includes(l || 'en'))) {
      const out = first === '--preview' ? `${dir}/${lang}/help` : at(`website/${lang}/help`);
      mkdirSync(out, { recursive: true });
      for (const page of loadHelp().pages) writeFileSync(`${out}/${page.slug}.html`, renderPage(page, lang));
      writeFileSync(`${out}/index.html`, renderHub(lang));
    }
    console.log(`Built ${loadHelp().pages.length} help pages and the hub in ${only?.length || LANGUAGES.length + 1} languages.`);
  }
}
