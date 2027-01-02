import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { build } from '../build.js';
import { APP, hasApp, referenceScript } from './reference.js';

// require, so a playwright installed globally (NODE_PATH) is found too.
const { chromium } = createRequire(import.meta.url)('playwright');
const root = new URL('..', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const samples = readdirSync(new URL('samples/', root)).sort();
const sample = name => read(`samples/${name}`).trim();
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpA5QAAAABJRU5ErkJggg==';

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

/** editor.focus() lands a frame later. */
const focus = async page => {
  await page.evaluate(() => window.editor.focus());
  await page.waitForFunction(() => document.activeElement?.classList.contains('tiptap'));
};

/** A fresh page holding dist/editor.html, the native message handler stubbed. */
async function open({ host = true } = {}) {
  const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
  page.requests = [];
  page.errors = [];
  await page.route('**/*', route => { page.requests.push(route.request().url()); route.abort(); });
  page.on('pageerror', error => page.errors.push(error.message));
  if (host) {
    await page.addInitScript(() => {
      window.messages = [];
      window.webkit = { messageHandlers: { host: { postMessage: m => window.messages.push(JSON.parse(JSON.stringify(m))) } } };
    });
  }
  // setContent, not goto: like webview_load, about:blank with no base. The init script needs a navigation.
  await page.goto('about:blank');
  await page.setContent(read('dist/editor.html'));
  await page.waitForFunction(() => window.editor);
  return page;
}

const messages = (page, type) => page.evaluate(t => window.messages.filter(m => m.type === t), type);
const state = async page => (await messages(page, 'state')).at(-1);
const clear = page => page.evaluate(() => { window.messages.length = 0; });
const set = (page, html) => page.evaluate(h => window.editor.set(h), html);
const run = (page, command, args) => page.evaluate(([c, a]) => window.editor.run(c, a), [command, args]);
async function get(page, id = 1) {
  await page.evaluate(i => window.editor.get(i), id);
  return (await messages(page, 'html')).filter(m => m.id === id).at(-1).html;
}
const selectAll = page => page.locator('.tiptap').press('ControlOrMeta+a');

describe('the built file', () => {
  test('dist/editor.html is what src builds', async () => {
    assert.equal(read('dist/editor.html'), await build());
  });

  test('one file that blocks all network and names no outside file', () => {
    const html = read('dist/editor.html');
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'sha256-[^']+'(;|$)/);
    assert.match(csp, /img-src data:(;|$)/);
    assert.doesNotMatch(csp, /https?:|\*|unsafe-eval/);
    assert.equal(html.match(/<script/g).length, 1);
    const [markup] = html.split('<script>'); // the script holds the patterns it refuses
    assert.doesNotMatch(markup, /<link|src=|@import|url\(/);
  });

  test('src/app is the app source at 50503a91c, byte for byte', { skip: !hasApp }, () => {
    for (const file of readdirSync(new URL('src/app/', root))) {
      const folder = file === 'slashMenuExtension.js' ? 'components' : 'utils';
      const original = execFileSync('git', ['-C', APP, 'show', `50503a91c:src/${folder}/${file}`], { encoding: 'utf8' });
      assert.equal(read(`src/app/${file}`), original, file);
    }
  });
});

describe('bridge', () => {
  test('ready first, then state and height; no errors, no requests', async () => {
    const page = await open();
    const all = await page.evaluate(() => window.messages);
    assert.equal(all[0].type, 'ready');
    assert.deepEqual(await state(page), {
      type: 'state', bold: false, italic: false, underline: false, strike: false, code: false, codeBlock: false,
      blockquote: false, bulletList: false, orderedList: false, link: false, linkHref: '', linkText: '',
      selectionText: '', canUndo: false, canRedo: false, spellcheck: true,
    });
    assert.ok((await messages(page, 'height')).at(-1).height > 0);
    assert.deepEqual(page.errors, []);
    assert.deepEqual(page.requests, []);
    await page.close();
  });

  test('set then get answers with the id; set itself is not a change', async () => {
    const page = await open();
    await clear(page);
    await set(page, '<p>Hello</p>');
    assert.equal(await get(page, 'draft-7'), '<p>Hello</p>');
    assert.deepEqual(await messages(page, 'change'), []);
    await page.close();
  });

  test('set leaves a caret, not the selection the last body had', async () => {
    const page = await open();
    await set(page, '<p>one</p>');
    await selectAll(page);
    await set(page, '<p>two</p>');
    assert.equal((await state(page)).selectionText, '');
    await focus(page);
    await page.keyboard.type('!');
    assert.equal(await get(page), '<p>two!</p>');
    await page.close();
  });

  test('typing posts change and undo state; a shortcut posts state', async () => {
    const page = await open();
    await focus(page);
    await clear(page);
    await page.keyboard.type('Hi');
    assert.equal((await messages(page, 'change')).length, 2);
    assert.equal((await state(page)).canUndo, true);
    await page.keyboard.press('ControlOrMeta+b');
    assert.equal((await state(page)).bold, true);
    assert.equal(await get(page), '<p>Hi</p>');
    await page.close();
  });

  test('an input method composes into the body (Chromium\'s; WebKit\'s is the editor proof\'s job)', async () => {
    const page = await open();
    await focus(page);
    const ime = await page.context().newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
    await ime.send('Input.imeSetComposition', { text: 'かん', selectionStart: 2, selectionEnd: 2 });
    await ime.send('Input.insertText', { text: '漢' });
    await page.waitForTimeout(100);
    assert.equal(await get(page), '<p>漢</p>');
    await page.close();
  });

  test('Escape is told to the host, and nothing else is typed', async () => {
    const page = await open();
    await focus(page);
    await page.keyboard.type('a');
    await clear(page);
    await page.keyboard.press('Escape');
    assert.equal((await messages(page, 'escape')).length, 1);
    assert.equal(await get(page), '<p>a</p>');
    await page.close();
  });

  test('works with no native handler', async () => {
    const page = await open({ host: false });
    await set(page, '<p>x</p>');
    await page.evaluate(() => { window.editor.get(1); window.editor.focus(); window.editor.run('bold'); });
    assert.deepEqual(page.errors, []);
    await page.close();
  });

  test('height follows the content both ways', async () => {
    const page = await open();
    const height = async () => { await page.waitForTimeout(100); return (await messages(page, 'height')).at(-1).height; };
    const empty = await height();
    await set(page, '<p>line</p>'.repeat(60));
    const tall = await height();
    assert.ok(tall > 1000 && tall > empty, `${empty} -> ${tall}`);
    await set(page, '<p>line</p>');
    assert.equal(await height(), empty);
    await page.close();
  });

  test('theme sets colors, spell check is on and can be switched off, the placeholder is the host\'s', async () => {
    const page = await open();
    const body = page.locator('.tiptap');
    await page.evaluate(() => window.editor.theme({ scheme: 'dark', bg: '#010203', text: '#fafbfc' }));
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(1, 2, 3)');
    assert.equal(await body.evaluate(el => getComputedStyle(el).color), 'rgb(250, 251, 252)');
    assert.equal(await body.getAttribute('spellcheck'), 'true');
    await set(page, '<p>teh</p>');
    await run(page, 'spellcheck', { on: false });
    assert.equal(await body.getAttribute('spellcheck'), 'false');
    assert.equal((await state(page)).spellcheck, false);
    assert.equal(await get(page), '<p>teh</p>');
    await set(page, '');
    await run(page, 'placeholder', { text: 'Rašyk čia' });
    assert.equal(await page.locator('.tiptap p').getAttribute('data-placeholder'), 'Rašyk čia');
    assert.equal(await body.getAttribute('aria-label'), 'Rašyk čia');
    await page.close();
  });

  test('focus and a click below the text put the caret in the editor', async () => {
    const page = await open();
    await focus(page);
    await page.evaluate(() => document.activeElement.blur());
    await page.mouse.click(300, 380);
    await page.keyboard.type('below');
    assert.equal(await get(page), '<p>below</p>');
    await page.close();
  });
});

describe('commands', () => {
  const marks = [['bold', '<strong>word</strong>'], ['italic', '<em>word</em>'], ['underline', '<u>word</u>'],
    ['strike', '<s>word</s>'], ['code', '<code>word</code>']];
  const blocks = [['bulletList', '<ul><li><p>word</p></li></ul>'], ['orderedList', '<ol><li><p>word</p></li></ol>'],
    ['blockquote', '<blockquote><p>word</p></blockquote>'], ['codeBlock', '<pre><code>word</code></pre>']];

  test('each toggle changes the HTML and says so', async () => {
    const page = await open();
    for (const [command, wrapped] of [...marks, ...blocks]) {
      await set(page, '<p>word</p>');
      // A mark wants the word selected; a block toggle is for the line the caret is in.
      if (marks.some(m => m[0] === command)) await selectAll(page);
      assert.equal(await run(page, command), true, command);
      assert.equal((await state(page))[command], true, command);
      // A block that is not a paragraph gets an empty line after it, as in the app.
      assert.equal((await get(page)).replace(/<p><br><\/p>$/, ''), marks.some(m => m[0] === command) ? `<p>${wrapped}</p>` : wrapped);
    }
    await page.close();
  });

  test('clear formatting; an unknown command is refused', async () => {
    const page = await open();
    await set(page, '<blockquote><p><strong>word</strong></p></blockquote>');
    await selectAll(page);
    await run(page, 'clearFormatting');
    assert.doesNotMatch(await get(page), /strong|blockquote/);
    assert.equal(await run(page, 'nothing'), false);
    assert.equal(await run(page, 'toString'), false);
    await page.close();
  });

  test('a link: over a selection, edited at the caret, removed; javascript: refused', async () => {
    const page = await open();
    const a = (href, text) => `<a target="_blank" rel="noopener noreferrer" href="${href}">${text}</a>`;
    await set(page, '<p>read this</p>');
    await selectAll(page);
    assert.equal((await state(page)).selectionText, 'read this');
    assert.equal(await run(page, 'link', { href: 'example.com' }), true);
    assert.equal(await get(page), `<p>${a('https://example.com', 'read this')}</p>`);
    let now = await state(page);
    assert.deepEqual([now.link, now.linkHref, now.linkText], [true, 'https://example.com', 'read this']);
    assert.equal(await run(page, 'link', { href: 'ada@example.com', text: 'Ada' }), true);
    assert.equal(await get(page), `<p>${a('mailto:ada@example.com', 'Ada')}</p>`);
    assert.equal(await run(page, 'link', { href: 'javascript:alert(1)' }), false);
    assert.equal(await get(page), `<p>${a('mailto:ada@example.com', 'Ada')}</p>`);
    assert.equal(await run(page, 'unlink'), true);
    now = await state(page);
    assert.deepEqual([now.link, now.linkHref], [false, '']);
    assert.equal(await get(page), '<p>Ada</p>');
    await run(page, 'link', { href: 'https://example.org' });
    assert.match(await get(page), /^<p>Ada<a [^>]+>https:\/\/example\.org<\/a><\/p>$/);
    await run(page, 'removeLinkWithText');
    assert.equal(await get(page), '<p>Ada</p>');
    await page.close();
  });

  test('undo and redo; loading a body is not something to undo', async () => {
    const page = await open();
    await set(page, '<p>old</p>');
    assert.equal((await state(page)).canUndo, false);
    await focus(page);
    await page.keyboard.type(' typed');
    await run(page, 'undo');
    assert.equal(await get(page), '<p>old</p>');
    assert.equal((await state(page)).canRedo, true);
    await run(page, 'redo');
    assert.equal(await get(page), '<p>old typed</p>');
    await set(page, '<p>another draft</p>');
    await run(page, 'undo');
    assert.equal(await get(page), '<p>another draft</p>');
    await page.close();
  });

  test('caretToBody puts a reply\'s caret above the signature separator', async () => {
    const page = await open();
    await set(page, '<p></p><p>--</p><p>Ada</p>');
    await run(page, 'caretToBody');
    await page.waitForFunction(() => document.activeElement?.classList.contains('tiptap'));
    await page.keyboard.type('Thanks');
    assert.equal(await get(page), '<p>Thanks</p><p>--</p><p>Ada</p>');
    await page.close();
  });

  test('caretToBody without focus leaves the keyboard where it is; the caret waits in its place', async () => {
    const page = await open();
    await set(page, '<p></p><p>--</p><p>Ada</p>');
    await run(page, 'caretToBody', { focus: false });
    await page.waitForTimeout(100); // focus would land a frame later
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('tiptap')), false);
    await focus(page);
    await page.keyboard.type('Thanks');
    assert.equal(await get(page), '<p>Thanks</p><p>--</p><p>Ada</p>');
    await page.close();
  });
});

