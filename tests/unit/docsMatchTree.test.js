// The living docs name real files and real npm scripts. A renamed or deleted
// file fails here until the sentence that names it is fixed.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const DOCS = ['architecture.md', 'CLAUDE.md', 'BUILDING.md', 'README.md'];
const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n');
const files = new Set(tracked);
const names = new Set(tracked.map((f) => f.split('/').pop()));
const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));

// A path from a source root, or a bare component name. Runtime files
// (`job.json`), globs and elided paths (`native/.../X.kt`) are not claims about the tree.
const PATH = /`((?:src|src-[a-z-]+|scripts|tests|docs|vendor)\/[\w./-]+\.(?:rs|jsx?|mjs|cjs|sh|css|json|swift|kt|md))`/g;
const COMPONENT = /`(\w+\.jsx)`/g;

const missing = (text) => [
  ...[...text.matchAll(PATH)].map((m) => m[1]).filter((p) => !p.includes('...') && !files.has(p)),
  ...[...text.matchAll(COMPONENT)].map((m) => m[1]).filter((n) => !names.has(n)),
  ...[...text.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]).filter((s) => !scripts[s]),
];

describe('docs match the tree', () => {
  it.each(DOCS)('%s', (doc) => {
    expect(missing(readFileSync(doc, 'utf8'))).toEqual([]);
  });

  it('sees a missing path, component and script', () => {
    expect(missing('`src/nope.js` `Nope.jsx` npm run nope `src/main.jsx`')).toEqual(['src/nope.js', 'Nope.jsx', 'nope']);
  });
});
