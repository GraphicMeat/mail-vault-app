/**
 * The open conversation's header (ThreadHeading in src/ui/mail/Reader.jsx).
 *
 * Its toolbar says how many emails the thread holds ("5 emails"), and "Thread
 * options" opens a sheet with the layouts, Export thread and, while an email of
 * the thread is not in the vault yet, Archive.
 */
import { openSheet, clickInSheet } from './listTools.js';

/** The number the thread's toolbar states, or null while no thread is open. */
export const threadCount = () => browser.execute(() => {
  const line = [...document.querySelectorAll('.reader-thread-toolbar [aria-live]')].find((el) => el.offsetHeight > 0);
  const count = (line?.textContent || '').trim().match(/^(\d+) emails?$/);
  return count ? Number(count[1]) : null;
});

/** Open "Thread options". @returns {Promise<boolean>} false while no thread is open. */
export async function openThreadOptions() {
  if (await openSheet() !== null) return true;
  const pressed = await browser.execute(() => {
    const button = [...document.querySelectorAll('.reader-thread-toolbar button[aria-label="Thread options"]')]
      .find((el) => el.offsetHeight > 0);
    button?.click();
    return !!button;
  });
  if (!pressed) return false;
  await browser.waitUntil(async () => (await openSheet()) !== null,
    { timeout: 10_000, interval: 100, timeoutMsg: '"Thread options" opened nothing' });
  return true;
}

/** Whether the thread still has emails to archive. Leaves the sheet closed. */
export async function threadOffersArchive() {
  if (!(await openThreadOptions())) return false;
  const offered = await browser.execute(() => [...([...document.querySelectorAll('dialog.desk-sheet[open]')].at(-1)
    ?.querySelectorAll('.desk-sheet-body button') || [])]
    .some((button) => !button.disabled && (button.textContent || '').trim().startsWith('Archive')));
  await browser.execute(() => {
    [...document.querySelectorAll('dialog.desk-sheet[open]')].at(-1)
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  await browser.waitUntil(async () => (await openSheet()) === null,
    { timeout: 10_000, interval: 100, timeoutMsg: '"Thread options" never closed' });
  return offered;
}

/** Archive the whole thread, as a user does: Thread options, Archive. */
export async function archiveThread() {
  if (!(await openThreadOptions())) return false;
  await clickInSheet('Archive');
  return true;
}
