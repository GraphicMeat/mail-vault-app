/// A field that commits its typed text on blur leaves it alone while the focus is only on its way to
/// a chip's X (React Aria focuses the button on press, mouse and touch alike): the click that
/// follows removes the chip. Every such X carries `data-chip-remove`.
export const committingBlur = commit => event => {
  if (!event.relatedTarget?.closest?.('[data-chip-remove]')) commit?.(event);
};
