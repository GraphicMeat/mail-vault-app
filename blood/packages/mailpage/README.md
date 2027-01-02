# mailpage

Turns an email's HTML into the page MailVault shows, for a web view that shows it as the top document.

```js
mailPage.build({
  html,                  // the mail's HTML, after cid: pictures were put in and the daemon's body.scan
  theme: 'light',        // or 'dark'
  palette: 'indigo',     // a MailVault palette name, or { background: '#rrggbb', text: '#rrggbb' }; used in dark only
  external: false,       // only `true` lets https pictures load
  nonce,                 // 16 or more of A-Z a-z 0-9 _ -, new and random for every page
  signature: 'smart',    // 'smart' | 'collapsed' | 'always-show' | 'always-hide'
  labels: { showQuote, hideQuote, showSignature, hideSignature }, // English when left out
}) // the whole document, as a string
```

- `dist/mailpage.js` is one script that sets `globalThis.mailPage`. It needs no DOM. Without `crypto.getRandomValues` (plain
  JavaScriptCore) `nonce` is required, and `build` throws without it.
- The page posts to `window.webkit.messageHandlers.host`: `{type:"height", height}`, `{type:"fold", open}`, `{type:"selection", text}`.
  Without that handler it posts nothing.
- `dist/thread.html` shows several mails, each in a sandboxed frame without an origin: `window.thread.set([{html, ...}])`, with
  `build`'s options per mail. It posts its own `height`; `fold` and `selection` also carry the mail's `index`.

## What the program must do
- Take every click on a link before WebKit does (`packages/webview` does): a refused navigation has already connected to the link's server.
- Refuse every navigation and hand it out as a link. The policy stops scripts, forms, frames and requests, not a click on a link.
- Make the view as tall as the posted height and do the vertical scrolling. The page pans sideways by itself when the mail is too wide.
- Paint the palette's background behind the view until the page shows (`drawsBackground` off), or the empty view flashes white.

## Differs from MailVault today
- The policy names everything, because a page of its own inherits nothing from the app.
- `<link>` and `autofocus` in a mail are disarmed too: a preconnect obeys no policy, and a focused field would take j and k.
- Our scripts and the rules that show a hidden page are in the head: an unclosed comment in the mail swallowed them at the end.
- `vh` in a mail's CSS is 1px, the value MailVault measures with. It draws them at the frame's final height, so such a mail
  can sit a little higher here. A `(min-height)` media query is not handled.
- The posted height is the document's own. MailVault adds 8 px.
- Bare addresses become links inside the page, so after `body.scan`, which used to see them.
- Not here: link alert marks, privacy mode, search highlight, installed Google Fonts, context menu.

## Where it comes from
MailVault (`mail-vault-app`) at commit 50503a91c:

| Here | There |
| --- | --- |
| `src/copied/foldDetection.js` | `src/utils/foldDetection.js`, unchanged |
| `src/copied/hiddenRoot.js`, `darkScheme.js`, `linkUrls.js` | `src/shared/`, unchanged |
| `src/copied/htmlFixes.js` | `src/utils/emailIframeTemplate.js`, the string functions |
| `src/copied/linkify.js` | `src/utils/linkify.js`, and `splitAddresses` of `src/utils/mailto.js` |
| `src/copied/look.js` | `src/utils/mailChrome.js`, `darkReaderInject.js`, `codeLook.js` |
| the document in `src/index.js` | `buildEmailIframeHtml` in `emailIframeTemplate.js`; the policy from `src/services/bodyScan.js` and `src-tauri/tauri.conf.json` |
| folds and height in `src/page.js` | `src/utils/frameScriptSources.js`, `iframeQuoteFolding.js`, `emailIframeAutoSize.js`, rewritten for a top document |

Dark Reader 4.9.120 (MIT) is inside both files in `dist`.

## Build and test
`npm ci && npm run build && npm test`. `test/page.check.mjs` needs a `playwright` that Node can find, with Chromium. Samples are made up.
