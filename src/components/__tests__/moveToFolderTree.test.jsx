// @vitest-environment jsdom
//
// The Move-to-folder list showed the leaf name only, and its `depth` came from
// `mailbox.children` — which is always empty, so every row sat at depth 0. On
// bson73's server that is ten identical "erledigt" buttons and no way to tell
// which project you are filing into.

import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, fireEvent, cleanup, waitFor } from '@testing-library/react';

vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});

vi.mock('framer-motion', () => ({
  motion: new Proxy({}, {
    get: () => React.forwardRef(({ children, ...props }, ref) =>
      React.createElement('div', { ...props, ref }, children)),
  }),
}));

const box = (path, extra = {}) => ({
  path,
  name: path.split('.').pop(),
  delimiter: '.',
  specialUse: null,
  noselect: false,
  children: [],
  ...extra,
});

const MAILBOXES = [
  box('INBOX'),
  box('INBOX.Kunden'),
  box('INBOX.Lieferanten'),
  box('INBOX.Lieferanten.Bestellungen'),
  box('INBOX.Lieferanten.Bestellungen.erledigt'),
  box('INBOX.Lieferanten.Technik'),
  box('INBOX.Lieferanten.Technik.Telefonie'),
  box('INBOX.Lieferanten.Technik.Telefonie.NFon AG'),
  box('INBOX.Lieferanten.Technik.Telefonie.NFon AG.erledigt'),
  box('INBOX.Privat'),
  box('INBOX.Sammelmappe', { noselect: true }),
];

let accountState = { mailboxes: MAILBOXES, activeMailbox: 'INBOX' };
vi.mock('../../stores/accountStore', () => ({
  useAccountStore: (selector) => selector(accountState),
}));
vi.mock('../../stores/selectionStore', () => ({
  useSelectionStore: (selector) => selector({ moveEmails: vi.fn() }),
}));

const loadAccountMailboxes = vi.fn(async () => {});
vi.mock('../../services/workflows/accountMailboxes', () => ({ loadAccountMailboxes: (...a) => loadAccountMailboxes(...a) }));

import { MoveToFolderDropdown } from '../MoveToFolderDropdown';
import { useSettingsStore } from '../../stores/settingsStore';

const options = () => [...document.querySelectorAll('[data-testid="move-folder-option"]')];
const paths = () => options().map(o => o.getAttribute('data-path'));
const labelOf = (path) => options().find(o => o.getAttribute('data-path') === path)?.textContent;
const padOf = (path) => parseFloat(
  options().find(o => o.getAttribute('data-path') === path).style.paddingLeft);

const open = () => render(
  <MoveToFolderDropdown uids={[1]} onClose={() => {}} anchorRect={null} />
);
const search = (text) => fireEvent.change(
  document.querySelector('[data-testid="move-folder-search"]'), { target: { value: text } });

afterEach(cleanup);

describe('Move to folder icons', () => {
  const iconOf = (path) => options().find(o => o.getAttribute('data-path') === path).querySelector('[data-icon]');
  afterEach(() => {
    useSettingsStore.setState({ folderIconStyle: 'colorful', folderIconColors: {} });
    accountState = { mailboxes: MAILBOXES, activeMailbox: 'INBOX' };
  });

  it('draws each folder with the sidebar glyph and its role colour', () => {
    accountState = { ...accountState, activeMailbox: 'INBOX.Privat' };
    open();
    expect(iconOf('INBOX').getAttribute('data-icon')).toBe('Inbox');
    expect(iconOf('INBOX').style.color).toBe('rgb(59, 130, 246)');
    expect(iconOf('INBOX.Kunden').getAttribute('data-icon')).toBe('Folder');
  });

  it('follows the theme look and a colour picked for one folder', () => {
    accountState = { ...accountState, activeAccountId: 'acc' };
    useSettingsStore.setState({ folderIconStyle: 'theme', folderIconColors: { 'acc|INBOX.Privat': '#ec4899' } });
    open();
    expect(iconOf('INBOX.Kunden').style.color).toBe('var(--mail-accent-text)');
    expect(iconOf('INBOX.Privat').style.color).toBe('rgb(236, 72, 153)');
  });
});

