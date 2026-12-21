/** The open email's action bar: an action that does not fit its width sits behind More. */

const inBar = (action) => browser.execute((wanted) => {
  const btn = [...document.querySelectorAll(`.email-action-bar [data-quick-action="${wanted}"]`)]
    .find((b) => b.offsetHeight > 0 && !b.disabled);
  btn?.click();
  return !!btn;
}, action);

const inMenu = (action) => browser.execute((wanted) => {
  const btn = document.querySelector(`[role="menu"][data-surface="reader"] [data-quick-action="${wanted}"]`);
  if (!btn || btn.disabled) return false;
  btn.click();
  return true;
}, action);

/** Is a bar with actions drawn? Clicks nothing. */
export const readerBarReady = () => browser.execute(() =>
  [...document.querySelectorAll('.email-action-bar [data-quick-action]')].some((b) => b.offsetHeight > 0));

/** Click `action` in the bar, or in its More sheet. @returns {Promise<boolean>} whether it landed. */
export async function clickReaderAction(action) {
  if (await inBar(action)) return true;
  const opened = await browser.execute(() => {
    const more = [...document.querySelectorAll('.email-action-bar .quick-actions-trigger')].find((b) => b.offsetHeight > 0);
    more?.click();
    return !!more;
  });
  if (!opened) return false;
  return browser.waitUntil(() => inMenu(action), { timeout: 5_000, interval: 100 }).catch(() => false);
}

/** Give the reader only these actions, so every one of them is in the bar. Returns the undo. */
export async function onlyReaderActions(...actions) {
  const prior = await browser.execute((wanted) => {
    const { quickActions } = window.__SETTINGS_STORE__.getState();
    const { reader } = quickActions.defaults;
    window.__SETTINGS_STORE__.setState({ quickActions: { ...quickActions, defaults: { ...quickActions.defaults,
      reader: { ...reader, entries: wanted.map((action) => ({ id: action, action })) } } } });
    return JSON.parse(JSON.stringify(quickActions));
  }, actions);
  return () => browser.execute((quickActions) => window.__SETTINGS_STORE__.setState({ quickActions }), prior);
}
