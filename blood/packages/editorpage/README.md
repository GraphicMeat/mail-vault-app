# editorpage

MailVault's TipTap compose editor as one HTML file, `dist/editor.html`, for a native WKWebView.
The editable area with its "/" menu and the card over a link; the host draws the toolbar and the link form.

```
npm install
npm run build      # src/ -> dist/editor.html (committed)
npm test           # node --test; needs playwright with Chromium (global is fine via NODE_PATH)
npm run expected   # rewrite test/expected from the app's own code (needs a mail-vault-app checkout)
```

## Host

Load the file as a string (`webview_load`, editable flag) and register a script message handler
named `host`. Call with `webview_eval`; wait for `ready` first. Encode every argument as JSON.

```js
editor.set("<p>Hello</p>")                  // load a body; no change message; caret at the end
editor.get(7)                               // posts {type:"html", id:7, html}
editor.run("bold")                          // returns true or false
editor.focus()                              // the web view itself must already be first responder
editor.theme({scheme:"dark", bg:"#0a0a12", text:"#e8e8ef", textMuted:"#a0a0b6",
              border:"#2e2e45", accent:"#6366f1", surfaceHover:"#1e1e2c", danger:"#f87171", font:"system-ui"})
```

Every theme key is optional. Before any call the page follows the system light/dark setting.

| Command | Args |
| --- | --- |
| `bold` `italic` `underline` `strike` `code` `codeBlock` `blockquote` `bulletList` `orderedList` | |
| `horizontalRule` `clearFormatting` `undo` `redo` | |
| `link` | `{href, text?}`: edits the link at the caret, else links the selection, else inserts. `example.com` becomes https, `a@example.com` mailto. A `javascript:` address returns false. An empty href removes |
| `unlink` `removeLinkWithText` | the link at the caret |
| `image` | `{src: "data:image/...", name}`: a picture the host picked or read itself |
| `insert` | `{html, at}`: `"caret"`, `"end"` of the person's own text, or `"own"`, in its place (its pictures stay). One undo step; the signature stays |
| `words` | the app's catalog keys and their texts: every `editor.slash.*` and `editor.link.open`/`edit`/`remove`/`removeWithText`. Without them the menus show the keys |
| `caretToBody` | caret where a reply is written: above the `--` separator, else the top; focuses, unless `{focus: false}` |
| `placeholder` | `{text}` (default `Write your message...`) |
| `spellcheck` | `{on}` (default on) |

Messages from the page:

| Message | When |
| --- | --- |
| `{type:"ready"}` | once |
| `{type:"escape"}` | Escape was pressed outside a composition and with no menu open: the host takes the keyboard back |
| `{type:"open", href}` | "Open link" on the card; http, https and mailto only |
| `{type:"editLink", href, text}` | "Edit" on the card: the link is selected, so the host's `link`, `unlink` and `removeLinkWithText` mean it |
| `{type:"change"}` | the document changed by the user or a command (not by `set`); ask with `get` |
| `{type:"state", bold, italic, underline, strike, code, codeBlock, blockquote, bulletList, orderedList, link, linkHref, linkText, selectionText, canUndo, canRedo, spellcheck}` | when any of them changes |
| `{type:"height", height}` | the content's height in CSS px, when it changes |
| `{type:"picture", name, size}` | once per pasted or dropped picture, after it is in |
| `{type:"html", id, html}` | answer to `get` |

A dropped file that is not a picture is swallowed; attaching it is the host's job.

## What `get` returns

The app's `editorHtml`: what compose keeps as a draft body. The send-time steps
(`inlineComposeSpacing`, `htmlToText`, `cid:` extraction) are not in the page.
As in the app today: a body ending in a list, quote, code block, rule or signature gains an empty
last paragraph; tables, headings and `dir` attributes of other mail are dropped outside an HTML
signature block; an empty editor is `<p><br></p>`. Remote pictures in a body stay in the HTML
but are not loaded or shown (the policy allows `data:` pictures only).

## Where the code comes from

mail-vault-app at commit `50503a91c`. `src/app/` is byte for byte (a test checks it):

| Here | App file |
| --- | --- |
| `src/app/editorHtml.js` | `src/utils/editorHtml.js` |
| `src/app/editorLinks.js` | `src/utils/editorLinks.js` |
| `src/app/fontFamilyMark.js` | `src/utils/fontFamilyMark.js` |
| `src/app/htmlSignature.js` | `src/utils/htmlSignature.js` |
| `src/app/signatureCaret.js` | `src/utils/signatureCaret.js` |
| `src/app/heavyData.js` | `src/utils/heavyData.js` |
| `src/app/codeLook.js` | `src/utils/codeLook.js` |
| `src/app/slashCommands.js` | `src/utils/slashCommands.js` |
| `src/app/emojiData.js` | `src/utils/emojiData.js` |
| `src/app/slashMenuExtension.js` | `src/components/slashMenuExtension.js` |

Adapted by hand:

| Here | From |
| --- | --- |
| `src/page.js`: paste, drop, `insertImages`, spell check rebuild, link target | `src/components/RichTextEditor.jsx` |
| `src/menus.js` | `src/components/SlashMenu.jsx`, `LinkCard` in `src/components/RichTextEditor.jsx` |
| `src/page.js`: `insert` | `src/utils/aiDraft.js` |
| `src/page.js`: `caretToBody` | `placeCaret` in `src/components/ComposeModal.jsx` |
| `src/page.css`: `.tiptap` rules | `src/styles/app-main.css` |
| `src/page.css`: color defaults | `src/styles/tokens.css` |

npm versions are the app's (`overrides` pins the ProseMirror packages).

## Not the same as the app

- Font: the system font, not Instrument Sans (not embedded). Downloaded Google fonts are not loaded.
- The menus cannot leave the page: in a low one they scroll, or open over the line.
- No picture resize handles and no "scale down?" question after a resize. The app has both only in
  the signature's editor (`imageTools`), not in compose; a signature page would need them.
