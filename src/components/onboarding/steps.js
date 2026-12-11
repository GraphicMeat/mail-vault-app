/**
 * The first run is three screens: the splash (language), where the mail lives
 * and the first account. Storage comes before the account so nothing is
 * written to the default location before the user has picked one. A replay
 * for someone who already has accounts is the splash alone, so no extra
 * persisted field is needed to tell a first run from a replay. Everything the
 * tour used to set up (appearance, mail habits, the default mail app) keeps
 * its default and stays in Settings.
 */
export function onboardingSteps(accountCount) {
  return accountCount > 0 ? ['splash'] : ['splash', 'storage', 'account'];
}
