// The deployment switch publishes an allowlist. Caddy still has untouched
// originals for rollback, bots, opt-outs, error pages and the automatic cutoff.
import delivery from '../website/api/site-delivery.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function prepare(html, file, test) {
  if (!test) return html;
  if (test !== 'coast-v1') throw Error('Unknown MAILVAULT_HOME_TEST');
  return delivery.prepare(html,file,file.startsWith('b/') ? 'b':'a');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.env.MAILVAULT_HOME_TEST) {
  const generated = JSON.parse(readFileSync('website/b/pages.json', 'utf8'));
  const files = new Set([...delivery.routes(generated).values()].flatMap(pair=>[pair.a,pair.b]));
  for (const file of files) prepare(readFileSync('website/'+file,'utf8'),file,process.env.MAILVAULT_HOME_TEST);
  writeFileSync('website/b/site-test.json',JSON.stringify(generated));
  console.log('Validated '+files.size+' pages for server-side delivery');
}
