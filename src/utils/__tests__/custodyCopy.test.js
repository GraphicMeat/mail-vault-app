import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { t } from '../../i18n/index.js';
import { describeVaultRemoval, vaultClause, describeServerDelete, describePurge, describeReaderPurge, describeReaderDelete, serverDeleteClause } from '../custodyCopy';

// The bug this replaced: every "Delete from server" confirmation said "This
// cannot be undone", whether or not a vault copy existed. These assertions
// are about the claim, not the wording — the only thing that must never
// regress is saying "permanent" when a copy survives, or the reverse.

describe('vaultClause', () => {
  it('calls a delete permanent only when nothing is in the vault', () => {
    expect(vaultClause(1, 0)).toMatch(/cannot be undone/);
    expect(vaultClause(9, 0)).toMatch(/cannot be undone/);
  });

  it('never calls it permanent when every message has a vault copy', () => {
    expect(vaultClause(1, 1)).not.toMatch(/cannot be undone/i);
    expect(vaultClause(9, 9)).not.toMatch(/cannot be undone/i);
  });

  it('promises the copy can go back on the server when the vault holds it', () => {
    expect(vaultClause(1, 1)).toMatch(/put it back on the server/);
    expect(vaultClause(4, 4)).toMatch(/put them back on the server/);
  });

  it('promises no put back where the account cannot take one (Outlook)', () => {
    expect(vaultClause(1, 1, { putBack: false })).not.toMatch(/put it back/);
    expect(vaultClause(1, 1, { putBack: false })).toMatch(/vault keeps the copy/);
    expect(vaultClause(4, 4, { putBack: false })).not.toMatch(/put them back/);
    expect(describeServerDelete(1, 1, 'permanent', { putBack: false })).not.toMatch(/put it back/);
  });

  it('names both counts on a mixed selection so neither half is implied safe', () => {
    const s = vaultClause(10, 4);
    expect(s).toContain('4');
    expect(s).toContain('6');
    expect(s).toMatch(/only on the server/);
  });

  it('agrees in number on a mixed selection with one exposed message', () => {
    expect(vaultClause(5, 4)).toMatch(/1 exists only on the server/);
    expect(vaultClause(5, 3)).toMatch(/2 exist only on the server/);
  });

  it('treats an over-count as full custody rather than falling into the mixed branch', () => {
    // Callers derive inVault and total from two different traversals; if they
    // ever disagree, "your vault keeps the copies" is the safe reading and a
    // negative remainder is not a sentence.
    expect(vaultClause(3, 4)).toMatch(/put them back on the server/);
  });
});

describe('describeServerDelete', () => {
  it('leads with the action and count, then the custody clause', () => {
    expect(describeServerDelete(1, 0)).toBe(
      'This email leaves the server. No copy is in your vault, so this cannot be undone.',
    );
    expect(describeServerDelete(2, 2)).toMatch(/^These 2 emails leave the server\./);
  });

  it('groups thousands so a bulk run reads as a number', () => {
    expect(describeServerDelete(1200, 0)).toContain('1,200');
  });

  // The delete rule (owner decision 1): outside Trash the delete is a move to
  // Trash. Neither "leaves the server" nor "cannot be undone" is true there.
  it('says a delete outside Trash moves the mail to Trash, with no permanence claim', () => {
    for (const [total, inVault] of [[1, 0], [3, 0], [2, 2]]) {
      const copy = describeServerDelete(total, inVault, 'trash');
      expect(copy).toMatch(/goes to Trash on the server/);
      expect(copy).not.toMatch(/cannot be undone|leaves? the server|gone for good|permanent/i);
    }
  });

  it('states both rules when it cannot tell the folder, claiming neither', () => {
    const copy = describeServerDelete(1, 0, 'unknown');
    expect(copy).toMatch(/goes to Trash on the server/);
    expect(copy).toMatch(/from Trash is gone for good/);
    expect(copy).not.toMatch(/cannot be undone/);
  });

  it('keeps the custody wording for a permanent delete', () => {
    expect(describeServerDelete(1, 0, 'permanent')).toBe(describeServerDelete(1, 0));
    expect(serverDeleteClause(4, 4, 'permanent')).toBe(vaultClause(4, 4));
  });
});