describe('pictures', () => {
  const give = (page, type, files) => page.evaluate(([kind, list, png]) => {
    const data = new DataTransfer();
    for (const [name, mime] of list) data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], name, { type: mime }));
    const target = document.querySelector('.tiptap');
    const box = target.getBoundingClientRect();
    const event = kind === 'paste'
      ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
      : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true, clientX: box.x + 20, clientY: box.y + 20 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }, [type, files, PNG]);
  const bytes = Buffer.from(PNG, 'base64').length;

  for (const kind of ['paste', 'drop']) {
    test(`${kind}: inline data: pictures, a message for each, in order`, async () => {
      const page = await open();
      await clear(page);
      assert.equal(await give(page, kind, [['one.png', 'image/png'], ['two.png', 'image/png']]), true);
      await page.waitForFunction(() => window.messages.filter(m => m.type === 'picture').length === 2);
      assert.deepEqual(await messages(page, 'picture'),
        [{ type: 'picture', name: 'one.png', size: bytes }, { type: 'picture', name: 'two.png', size: bytes }]);
      const img = name => `<img src="data:image/png;base64,${PNG}" alt="${name}" title="${name}">`;
      assert.ok((await get(page)).startsWith(img('one.png') + img('two.png')), await get(page));
      assert.ok((await messages(page, 'change')).length > 0);
      await page.close();
    });
  }

  test('a dropped file that is not a picture is swallowed', async () => {
    const page = await open();
    await set(page, '<p>kept</p>');
    assert.equal(await give(page, 'drop', [['notes.txt', 'text/plain']]), true);
    await page.waitForTimeout(100);
    assert.equal(await get(page), '<p>kept</p>');
    assert.deepEqual(await messages(page, 'picture'), []);
    await page.close();
  });

  test('a picture the host read itself (file picker) goes in by command', async () => {
    const page = await open();
    const src = `data:image/png;base64,${PNG}`;
    assert.equal(await run(page, 'image', { src, name: 'p.png' }), true);
    assert.equal(await run(page, 'image', { src: 'https://example.com/p.png', name: 'p' }), false);
    assert.ok((await get(page)).startsWith(`<img src="${src}" alt="p.png" title="p.png">`));
    await page.close();
  });
});

