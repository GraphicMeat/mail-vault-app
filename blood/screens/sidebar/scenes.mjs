// The states of today's sidebar that this package draws again.
const AT = '[data-testid=sidebar]';
const SHOWN = { sidebarHidden: { scheduled: false, insights: false, views: false, notes: false, contacts: false, allInboxes: false, links: false, progress: false, version: false }, sidebarFooter: true, sidebarDensity: 'comfortable' };
const OPEN = { __unified: false, '7f7d5d80-4bd3-4f67-9a1a-1d1c00100001': false };
const account = name => page => page.locator(`${AT} .sidebar-account-open`, { hasText: name }).first().click();
// The account's folders, opened by the first fold arrow that is shut.
const folders = async page => { await account('Prime Cut Studio')(page); await page.clock.runFor(3000); await page.locator(`${AT} [data-testid=fold-toggle][aria-expanded=false]`).first().click(); await page.mouse.move(700, 450); };
const more = page => page.locator('[data-testid=sidebar-more]').first().click();

export const scenes = {
  'sidebar.plain.rest': { at: AT, fresh: true },
  'tabs.plain.rest': { at: '[data-testid=folder-tabs]' },
  'sidebar.full.rest': { at: AT, settings: { ...SHOWN, sidebarFolders: 'shared' } },
  'sidebar.unified.open': { at: AT, settings: { ...SHOWN, sidebarFolders: 'shared', foldedAccounts: OPEN } },
  'sidebar.account.open': { at: AT, act: async page => { await account('Prime Cut Studio')(page); await page.locator(`${AT} [data-testid=fold-toggle][aria-expanded=false]`).first().click().catch(() => {}); } },
  'sidebar.separate.open': { at: AT, settings: { sidebarFolders: 'separate', foldedAccounts: OPEN }, act: account('Prime Cut Studio') },
  'sidebar.nested.open': { at: AT, settings: { sidebarFolders: 'nested', foldedAccounts: OPEN }, act: account('Prime Cut Studio') },
  'sidebar.tree.open': { at: AT, settings: { sidebarFolders: 'tree', foldedAccounts: OPEN }, act: account('Prime Cut Studio') },
  'sidebar.cloud.open': { at: AT, settings: { sidebarFolders: 'shared', sidebarStyle: 'tagcloud', foldedAccounts: OPEN }, act: account('Prime Cut Studio') },
  'sidebar.switcher.rest': { at: AT, settings: { sidebarAccounts: 'switcher', sidebarFolders: 'shared' } },
  'sidebar.rail.rest': { at: AT, settings: { sidebarCollapsed: true, sidebarFolders: 'shared' }, ready: '[data-testid=email-row]' },
  'sidebar.rail.account': { at: AT, settings: { sidebarCollapsed: true, sidebarFolders: 'shared' }, act: page => page.locator(`${AT} button[aria-label^="Prime Cut"]`).click() },
  'sidebar.edit.rest': { at: AT, fresh: true, act: async page => { await more(page); await page.locator('[data-testid=sidebar-more-menu] [role=menuitem]', { hasText: 'Customi' }).click(); } },
  'menu.more.rest': { at: '[data-testid=sidebar-more-menu]', fresh: true, act: more },
  'menu.folder.rest': { at: '[data-testid=folder-context-menu]', settings: { sidebarFolders: 'shared', foldedAccounts: OPEN }, act: async page => { await account('Prime Cut Studio')(page); await page.clock.runFor(3000); await page.locator(`${AT} [data-testid=fold-toggle][aria-expanded=false]`).first().click(); await page.clock.runFor(3000); await page.locator(`${AT} [data-testid=folder-row][data-path=Suppliers]`).click({ button: 'right' }); } },
  'dialog.newfolder.rest': { at: '[role=dialog]', act: page => page.locator('[data-testid=folder-context-menu] [role=menuitem]', { hasText: 'subfolder' }).click() },
  'sidebar.view.open': { at: AT, fresh: true, act: page => page.locator(`${AT} [data-testid=view-row-demo-invoices]`).click() },
  'sidebar.shared.folders': { at: AT, settings: { sidebarFolders: 'shared' }, act: folders },
  'sidebar.separate.folders': { at: AT, settings: { sidebarFolders: 'separate' }, act: folders },
  'sidebar.cloud.folders': { at: AT, settings: { sidebarFolders: 'shared', sidebarStyle: 'tagcloud' }, act: folders },
  'sidebar.nested.folders': { at: AT, settings: { sidebarFolders: 'nested' }, act: folders },
  'sidebar.group.open': { at: AT, fresh: true, act: async page => { await page.locator(`${AT} .sidebar-group-open`, { hasText: 'Work' }).click(); await page.mouse.move(700, 450); } },
  'sidebar.chooser.open': { at: '.sidebar-account-chooser', settings: { sidebarAccounts: 'switcher', sidebarFolders: 'shared' }, act: page => page.locator(`${AT} .sidebar-navigation-scroll [aria-haspopup=dialog]`).first().click() },
  'tabs.account.rest': { at: '[data-testid=folder-tabs]', fresh: true, act: async page => { await account('Prime Cut Studio')(page); await page.clock.runFor(3000); await page.mouse.move(700, 450); } },
  'tabs.panel.open': { at: '.folder-tabs-panel', act: page => page.locator('.folder-tabs-more').click() },
};
