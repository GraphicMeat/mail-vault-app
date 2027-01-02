// The start of today's window and one open mail: the made-up answers every screen begins with (data/answers.json).
//   node checker/today-scenes.mjs checker/scenes-base.mjs --base
export const scenes = {
  'window.list.open': { at: '[data-mail-list]', act: page => page.locator('[data-testid=email-row]', { hasText: 'Sunday lunch at ours' }).click() },
};
