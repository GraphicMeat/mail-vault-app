const { randomInt } = require('node:crypto');
const { readFile, readFileSync } = require('node:fs');
const { join } = require('node:path');
const experiment = require('./home-test');

const cookie = '__Host-mv-site-v3';
const bots = /bot|crawl|spider|slurp|headless|bing|google|yahoo|duckduck|baidu|yandex|facebookexternalhit|preview|monitor|scanner|curl|wget|python-requests|node-fetch|axios|okhttp|phantom|puppeteer|playwright|lighthouse|pingdom|uptime/i;
const billing = /(^|\/)billing-(success|cancel)\.html$/;
const excluded = /(^|\/)(404|updates-confirm)\.html$/;

// Only compiled public pages are addressable. Never turn request text into a file path.
function routes(generated) {
  const map = new Map();
  for (const blue of [...generated, 'b/index.html','b/install.html']) {
    if (!/^b\/[a-zA-Z0-9_./-]+\.html$/.test(blue) || blue.includes('..')) throw Error('Invalid public page');
    if (excluded.test(blue)) continue;
    const name = blue.slice(2);
    const original = name === 'install.html' ? 'thank-you.html' :
      name.replace(/(^|\/)guides\.html$/, '$1docs.html').replace(/(^|\/)blog-topics\.html$/, '$1blog.html');
    const files = {a:original, b:blue};
    map.set('/'+blue, files);
    map.set('/'+name, files);
  }
  if (map.has('/thank-you.html')) map.get('/thank-you.html').b = 'b/install.html';
  map.set('/demo/index.html',{a:'demo/index.html',b:'demo/index.html'});
  return map;
}

// One process owns the SQLite store. Save the shuffled remainder with the
// counters so a restart never restarts a block. No per-visitor records.
function allocate(store, random = randomInt, source) {
  const key = experiment.counterKey;
  const state = JSON.parse(store.metaGet(key) || '{"a":0,"b":0,"pool":[]}');
  if (!state.pool.length) state.pool = ['a','b','a','b'];
  const [arm] = state.pool.splice(random(state.pool.length), 1);
  state[arm]++;
  if (source) {
    // Persist aggregate counts alongside the existing shuffle in one write.
    state.diagnostics ??= {started:Date.now(), a:{}, b:{}};
    const counts = state.diagnostics[arm];
    counts[source] = (counts[source] || 0) + 1;
  }
  store.metaSet(key, JSON.stringify(state));
  return arm;
}

// Serialized inline, before the demo module, checkout forms and deferred tracker.
function boot(arm, tag, event, source) {
  window.mvDesign = arm;
  if (!tag) return;
  try {
    if (navigator.globalPrivacyControl || localStorage.gm_ignore === 'true' ||
        localStorage['mv-ad-source'] === 'off') return;
    window.mvHomeTest = tag;
    window.mvExperimentEvent = (name, props) => {
      const body = JSON.stringify({s:'mailvault', v:1, g:tag,
        e:[{t:'custom', p:location.pathname, n:name, pr:props}]});
      try {
        if (navigator.sendBeacon?.('/gm/e', new Blob([body], {type:'application/json'}))) return;
      } catch { /* fall back to keepalive */ }
      fetch('/gm/e', {method:'POST', body, keepalive:true, headers:{'Content-Type':'application/json'}}).catch(()=>{});
    };
    if (event) window.mvExperimentEvent(event, source ? {delivery:source} : undefined);
  } catch { /* A storage or analytics restriction never blocks the page. */ }
}

