// The free plan's cap on saved views, for both apps (desktop's stores/viewStore.js re-exports it;
// the phone's Views page reads it here, its engine refusing past it with PREMIUM_REQUIRED): pure,
// no store.

/// How many views of its own a free account may keep. The starters (`builtin`: Needs reply,
/// Starred, Attachments) do not count, edited or not: they come with the app.
export const MAX_FREE_VIEWS = 3;

/// The views a person made: every view but the starters.
export function userViewCount(views) {
  return (views || []).filter(view => !view?.builtin).length;
}

/// Is there room for one more view? The only place the cap is decided — both
/// doors that make a view (the + in Settings, "save this search") ask here,
/// and hiding a button is never the guard.
export function viewLimitReached(views, premium) {
  return !premium && userViewCount(views) >= MAX_FREE_VIEWS;
}
