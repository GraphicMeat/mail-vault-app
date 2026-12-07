// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { bindNativeRows, captureSelectionSnapshot, coherentNativeIdentity } from '../headerIdentity.js';

const proof = { accountId: 'a', mailbox: 'INBOX', uidValidity: 9, originHash: 'o' };

describe('row identity the daemon stamps', () => {
  it('a snapshot of a daemon-stamped row carries its generation and Message-ID', () => {
    const row = { uid: 7, accountId: 'a', mailbox: 'INBOX', messageId: '<m@m>', nativeIdentity: proof };
    const hint = captureSelectionSnapshot(row, 'a', 'INBOX');
    expect(hint.nativeIdentity).toEqual(proof);
    expect(hint.messageId).toBe('<m@m>');
    expect(hint.messageIdPresent).toBe(true);
    expect(hint).not.toHaveProperty('identityPending');
  });

  it('a pending row (folder never synced, vault copy) says so, and only then', () => {
    const row = { uid: 7, accountId: 'a', mailbox: 'INBOX', messageId: '<m@m>', nativeIdentity: null, identityPending: true };
    expect(captureSelectionSnapshot(row, 'a', 'INBOX')).toMatchObject({ nativeIdentity: null, identityPending: true });
    // A generation the app bound wins over a stale pending mark.
    expect(captureSelectionSnapshot({ ...row, _nativeIdentity: proof }, 'a', 'INBOX')).not.toHaveProperty('identityPending');
  });

  it('a generation of another folder is not this row\'s', () => {
    const row = { uid: 7, messageId: null, nativeIdentity: { ...proof, mailbox: 'Sent' } };
    expect(captureSelectionSnapshot(row, 'a', 'INBOX').nativeIdentity).toBeNull();
  });

  it('binding from the batch is the fallback: a stamped row keeps its own', () => {
    const own = { ...proof, uidValidity: 3 };
    const [stamped, bare] = bindNativeRows([{ uid: 1, nativeIdentity: own }, { uid: 2 }], proof, 'a', 'INBOX');
    expect(stamped._nativeIdentity).toEqual(own);
    expect(bare._nativeIdentity).toEqual(proof);
    expect(coherentNativeIdentity([{ uid: 1, nativeIdentity: proof }, { uid: 2, _nativeIdentity: proof }], 'a', 'INBOX')).toEqual(proof);
  });
});
