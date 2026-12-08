import { describe, expect, it } from 'vitest';
import { SMART_WINDOW_MS, foldedFolderPaths, isAlwaysShown, pruneFolderTree, tabFolders, visibleFolderPaths } from '../folderModes';
import { buildMailboxTree } from '../../services/workflows/mailboxTree';

const DAY = 24 * 3600 * 1000;
const boxes = paths => paths.map(path => ({ path }));
const base = boxes(['INBOX', 'Clients', 'Sent', 'Drafts', 'Invoices']);

describe('folder modes', () => {
  it('has a seven day smart window', () => {
    expect(SMART_WINDOW_MS).toBe(7 * DAY);
  });

  it('recognises the inbox by path or special use', () => {
    expect(isAlwaysShown({ path: 'inbox' })).toBe(true);
    expect(isAlwaysShown({ path: 'Posteingang', specialUse: '\\Inbox' })).toBe(true);
    expect(isAlwaysShown({ path: 'Sent' })).toBe(false);
  });

  it('shared mode shows all', () => {
    for (const mode of ['shared', 'separate', 'nested', 'tabs']) {
      const { shown, hiddenCount } = visibleFolderPaths({ mode, mailboxes: base, pinned: [], now: 0 });
      expect([...shown].sort()).toEqual([...base.map(b => b.path)].sort());
      expect(hiddenCount).toBe(0);
    }
  });

  it('pinned shows inbox, pins, hides rest with count', () => {
    const { shown, hiddenCount } = visibleFolderPaths({ mode: 'pinned', mailboxes: base, pinned: ['Clients'], now: 0 });
    expect([...shown].sort()).toEqual(['Clients', 'INBOX']);
    expect(hiddenCount).toBe(3);
  });

  it('keeps the active folder', () => {
    const { shown, hiddenCount } = visibleFolderPaths({ mode: 'pinned', mailboxes: base, pinned: ['Clients'], activePath: 'Invoices', now: 0 });
    expect(shown.has('Invoices')).toBe(true);
    expect(hiddenCount).toBe(2);
  });

  it('prunes pins to existing paths', () => {
    const { shown, hiddenCount } = visibleFolderPaths({ mode: 'pinned', mailboxes: base, pinned: ['Gone', 'Clients'], now: 0 });
    expect(shown.has('Gone')).toBe(false);
    expect(hiddenCount).toBe(3);
  });

  it('smart shows unread and 7-day active', () => {
    const now = 10 * DAY;
    const { shown, hiddenCount } = visibleFolderPaths({
      mode: 'smart', mailboxes: base, pinned: [], now,
      activity: { Sent: now - DAY, Drafts: now - 8 * DAY, Clients: now - 30 * DAY, Invoices: now - 30 * DAY },
      counts: { Clients: { unseen: 3 } },
    });
    expect([...shown].sort()).toEqual(['Clients', 'INBOX', 'Sent']);
    expect(hiddenCount).toBe(2);
  });

  it('unknown activity is active', () => {
    const all = base.map(b => b.path).sort();
    const now = 10 * DAY;
    const empty = visibleFolderPaths({ mode: 'smart', mailboxes: base, pinned: [], now, activity: {} });
    expect([...empty.shown].sort()).toEqual(all);
    expect(empty.hiddenCount).toBe(0);
    const none = visibleFolderPaths({ mode: 'smart', mailboxes: base, pinned: [], now, activity: undefined });
    expect([...none.shown].sort()).toEqual(all);
    const nullish = visibleFolderPaths({ mode: 'smart', mailboxes: base, pinned: [], now, activity: null });
    expect([...nullish.shown].sort()).toEqual(all);
  });

  it('keeps parents of shown children', () => {
    const mailboxes = boxes(['INBOX', 'Work', 'Work/Clients', 'Work/Other', 'Sent']);
    const { shown, hiddenCount } = visibleFolderPaths({ mode: 'pinned', mailboxes, pinned: ['Work/Clients'], now: 0 });
    expect([...shown].sort()).toEqual(['INBOX', 'Work', 'Work/Clients']);
    expect(hiddenCount).toBe(2);
  });

  it('keeps parents on a dot delimiter', () => {
    const mailboxes = boxes(['INBOX', 'Work', 'Work.Clients', 'Sent']);
    const { shown } = visibleFolderPaths({ mode: 'pinned', mailboxes, pinned: ['Work.Clients'], now: 0 });
    expect(shown.has('Work')).toBe(true);
    expect(shown.has('Sent')).toBe(false);
  });

  it('tabFolders orders inbox, pins, system', () => {
    const mailboxes = [
      { path: 'Trash', specialUse: '\\Trash' }, { path: 'Sent', specialUse: '\\Sent' }, { path: 'Clients' },
      { path: 'INBOX' }, { path: 'Drafts', specialUse: '\\Drafts' }, { path: 'Junk', specialUse: '\\Junk' },
      { path: 'Archive', specialUse: '\\Archive' }, { path: 'Other' },
    ];
    expect(tabFolders({ mailboxes, pinned: ['Sent', 'Clients', 'Gone'] }).map(n => n.path))
      .toEqual(['INBOX', 'Sent', 'Clients', 'Drafts', 'Archive', 'Junk', 'Trash']);
  });

  // A folded account is not Pinned only: Inbox is not kept for free there.
  it('folded keeps only pins, the open folder and their parents', () => {
    const mailboxes = boxes(['INBOX', 'Work', 'Work/Clients', 'Work/Other', 'Sent', 'Drafts']);
    const shown = foldedFolderPaths({ mailboxes, pinned: ['Work/Clients', 'Gone'], activePath: 'Drafts' });
    expect([...shown].sort()).toEqual(['Drafts', 'Work', 'Work/Clients']);
  });

  it('folded with nothing pinned shows just the open folder', () => {
    expect([...foldedFolderPaths({ mailboxes: base, pinned: [], activePath: 'INBOX' })]).toEqual(['INBOX']);
    expect(foldedFolderPaths({ mailboxes: base, pinned: [], activePath: null }).size).toBe(0);
    expect(foldedFolderPaths({}).size).toBe(0);
  });
});

describe('pruneFolderTree', () => {
  const box = (path, extra = {}) => ({ name: path.split('/').pop(), path, delimiter: '/', ...extra });
  const paths = nodes => nodes.flatMap(node => [node.path, ...paths(node.children)]);

  it('keeps a node that is kept or holds a kept one, stand-in parents included', () => {
    const tree = buildMailboxTree([box('INBOX'), box('Work/Clients'), box('Work/Other'), box('Sent')]);
    expect(paths(pruneFolderTree(tree, new Set(['INBOX', 'Work/Clients'])))).toEqual(['INBOX', 'Work', 'Work/Clients']);
  });

  it('drops a \\Noselect heading left with nothing under it, even when asked to keep it', () => {
    const tree = buildMailboxTree([box('INBOX'), box('[Gmail]', { noselect: true }), box('[Gmail]/Sent Mail', { specialUse: '\\Sent' }), box('[Gmail]/Spam')]);
    expect(paths(pruneFolderTree(tree, new Set(['[Gmail]', '[Gmail]/Sent Mail'])))).toEqual(['[Gmail]/Sent Mail']);
  });

  it('with only parent prefixes kept, draws no folder whose own path is not kept', () => {
    const { shown } = visibleFolderPaths({ mode: 'pinned', mailboxes: boxes(['INBOX', 'A', 'A/B']), pinned: [], now: 0 });
    expect(paths(pruneFolderTree(buildMailboxTree(boxes(['INBOX', 'A', 'A/B'])), shown))).toEqual(['INBOX']);
  });
});

