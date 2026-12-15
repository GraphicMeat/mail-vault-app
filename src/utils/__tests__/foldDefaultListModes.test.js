import { describe, expect, it } from 'vitest';
import { foldDefault, isFoldedAccount } from '../folderModes';

describe('fold default', () => {
  it('folds every folder block outside the tree, All Inboxes and groups included', () => {
    for (const mode of ['shared', 'separate', 'nested', 'pinned', 'smart']) {
      expect(foldDefault('acc', mode)).toBe(true);
      expect(foldDefault('__unified', mode)).toBe(true);
      expect(isFoldedAccount({}, '__group:Work', mode)).toBe(true);
    }
  });

  it('keeps the tree as it was: accounts folded, All Inboxes open', () => {
    expect(foldDefault('acc', 'tree')).toBe(true);
    expect(foldDefault('__unified', 'tree')).toBe(false);
  });
});
