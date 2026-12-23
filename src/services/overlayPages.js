// Insights, Notes to Self and Contacts are pages over the mail (useOverlayPages). Code outside the
// components that opens a mail, a notification tapped on the phone, leaves the page through here.

let leave = null;

/** The way off the page, while the app is on screen. Returns what takes it back. */
export function onLeaveOverlayPage(fn) {
  leave = fn;
  return () => { if (leave === fn) leave = null; };
}

/** Closes the page over the mail, if there is one. */
export const leaveOverlayPage = () => leave?.();
