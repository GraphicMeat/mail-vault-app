export const APP_ICON_NAMES = Object.freeze([
  'purple', 'teal', 'red', 'blue', 'green', 'sand', 'clay', 'sage', 'stone',
]);
export const normalizeAppIcon = value => APP_ICON_NAMES.includes(value) ? value : 'purple';
