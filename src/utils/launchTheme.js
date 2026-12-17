// A display hint only. The settings stores own all preference changes.
export function rememberTheme(theme, root = document.documentElement) {
  if (!root.dataset?.shell) return;
  const key = 'mailvault-launch-' + root.dataset.shell;
  try {
    if (theme === 'light' || theme === 'dark') localStorage.setItem(key, theme);
    else localStorage.removeItem(key);
  } catch { /* web storage may be unavailable in the app sandbox */ }
}
