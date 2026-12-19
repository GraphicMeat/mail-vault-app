// Classic script at the end of app.html's body: a file, not inline, because the app CSP runs no
// inline script. If the splash is still up after 10s, something went wrong with React: show the
// error and its Reload button.
(() => {
  const splash = document.getElementById('splash');
  splash?.querySelector('.splash-error button')?.addEventListener('click', () => window.location.reload());
  setTimeout(() => {
    if (splash && !splash.classList.contains('fade-out')) splash.classList.add('splash-stuck');
  }, 10000);
})();
