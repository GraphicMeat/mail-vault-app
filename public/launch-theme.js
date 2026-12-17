// Blocking script in <head>, before the splash or any application modules.
// The native settings document is authoritative. Only cache a light/dark hint
// for webviews that have to wait for the engine before reading preferences.
(() => {
  const root = document.documentElement;
  const key = 'mailvault-launch-' + root.dataset.shell;
  let theme = window.__MAILVAULT_LAUNCH_THEME__;
  if (!theme) {
    try {
      theme = localStorage.getItem(key);
    } catch {
      /* sandboxed webview */
    }
  }
  if (theme !== 'light' && theme !== 'dark') {
    theme = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  root.dataset.theme = theme;
})();
