// The page the sign-in mail's link opens (signin-code-email.js): mail programs drop links with an
// app's own scheme, so this https page hands over to the app. The token is behind the #: the
// request for this page never carries it, and fetching the page spends nothing.
//
// Behind it, `.ref.platform` name the device that asked, when it waits (signin-code.js `wait`). On
// that kind of device the page opens the app by itself. On another one (the mail read on the
// computer, for the phone) the first button logs in the waiting device: only ever on a press, and
// next to the ref it shows, as the request may be someone else's.
const { LOCALES, resolveLocale, escapeHtml: e } = require('./send-link-email');
const { COPY, SIGNIN_OPEN_PATH, C, FONT, ICON_URL } = require('./signin-code-email');

// Text inside the page's script.
const js = (text) => JSON.stringify(text).replace(/</g, '\\u003c');

function signinOpenPage(lang) {
  const locale = resolveLocale(typeof lang === 'string' ? lang : '');
  const t = COPY[locale];
  return `<!DOCTYPE html>
<html lang="${e(LOCALES[locale].html)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${e(t.open)}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: ${C.page}; color: ${C.ink}; font: 16px/1.6 ${FONT}; }
  main { max-width: 360px; padding: 32px 24px; text-align: center; }
  img { width: 72px; height: 72px; }
  a, button { display: block; box-sizing: border-box; width: 100%; margin: 24px 0 0; border: 0; font: inherit; cursor: pointer; padding: 15px 20px; border-radius: 12px; background: ${C.brand}; color: #fff; font-weight: 700; text-decoration: none; }
  p { margin: 0; color: ${C.muted}; }
  a.second { background: none; color: ${C.brand}; padding: 8px; }
  p { margin-top: 24px; }
  #ref { margin: 8px 0 0; font: 700 28px/1.3 ui-monospace, Menlo, Consolas, monospace; letter-spacing: 4px; color: inherit; }
  [hidden] { display: none !important; }
  @media (prefers-color-scheme: dark) { body { background: #101119; color: #f2f2f7; } p { color: #a9adbd; } }
</style>
</head>
<body>
<main>
  <img src="${ICON_URL}" alt="MailVault">
  <div id="wait" hidden>
    <p>${e(t.approveHint)}</p>
    <p id="ref"></p>
    <button id="approve">${e(t.approve)}</button>
  </div>
  <a id="open" hidden>${e(t.open)}</a>
  <p id="note">${e(t.openAgain)}</p>
</main>
<script>
  var parts = location.hash.slice(1).split('.'), token = parts[0], ref = parts[1], asker = parts[2];
  var el = function (id) { return document.getElementById(id); };
  var ua = navigator.userAgent;
  var here = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'ios'
    : /Android/.test(ua) ? 'android' : /Macintosh/.test(ua) ? 'macos' : /Windows/.test(ua) ? 'windows' : 'linux';
  if (/^[A-Za-z0-9_-]{20,128}$/.test(token)) {
    var open = el('open');
    open.href = 'mailvault://activate?token=' + token;
    open.hidden = false;
    if (/^[A-Z0-9]{4}$/.test(ref || '') && asker) {
      if (asker === here) location.href = open.href;
      else {
        open.className = 'second';
        open.textContent = ${js(t.openHere)};
        el('ref').textContent = ref;
        el('wait').hidden = false;
      }
    }
    el('approve').onclick = function () {
      el('approve').disabled = true;
      var say = function (text) { el('wait').hidden = open.hidden = true; el('note').textContent = text; };
      fetch('/api/billing/signin/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: token }) })
        .then(function (r) {
          if (r.ok) return say(${js(t.done)});
          if (r.status === 400 || r.status === 410) return say(${js(t.gone)});
          el('approve').disabled = false;
        }, function () { el('approve').disabled = false; });
    };
  }
</script>
</body>
</html>
`;
}

module.exports = { signinOpenPage, SIGNIN_OPEN_PATH };