const tracker = /<script defer(?:="")? src="\/gm\.js[^"]*"[^>]*>\s*<\/script>/;
const charset = /<meta charset=[^>]+>/i;
function bluePaths(html,file) {
  // Serve B at the requested path. Its own assets stay under /b/.
  if (file === 'b/index.html' || file === 'b/install.html') {
    html = html.replace(/(src|poster|href)="(?=(?:providers\/|[\w.-]+\.(?:webp|png|js|css)\b))/g, '$1="/b/')
      .replace('srcset="inbox-small.webp 984w, inbox.webp', 'srcset="/b/inbox-small.webp 984w, /b/inbox.webp')
      .replaceAll('href="install.html?', 'href="/thank-you.html?');
  }
  html = html.replace(/(<(?:a|form)\b[^>]*?\s(?:href|action)=")\/b\//g, '$1/');
  return html.replaceAll('href="/install.html', 'href="/thank-you.html');
}

function prepare(html, file, arm, track = true, source) {
  if (!tracker.test(html) || !charset.test(html) || html.includes('window.mvHomeTest')) {
    throw Error('Unexpected experiment markup in ' + file);
  }
  const tag = track ? experiment.tags[arm === 'a' ? 0 : 1] : null;
  const event = billing.test(file) ? (file.endsWith('success.html') ? 'checkout_return' : null) : 'experiment_view';
  if (arm === 'b') html = bluePaths(html,file);
  const args = [arm,tag,event,source || null].map(x=>JSON.stringify(x)).join(',');
  return html.replace(charset, m => m + '<script>(' + boot + ')(' + args + ')</script>')
    .replace(tracker, '$&<script>if(window.mvHomeTest)document.currentScript.previousElementSibling.dataset.tag=window.mvHomeTest</script>')
    .replace(/web-checkout\.js(?:\?v=[^"]*)?"/g, 'web-checkout.js?v=server3"')
    .replace(/english-site\.js(?:\?v=[^"]*)?"/g, 'english-site.js?v=server3"');
}

function delivery(tracker, root = '/var/www/mailvaultapp') {
  let pages;
  try {
    pages = routes(JSON.parse(readFileSync(join(root,'b/site-test.json'),'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Site experiment disabled:',error.message);
    return (_req,res) => res.status(204).end();
  }
  if (!tracker.store.metaGet(experiment.counterKey)) {
    tracker.store.metaSet(experiment.counterKey, JSON.stringify({a:0,b:0,pool:[],started:Date.now()}));
  }
  return (req,res) => {
    res.set('Cache-Control','private, no-store');
    const pass = () => res.status(204).end();
    const now = Date.now();
    const path = req.path.endsWith('/') ? req.path+'index.html' : req.path;
    const files = pages.get(path);
    if (!files || now < experiment.start || now >= experiment.end) return pass();
    const query = new URLSearchParams(req.originalUrl.split('?')[1]);
    const preview = query.has('mv-preview');
    const ua = req.headers['user-agent'];
    const returning = billing.test(path);
    const saved = /(?:^|;\s*)__Host-mv-site-v3=([ab])(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    if (!preview && (!ua || bots.test(ua) || req.method !== 'GET' ||
        req.headers['sec-gpc']==='1' || req.headers.dnt==='1' || query.has('gm-ignore') ||
        /prefetch|prerender/i.test(req.headers['sec-purpose'] || req.headers.purpose || '') ||
        (returning ? !saved : ['token','session_id','cs','code'].some(k=>query.has(k))))) return pass();
    const owner = tracker.auth.isOwner(req);
    const fresh = !preview && !saved && !owner;
    // Fetch Metadata is a signal only. Never change eligibility based on it.
    const source = !fresh ? 'returning' :
      req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document'
        ? 'navigation' : /text\/html/i.test(req.headers.accept || '') ? 'html' : 'other';
    const arm = preview ? (path.startsWith('/b/') || query.get('mv-preview')==='b' ? 'b':'a') :
      saved || (owner ? (path.startsWith('/b/') ? 'b':'a') : allocate(tracker.store, randomInt, source));
    const file = files[arm];
    const fallback = () => {
      if (fresh) {
        try {
          const state = JSON.parse(tracker.store.metaGet(experiment.counterKey));
          const counts = state.diagnostics[arm];
          counts.fallback = (counts.fallback || 0) + 1;
          tracker.store.metaSet(experiment.counterKey, JSON.stringify(state));
        } catch (error) { console.error('Delivery diagnostic failed', error.message); }
      }
      return pass();
    };
    readFile(join(root,file),'utf8',(err,html)=>{
      if (err) return fallback();
      let body;
      try { body = prepare(html,file,arm,!preview && !owner,source); }
      catch (error) { console.error(error.message); return fallback(); }
      if (fresh) res.set('Set-Cookie', cookie+'='+arm+'; Path=/; Secure; HttpOnly; SameSite=Lax; Expires='+new Date(experiment.end).toUTCString());
      res.set('Content-Type','text/html; charset=utf-8');
      res.end(body);
    });
  };
}

module.exports = { bluePaths, routes, allocate, prepare, delivery };
