// Copies the nine catalogs from a mail-vault-app checkout:  node gen/copy.mjs <checkout>
// Copied whole: the desktop reads `mobile.` keys too, so no key is certainly the phone's alone.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const LANGS = ['en', 'es', 'fr', 'it', 'de', 'pt-BR', 'ja', 'ko', 'zh-Hans'];
const app = process.argv[2];
if (!app) throw new Error('usage: node gen/copy.mjs <mail-vault-app checkout>');
const out = new URL('../assets/words/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
for (const lang of LANGS) copyFileSync(join(app, 'src/i18n/locales', `${lang}.json`), join(out, `${lang}.json`));
