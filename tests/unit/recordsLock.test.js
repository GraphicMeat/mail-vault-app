// The records archive (src-core/src/records) holds only if every change to the backup folder goes
// past it. All such changes run inside `mirror_mutation`: each function that starts one must also
// speak to the archive (`records::drive`), or stand below with the reason why it need not.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { rustNonTestCode } from './helpers/rustSources.js';

const NOT_MAIL = {
  'src-core/src/backup.rs copy_uids_to_mirror_checked': 'copy_one_to_mirror writes, through drive::put',
  'src-core/src/backup/plan.rs keep_ledger': 'writes the folder numbers of an Outlook account, no mail',
  'src-core/src/backup/plan.rs set_mark': 'writes or removes the archive mode marker, no mail',
  'src-core/src/backup/plan.rs settle_generation': 'set_aside moves the folder, through drive::folder_moved',
  'src-core/src/backup/plan.rs start_afresh': 'set_aside moves the folder, through drive::files_moved; else only the folder numbers go',
  'src-core/src/import_rehome.rs replay_at': 'the step it runs reports each new number, through drive::renamed',
  'src-core/src/vault_flags.rs apply_mirror': 'changes the flag letters in a name; folder, number and content stay',
};

const rustFiles = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? rustFiles(path) : name.endsWith('.rs') && !/tests?\.rs$/.test(name) ? [path] : [];
});

/** Each function that starts a change: `file fn` and its text. */
function changers() {
  const found = new Map();
  for (const file of ['src-core/src', 'src-daemon/src'].flatMap(rustFiles)) {
    if (/mirror_mutation\.rs$|accounts_doc\.rs$|[\\/]records[\\/]/.test(file)) continue;
    const code = rustNonTestCode(readFileSync(file, 'utf8'));
    for (const call of code.matchAll(/(?:\.|\b)mutate(?:_at|_versioned)?\(/g)) {
      const before = [...code.slice(0, call.index).matchAll(/^( *)(?:pub(?:\([\w ]+\))? )?(?:async )?fn (\w+)/gm)].pop();
      if (!before) continue;
      const end = code.indexOf(`\n${before[1]}}\n`, call.index);
      found.set(`${file.replace(/^.*?src-/, 'src-')} ${before[2]}`, code.slice(before.index, end));
    }
  }
  return found;
}

it('lets nothing change the backup folder behind the records archive', () => {
  const silent = [...changers()].filter(([, text]) => !/\b(records|drive)::/.test(text)).map(([name]) => name).sort();
  expect(silent.map(name => name.replaceAll('\\', '/'))).toEqual(Object.keys(NOT_MAIL).sort());
});

it('finds the places it watches', () => {
  expect(changers().size).toBeGreaterThan(8);
});
