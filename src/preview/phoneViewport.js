// WKWebView pans the visual viewport as well as shrinking it for the keyboard.
// Keep the application frame attached to the visible area without fighting zoom.
export function watchPhoneViewport(viewport, root) {
  if (!viewport) return;
  let frame;
  let width = root.clientWidth;
  // A Duo screen switch can leave WebKit reporting the previous keyboard's
  // geometry indefinitely. End editing, preserving the mounted draft.
  const resize = () => {
    const next = root.clientWidth;
    if (next !== width && root.classList.contains('mv-duo')) {
      width = next;
      const field = root.ownerDocument.activeElement;
      if (field?.closest('.compose-window')) field.blur();
    }
    update();
  };
  const revealFocus = () => {
    const field = root.ownerDocument.activeElement;
    const scroller = field?.closest('.compose-scroll');
    if (!scroller || !root.hasAttribute('data-phone-keyboard')) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const selection = root.ownerDocument.getSelection();
      const caret = field.isContentEditable && selection?.rangeCount && field.contains(selection.anchorNode)
        ? selection.getRangeAt(0).getBoundingClientRect() : null;
      const rect = caret?.height ? caret : field.getBoundingClientRect();
      const bounds = scroller.getBoundingClientRect();
      if (rect.top < bounds.top + 10 || rect.height > bounds.height) {
        scroller.scrollTop += rect.top - bounds.top - 10;
      } else if (rect.bottom > bounds.bottom - 10) {
        scroller.scrollTop += rect.bottom - bounds.bottom + 10;
      }
    });
  };
  const update = () => {
    if (viewport.scale !== 1 || viewport.height <= 0) return;
    const keyboard = root.clientHeight - viewport.height > 100;
    root.toggleAttribute('data-phone-keyboard', keyboard);
    root.style.setProperty('--phone-height', viewport.height + 'px');
    root.style.setProperty('--phone-top', Math.max(0, viewport.offsetTop) + 'px');
    if (keyboard) revealFocus();
  };
  update();
  window.addEventListener('resize', resize);
  root.addEventListener('focusin', revealFocus);
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener('resize', resize);
    root.removeEventListener('focusin', revealFocus);
    root.removeAttribute('data-phone-keyboard');
    viewport.removeEventListener('resize', update);
    viewport.removeEventListener('scroll', update);
    root.style.removeProperty('--phone-height');
    root.style.removeProperty('--phone-top');
  };
}
