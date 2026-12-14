// @vitest-environment jsdom
//
// An Outlook or Thunderbird import "as separate folders" keeps the source's
// tree: one root per import under "On this computer", the source folders
// nested under it. `list_local_folders` names each nested folder by its whole
// path ("Root/Sub/Sub") and its immediate parent (`parent`). The sidebar draws
// them as a collapsible tree; an orphan (a child whose parent is gone) is
// drawn at the top level; the old flat MBOX folders stay flat. Deleting a
// nested folder deletes its subfolders too, and the menu and the confirmation
// say so.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});
vi.mock('../../services/api', () => ({}));
vi.mock('../../services/authUtils', () => ({ ensureFreshToken: async (a) => a }));

import { FolderTree, FolderBubbles } from '../FolderTree';
import { FolderContextMenu } from '../FolderContextMenu';
import { withLocalFolders, mailboxDescendants } from '../../services/workflows/mailboxTree';
import '../../services/workflows/bindStoreActions';
import { localFolderLeaf } from '../../utils/localMailbox.js';

const SERVER = [
  { path: 'INBOX', name: 'INBOX', delimiter: '.', specialUse: null, noselect: false, children: [] },
  { path: 'Archive', name: 'Archive', delimiter: '.', specialUse: null, noselect: false, children: [] },
];
const ROOT = 'x1y2.default-release 2026-12-14';
const k = (p) => `${ROOT}/${p}`;
const folder = (name, parent, extra = {}) => ({ name, dir: name.replace(/[ /]/g, '_'), kind: 'import', created: 1, source: 'x1y2.default-release', ...(parent ? { parent } : {}), ...extra });
const LOCAL = [
  folder('MBOX import 2026-09-29', null, { source: 'a.mbox' }),
  folder(ROOT, null),
  folder(k('Inbox'), ROOT),
  folder(k('Inbox/Sub'), k('Inbox')),
  folder(k('Trash'), ROOT),
  // Its parent was deleted: drawn at the top level, under its whole path.
  folder('Gone 2026-12-01/Kept', 'Gone 2026-12-01'),
];

const draw = (Component, props = {}) => render(
  <Component mailboxes={withLocalFolders(SERVER, LOCAL)} activeMailbox="INBOX" expanded={new Set()}
    onToggle={() => {}} onSelect={() => {}} {...props} />,
);
const group = () => document.querySelector('[data-testid="local-folders"]');
const rows = (root = document) => [...root.querySelectorAll('[data-testid="folder-row"]')];
const paths = (root) => rows(root).map((r) => r.getAttribute('data-path'));
const depthOf = (path) => rows(group()).find((r) => r.getAttribute('data-path') === path)?.getAttribute('data-depth');

afterEach(cleanup);

