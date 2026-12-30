/* Shared acquisition interactions for English and generated localized pages. */
(() => {
  'use strict';
  const html = document.documentElement;
  const coast = html.dataset.variant === 'b';
  const languageLinks = document.querySelectorAll('.mv-language a[hreflang], .mv-lang a[hreflang]');
  const pageLanguage = html.lang || 'en';
  let runtimeCopy = {};
  try { runtimeCopy = JSON.parse(document.querySelector('#mv-runtime-copy')?.textContent || '{}'); } catch { /* defaults keep the page usable */ }
  const runtimeText = (key, fallback) => runtimeCopy[key] || fallback;
  // Explicit localized URLs win. Restore a saved choice on English entry pages
  // only when that page advertises an equivalent translation.
  try {
    const saved = localStorage.getItem('mv-language');
    const alternate = Array.from(document.querySelectorAll('link[rel="alternate"][hreflang]'))
      .find(link => link.hreflang === saved);
    if (pageLanguage === 'en' && saved && saved !== 'en' && alternate) {
      const target = new URL(alternate.href);
      location.replace(target.pathname + location.search + location.hash);
      return;
    }
    if (!coast && pageLanguage !== 'en') localStorage.setItem('mv-language', pageLanguage);
  } catch { /* language navigation also works without browser storage */ }
  if (!coast) languageLinks.forEach(link => link.addEventListener('click', () => {
    try { localStorage.setItem('mv-language', link.hreflang); } catch { /* optional preference */ }
  }));
  const query = new URLSearchParams(location.search);
  // Source memory: the first visit keeps where it came from in this browser for 90 days, so
  // a trial started later (often days later, from inside the app) can be traced to it. A
  // visit from a paid ad (a paid utm_medium, or an ad click id) keeps its campaign tags;
  // any other keeps the tags of its link, else the name of the site that linked here (the
  // host only, never the page or a search query), else "direct". First touch wins, except
  // that a paid ad replaces an unpaid source: the ad is what we pay for and must measure.
  // The source stays on this site: it leaves the browser only with a checkout
  // (web-checkout.js, and the page Stripe returns to, below). No consent bar: nothing here
  // reaches a third party. A browser sending Global Privacy Control, or one that used the
  // privacy page's "forget" button, is never remembered.
  try {
    const AD_SOURCE_KEY = 'mv-ad-source';
    const AD_SOURCE_MS = 90 * 864e5;
    const tag = key => (query.get(key) || '').slice(0, 200);
    const remembered = () => {
      try {
        const saved = JSON.parse(localStorage.getItem(AD_SOURCE_KEY) || 'null');
        if (saved && saved.utm_source && Date.now() - saved.at < AD_SOURCE_MS) return saved;
      } catch { /* unreadable: same as nothing remembered */ }
      return null;
    };
    const isPaid = medium => /^(cpc|ppc|paid|paid[-_ ]?social|ads?)$/.test(String(medium || '').toLowerCase());
    const paidVisit = isPaid(tag('utm_medium')) || query.has('rdt_cid');
    // The site that linked here: its host alone. Our own pages and Stripe's checkout are not a source.
    let referrer = '';
    try { referrer = new URL(document.referrer).hostname.replace(/^www\./, '').slice(0, 200); } catch { /* no referrer */ }
    if (referrer === location.hostname.replace(/^www\./, '')) referrer = '';
    const searchEngine = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia|brave|kagi|baidu|yandex|startpage|qwant)\./.test(referrer);
    // Back from Stripe: `session_id` after a web checkout, `cs` after one started in the app.
    const checkout = query.get('cs') || query.get('session_id') || '';
    const returning = Boolean(checkout) || referrer === 'checkout.stripe.com';
    const optedOut = navigator.globalPrivacyControl === true || localStorage.getItem(AD_SOURCE_KEY) === 'off';
    if (optedOut && localStorage.getItem(AD_SOURCE_KEY) !== 'off') localStorage.removeItem(AD_SOURCE_KEY);
    document.querySelectorAll('[data-ad-source-forget]').forEach(button => button.addEventListener('click', () => {
      try { localStorage.setItem(AD_SOURCE_KEY, 'off'); } catch { /* nothing was kept either */ }
      const status = document.querySelector('[data-ad-source-status]');
      if (status) status.textContent = 'Done. This browser no longer remembers where it came from, and will not in future.';
    }));
    const held = remembered();
    if (!optedOut && !returning && (!held || (paidVisit && !isPaid(held.utm_medium)))) {
      const unpaidMedium = referrer ? (searchEngine ? 'organic' : 'referral') : 'direct';
      localStorage.setItem(AD_SOURCE_KEY, JSON.stringify({
        utm_source: tag('utm_source') || (query.has('rdt_cid') ? 'reddit' : paidVisit ? 'ad' : referrer || 'direct'),
        utm_medium: tag('utm_medium') || (paidVisit ? 'paid' : tag('utm_source') ? 'referral' : unpaidMedium),
        utm_campaign: tag('utm_campaign'),
        utm_content: tag('utm_content'),
        utm_term: tag('utm_term'),
        first_landing: location.pathname.slice(0, 200),
        first_touch: new Date().toISOString().slice(0, 10),
        at: Date.now(),
      }));
    }
    // The checkout id is a credential, so `cs` leaves the address bar before any other script
    // runs (welcome.js does the same for `session_id`).
    if (query.has('cs')) {
      query.delete('cs');
      const rest = query.toString();
      try { history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : '') + location.hash); } catch { /* nothing more to do */ }
    }
    const source = remembered();
    if (source && /^cs_(?:test|live)_[A-Za-z0-9]+$/.test(checkout)) {
      const { at, ...tags } = source;
      fetch('/api/billing/attribution', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: checkout, ...tags }),
        keepalive: true,
      }).catch(() => { /* measurement only: the purchase is unaffected */ });
    }
  } catch { /* no storage: no ad source, the site is unaffected */ }
  // Reddit ad measurement: only a visit that began on a Reddit ad (click id, or utm source reddit
  // with a paid medium) pulls in the consent bar and pixel; the privacy page loads the file for
  // its withdraw button. Everyone else downloads nothing and never reaches Reddit.
  try {
    const utm = key => (query.get(key) || '').toLowerCase();
    if (query.has('rdt_cid') || (utm('utm_source') === 'reddit' && /^(cpc|ppc|paid|paid[-_ ]?social|ads?)$/.test(utm('utm_medium')))) sessionStorage.setItem('mv-reddit-ad', '1');
    if (sessionStorage.getItem('mv-reddit-ad') === '1' || document.querySelector('[data-ad-consent-reset]')) {
      const loader = document.createElement('script');
      loader.src = '/assets/reddit-pixel.js?v=20261109-signup2';
      loader.defer = true;
      document.head.append(loader);
    }
  } catch { /* no storage: no ad measurement, the site is unaffected */ }
  const selectedPlan = ['free', 'yearly', 'monthly'].includes(query.get('plan')) ? query.get('plan') : 'free';
  try {
    html.classList.toggle('dark', localStorage.theme === 'dark' || (!localStorage.theme && matchMedia('(prefers-color-scheme: dark)').matches));
  } catch { html.classList.toggle('dark', matchMedia('(prefers-color-scheme: dark)').matches); }
  if (coast) html.classList.remove('dark');
  // The bar's theme button, plus its twin in the phone menu.
  const themes = document.querySelectorAll('.mv-theme');
  function labelTheme() {
    if (pageLanguage === 'en') themes.forEach(theme => theme.setAttribute('aria-label', html.classList.contains('dark') ? 'Switch to light theme' : 'Switch to dark theme'));
  }
  labelTheme();
  // Screenshots ship in a light and a dark set. `<source media="(prefers-color-
  // scheme: dark)">` gets the first paint right with scripting off; the site's
  // own toggle is a class on <html>, which no media query can see, so once this
  // script knows the answer it overrules the query outright.
  const shotSources = document.querySelectorAll('picture source[data-shot-dark]');
  function syncShots() {
    const dark = html.classList.contains('dark');
    shotSources.forEach(source => { source.media = dark ? 'all' : 'not all'; });
  }
  syncShots();
  themes.forEach(theme => theme.addEventListener('click', () => {
    html.classList.toggle('dark');
    try { localStorage.theme = html.classList.contains('dark') ? 'dark' : 'light'; } catch { /* preference is optional */ }
    labelTheme();
    syncShots();
  }));
  document.querySelectorAll('.mv-navlinks a, .mv-mobile-menu nav a').forEach(link => {
    const target = new URL(link.href);
    if (!target.hash && target.pathname === location.pathname) link.setAttribute('aria-current', 'page');
  });
  const menus = document.querySelectorAll('.mv-language, .mv-mobile-menu');
  menus.forEach(menu => {
    menu.addEventListener('toggle', () => { if (menu.open) menus.forEach(other => { if (other !== menu) other.open = false; }); });
    menu.querySelectorAll('a').forEach(link => link.addEventListener('click', () => { menu.open = false; }));
  });
  document.addEventListener('click', e => menus.forEach(menu => { if (!menu.contains(e.target)) menu.open = false; }));
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') menus.forEach(menu => { if (menu.open) { menu.open = false; menu.querySelector('summary').focus(); } });
  });

  const sitePath = location.pathname.replace(/^\/b\//, '/');
  const locale = sitePath.match(/^\/(?:de|fr|es|it|ja|ko|zh|pt-br)(?=\/|$)/)?.[0] || '';
  const previewBlue = coast && !html.hasAttribute('data-live-blue') && !window.mvDesign;
  const siteRoot = (previewBlue ? '/b' : '') + locale;
  function setBilling(period) {
    document.querySelectorAll('[data-billing-panel]').forEach(el => { el.hidden = el.dataset.billingPanel !== period; });
    document.querySelectorAll('[data-premium-cta]').forEach(el => { el.href = siteRoot + '/get-started.html?plan=' + encodeURIComponent(period); });
  }
  document.querySelectorAll('input[name="billing"]').forEach(input => input.addEventListener('change', () => { if (input.checked) setBilling(input.value); }));
  const checked = document.querySelector('input[name="billing"]:checked');
  if (checked) { setBilling(checked.value); document.querySelector('.mv-billing').hidden = false; }
  // URL intent survives refresh/bookmark without storing a visitor identifier.
  // It does not start checkout or imply that the desktop app received the plan.
  document.querySelectorAll('[data-plan-copy]').forEach(el => { el.hidden = el.dataset.planCopy !== selectedPlan; });
  const steps = document.querySelector('#already-installed');
  if (steps && selectedPlan !== 'free' && pageLanguage === 'en') document.title = selectedPlan === 'yearly' ? 'Set up your MailVault yearly trial' : 'Set up MailVault monthly Premium';

  // Phones and tablets, iPadOS included: it reports a Mac user agent but has touch points.
  const mobile = /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const linux = /Linux/.test(navigator.userAgent) && !mobile;
  const mac = /Macintosh|Mac OS X/.test(navigator.userAgent) && !mobile;
  const windows = /Windows NT/.test(navigator.userAgent) && !mobile;
  if (mobile) document.querySelectorAll('.mv-mobile-device').forEach(el => { el.hidden = false; });
  // A phone cannot run MailVault, so the homepage offers to email the link
  // instead (data-hero-platform="mobile"). Pages without that offer keep the fallback.
  const heroPlatform = mobile ? 'mobile' : mac ? 'mac' : windows ? 'windows' : linux ? 'linux' : '';
  const arm = /aarch64|arm64|armv8/i.test(navigator.userAgent);
  if (coast) {
    html.dataset.coastPlatform = heroPlatform === 'linux'
      ? (arm ? 'arm64' : 'amd64')
      : heroPlatform;
  }
  const ownPlatform = heroPlatform && document.querySelector('[data-platform="' + heroPlatform + '"]');
  if (ownPlatform) ownPlatform.parentElement.prepend(ownPlatform);
  // Only the visitor's own action stays. The homepage hero has no fallback and
  // shows macOS without a script, so an unknown platform keeps that default.
  if (heroPlatform && document.querySelector('[data-hero-platform="' + heroPlatform + '"]')) {
    document.querySelectorAll('[data-hero-platform]').forEach(el => { el.hidden = el.dataset.heroPlatform !== heroPlatform; });
  }
  // One .deb button for Linux: pick the ARM build when the browser says so.
  if (arm) document.querySelectorAll('[data-linux-deb]').forEach(link => {
    link.dataset.download = 'arm64';
    link.dataset.acquisitionDownload = 'arm64';
  });
  const installers = ['mac', 'windows', 'amd64', 'arm64'];
  const autoDownload = document.querySelector('[data-auto-download]');
  if (autoDownload) {
    // The thank-you page takes its installer from the button that sent the visitor here.
    const platform = query.get('platform');
    if (installers.includes(platform)) autoDownload.dataset.download = autoDownload.dataset.acquisitionDownload = platform;
    const steps = { mac: 'mac', windows: 'windows', amd64: 'linux', arm64: 'linux' }[autoDownload.dataset.download];
    if (steps) document.querySelectorAll('[data-install]').forEach(el => { el.hidden = el.dataset.install !== steps; });
  } else {
    // Every installer button, the bar's Download included, goes through the
    // thank-you page: it starts the file and shows the install steps.
    const own = mac ? 'mac' : windows ? 'windows' : linux ? (arm ? 'arm64' : 'amd64') : '';
    if (own) document.querySelectorAll('.mv-nav-download:not(.mv-secondary), .mv-mobile-menu nav a[href*="/get-started.html"]').forEach(link => { link.dataset.download = own; });
    document.querySelectorAll(installers.map(p => '[data-download="' + p + '"]').join()).forEach(link => {
      link.href = (previewBlue && !locale ? '/b/install.html' : siteRoot + '/thank-you.html') + '?platform=' + link.dataset.download + '&start=1';
      link.setAttribute('data-download-page', '');
    });
  }

  // Same anonymous aggregate event as the existing site; no app telemetry or IDs.
  const productionHost = ['mailvaultapp.com', 'www.mailvaultapp.com'].includes(location.hostname);
  const pageVersion = coast ? 'coast-b' : 'homepage-en-20261002';
  function acquisitionEvent(name, properties = {}) {
    if (!productionHost) return;
    try {
      if (!window.gm) {
        const queue = (...args) => { queue.q.push(args); };
        queue.q = [];
        window.gm = queue;
      }
      const send = window.mvExperimentEvent || window.gm;
      if (name === 'web_checkout_start') send(name, { page_version: pageVersion, ...properties });
      else window.gm(name, { page_version: pageVersion, ...properties });
      if (name === 'download_action' && properties.destination === 'file') {
        send('installer_request', { platform: properties.platform });
      }
    } catch { /* navigation must not depend on analytics */ }
  }
  function metric(event) {
    if (!productionHost) return;
    try { navigator.sendBeacon('/api/metrics/e', event); } catch { /* navigation must not depend on metrics */ }
  }
  if (coast && !html.dataset.coastPage) {
    acquisitionEvent(autoDownload ? 'install_view' : 'home_view', { platform: html.dataset.coastPlatform });
    document.querySelectorAll('[data-get], [data-os]').forEach(link => link.addEventListener('click', () => {
      acquisitionEvent('home_cta', {
        placement: link.dataset.place || 'platforms',
        destination: link.hash === '#send' ? 'send_link' : link.hash === '#download' ? 'platforms' : 'thank_you',
        platform: link.dataset.os || html.dataset.coastPlatform,
      });
    }));
  }
  if (sitePath === '/pricing.html') metric('pricing_view');
  if (document.body.dataset.acquisitionPage === 'setup') {
    const setupView = () => acquisitionEvent('setup_view', { plan: selectedPlan });
    if (document.readyState === 'complete') setupView();
    else document.addEventListener('DOMContentLoaded', setupView, { once:true });
  }
  document.querySelectorAll('[data-download]:not([data-download-page])').forEach(link => link.addEventListener('click', () => metric('download_click')));
  document.querySelectorAll('[data-acquisition-event]').forEach(link => link.addEventListener('click', () => acquisitionEvent(link.dataset.acquisitionEvent, {
    ...(link.dataset.acquisitionPlacement ? { placement: link.dataset.acquisitionPlacement } : {}),
    ...(link.dataset.acquisitionDestination ? { destination: link.dataset.acquisitionDestination } : {}),
  })));
  document.querySelectorAll('[data-acquisition-download]:not([data-download-page])').forEach(link => link.addEventListener('click', () => acquisitionEvent('download_action', {
    platform: link.dataset.acquisitionDownload,
    destination: link.dataset.acquisitionResult || (link.dataset.acquisitionDownload === 'snap' ? 'store' : 'fallback'),
  })));
  // Every other CTA: named by where it goes, not by its (localized) label.
  const cta = 'a.mv-button, button.mv-button, .mv-text-link, .mv-navlinks a, .mv-mobile-menu nav a, .mv-footer nav a, .mv-community-actions > *, .mv-social';
  document.addEventListener('click', e => {
    const el = e.target.closest?.(cta);
    if (!el || el.matches('[data-acquisition-event], [data-acquisition-download]') || el.closest('[data-send-link]')) return;
    const href = el.getAttribute('href');
    const url = href && new URL(href, location.href);
    const target = !url ? '#' + (el.id || (el.matches('[data-vote]') ? 'heart' : 'button'))
      : url.origin === location.origin ? url.pathname.replace(/^\/(de|fr|es|it|ja|ko|zh|pt-br)\//, '/') + url.hash
      : url.hostname + url.pathname;
    const placement = el.closest('header') ? 'header' : el.closest('footer') ? 'footer' : el.closest('section[id]')?.id || 'page';
    acquisitionEvent('cta_click', { target, placement });
  });

  const downloadStatus = document.querySelector('[data-download-status]');
  // A [data-download-page] button leads to a page that starts the download itself.
  const direct = platform => '[data-download="' + platform + '"]:not([data-download-page])';
  const downloadControls = document.querySelectorAll(installers.map(direct).join());
  let releaseLinks;
  if (downloadControls.length) {
    releaseLinks = fetch('https://api.github.com/repos/GraphicMeat/mail-vault-app/releases/latest', { signal: AbortSignal.timeout(10000) })
      .then(r => { if (!r.ok) throw new Error('release unavailable'); return r.json(); })
      .then(release => {
        if (!Array.isArray(release.assets)) throw new Error('release unavailable');
        const matches = {
          mac: release.assets.find(a => /\.dmg$/.test(a.name)),
          windows: release.assets.find(a => /-setup\.exe$/.test(a.name)),
          amd64: release.assets.find(a => /amd64.*\.deb$/.test(a.name)),
          arm64: release.assets.find(a => /arm64.*\.deb$/.test(a.name)),
        };
        // Only the platforms this page offers count towards "all links ready".
        const wanted = Object.keys(matches).filter(platform => document.querySelector(direct(platform)));
        let resolved = 0;
        Object.entries(matches).forEach(([platform, asset]) => {
          if (!asset || !wanted.includes(platform)) return;
          const url = new URL(asset.browser_download_url);
          if (url.origin !== 'https://github.com' || !url.pathname.startsWith('/GraphicMeat/mail-vault-app/releases/download/')) return;
          document.querySelectorAll(direct(platform)).forEach(link => { link.href = url.href; link.dataset.acquisitionResult = 'file'; });
          resolved++;
        });
        if (downloadStatus) downloadStatus.textContent = resolved === wanted.length
          ? (runtimeCopy.releaseReady || 'Latest release: {release}. Direct download links are ready.').replace('{release}', release.tag_name || 'available')
          : (runtimeCopy.releasePartial || 'Some downloads open the latest release page. Choose the file for your computer there.');
      })
      .catch(() => { if (downloadStatus) downloadStatus.textContent = runtimeCopy.releaseFallback || 'Direct links could not load. The download buttons open the latest release page instead; choose the file for your computer there.'; });
    // A click that beats the release lookup waits briefly for the direct file
    // instead of dropping the visitor on the release page.
    downloadControls.forEach(link => link.addEventListener('click', e => {
      if (link.dataset.acquisitionResult === 'file' || link.target === '_blank') return;
      e.preventDefault();
      Promise.race([releaseLinks, new Promise(resolve => setTimeout(resolve, 4000))]).then(() => {
        if (link.dataset.acquisitionResult === 'file') link.click();
        else location.assign(link.href);
      });
    }));
    // The thank-you and Windows pages start the installer when reached from a download button.
    if (autoDownload && query.has('start')) {
      query.delete('start');
      try { history.replaceState(null, '', location.pathname + (String(query) ? '?' + query : '') + location.hash); } catch { /* a reload may download again */ }
      // Clicking the button itself records the download like a visitor's click would.
      releaseLinks.then(() => { if (autoDownload.dataset.acquisitionResult === 'file') autoDownload.click(); });
    }
  }

  // Homepage proof line: installer downloads across all releases, counted and
  // cached hourly by the site's API. Rounded down so it reads as a floor.
  const downloadTotals = document.querySelectorAll('[data-download-total]');
  if (downloadTotals.length) {
    fetch('/api/downloads', { signal: AbortSignal.timeout(8000) })
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(data => {
        const total = data.installers;
        if (!Number.isInteger(total) || total < 100) return;
        const step = 10 ** Math.max(2, Math.floor(Math.log10(total)) - 1);
        const floor = Math.floor(total / step) * step;
        downloadTotals.forEach(node => { node.textContent = floor.toLocaleString(pageLanguage) + '+'; });
        document.querySelectorAll('[data-download-proof]').forEach(el => { el.hidden = false; });
      }).catch(() => {});
  }

  // GitHub stars and hearts in the header. The homepage's community section
  // loads the same counts, so this only fetches where that section is absent.
  const countNodes = (name) => document.querySelectorAll('[data-' + name + '], #' + name);
  function showCount(name, value) {
    if (!Number.isInteger(value) || value < 0) return;
    countNodes(name).forEach(node => { node.textContent = value.toLocaleString(pageLanguage); node.hidden = false; });
  }
  const voteButtons = document.querySelectorAll('[data-vote]');
  let voted = false;
  try { voted = localStorage.getItem('mailvault-voted') === 'true'; } catch { /* hearts still work without storage */ }
  const reflectVote = () => voteButtons.forEach(button => button.setAttribute('aria-pressed', String(voted)));
  reflectVote();
  if ((voteButtons.length || (coast && countNodes('github-stars').length)) && !document.getElementById('want-this-btn')) {
    // Unauthenticated GitHub API calls are capped per visitor, so reuse the
    // star count for the session instead of asking on every page.
    let stars = NaN;
    try { stars = Number(sessionStorage.getItem('mv-github-stars')); } catch { /* optional cache */ }
    if (stars > 0) showCount('github-stars', stars);
    else fetch('https://api.github.com/repos/GraphicMeat/mail-vault-app', { signal: AbortSignal.timeout(10000) })
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(repo => {
        showCount('github-stars', repo.stargazers_count);
        try { sessionStorage.setItem('mv-github-stars', String(repo.stargazers_count)); } catch { /* optional cache */ }
      }).catch(() => {});
    if (voteButtons.length) fetch('/api/votes').then(r => r.ok ? r.json() : Promise.reject()).then(data => showCount('vote-count', data.count)).catch(() => {});
  }
  voteButtons.forEach(button => button.addEventListener('click', async () => {
    if (voted || button.disabled) return;
    voteButtons.forEach(b => { b.disabled = true; });
    try {
      const response = await fetch('/api/votes', { method: 'POST', headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('vote failed');
      const data = await response.json();
      showCount('vote-count', data.count);
      voted = true;
      try { localStorage.setItem('mailvault-voted', 'true'); } catch { /* counted server-side anyway */ }
      reflectVote();
    } catch { /* the heart stays unpressed so the visitor can try again */ }
    finally { voteButtons.forEach(b => { b.disabled = false; }); }
  }));

  const dialog = document.querySelector('.mv-lightbox');
  let previousFocus;
  document.querySelectorAll('[data-image]').forEach(button => button.addEventListener('click', () => {
    const source = button.querySelector('img');
    previousFocus = button;
    const image = dialog.querySelector('img');
    // The thumbnail may be the light or the dark candidate. Reading the img's
    // own srcset would enlarge the light shot over a dark page, so ask the
    // <picture> which source is actually matching right now.
    const picture = source.closest('picture');
    const active = picture && [...picture.querySelectorAll('source')]
      .find((candidate) => candidate.srcset && (!candidate.media || matchMedia(candidate.media).matches));
    const set = (active && active.srcset) || source.srcset;
    image.src = set.split(',').pop().trim().split(/\s+/)[0] || source.src;
    image.alt = source.alt;
    dialog.querySelector('p').textContent = source.alt;
    dialog.showModal();
    document.body.style.overflow = 'hidden';
  }));
  dialog?.querySelector('[data-close-image]').addEventListener('click', () => dialog.close());
  dialog?.addEventListener('click', e => { if (e.target === dialog) { const r = dialog.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close(); } });
  dialog?.addEventListener('close', () => { document.body.style.overflow = ''; previousFocus?.focus(); });

  document.querySelectorAll('[data-subscribe]').forEach(form => {
    const status = form.querySelector('[data-form-status]');
    const emailInput = form.elements.email;
    const subscribedText = () => runtimeText('newsletterSubscribed', 'Almost there. Check your inbox and press the button in our email to confirm.');
    if (query.has('subscribed')) status.textContent = subscribedText();
    if (query.has('subscribe_error')) status.textContent = runtimeText('newsletterQueryError', 'That did not go through. Check your email address and try again.');

    // Sign-up is two steps so a typo never costs anyone a mail: the first press
    // shows the address back, and only "send" posts it. Without JavaScript the
    // form posts straight through; the server mails a confirm link either way.
    const row = form.querySelector('.mv-form-row');
    const label = form.querySelector('label');
    const review = document.createElement('div');
    review.className = 'mv-review';
    review.hidden = true;
    review.setAttribute('role', 'group');
    const ask = document.createElement('p');
    ask.className = 'mv-review-ask';
    ask.id = `${emailInput.id}-review-ask`;
    ask.textContent = runtimeText('newsletterReviewAsk', 'Send the confirmation to this address?');
    review.setAttribute('aria-labelledby', ask.id);
    const shown = document.createElement('p');
    shown.className = 'mv-review-email';
    const actions = document.createElement('div');
    actions.className = 'mv-review-actions';
    const sendButton = document.createElement('button');
    sendButton.type = 'button';
    sendButton.className = 'mv-button mv-secondary';
    sendButton.textContent = runtimeText('newsletterReviewSend', 'Yes, send it');
    const changeButton = document.createElement('button');
    changeButton.type = 'button';
    changeButton.className = 'mv-review-change';
    changeButton.textContent = runtimeText('newsletterReviewChange', 'Change it');
    actions.append(sendButton, changeButton);
    review.append(ask, shown, actions);
    form.insertBefore(review, status);

    const showForm = () => {
      review.hidden = true;
      if (row) row.hidden = false;
      if (label) label.hidden = false;
    };
    changeButton.addEventListener('click', () => { showForm(); emailInput.focus(); });

    form.addEventListener('submit', e => {
      e.preventDefault();
      status.textContent = '';
      shown.textContent = emailInput.value.trim(); // textContent: the visitor's text is never markup
      if (row) row.hidden = true;
      if (label) label.hidden = true;
      review.hidden = false;
      sendButton.focus();
    });

    sendButton.addEventListener('click', async () => {
      if (sendButton.disabled) return;
      const sendLabel = sendButton.textContent;
      sendButton.disabled = true;
      changeButton.disabled = true;
      sendButton.textContent = runtimeText('newsletterSubmitting', 'Sending…');
      sendButton.setAttribute('aria-busy', 'true');
      status.textContent = '';
      let ok = false;
      try {
        if (!navigator.onLine) throw new Error(runtimeText('newsletterOffline', 'You appear to be offline. Reconnect and try again.'));
        const response = await fetch(form.action, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({email:emailInput.value.trim(), lang:document.documentElement.lang || 'en'}), signal:AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error(response.status === 429 ? runtimeText('newsletterRateLimit', 'Too many attempts. Wait a minute and try again.') : runtimeText('newsletterSaveError', 'We could not send the email. Please try again in a moment.'));
        status.textContent = subscribedText();
        form.reset();
        ok = true;
      } catch (error) {
        status.textContent = error.name === 'TypeError' || error.name === 'TimeoutError' ? runtimeText('newsletterReachError', 'We could not reach the server. Check your connection and try again.') : error.message;
      } finally {
        sendButton.disabled = false;
        changeButton.disabled = false;
        sendButton.textContent = sendLabel;
        sendButton.removeAttribute('aria-busy');
        showForm();
        if (!ok) emailInput.focus();
      }
    });
  });
  // Email me the download link (phones and tablets). The forms also post
  // without a script; the API then redirects back with ?send_link=<outcome>.
  const sendLinkCopy = {
    invalid: () => runtimeText('sendLinkInvalid', 'Check the email address and try again.'),
    limited: () => runtimeText('sendLinkLimited', 'Too many tries. Please try again later.'),
    failed: () => runtimeText('sendLinkFailed', 'We could not send it right now. Please try again in a moment.'),
  };
  function openSendLink(form) {
    const opener = document.querySelector('[data-send-link-open][aria-controls="' + form.id + '"]');
    if (opener) { opener.hidden = true; opener.setAttribute('aria-expanded', 'true'); }
    form.hidden = false;
  }
  function sendLinkDone(form) {
    openSendLink(form);
    form.hidden = true;
    const done = document.querySelector('[data-send-link-done="' + form.dataset.sendLink + '"]');
    if (done) { done.hidden = false; done.focus(); }
  }
  document.querySelectorAll('[data-send-link-open]').forEach(button => button.addEventListener('click', () => {
    const form = document.getElementById(button.getAttribute('aria-controls'));
    if (!form) return;
    openSendLink(form);
    form.elements.email.focus();
  }));
  document.querySelectorAll('[data-send-link]').forEach(form => {
    const status = form.querySelector('[data-send-link-status]');
    const placement = form.dataset.sendLink;
    // The localized pages are copies of the English one, so the language comes from the path.
    form.elements.lang.value = locale.slice(1) || 'en';
    // The hero's form is a phone's main action, so it starts open there (no
    // focus, or the keyboard would cover the page). A computer gets a quiet link to it.
    if (form.hasAttribute('data-send-link-primary')) {
      if (mobile) openSendLink(form);
      else {
        const opener = document.querySelector('[data-send-link-open][aria-controls="' + form.id + '"]');
        if (opener) opener.hidden = false;
      }
    }
    const returned = query.get('send_link');
    const returnedHere = (location.hash === '#download' ? 'final' : 'hero') === placement;
    if (mobile && returned && returnedHere) {
      if (returned === 'sent') sendLinkDone(form);
      else if (Object.hasOwn(sendLinkCopy, returned)) { openSendLink(form); status.textContent = sendLinkCopy[returned](); }
    }
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const button = form.querySelector('[type="submit"]');
      if (button.disabled) return;
      const label = button.textContent;
      button.disabled = true;
      button.textContent = runtimeText('sendLinkSending', 'Sending…');
      button.setAttribute('aria-busy', 'true');
      status.textContent = '';
      try {
        const response = await fetch(form.action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ email: form.elements.email.value, lang: form.elements.lang.value, website: form.elements.website.value, placement }),
          signal: AbortSignal.timeout(15000),
        });
        if (response.ok) {
          sendLinkDone(form);
          acquisitionEvent('send_link', { placement });
          return;
        }
        status.textContent = (response.status === 400 ? sendLinkCopy.invalid : response.status === 429 ? sendLinkCopy.limited : sendLinkCopy.failed)();
      } catch {
        status.textContent = runtimeText('newsletterReachError', 'We could not reach the server. Check your connection and try again.');
      } finally { button.disabled = false; button.textContent = label; button.removeAttribute('aria-busy'); }
    });
  });
  // Feature videos: a section stays hidden until its YouTube id is filled in, and
  // nothing is requested from YouTube until the visitor presses play.
  document.querySelectorAll('.fp-video[data-youtube-id]').forEach(box => {
    const id = box.dataset.youtubeId;
    const play = box.querySelector('.fp-play');
    if (!/^[\w-]{11}$/.test(id) || !play) return;
    box.hidden = false;
    play.addEventListener('click', () => {
      const frame = document.createElement('iframe');
      frame.src = 'https://www.youtube-nocookie.com/embed/' + id + '?autoplay=1&rel=0';
      frame.title = box.getAttribute('aria-label') || 'Video';
      frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
      frame.allowFullscreen = true;
      play.replaceWith(frame);
    }, { once: true });
  });

  // Feature clips: muted loops with preload="none", so nothing downloads until
  // one plays. A clip plays while at least half of it is on screen and pauses
  // when it leaves or the tab is hidden. Nothing starts before the visitor's
  // first scroll (no autoplay above the fold), and never with reduced motion.
  const clips = [...document.querySelectorAll('.mv-clip video')];
  // Each clip has a dark cut and a light one beside it: <clip>.mp4 and <clip>.light.mp4,
  // posters <clip>-poster.jpg / <clip>.jpg and their .light twins. The theme is the
  // `dark` class on <html>, so watch it rather than a media query. The hero sits on a
  // dark band in either theme and keeps its clip.
  const cut = (url, light) => {
    const base = url.replace(/\.light(\.\w+)$/, '$1');
    return light ? base.replace(/(\.\w+)$/, '.light$1') : base;
  };
  const swapAttr = (el, name, light) => {
    const now = el.getAttribute(name);
    if (now && cut(now, light) !== now) el.setAttribute(name, cut(now, light));
  };
  function syncClips() {
    const light = !html.classList.contains('dark');
    clips.filter(video => !video.closest('.hm-hero-clip')).forEach(video => {
      const card = video.closest('.mv-clip');
      const still = card.querySelector('.mv-clip-poster');
      if (still) swapAttr(still, 'src', light);
      swapAttr(video, 'poster', light);
      const file = video.querySelector('source');
      if (!file || cut(file.getAttribute('src'), light) === file.getAttribute('src')) return;
      const running = !video.paused;
      swapAttr(file, 'src', light);
      try { video.load(); } catch { /* the poster stays */ }
      if (card.classList.contains('is-live')) {
        card.classList.remove('is-live');
        video.addEventListener('playing', () => card.classList.add('is-live'), { once: true });
      }
      if (running) { try { Promise.resolve(video.play()).catch(() => {}); } catch { /* the poster stays */ } }
    });
  }
  syncClips();
  try { new MutationObserver(syncClips).observe(html, { attributes: true, attributeFilter: ['class'] }); } catch { /* the first cut stays */ }
  let reducedMotion = false;
  try { reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* treat as no preference */ }
  clips.forEach(video => video.addEventListener('playing', () => {
    acquisitionEvent('clip_play', { clip: video.closest('.mv-clip').dataset.clip });
  }, { once: true }));
  if (clips.length && !reducedMotion && 'IntersectionObserver' in window) {
    const onScreen = new Set();
    const play = video => {
      if (document.hidden) return;
      try { Promise.resolve(video.play()).catch(() => {}); } catch { /* the poster stays */ }
    };
    const pause = video => { try { video.pause(); } catch { /* already stopped */ } };
    const watch = () => {
      const observer = new IntersectionObserver(entries => entries.forEach(entry => {
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) { onScreen.add(entry.target); play(entry.target); }
        else { onScreen.delete(entry.target); pause(entry.target); }
      }), { threshold: [0, 0.5] });
      clips.forEach(video => observer.observe(video));
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) clips.forEach(pause);
        else onScreen.forEach(play);
      });
    };
    if (window.scrollY > 0) watch();
    else window.addEventListener('scroll', watch, { once: true, passive: true });
  }
})();
