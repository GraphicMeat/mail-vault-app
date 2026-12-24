/**
 * Reading and selecting rows of the message list (src/ui/workspace/MailGrid.jsx).
 *
 * A row is a React Aria grid row. It has no checkbox: the list's "Select
 * messages" button turns selection on, a click on a row then picks it, and
 * `aria-selected` says whether it is picked. Unread is the row's dot, starred
 * is its star icon, and the custody icon names the copy's state in
 * `data-state`. While selection is on, a row draws no quick actions and a click
 * does not open it, so a spec that goes on to open mail calls `clearSelection`.
 *
 * Settings and onboarding draw sample rows inside `[data-quick-actions-preview]`;
 * those are never the list's.
 */

/** Every row on screen, top to bottom. A conversation row speaks for its messages. */
export const listRows = () => browser.execute(() =>
  [...document.querySelectorAll('[data-testid="email-row"]')]
    .filter((row) => row.offsetHeight > 0 && !row.closest('[data-testid="settings-page"], [data-quick-actions-preview]'))
    .map((row) => ({
      uid: Number(row.dataset.uid),
      subject: (row.querySelector('[data-testid="row-subject"]')?.textContent || '').trim(),
      text: row.innerText || '',
      threadCount: Number(row.dataset.threadCount || 1),
      unread: !!row.querySelector('.ios-dot[data-unread]'),
      starred: !!row.querySelector('.ios-star'),
      selected: row.getAttribute('aria-selected') === 'true',
      state: row.querySelector('[data-testid="msg-state-icon"]')?.getAttribute('data-state') || null,
    })));

const selecting = () => browser.execute(() => !!document.querySelector('.mail-list .desk-edit-bar'));

/** Turn selection on, as the list header's "Select messages" does. */
export async function startSelecting() {
  if (await selecting()) return;
  await browser.waitUntil(async () => {
    if (await selecting()) return true;
    await browser.execute(() => document.querySelector('.desk-list-tools button[aria-label="Select messages"]')?.click());
    return selecting();
  }, { timeout: 10_000, interval: 200, timeoutMsg: 'the list never went into selection' });
}

/**
 * Click the rows with these exact subjects, turning selection on first.
 * @returns {Promise<number>} how many rows were clicked
 */
export async function toggleRows(subjects) {
  const wanted = [].concat(subjects);
  await startSelecting();
  let clicked = 0;
  // One at a time: a row's press reads the selection the previous one left.
  for (const subject of wanted) {
    const before = (await listRows()).find((row) => row.subject === subject)?.selected;
    if (before === undefined) continue;
    await browser.execute((text) => {
      [...document.querySelectorAll('[data-testid="email-row"]')]
        .find((row) => row.offsetHeight > 0 && !row.closest('[data-testid="settings-page"], [data-quick-actions-preview]')
          && (row.querySelector('[data-testid="row-subject"]')?.textContent || '').trim() === text)?.click();
    }, subject);
    await browser.waitUntil(async () => (await listRows()).find((row) => row.subject === subject)?.selected === !before,
      { timeout: 5_000, interval: 100, timeoutMsg: `a click on "${subject}" did not change whether it is selected` });
    clicked += 1;
  }
  return clicked;
}

/** Nothing picked and selection off: rows open mail and offer their actions again. */
export async function clearSelection() {
  await browser.execute(() => {
    const done = [...document.querySelectorAll('.mail-list .desk-edit-bar button')].at(-1);
    (done || document.querySelector('.desk-list-tools button[aria-label="Clear selection"]'))?.click();
  });
  await browser.waitUntil(async () => !(await selecting()) && (await listRows()).every((row) => !row.selected),
    { timeout: 10_000, interval: 200, timeoutMsg: 'the list never left selection' });
}

/** Scroll the list until the row with this exact subject is drawn, then centre it. The grid draws only the rows near the viewport. */
export const showRow = (subject) => browser.waitUntil(() => browser.execute((wanted) => {
  const rows = [...document.querySelectorAll('.mail-list [data-testid="email-row"]')];
  const row = rows.find((el) => (el.querySelector('[data-testid="row-subject"]')?.textContent || '').trim() === wanted);
  if (row) { row.scrollIntoView({ block: 'center' }); return true; }
  let box = rows[0]?.parentElement;
  while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
  if (box) box.scrollTop = box.scrollTop + box.clientHeight >= box.scrollHeight - 2 ? 0 : box.scrollTop + box.clientHeight;
  return false;
}, subject), { timeout: 30_000, interval: 250, timeoutMsg: `the list never drew "${subject}"` });

/** Subjects in the open mailbox the vault has never held, newest first, drawn or not. `unread` leaves out the read ones. */
export const freshSubjects = (pattern, { unread = false } = {}) => browser.execute((source, onlyUnread) => {
  const re = new RegExp(source);
  return (window.__MAIL_STORE__?.getState?.().sortedEmails || [])
    .filter((e) => re.test(e.subject || '') && !e.isArchived && e.source !== 'local-only'
      && !(onlyUnread && (e.flags || []).includes('\\Seen')))
    .map((e) => e.subject);
}, pattern.source, unread);
