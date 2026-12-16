import experiment from '../website/api/home-test.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Serialized into the head of the deployment copy only. No external request
// before assignment. Keep the arm across tabs (the demo opens in a new tab).
export function enroll(page, start, end, locales) {
  try {
    const { hostname, search, hash } = location;
    const params = new URLSearchParams(search);
    if (!['mailvaultapp.com', 'www.mailvaultapp.com'].includes(hostname) ||
        navigator.globalPrivacyControl || /bot|crawler|spider/i.test(navigator.userAgent) ||
        params.has('gm-ignore') || localStorage.gm_ignore === 'true' ||
        localStorage['mv-ad-source'] === 'off' || params.has('mv-preview')) return;
    const now = Date.now();
    if (now < start || now >= end) return;

    const demo = page === 'demo/index.html';
    const blue = page.startsWith('b/');
    const file = blue ? page.slice(2) : page;
    const billing = /(^|\/)billing-(success|cancel)\.html$/.test(file);
    if (!billing && ['token','session_id','cs','code'].some(k => params.has(k))) return;

    // Retain the original random assignment, but report a separate experiment.
    const key = 'site-coast-v2';
    const saved = JSON.parse(localStorage.getItem(key) || localStorage.getItem('home-coast-v1') || '{}');
    const active = ['a','b'].includes(saved.arm) && saved.until > now;
    if (billing && (!active || saved.last + 1800000 < now)) return;
    const arm = active ? saved.arm : Math.random() < 0.5 ? 'a' : 'b';
    localStorage.setItem(key, JSON.stringify({ arm, last: now, until: end }));

    if (demo) {
      // The demo shares one document. Set its appearance before the module starts.
      if ((params.get('variant') === 'b') !== (arm === 'b')) {
        if (arm === 'b') params.set('variant', 'b');
        else params.delete('variant');
        history.replaceState(null, '', location.pathname + (params.size ? '?' + params : '') + hash);
      }
    } else {
      let target = file;
      if (arm === 'a') {
        target = file.replace(/(^|\/)guides\.html$/, '$1docs.html')
          .replace(/(^|\/)blog-topics\.html$/, '$1blog.html');
        if (file === 'install.html') target = 'thank-you.html';
      }
      // Honor the same saved language as the control on English entry URLs.
      const lang = localStorage['mv-language'];
      if (!blue && !billing && locales.includes(lang)) {
        target = lang.toLowerCase().replace('zh-hans','zh') + '/' + file;
      }
      if (blue !== (arm === 'b') || target !== file) {
        location.replace((arm === 'b' ? '/b/' : '/') + target.replace(/(^|\/)index\.html$/, '$1') + search + hash);
        return;
      }
    }
    window.mvHomeTest = key + '-' + arm;
    // Every eligible page can be a new session's first page. SQL counts each session once.
    if (!billing || file.endsWith('billing-success.html')) {
      window.gm ||= function () { (window.gm.q ||= []).push(arguments); };
      window.gm(billing ? 'checkout_return' : 'experiment_view');
    }
  } catch { /* Storage restrictions leave the original page and tag intact. */ }
}

export function prepare(html, page, test) {
  if (!test) return html;
  if (test !== 'coast-v1') throw Error('Unknown MAILVAULT_HOME_TEST');
  if (/(^|\/)(404|updates-confirm)\.html$/.test(page)) return html;
  const locales = [];
  if (!page.includes('/') || /^(blog|faq|guides|features|compare)\//.test(page)) {
    for (const [, lang] of html.matchAll(/<link[^>]+hreflang="(de|fr|es|it|pt-BR|ja|ko|zh-Hans)"/g)) {
      locales.push(lang);
    }
  }
  const tracker = /<script defer(?:="")? src="\/gm\.js[^"]*"[^>]*>\s*<\/script>/;
  const charset = /<meta charset=[^>]+>/i;
  if (!tracker.test(html) || !charset.test(html) || html.includes('window.mvHomeTest')) {
    throw Error('Unexpected experiment markup in ' + page);
  }
  // The parser runs this inline script before the deferred tracker reads data-tag.
  return html.replace(charset, match => match + '<script>(' + enroll + ')(' + JSON.stringify(page) + ',' + experiment.start + ',' + experiment.end + ',' + JSON.stringify(locales) + ')</script>')
    .replace(tracker, '$&<script>if(window.mvHomeTest)document.currentScript.previousElementSibling.dataset.tag=window.mvHomeTest</script>')
    .replace(/web-checkout\.js(?:\?v=[^"]*)?"/g, 'web-checkout.js?v=coast-v1"')
    .replace(/english-site\.js\?v=[^"]+/, 'english-site.js?v=coast-v1-lang1');
}

export const pages = ['index.html', 'b/index.html', 'b/install.html', 'demo/index.html',
  'thank-you.html', 'get-started.html', 'windows-download.html', 'pricing.html',
  'start.html', 'billing-success.html', 'billing-cancel.html'];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.env.MAILVAULT_HOME_TEST) {
  const generated = JSON.parse(readFileSync('website/b/pages.json', 'utf8'));
  // The editorial-only directories have no matching file in the control.
  const paths = new Set(pages);
  for (const page of generated) {
    paths.add(page);
    if (!/^b\/(?:[a-z-]+\/)?(?:guides|blog-topics)\.html$/.test(page)) paths.add(page.slice(2));
  }
  const files = [...paths].map(page => {
    const file = resolve('website', page);
    return [file, prepare(readFileSync(file, 'utf8'), page, process.env.MAILVAULT_HOME_TEST)];
  });
  for (const [file, html] of files) writeFileSync(file, html);
}
