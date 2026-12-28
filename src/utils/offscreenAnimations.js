// ── offscreenAnimations: an endless animation runs only while its element is on screen ──
//
// WebKit goes on with a CSS loop (a spinner, a pulse) that is scrolled or clipped out of view. One rule
// for all of them, here: every loop is watched from its first tick, and paused while out of view
// (controls.css, [data-offview]). An animation that ends is left alone: something may wait for its end.
// Animated pictures need nothing here: WebKit does not run one that is out of view.

/** Every app window runs this once (main.jsx, preview/phone.js). Returns the undo. */
export function watchOffscreenAnimations(doc = document) {
  if (typeof IntersectionObserver === 'undefined') return () => {};
  const observer = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) target.toggleAttribute('data-offview', !isIntersecting);
  });
  const onStart = ({ target, pseudoElement }) => {
    if (getComputedStyle(target, pseudoElement || null).animationIterationCount.includes('infinite')) observer.observe(target);
  };
  const onCancel = ({ target }) => { observer.unobserve(target); target.removeAttribute('data-offview'); };
  doc.addEventListener('animationstart', onStart, true);
  doc.addEventListener('animationcancel', onCancel, true);
  return () => {
    observer.disconnect();
    doc.removeEventListener('animationstart', onStart, true);
    doc.removeEventListener('animationcancel', onCancel, true);
  };
}