describe('nested local folders', () => {
  it('merge as local rows with a "/" delimiter, the leaf as their name and the whole path as their address', () => {
    const merged = withLocalFolders(SERVER, LOCAL).filter((m) => m.local);
    const byPath = Object.fromEntries(merged.map((m) => [m.path, m]));
    expect(byPath[k('Inbox/Sub')]).toMatchObject({ name: 'Sub', delimiter: '/', local: true });
    expect(byPath[ROOT]).toMatchObject({ name: ROOT, local: true });
    expect(byPath['MBOX import 2026-09-29']).toMatchObject({ name: 'MBOX import 2026-09-29', local: true });
    expect(byPath['Gone 2026-12-01/Kept']).toMatchObject({ name: 'Gone 2026-12-01/Kept', local: true });
  });

  it('draw collapsed: the roots, the flat folders and the orphan at the top level', () => {
    draw(FolderTree);
    expect(paths(group()).sort()).toEqual(['Gone 2026-12-01/Kept', 'MBOX import 2026-09-29', ROOT].sort());
    for (const r of rows(group())) expect(r.getAttribute('data-depth')).toBe('0');
    // The root opens; the flat folder and the orphan have nothing inside.
    expect(within(group()).getAllByTestId('folder-toggle').map((b) => b.getAttribute('data-path'))).toEqual([ROOT]);
    // The server tree is untouched by them.
    expect(paths().slice(0, 2)).toEqual(['INBOX', 'Archive']);
  });

  it('open into the source tree, each level one step in', () => {
    draw(FolderTree, { expanded: new Set([ROOT, k('Inbox')]) });
    expect(depthOf(k('Inbox'))).toBe('1');
    expect(depthOf(k('Trash'))).toBe('1');
    expect(depthOf(k('Inbox/Sub'))).toBe('2');
    const sub = rows(group()).find((r) => r.getAttribute('data-path') === k('Inbox/Sub'));
    expect(sub.textContent).toContain('Sub');
    expect(sub.textContent).not.toContain(ROOT);
  });

  it('toggle and select by the whole path', () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    draw(FolderTree, { onToggle, onSelect, expanded: new Set([ROOT]) });
    fireEvent.click(within(group()).getAllByTestId('folder-toggle').find((b) => b.getAttribute('data-path') === ROOT));
    expect(onToggle).toHaveBeenCalledWith(ROOT);
    fireEvent.click(rows(group()).find((r) => r.getAttribute('data-path') === k('Trash')));
    expect(onSelect).toHaveBeenCalledWith(k('Trash'));
  });

  it('keep the nested ones in a folder mode that shows only some folders', () => {
    const visible = new Set(['INBOX', ...LOCAL.map((f) => f.name)]);
    draw(FolderTree, { visiblePaths: visible, expanded: new Set([ROOT, k('Inbox')]) });
    expect(paths(group())).toContain(k('Inbox/Sub'));
    expect(depthOf(k('Inbox/Sub'))).toBe('2');
  });

  it('draw the same tree in the tag-cloud style', () => {
    draw(FolderBubbles, { expanded: new Set([ROOT]) });
    expect(paths(group())).toEqual(expect.arrayContaining([ROOT, k('Inbox'), k('Trash')]));
    expect(paths(group())).not.toContain(k('Inbox/Sub'));
  });

  it('are found by their leaf name in the folder search, with their trail', () => {
    draw(FolderTree, { searchQuery: 'sub' });
    expect(paths()).toEqual([k('Inbox/Sub')]);
    expect(rows()[0].getAttribute('aria-label')).toBe(`${ROOT} › Inbox › Sub`);
  });

  it('a branch is its local subtree only, never a server folder of the same name', () => {
    const merged = withLocalFolders([...SERVER, { path: k('Inbox') + '.x', name: 'x', delimiter: '.', specialUse: null }], LOCAL);
    expect(mailboxDescendants(k('Inbox'), merged)).toEqual([k('Inbox'), k('Inbox/Sub')]);
    // A server branch on an account whose folders carry no delimiter does not
    // take the local "/".
    const flatServer = [{ path: 'Gone 2026-12-01', name: 'Gone 2026-12-01', delimiter: null, specialUse: null }];
    expect(mailboxDescendants('Gone 2026-12-01', withLocalFolders(flatServer, LOCAL))).toEqual(['Gone 2026-12-01']);
  });
});

describe('the list header of a nested local folder', () => {
  it('names it by its last level, never by what follows a "." in its root', () => {
    const state = { activeAccountId: 'acct', localFolders: { acct: LOCAL } };
    expect(localFolderLeaf(state, k('Inbox/Sub'))).toBe('Sub');
    expect(localFolderLeaf(state, ROOT)).toBe(ROOT);
    expect(localFolderLeaf(state, 'INBOX')).toBeNull();
  });
});

describe('deleting a nested local folder', () => {
  const menu = (node, props = {}) => render(
    <FolderContextMenu menu={{ node, x: 10, y: 20 }} mailboxes={SERVER} localFolders={LOCAL}
      onClose={() => {}} onNewSubfolder={() => {}} onRename={() => {}} onDelete={() => {}} {...props} />,
  );
  const items = () => [...document.querySelectorAll('[data-testid="folder-context-menu"] button')];

  it('says the subfolders go too when it has any', () => {
    menu({ path: ROOT, name: ROOT, local: true });
    expect(items()[0].textContent).toBe('Delete folder and subfolders…');
    cleanup();
    // One with none says only "Delete folder", even from a flat chip with no children.
    menu({ path: k('Trash'), name: 'Trash', local: true });
    expect(items()[0].textContent).toBe('Delete folder…');
  });

});
