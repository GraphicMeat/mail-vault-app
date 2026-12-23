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

/**
 * Type into a number field (src/ui/aria/fields.jsx, a React Aria NumberField)
 * and leave it: the field takes the number when it loses the focus. `label` is
 * its aria-label; the input that carries the field's `name` is a hidden copy.
 * @returns {Promise<boolean>} whether the field is there.
 */
export async function setNumber(label, value) {
  const found = await browser.execute((name, next) => {
    const input = [...document.querySelectorAll('.review-number input')].find((el) => el.getAttribute('aria-label') === name);
    if (!input) return false;
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(next));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }, label, value);
  if (!found) return false;
  await browser.pause(100);
  await browser.execute((name) => {
    const input = [...document.querySelectorAll('.review-number input')].find((el) => el.getAttribute('aria-label') === name);
    // A window behind another one sends no focus events of its own.
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    input.blur();
  }, label);
  await browser.pause(100);
  return true;
}

/**
 * Type a date into a date field (src/ui/aria/fields.jsx, a React Aria
 * DatePicker): year, month, day, a key at a time. `group` is the field's
 * element, which carries its data-testid.
 * @returns {Promise<string|null>} the date the field shows then, null while it is not drawn.
 */
export async function setDate(group, date) {
  const [year, month, day] = date.split('-');
  return browser.executeAsync((sel, parts, done) => {
    const part = (type) => document.querySelector(`${sel} [role="spinbutton"][data-type="${type}"]`);
    const drawn = () => new Promise((resolve) => setTimeout(resolve, 30));
    (async () => {
      for (const [type, digits] of parts) {
        if (!part(type)) return null;
        part(type).focus();
        for (const data of digits) {
          part(type).dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true }));
          await drawn();
        }
      }
      return ['year', 'month', 'day'].map((type) => part(type).getAttribute('aria-valuenow').padStart(2, '0')).join('-');
    })().then(done, () => done(null));
  }, group, [['year', year], ['month', month], ['day', day]]);
}
