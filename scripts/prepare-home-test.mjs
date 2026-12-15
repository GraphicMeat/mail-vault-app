import experiment from '../website/api/home-test.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Serialized into the head of the deployment copy only. No external request
// before assignment. Keep the arm across tabs (the demo opens in a new tab).
export function enroll(page, start, end) {
  try {
    const { hostname, search, hash } = location;
    const params = new URLSearchParams(search);
    if (!['mailvaultapp.com', 'www.mailvaultapp.com'].includes(hostname) ||
        navigator.globalPrivacyControl || /bot|crawler|spider/i.test(navigator.userAgent) ||
        params.has('gm-ignore') || localStorage.gm_ignore === 'true' ||
        localStorage['mv-ad-source'] === 'off' ||
        (localStorage['mv-language'] || 'en') !== 'en' ||
        (params.get('lang') || 'en') !== 'en') return;

    const key = 'home-coast-v1';
    const now = Date.now();
    if (now < start || now >= end) return;
    const saved = JSON.parse(localStorage.getItem(key) || '{}');
    const active = ['a', 'b'].includes(saved.arm) && saved.until > now;
    let arm = saved.arm;
    if (page === 'index.html') {
      if (!['/', '/index.html'].includes(location.pathname) ||
          !['', '#download', '#faq', '#pricing', '#main'].includes(hash) ||
          [...params.keys()].some(k => !/^(utm_.*|ref|gclid|fbclid|lang)$/.test(k))) return;
      if (!active) arm = Math.random() < 0.5 ? 'a' : 'b';
    } else if (!active || saved.last + 1800000 < now ||
               (page.startsWith('b/') && arm !== 'b')) return;

    localStorage.setItem(key, JSON.stringify({
      arm, last: now, until: active ? saved.until : end
    }));
    if (page === 'index.html' && arm === 'b') {
      location.replace('/b/' + search + hash);
      return;
    }
    // Billing returns to the original public URL. Keep the query for the
    // existing welcome flow, without including it in analytics events.
    if (arm === 'b' && ['billing-success.html','billing-cancel.html'].includes(page)) {
      location.replace('/b/' + page + search + hash);
      return;
    }
    window.mvHomeTest = key + '-' + arm;
    const home = page === 'index.html' || page === 'b/index.html';
    if (home || ['billing-success.html','b/billing-success.html'].includes(page)) {
      window.gm ||= function () { (window.gm.q ||= []).push(arguments); };
      window.gm(home ? 'experiment_view' : 'checkout_return');
    }
  } catch { /* Storage restrictions leave the original page and tag intact. */ }
}

export function prepare(html, page, test) {
  if (!test) return html;
  if (test !== 'coast-v1') throw Error('Unknown MAILVAULT_HOME_TEST');
  const tracker = /<script defer(?:="")? src="\/gm\.js[^"]*"[^>]*>\s*<\/script>/;
  const charset = /<meta charset=[^>]+>/i;
  if (!tracker.test(html) || !charset.test(html) || html.includes('window.mvHomeTest')) {
    throw Error('Unexpected experiment markup in ' + page);
  }
  // The parser runs this inline script before the deferred tracker reads data-tag.
  return html.replace(charset, match => match + '<script>(' + enroll + ')(' + JSON.stringify(page) + ',' + experiment.start + ',' + experiment.end + ')</script>')
    .replace(tracker, '$&<script>if(window.mvHomeTest)document.currentScript.previousElementSibling.dataset.tag=window.mvHomeTest</script>')
    .replace(/web-checkout\.js(?:\?v=[^"]*)?"/g, 'web-checkout.js?v=coast-v1"')
    .replace(/english-site\.js\?v=[^"]+/, 'english-site.js?v=coast-v1-lang1');
}

export const pages = ['index.html', 'b/index.html', 'b/install.html', 'demo/index.html',
  'thank-you.html', 'get-started.html', 'windows-download.html', 'pricing.html',
  'start.html', 'billing-success.html', 'billing-cancel.html'];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.env.MAILVAULT_HOME_TEST) {
  const generated = JSON.parse(readFileSync('website/b/pages.json', 'utf8'));
  // Include the same English reference pages on both sides. Localized
  // copies remain outside this English homepage experiment.
  const paths = new Set(pages);
  for (const page of generated) {
    if (/^b\/(de|es|fr|it|pt-br|ja|ko|zh)\//.test(page)) continue;
    paths.add(page);
    if (!['b/guides.html','b/blog-topics.html'].includes(page)) paths.add(page.slice(2));
  }
  const files = [...paths].map(page => {
    const file = resolve('website', page);
    return [file, prepare(readFileSync(file, 'utf8'), page, process.env.MAILVAULT_HOME_TEST)];
  });
  for (const [file, html] of files) writeFileSync(file, html);
}
