// Drive an account picker the way a person does: open it, click the row. The app build draws
// EmailSelector with React Aria (src/ui/workspace/screens.jsx): a combobox whose input carries the
// testid, or for Compose's From a button with a panel (src/ui/aria/SenderPicker.jsx).
//
// React renders the opened list after the click's script returns (a microtask), so opening and
// reading the rows are separate steps: open, wait for the list, then act on it.

/** In-page, installed once per call: finds the control's parts. Kept a string so every script shares it. */
const PARTS = `
  const trigger = document.querySelector(sel);
  const combo = trigger?.getAttribute('role') === 'combobox';
  const isOpen = trigger?.getAttribute('aria-expanded') === 'true';
  const list = !isOpen ? null : combo
    ? document.getElementById(trigger.getAttribute('aria-controls'))
    : document.querySelector('.sender-panel [role="listbox"]');
  const rows = [...(list?.querySelectorAll('[role="option"]') || [])];
  const valueOf = row => row.dataset.value ?? row.dataset.key;
  const press = () => (combo ? trigger.closest('.review-combo').querySelector('button') : trigger).click();
`;
const inPage = (body, ...args) => browser.execute(new Function('sel', 'arg', PARTS + body), ...args);

const isOpen = (sel) => inPage('return isOpen;', sel);

async function openAndWait(sel) {
  if (!(await inPage('if (!trigger || trigger.disabled) return false; if (!isOpen) press(); return true;', sel))) return false;
  try {
    await browser.waitUntil(() => inPage('return rows.length > 0;', sel), { timeout: 3000, interval: 50 });
    return true;
  } catch {
    return false;
  }
}

/** Closes an open list without changing the choice: the chosen row again, else the button. */
const close = (sel) => inPage(`
  if (!isOpen) return;
  const chosen = rows.find(row => row.getAttribute('aria-selected') === 'true');
  if (chosen) chosen.click(); else press();
`, sel);

/** Pick `value` in the selector at `sel`. False when the selector or the row is missing. */
export async function pickEmail(sel, value) {
  if (!(await openAndWait(sel))) return false;
  const ok = await inPage('const row = rows.find(r => valueOf(r) === arg); row?.click(); return !!row;', sel, String(value));
  if (!ok) await close(sel);
  await browser.pause(150);
  return ok;
}

/** Every row as { value, address, text, kind, selected, group }, `group` the name the row stands under or null; closes the list again if it opened it. */
export async function emailRows(sel) {
  const wasOpen = await isOpen(sel);
  if (!(await openAndWait(sel))) return null;
  const rows = await inPage(`return rows.map(row => {
    const text = (row.querySelector('.sender-copy') || row).textContent.trim();
    return { value: valueOf(row), text, kind: row.dataset.kind,
      group: row.closest('.sender-group')?.querySelector('.sender-group-name')?.textContent.trim() ?? null, selected: row.getAttribute('aria-selected') === 'true',
      address: row.querySelector('.sender-copy span')?.textContent ?? text.split(' · ').pop() };
  });`, sel);
  if (!wasOpen) {
    await close(sel);
    await browser.pause(100);
  }
  return rows;
}

export const isEmailSelector = (sel) => inPage(
  "return !!trigger && (!!trigger.closest('.review-address') || trigger.classList.contains('sender-trigger'));", sel);
