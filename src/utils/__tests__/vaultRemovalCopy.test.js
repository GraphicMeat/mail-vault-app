import { describe, it, expect } from 'vitest';
import { describeVaultRemoval } from '../custodyCopy';

describe('describeVaultRemoval', () => {
  it('names the vault when the server keeps a copy', () => {
    expect(describeVaultRemoval(false)).toEqual({
      title: 'Remove email from vault?',
      description: 'The copy in your vault is deleted. After that, the email is only on the server.',
      confirmLabel: 'Remove from vault',
    });
  });

  it('calls it a delete when the vault holds the only copy', () => {
    expect(describeVaultRemoval(true)).toEqual({
      title: 'Delete email?',
      description: 'This email exists only in your vault. Deleting it is permanent and cannot be undone.',
      confirmLabel: 'Delete',
    });
  });
});
