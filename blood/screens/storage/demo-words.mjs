// node screens/storage/demo-words.mjs to-folder: a copy of the words with the sentences that only today's browser demo says
// (Backup > Import & Export) in the places of the real ones, for the checker. Without it every line below them stands elsewhere.
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
const to = process.argv[2], file = `${to}/words/en.json`, r = 'settings.backup.restore.';
cpSync('packages/words/assets', to, { recursive: true });
const all = JSON.parse(readFileSync(file, 'utf8'));
for (const [real, demo] of [['writeEverythingVaultSingleZip', 'demoBackupHint'], ['writeVaultStandardMboxFile', 'demoMboxHint'], ['zipHolds', 'demoExport']]) all[r + real] = all[r + demo];
writeFileSync(file, JSON.stringify(all));