// The purge item names the places it will actually clear, and is offered only
// where at least one of them is a copy of our own. A "Delete everywhere" on a
// message the vault has never held offers to destroy something that is not
// there — and does, verbatim, what the Delete from server above it does.
describe('describePurge', () => {
  const scope = (s, v, b) => ({ server: s, vault: v, backup: b });

  it('is not offered when only the server holds the message', () => {
    expect(describePurge(scope(true, false, false), 1)).toBeNull();
    expect(describePurge({}, 1)).toBeNull();
  });

  it('names exactly the places that hold it', () => {
    expect(describePurge(scope(false, true, false), 1).label).toBe('Delete from vault');
    expect(describePurge(scope(false, true, true), 1).label).toBe('Delete from vault & backup');
    expect(describePurge(scope(false, false, true), 1).label).toBe('Delete from backup');
    expect(describePurge(scope(true, true, false), 1).label).toBe('Delete from server and vault');
    expect(describePurge(scope(true, false, true), 1).label).toBe('Delete from server and backup');
    expect(describePurge(scope(true, true, true), 1).label).toBe('Delete from server, vault and backup');
  });

  it('never names a place that does not hold it', () => {
    expect(describePurge(scope(false, true, false), 1).label).not.toMatch(/server|backup/i);
    expect(describePurge(scope(true, true, false), 1).label).not.toMatch(/backup/i);
  });

  it('warns that nothing survives, whatever the scope', () => {
    for (const sc of [scope(false, true, false), scope(true, true, true), scope(false, false, true)]) {
      expect(describePurge(sc, 1).description).toMatch(/cannot be undone/);
    }
  });

  it('agrees in number with the set it acts on', () => {
    expect(describePurge(scope(true, true, false), 1).description).toMatch(/^This email will be gone, with every copy of it that can be proved\./);
    expect(describePurge(scope(true, true, false), 4).description).toMatch(/^These 4 emails will be gone, with every copy of them that can be proved\./);
  });

  it('asks one question for every scope, since the button already names the places', () => {
    expect(describePurge(scope(false, true, false), 1).title).toBe('Delete permanently?');
    expect(describePurge(scope(true, true, true), 9).title).toBe('Delete permanently?');
  });
});

// The reading pane, thread, chat bubbles and full view ask one question
// before a delete. A message in a folder kept only on this computer (MBOX
// import mode 3) has no server copy to delete and no vault copy that stays:
// it goes to Deleted emails, and the confirmation must not promise otherwise.
describe('describeReaderDelete', () => {
  it('sends a message of a folder kept on this computer to Deleted emails', () => {
    for (const archived of [true, false]) {
      const copy = describeReaderDelete({ localFolder: true, archived });
      expect(copy).toMatch(/Deleted emails/);
      expect(copy).not.toMatch(/server/);
    }
  });

  it('keeps the other three answers', () => {
    expect(describeReaderDelete({ archived: true })).toMatch(/keep the archived copy/);
    expect(describeReaderDelete({})).toMatch(/permanently deleted from the server/);
    expect(describeReaderDelete({ localOnly: true, archived: true })).toMatch(/exists only in your vault/);
  });

  it('says permanently only when the delete is permanent', () => {
    expect(describeReaderDelete({ disposition: 'permanent' })).toMatch(/permanently deleted from the server/);
    expect(describeReaderDelete({ disposition: 'trash' })).toMatch(/goes to Trash on the server/);
    expect(describeReaderDelete({ disposition: 'trash' })).not.toMatch(/permanent/i);
    expect(describeReaderDelete({ disposition: 'unknown' })).not.toMatch(/permanently deleted/);
    // An archived message keeps its vault copy whatever the server does.
    expect(describeReaderDelete({ archived: true, disposition: 'trash' })).toMatch(/keep the archived copy/);
  });
});

// The reader offers Delete everywhere whatever the custody: on a message only
// the server holds, the purge reaches the one place that holds it.
describe('describeReaderPurge', () => {
  it('names the server when only the server holds the message', () => {
    const copy = describeReaderPurge({ server: true, vault: false, backup: false }, 1);
    expect(copy.label).toBe('Delete from server');
    expect(copy.description).toMatch(/cannot be undone/);
  });

  it('is describePurge wherever that names a scope', () => {
    expect(describeReaderPurge({ server: true, vault: true, backup: false }, 1)).toEqual(describePurge({ server: true, vault: true, backup: false }, 1));
  });

  it('offers nothing when nothing holds it', () => {
    expect(describeReaderPurge({}, 1)).toBeNull();
  });
});

// The phone keeps everything it deletes in Deleted emails for a while, a purge included.
describe('on the phone', () => {
  beforeEach(() => vi.stubEnv('ARIA_PHONE', true));
  afterEach(() => vi.unstubAllEnvs());
  const kept = t('mobile.custody.keptInBin'), purge = `${t('mobile.custody.everyCopyGoes')} ${kept}`;

  it('never calls a delete final', () => {
    expect(describeServerDelete(1, 0)).toBe(`${t('custody.emailLeavesServer')} ${kept}`);
    expect(vaultClause(3, 1)).toBe(kept);
    expect(serverDeleteClause(1, 0, 'unknown')).toBe(t('mobile.custody.trashOrBin'));
    expect(describeVaultRemoval(true).description).toBe(t('mobile.custody.onlyInVault'));
    expect(describeReaderDelete({ localOnly: true })).toBe(t('mobile.custody.onlyInVault'));
    expect(describeReaderDelete()).toBe(`${t('custody.emailLeavesServer')} ${kept}`);
    expect(describePurge({ server: true, vault: true }).description).toBe(purge);
    expect(describeReaderPurge({ server: true }).description).toBe(purge);
  });

  it('keeps the words of a delete that loses nothing', () => {
    expect(vaultClause(2, 2)).toBe(t('custody.vaultKeepsCopiesPutThem'));
    expect(serverDeleteClause(1, 0, 'trash')).toBe(t('custody.deleteMovesToTrash'));
  });

  it('shows no backup drive in the legend', async () => {
    const { LEGEND_ENTRIES } = await import('../../components/email/stateLegend.jsx');
    expect(LEGEND_ENTRIES().map(e => e.id)).toEqual(['legend-server', 'legend-archived', 'legend-local-only']);
  });
});
