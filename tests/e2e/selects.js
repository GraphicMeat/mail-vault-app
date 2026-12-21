/**
 * The app's drop-down fields (src/ui/aria/elements.jsx, `select`).
 *
 * What is on screen is a button that opens a list; its options and its value
 * sit in the visually hidden native select React Aria keeps beside it for
 * autofill, and a change there is a choice in the list. `button` is a CSS
 * selector for the button, which carries the field's data-testid and label.
 */

/**
 * React Aria puts a blank placeholder option first; it is not a choice.
 * @returns {Promise<{value: string, options: string[], labels: string[]}|null>} null while the field is not drawn.
 */
export const readSelect = (button) => browser.execute((sel) => {
  const field = document.querySelector(sel)?.closest('.review-field');
  const native = field?.querySelector('select');
  if (!native) return null;
  const options = [...native.options].filter((o) => o.label.trim());
  return { value: native.value, options: options.map((o) => o.value), labels: options.map((o) => o.label.trim()) };
}, button);

/** Choose `value`. @returns {Promise<boolean>} whether the field offers it. */
export const setSelect = (button, value) => browser.execute((sel, next) => {
  const native = document.querySelector(sel)?.closest('.review-field')?.querySelector('select');
  if (!native || ![...native.options].some((o) => o.value === next)) return false;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(native, next);
  native.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}, button, value);