describe('HTML in = HTML out, as the app', () => {
  let page, app;
  before(async () => {
    page = await open();
    if (!hasApp) return;
    app = await browser.newPage();
    await app.setContent('<!doctype html><body></body>');
    await app.addScriptTag({ content: await referenceScript() });
  });
  after(async () => { await page.close(); await app?.close(); });

  async function same(input, expected) {
    await set(page, input);
    const out = await get(page);
    if (app) assert.equal(out, await app.evaluate(h => window.appHtml(h), input), 'differs from the app');
    if (expected !== undefined) assert.equal(out, expected);
    await set(page, out);
    assert.equal(await get(page), out, 'a second pass changes it');
    return out;
  }

  for (const name of samples) {
    test(name, async () => { await same(sample(name), read(`test/expected/${name}`)); });
  }

  test('the signature block is kept exactly; right-to-left text stays', async () => {
    const out = await same(sample('signature.html'));
    assert.ok(out.includes(/<div data-mv-signature-html.*<\/div>/.exec(sample('signature.html'))[0]), out);
    assert.match(await same(sample('unicode-rtl.html')), /שלום עולם.*مرحبا/);
  });

  test('a picture over 64 KB (the app names it while typing) comes out whole', async () => {
    const src = `data:image/png;base64,${PNG.slice(0, -2)}${'AAAA'.repeat(30000)}==`;
    const out = await same(`<p>big</p><img src="${src}">`);
    assert.ok(out.includes(src));
  });
});

