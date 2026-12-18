// Runs before the module graph so a missing chunk or stalled native startup
// still leaves a usable retry action. No account data goes into launch logs.
(() => {
  const splash = document.getElementById('splash');
  const retry = splash.querySelector('button');
  const report = stage => window.__TAURI__?.core?.invoke('mobile_log', {
    line: 'MV_MOBILE ' + JSON.stringify({ startup: stage }),
  }).catch(() => {});
  retry.addEventListener('click', () => location.reload());
  const timeout = setTimeout(() => {
    if (!splash.isConnected) return;
    retry.hidden = false;
    report('delayed');
  }, 12000);
  const observer = new MutationObserver(() => {
    if (splash.isConnected) return;
    observer.disconnect();
    clearTimeout(timeout);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const root = document.getElementById('root');
      report(root?.innerText.trim() && root.clientHeight ? 'painted' : 'empty');
    }));
  });
  observer.observe(splash.parentNode, { childList: true });
  report('html');
})();
