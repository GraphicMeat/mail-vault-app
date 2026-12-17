// An account's colour, as desktop gives it: the account's own colour when it has one, else one
// hashed from its address over desktop's palette, so an account keeps one colour on both apps.
// The palette and the hash are desktop's (src/utils/accountAvatar.js, pure, no store), shared.
import { AVATAR_COLORS, hashColor } from '../utils/accountAvatar.js';

export const ACCOUNT_COLORS = AVATAR_COLORS;

/** The colour that marks `account`'s rows in All Inboxes. */
export function accountColor(account) {
  if (account?.color) return account.color;
  return hashColor(String(account?.email || account?.id || ''));
}
