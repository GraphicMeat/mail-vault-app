// Writes dist/mailpage.js and dist/thread.html. `node build.mjs`, after `npm ci`.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const common = { bundle: true, minify: true, format: 'iife', target: 'safari16', charset: 'ascii', write: false, legalComments: 'none' };
// The HTML parser reads these three inside a <script>; escaped they mean the same in strings and patterns.
const inScript = (js) => js.replace(/<(?=\/?script|!--)/gi, '\\x3C').trim().replace(/;$/, '');

const page = await build({ ...common, entryPoints: [here('src/page.js')] });
const pageText = `function(mailPageOptions){${inScript(page.outputFiles[0].text)}}`;

const reader = await transform(readFileSync(createRequire(import.meta.url).resolve('darkreader/darkreader.js'), 'utf8'), { minify: true, target: 'safari16', charset: 'ascii', legalComments: 'none' });
// From MailVault src/utils/frameScriptSources.js: a page left while it loads has no body, and Dark Reader's ready step reads it.
const skipBodiless = "document.addEventListener('readystatechange',function(e){if(!document.body)e.stopImmediatePropagation()});";
const readerText = `function(o){${skipBodiless}(function(){${inScript(reader.code)}}).call(window);try{window.DarkReader.enable(o)}catch(e){console.error('[DarkReader enable]',e)}}`;

const texts = {
  name: 'texts',
  setup(b) {
    b.onResolve({ filter: /^text:/ }, ({ path }) => ({ path, namespace: 'text' }));
    b.onLoad({ filter: /.*/, namespace: 'text' }, ({ path }) => ({ contents: path === 'text:page' ? pageText : readerText, loader: 'text' }));
  },
};
const banner = '/* mailPage.build({html, theme, palette, external, nonce, signature, labels}). Contains Dark Reader 4.9.120, MIT License, Copyright (c) 2026 Dark Reader Ltd. Built by build.mjs. */';
const main = await build({ ...common, entryPoints: [here('src/index.js')], plugins: [texts] });
const mainText = main.outputFiles[0].text;
const thread = await build({ ...common, entryPoints: [here('src/thread.js')] });

mkdirSync(here('dist'), { recursive: true });
writeFileSync(here('dist/mailpage.js'), `${banner}\n${mainText}`);
writeFileSync(here('dist/thread.html'), readFileSync(here('src/thread.html'), 'utf8')
  .replace('/*SCRIPT*/', () => `${banner}\n${inScript(mainText)};${inScript(thread.outputFiles[0].text)}`));
