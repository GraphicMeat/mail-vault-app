// Run only in the deployment build, once translations and the parallel pages exist.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import delivery from '../website/api/site-delivery.js';
import experiment from '../website/api/home-test.js';

export function publish(html, file, original) {
  // Restore indexing rules, localized alternates and social previews from the public URL.
  const metadata = original.match(/<(?:meta\b[^>]*(?:name="(?:robots|description|twitter:[^"]+)"|property="og:[^"]+")[^>]*|link\b[^>]*hreflang="[^"]+"[^>]*)>/gi) || [];
  // Register the file-click listener before the deferred auto-download script.
  const tracker = html.match(/<script\b[^>]*src="\/gm\.js[^"]*"[^>]*>\s*<\/script>/)?.[0];
  if (!tracker) throw Error('Missing Meatlytics on '+file);
  const page = delivery.bluePaths(html.replace(tracker,''), file)
    .replace(/<meta charset=[^>]+>/i, charset => charset + tracker + '<meta name="color-scheme" content="light only">')
    .replace(/<meta\b[^>]*(?:name="(?:robots|description|twitter:[^"]+)"|property="og:[^"]+")[^>]*>/gi,'')
    .replace('</head>', () => metadata.join('\n') + '\n</head>')
    .replace('data-variant="b"', 'data-variant="b" data-live-blue')
    .replace('data-tag="coast-b"', 'data-attribution data-tag="'+experiment.rollout+'"')
    .replace(/(<form\b[^>]*\bdata-web-checkout(?=[\s=>])[^>]*>)/g, '$1<input type="hidden" name="home_test" value="'+experiment.rollout+'">')
    .replace(/english-site\.js(?:\?v=[^"]*)?"/g, 'english-site.js?v=blue-live1"');
  if (!page.includes('data-live-blue') || !page.includes('data-attribution data-tag=')) throw Error('Missing Blue layout or tracker on '+file);
  return page;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = path => readFileSync('website/'+path,'utf8');
  const manifest = JSON.parse(read('b/pages.json'));
  const pages = delivery.routes(manifest);
  // Transactional pages and errors were excluded from the experiment.
  for (const file of manifest) {
    if (!pages.has(file.slice(1))) pages.set(file.slice(1), {a:file.slice(2), b:file});
  }

  // Read the originals before writing aliases that share metadata with another page.
  const output = new Map();
  for (const [url, pair] of pages) {
    if (url.startsWith('/b/') || !pair.b.startsWith('b/')) continue;
    output.set(url, publish(read(pair.b),pair.b,read(pair.a)));
  }
  for (const [url, html] of output) {
    writeFileSync('website'+url, html);

  }
  console.log('Published '+output.size+' Blue pages');
}
