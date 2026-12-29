#!/usr/bin/env node
// Writes src-core/assets/smime-roots.der: the certificates Mozilla trusts to issue S/MIME
// certificates (what Thunderbird uses), DER after DER. Run again to refresh them.
//   node scripts/smime-roots.mjs [certdata.txt]
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE = 'https://raw.githubusercontent.com/mozilla/gecko-dev/master/security/nss/lib/ckfw/builtins/certdata.txt';
const text = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : await (await fetch(SOURCE)).text();

const octal = (block, name) => {
  const m = block.match(new RegExp(`^${name} MULTILINE_OCTAL\\n([\\s\\S]*?)^END`, 'm'));
  return m && Buffer.from([...m[1].matchAll(/\\(\d{3})/g)].map(b => parseInt(b[1], 8)));
};
const id = block => `${octal(block, 'CKA_ISSUER')?.toString('hex')}:${octal(block, 'CKA_SERIAL_NUMBER')?.toString('hex')}`;

const objects = text.split(/^(?=CKA_CLASS )/m).slice(1);
const trusted = new Set(objects
  .filter(o => /^CKA_TRUST_EMAIL_PROTECTION CK_TRUST CKT_NSS_TRUSTED_DELEGATOR$/m.test(o))
  .map(id));
const roots = objects
  .filter(o => o.startsWith('CKA_CLASS CK_OBJECT_CLASS CKO_CERTIFICATE') && trusted.has(id(o)))
  // Mozilla is winding these down for mail: only certificates issued before a date still count.
  .filter(o => !/^CKA_NSS_EMAIL_DISTRUST_AFTER MULTILINE_OCTAL/m.test(o))
  .map(o => octal(o, 'CKA_VALUE'));
if (roots.length < 50) throw new Error(`only ${roots.length} roots found: the source changed its format`);
writeFileSync(fileURLToPath(new URL('../src-core/assets/smime-roots.der', import.meta.url)), Buffer.concat(roots));
console.log(`${roots.length} roots`);
