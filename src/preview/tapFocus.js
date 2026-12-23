// WebKit draws :focus-visible on a control that code focuses after a tap. `data-tapped` on the root
// (../styles/touch.css) hides that ring until a hardware key moves the focus.
export function watchTapFocus(win = window) {
  const root = win.document.documentElement;
  const tapped = () => { root.dataset.tapped = ''; };
  const keyed = (event) => { if (event.key === 'Tab' || event.key.startsWith('Arrow')) delete root.dataset.tapped; };
  tapped();
  win.addEventListener('pointerdown', tapped, true);
  win.addEventListener('keydown', keyed, true);
  return () => {
    win.removeEventListener('pointerdown', tapped, true);
    win.removeEventListener('keydown', keyed, true);
  };
}
