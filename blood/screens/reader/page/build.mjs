// Writes ../page_text.blood: the script of the reader's hidden page, as a Blood constant. `node build.mjs <folder with esbuild>`,
// for example the app's own checkout. Run it after a change here or in packages/mailpage/dist.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const { build } = createRequire(`${process.argv[2] || here('../../../packages/mailpage')}/x.js`)('esbuild');
const common = { bundle: true, minify: true, format: 'iife', target: 'safari16', charset: 'ascii', write: false, legalComments: 'none' };
const inScript = (js) => js.replace(/<(?=\/?script|!--)/gi, '\\x3C').trim().replace(/;$/, '');
const extras = await build({ ...common, entryPoints: [here('extras.js')] });
const text = `function(readerOptions){${inScript(extras.outputFiles[0].text)}}`;
const plugin = { name: 'text', setup(b) {
  b.onResolve({ filter: /^text:/ }, ({ path }) => ({ path, namespace: 'text' }));
  b.onLoad({ filter: /.*/, namespace: 'text' }, () => ({ contents: text, loader: 'text' }));
} };
const maker = await build({ ...common, entryPoints: [here('maker.js')], plugins: [plugin] });
const all = inScript(`${readFileSync(here('../../../packages/mailpage/dist/mailpage.js'), 'utf8')}\n${maker.outputFiles[0].text}`);
// Only the export dialog has this one. modern-screenshot, which draws a page on a canvas, is under the MIT licence.
// The two pictures of the maker's sign lie in it too.
const exporter = await build({ ...common, loader: { '.png': 'dataurl', '.webp': 'dataurl' }, entryPoints: [here('exporter.js')], nodePaths: [`${process.argv[2] || here('../../../packages/mailpage')}/node_modules`] });
const made = inScript(exporter.outputFiles[0].text);
const literal = (js) => js.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, () => '$$').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
  .replace(/[\u0000-\u001f\u007f-\uffff]/g, (c) => `\\u{${c.charCodeAt(0).toString(16)}}`);
writeFileSync(here('../page_text.blood'), `/// Made by page/build.mjs from packages/mailpage and page/. Do not edit.\nnamespace reader\n\nconst MAKER: str = "${literal(all)}"\n`);
writeFileSync(here('../export_text.blood'), `/// Made by page/build.mjs from page/exporter.js. Do not edit.\nnamespace reader\n\nconst EXPORTER: str = "${literal(made)}"\n`);
writeFileSync(here('exporter.out.js'), made);
writeFileSync(here('maker.out.js'), all);
