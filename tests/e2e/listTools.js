/**
 * Driving the message list's header (src/ui/mail/ListTools.jsx) and its
 * date sheet (src/ui/mail/DateSelection.jsx).
 *
 * The header holds two buttons a spec needs: "Filters and view", whose sheet
 * carries the source (All mail, Server, Vault), the view (List, Senders,
 * Explorer) and the Unread/Starred/With attachments/Timeline switches, all
 * applied by its "Show N emails" button; and "Select messages", whose edit bar
 * opens "By date", the way into Bulk Email Operations.
 */

import { startSelecting } from './listRows.js';

const SHEET = 'dialog.desk-sheet[open]';
const wait = (check, timeoutMsg, timeout = 10_000) => browser.waitUntil(check, { timeout, interval: 200, timeoutMsg });

/** What the sheet on top shows, for a failure to name. */
export const openSheet = () => browser.execute((sel) => {
  const sheet = [...document.querySelectorAll(sel)].at(-1);
  return sheet ? (sheet.innerText || '').replace(/\s*\n\s*/g, ' | ').slice(0, 400) : null;
}, SHEET);

/** Click the open sheet's button whose text starts with `text`, once it is there and enabled. */
export async function clickInSheet(text) {
  try {
    await wait(() => browser.execute((sel, wanted) => {
      const sheet = [...document.querySelectorAll(sel)].at(-1);
      const button = [...(sheet?.querySelectorAll('.desk-sheet-body button, footer button') || [])]
        .find((item) => (item.textContent || '').trim().startsWith(wanted) && !item.disabled);
      button?.click();
      return !!button;
    }, SHEET, text), '');
  } catch {
    throw new Error(`the open sheet has no usable "${text}" button (sheet: ${await openSheet()})`);
  }
}

const sheetGone = (why) => wait(async () => (await openSheet()) === null, why);

/** Open "Filters and view" from the list's header. */
export async function openFilters() {
  await wait(async () => {
    if (await openSheet()) return true;
    await browser.execute(() => document.querySelector('.mail-list button[aria-label="Filters and view"]')?.click());
    return (await openSheet()) !== null;
  }, 'Filters and view never opened');
}

/** Leave the sheet by its own button, which applies what is chosen. */
export async function applyFilters() {
  await clickInSheet('Show ');
  await sheetGone('Filters and view did not close');
}

/** @param {'List'|'Senders'|'Explorer'} name */
export async function setListView(name) {
  await openFilters();
  await clickInSheet('View');
  await clickInSheet(name);
  await applyFilters();
}

/** @param {'All mail'|'Server'|'Vault'} name */
export async function setListSource(name) {
  await openFilters();
  await clickInSheet('Location');
  await clickInSheet(name);
  await applyFilters();
}

/** Set one of the sheet's switches ("Unread", "Starred", "With attachments", "Timeline"). */
export async function setListSwitch(label, on) {
  await openFilters();
  const read = () => browser.execute((sel, wanted) => {
    const item = [...document.querySelectorAll(`${sel} [role="switch"]`)]
      .find((el) => (el.textContent || '').trim().startsWith(wanted));
    return item ? item.getAttribute('aria-checked') === 'true' : null;
  }, SHEET, label);
  await wait(async () => (await read()) !== null, `Filters and view has no "${label}" switch`);
  if ((await read()) !== on) await clickInSheet(label);
  await wait(async () => (await read()) === on, `the "${label}" switch did not turn ${on ? 'on' : 'off'}`);
  await applyFilters();
}

/** What narrows the list or changes its view, as the chips over it say it. */
export const listChips = () => browser.execute(() => [...document.querySelectorAll('.desk-active button')]
  .filter((button) => button.offsetHeight > 0).map((button) => (button.textContent || '').trim()));

/**
 * Open the Bulk Email Operations modal the way a user does: Select messages,
 * By date, Bulk Email Operations. Selection stays on underneath it.
 */
export async function openBulkOperations() {
  await startSelecting();
  await wait(() => browser.execute(() => {
    const button = [...document.querySelectorAll('.mail-list .desk-edit-bar button')]
      .find((el) => (el.textContent || '').trim() === 'By date');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  }), 'the edit bar never offered "By date"');
  await clickInSheet('Bulk Email Operations');
  await wait(() => browser.execute(() => document.body.innerText.includes('Bulk Email Operations')
    && !document.querySelector('dialog.desk-sheet[open]')), 'Bulk Email Operations never opened');
}
