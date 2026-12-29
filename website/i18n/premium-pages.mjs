// premium/<lang>.html: every Premium feature, one section each (`#premium-<id>`), taken from the
// built pricing pages. The app's Premium list links here from every build, the store ones too, and
// Apple lets such a link lead to no price, no way to buy outside the App Store and no menu that
// goes there (guideline 3.1.1). So nothing else belongs on these pages.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAG = '<script defer src="/gm.js?v=30715e4" data-site="mailvault" data-tag="conversion-2026-10"></script>';

/** The features of a pricing page's catalog: `{ id, title, text, picture }`, as HTML. */
export function featuresOf(pricing) {
  return [...pricing.matchAll(/<details class="mv-premium-detail" id="([^"]+)"[^>]*>([\s\S]*?)<\/details>/g)].map(([, id, body]) => ({
    id,
    title: /<summary>([\s\S]*?)<\/summary>/.exec(body)[1],
    text: /<p>([\s\S]*?)<\/p>/.exec(body)[1],
    picture: /<picture>[\s\S]*?<\/picture>/.exec(body)?.[0].replaceAll('(max-width:760px) 90vw, 680px', '(max-width:760px) 90vw, 720px') ?? '',
  }));
}

export function premiumPage({ lang, title, pricing }) {
  const rows = featuresOf(pricing).map((f) => `  <section id="${f.id}">
    <h2>${f.title}</h2>
    <p>${f.text}</p>${f.picture ? `\n    ${f.picture}` : ''}
  </section>`).join('\n');
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>${title} | MailVault</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
<style>
  :root { --page: #fff; --ink: #14152a; --muted: #5b5f73; --line: #e4e6ee; --mark: #f1f1fe; }
  @media (prefers-color-scheme: dark) { :root { --page: #101119; --ink: #f2f2f7; --muted: #a9adbd; --line: #292b3a; --mark: #1b1c2e; } }
  body { margin: 0; background: var(--page); color: var(--ink); font: 17px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 40px 20px 80px; }
  header { display: flex; align-items: center; gap: 14px; }
  header img { width: 48px; height: 48px; }
  h1 { margin: 0; font-size: 28px; line-height: 1.25; }
  h2 { margin: 0 0 6px; font-size: 20px; line-height: 1.3; }
  p { margin: 0; color: var(--muted); }
  section { margin: 0 -16px; padding: 28px 16px; border-bottom: 1px solid var(--line); scroll-margin-top: 12px; }
  section:target { background: var(--mark); border-radius: 12px; }
  picture img { display: block; width: 100%; height: auto; margin-top: 16px; border: 1px solid var(--line); border-radius: 12px; box-sizing: border-box; }
</style>
</head>
<body>
<main>
  <header><img src="/icon-128.png" width="48" height="48" alt="MailVault"><h1>${title}</h1></header>
${rows}
</main>
${TAG}
</body>
</html>
`;
}

/** `{ 'premium/<dir>.html': html }` for every language; `locales`: i18n.mjs LOCALES. */
export function premiumPages(locales) {
  const read = (...rel) => fs.readFileSync(path.join(ROOT, ...rel), 'utf8');
  const title = (app) => JSON.parse(read('..', 'src', 'i18n', 'locales', `${app}.json`))['premium.list.title'];
  return Object.fromEntries([{ dir: '', app: 'en', htmlLang: 'en' }, ...locales].map((l) => [
    `premium/${l.dir || 'en'}.html`,
    premiumPage({ lang: l.htmlLang, title: title(l.app), pricing: read(l.dir, 'pricing.html') }),
  ]));
}

export function buildPremiumPages(locales) {
  fs.mkdirSync(path.join(ROOT, 'premium'), { recursive: true });
  for (const [rel, html] of Object.entries(premiumPages(locales))) fs.writeFileSync(path.join(ROOT, rel), html);
}
