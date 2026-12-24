// Focus the app moves by itself waits on the user: whatever is typed goes to the field they are in.

const NO_TYPING = /^(button|checkbox|color|file|image|radio|range|reset|submit)$/;

/** Whether letters typed with the focus on `el` go into it. */
export const takesTyping = (el) => !!el && (el.isContentEditable || el.getAttribute?.('contenteditable') === 'true'
  || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !NO_TYPING.test(el.type)));

/** Whether the user types in a field that is not in `own`. */
export function typingOutside(own) {
  const active = document.activeElement;
  return takesTyping(active) && !own?.contains(active);
}

/** Focus for an editor nobody tapped: the letter opened, or what was asked for landed in it. A frame
 *  later, as TipTap does, and asked again then: TipTap's own `focus` takes it from any field. */
export function offerEditorFocus(editor) {
  requestAnimationFrame(() => {
    if (editor.isDestroyed || typingOutside(editor.view.dom)) return;
    editor.view.focus();
    editor.commands.scrollIntoView();
  });
}