describe('Move to folder, on a nested server', () => {
  it('indents each level past the one above it', () => {
    open();
    expect(padOf('INBOX.Lieferanten.Technik')).toBeGreaterThan(padOf('INBOX.Lieferanten'));
    expect(padOf('INBOX.Lieferanten.Technik.Telefonie.NFon AG.erledigt'))
      .toBeGreaterThan(padOf('INBOX.Lieferanten.Technik.Telefonie'));
  });

  it('files each folder under its own parent instead of one flat A-Z run', () => {
    open();
    const order = paths();
    // Lieferanten's whole subtree sits between it and the next root.
    expect(order.indexOf('INBOX.Lieferanten.Technik'))
      .toBeGreaterThan(order.indexOf('INBOX.Lieferanten'));
    expect(order.indexOf('INBOX.Lieferanten.Technik'))
      .toBeLessThan(order.indexOf('INBOX.Privat'));
  });

  it('names the parent once a search has collapsed the tree', () => {
    // Indentation says nothing when the parents have been filtered away.
    open();
    search('erledigt');
    expect(paths()).toHaveLength(2);
    expect(labelOf('INBOX.Lieferanten.Bestellungen.erledigt')).toContain('Bestellungen');
    expect(labelOf('INBOX.Lieferanten.Technik.Telefonie.NFon AG.erledigt')).toContain('NFon AG');
  });

  it('finds a folder by a word from its parent', () => {
    open();
    search('Telefonie');
    expect(paths()).toContain('INBOX.Lieferanten.Technik.Telefonie.NFon AG.erledigt');
  });

  it('lists the folders of a message from another account, from the tree a phone holds', () => {
    accountState = { ...accountState, activeAccountId: 'a1', accountMailboxes: { a3: [box('INBOX'), box('INBOX.Receipts')] } };
    render(<MoveToFolderDropdown uids={['a3:INBOX:1']} accountId="a3" currentMailbox="INBOX" onClose={() => {}} anchorRect={null} />);
    expect(paths()).toEqual(['INBOX.Receipts']);
    accountState = { mailboxes: MAILBOXES, activeMailbox: 'INBOX' };
  });

  it('asks for the folders of an account whose list nobody holds yet, and says it is loading', async () => {
    accountState = { ...accountState, activeAccountId: 'a1' };
    render(<MoveToFolderDropdown uids={['a4:INBOX:1']} accountId="a4" currentMailbox="INBOX" onClose={() => {}} anchorRect={null} />);
    expect(document.body.textContent).toContain('Loading folders');
    await waitFor(() => expect(loadAccountMailboxes).toHaveBeenCalledWith('a4', { ask: true }));
    await waitFor(() => expect(document.body.textContent).toContain('No folders found'));
    loadAccountMailboxes.mockClear();
    open();
    await new Promise((done) => setTimeout(done, 20));
    expect(loadAccountMailboxes).not.toHaveBeenCalled();
    accountState = { mailboxes: MAILBOXES, activeMailbox: 'INBOX' };
  });

  it('leaves out the folder the messages are already in', () => {
    accountState = { ...accountState, activeMailbox: 'INBOX.Lieferanten.Technik' };
    open();
    expect(paths()).not.toContain('INBOX.Lieferanten.Technik');
    // ...but its children are still perfectly good targets.
    expect(paths()).toContain('INBOX.Lieferanten.Technik.Telefonie');
    accountState = { ...accountState, activeMailbox: 'INBOX' };
  });

  it('leaves out a container the server will not let you file into', () => {
    open();
    expect(paths()).not.toContain('INBOX.Sammelmappe');
  });

  it('keeps keyboard focus inside the picker and wraps at both ends', () => {
    const onClose = vi.fn();
    render(<MoveToFolderDropdown uids={[1]} onClose={onClose} anchorRect={null} />);
    const input = document.querySelector('[data-testid="move-folder-search"]');
    const first = options()[0];
    const last = options().at(-1);

    input.focus();
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(input);
    expect(onClose).not.toHaveBeenCalled();

    input.focus();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    input.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Move to folder beside other buttons', () => {
  // React Aria's buttons stop a press before it bubbles to the document, and a touch
  // on one sends no `mousedown` at all.
  const Bar = ({ onClose, moveRef }) => (
    <>
      <button data-quick-action="delete" onPointerDown={e => e.stopPropagation()}>Delete</button>
      <button data-quick-action="move" ref={moveRef} onPointerDown={e => e.stopPropagation()}>Move</button>
      <MoveToFolderDropdown uids={[1]} onClose={onClose} anchorRect={null} returnFocusRef={moveRef} />
    </>
  );
  const settled = () => new Promise((done) => setTimeout(done, 20));

  it('closes when another button is pressed, though that button stops the event', async () => {
    const onClose = vi.fn();
    render(<Bar onClose={onClose} moveRef={React.createRef()} />);
    await settled();
    fireEvent.pointerDown(document.querySelector('[data-quick-action="delete"]'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves a press on its own Move button to that button, which toggles it', async () => {
    const onClose = vi.fn();
    render(<Bar onClose={onClose} moveRef={React.createRef()} />);
    await settled();
    fireEvent.pointerDown(document.querySelector('[data-quick-action="move"]'));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Move to folder on a phone', () => {
  afterEach(() => { delete document.documentElement.dataset.shell; });

  it('is a modal sheet of folders that leaves the keyboard down until Search is tapped', async () => {
    document.documentElement.dataset.shell = 'mobile';
    const onClose = vi.fn();
    const onMove = vi.fn(async () => {});
    render(<MoveToFolderDropdown uids={[1]} onClose={onClose} onMove={onMove} anchorRect={{ top: 0, bottom: 20, left: 0 }} />);
    const sheet = document.querySelector('dialog.desk-sheet[open]');
    expect(sheet?.getAttribute('aria-label')).toBe('Move to folder');
    await new Promise((done) => setTimeout(done, 80));
    expect(document.activeElement).toBe(sheet);
    fireEvent.pointerDown(sheet.querySelector('h2'));
    expect(onClose).not.toHaveBeenCalled();
    search('Privat');
    expect(paths()).toEqual(['INBOX.Privat']);
    fireEvent.click(options()[0]);
    await waitFor(() => expect(onMove).toHaveBeenCalledWith('INBOX.Privat'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

// A container the server will not open is no row of the list, so its child sat under the row
// above it: two "Invoices" side by side, and no way to tell whose the second one was.
describe('Move to folder, under a container that is not listed', () => {
  afterEach(() => { accountState = { mailboxes: MAILBOXES, activeMailbox: 'INBOX' }; });

  it('names the parent of a folder that shares its name with another', () => {
    accountState = { activeMailbox: 'INBOX', mailboxes: [
      box('Work'), box('Work.Project A'), box('Work.Project A.Invoices'), box('Work.Project B.Invoices'),
      box('Shared', { noselect: true }), box('Shared.Plans'),
    ] };
    open();
    expect(labelOf('Work.Project A.Invoices')).toBe('Invoices');
    expect(labelOf('Work.Project B.Invoices')).toBe('Project B › Invoices');
    expect(labelOf('Shared.Plans')).toBe('Plans');
  });

  it('names the open folder too, which the list leaves out', () => {
    accountState = { activeMailbox: 'B', mailboxes: [box('A'), box('A.Done'), box('B'), box('B.Done')] };
    open();
    expect(labelOf('A.Done')).toBe('Done');
    expect(labelOf('B.Done')).toBe('B › Done');
  });
});