describe('hostile HTML', () => {
  const hostile = `<p onclick="window.pwned=1">hi<script>window.pwned=1</script></p>
    <img src="https://tracker.example.com/pixel.gif" onerror="window.pwned=1">
    <img src=x onerror="window.pwned=1"><iframe src="https://example.com/f" srcdoc="<script>parent.pwned=1</script>"></iframe>
    <link rel="stylesheet" href="https://example.com/a.css"><style>@import url(https://example.com/b.css); body{background:url(https://example.com/c.png)}</style>
    <svg onload="window.pwned=1"></svg><a href="javascript:window.pwned=1">js</a>
    <p style="background:url(https://example.com/d.png)">styled</p>
    <div data-mv-signature-html=""><img src="https://example.com/sig.png" onerror="window.pwned=1"><b style="background:url(https://example.com/e.png)">s</b></div>`;

  async function check(page) {
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.pwned), undefined);
    assert.deepEqual(page.requests, []);
    assert.equal(await page.locator('.tiptap script, .tiptap iframe, .tiptap style, .tiptap [onerror], .tiptap [onclick]').count(), 0);
    assert.doesNotMatch(await get(page, 9), /<script|onerror|onclick|javascript:|<iframe|@import/);
  }

  test('pasted: nothing runs, nothing loads', async () => {
    const page = await open();
    const prevented = await page.evaluate(html => {
      const data = new DataTransfer();
      data.setData('text/html', html);
      const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      document.querySelector('.tiptap').dispatchEvent(event);
      return event.defaultPrevented;
    }, hostile);
    assert.equal(prevented, true);
    assert.match(await get(page), /styled/);
    await check(page);
    await page.close();
  });

  test('set by the host: nothing runs, nothing loads', async () => {
    const page = await open();
    await set(page, hostile);
    await check(page);
    await page.close();
  });

  test('the policy alone stops a script or a fetch that got in', async () => {
    const page = await open();
    const blocked = await page.evaluate(async () => {
      document.body.insertAdjacentHTML('beforeend', '<img src="https://example.com/x.png" onerror="window.pwned=1">');
      const fetched = await fetch('https://example.com/').then(() => 'loaded', () => 'blocked');
      await new Promise(resolve => setTimeout(resolve, 100));
      return { fetched, pwned: window.pwned ?? null };
    });
    assert.deepEqual(blocked, { fetched: 'blocked', pwned: null });
    assert.deepEqual(page.requests, []);
    await page.close();
  });
});
