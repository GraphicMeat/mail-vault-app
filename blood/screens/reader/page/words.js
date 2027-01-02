// What the copied export files take from the app: the words, which each order brings along, and nothing where the app would
// trace a test or draw with another renderer.
let words = {};
export const setWords = (all) => { words = all || {}; };
export const getLocale = () => words.locale || 'en';
export const t = (key, vars = {}) => (key === 'common.messageCount' && vars.count === 1 ? words['common.messageCount.1'] ?? '' : words[key] ?? '')
  .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => String(vars[name] ?? ''));
/** Blood wrote each mail's date; `stamp` travels on the Date. */
export const formatDateTime = (date) => date?.stamp || '';
export const trace = () => {};
export const getActiveBodyRenderer = () => null;
export const collectWords = () => null;
