// Whether a layer that takes the window is open: a compose window, a dialog, a
// sheet. Read from the page, as they come from three toolkits (ui/Dialog, React
// Aria's modals, the compose window) and the phone's sheets. A minimized draft
// is not one: its window is gone from the page.
const LAYERS = '[aria-modal="true"], [role="alertdialog"], dialog[open], [data-rac] > [role="dialog"], [data-rac][role="dialog"]';

export function layerOpen(doc = document) {
  return [...doc.querySelectorAll(LAYERS)].some(layer => !layer.closest('[hidden], [inert], [aria-hidden="true"]'));
}
