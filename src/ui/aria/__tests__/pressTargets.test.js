// @vitest-environment node
import { expect, it } from 'vitest';
import { globSync, readFileSync } from 'node:fs';
import { parse } from '@babel/parser';

// The app's build turns role="button" and <button> into React Aria controls (reviewElements.js),
// which keep a click to themselves: a handler on the box around one never runs. The minimized
// compose bubble could not be opened again.
it('gives every role="button" its own click handler', () => {
  const bare = [];
  const files = globSync('src/{components,ui}/**/*.jsx').filter((f) => !f.includes('__tests__'));
  for (const file of files) {
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(visit);
      if (node.type === 'JSXOpeningElement') {
        const attrs = node.attributes.filter((a) => a.type === 'JSXAttribute');
        const role = attrs.find((a) => a.name.name === 'role');
        const spread = attrs.length < node.attributes.length;
        if (role?.value?.value === 'button' && !spread && !attrs.some((a) => /^on(Click|Press)$/.test(a.name.name))) {
          bare.push(`${file}:${node.loc.start.line}`);
        }
      }
      for (const [key, value] of Object.entries(node)) if (key !== 'loc') visit(value);
    };
    visit(parse(readFileSync(file, 'utf8'), { sourceType: 'module', plugins: ['jsx'] }).program);
  }
  expect(files.length).toBeGreaterThan(100);
  expect(bare).toEqual([]);
});
