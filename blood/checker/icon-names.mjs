// Writes packages/checker/icons.blood: the name today's page gives an icon, for each letter of the icon face.
import { readFileSync, writeFileSync } from 'node:fs';
const at = name => new URL(`../packages/${name}`, import.meta.url);
const names = [...readFileSync(at('looks/icons.blood'), 'utf8').matchAll(/^pub const (ICON_\w+)/gm)].map(m => m[1]);
// Lucide writes trash-2 and a-z alike.
const row = n => `    (looks.${n}, "${n.slice(5).toLowerCase().replaceAll('_', '-')}")`;
writeFileSync(at('checker/icons.blood'), `/// Written by checker/icon-names.mjs. Do not edit.\nnamespace checker\n\npriv const ICONS: [(str, str); ${names.length}] = [\n${names.map(row).join('\n')}\n]\nfn icon_name(letter: str) -> str {\n    for (l, name) in ICONS { if l == letter { return name.clone() } }\n    "unknown"\n}\n`);
