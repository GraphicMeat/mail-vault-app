/**
 * Appearance is a direct Settings destination. Walk its current navigation
 * and verify that Reading exposes both message-highlighting choices.
 */

import { waitForApp, waitForEmails, openSettings, closeSettings, clickSettingsNav } from './helpers.js';

/**
 * Is a visible nav item carrying exactly this page name on screen? The name
 * only: an Advanced-only page's item also holds its "Advanced" tag.
 */
const hasNav = (label) => browser.execute((wanted) =>
  [...document.querySelectorAll('[data-testid="settings-page"] .settings-nav-item')]
    .some((b) => b.offsetHeight > 0 && (b.querySelector('.settings-nav-label') || b).textContent.trim() === wanted), label);

describe('Settings appearance navigation', function () {
  this.timeout(90_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await openSettings();
  });

  after(async function () {
    await closeSettings();
    await browser.pause(1000);
  });

  it('keeps Appearance available while another Settings page is open', async function () {
    expect(await clickSettingsNav('Storage')).toBe(true);
    expect(await hasNav('Appearance')).toBe(true);
    expect(await browser.execute(() => document.querySelector('[data-testid="settings-content"]')?.dataset.page)).toBe('storage');
  });

  it('opens Appearance directly from the sidebar', async function () {
    expect(await clickSettingsNav('Appearance')).toBe(true);
    expect(await browser.execute(() => document.querySelector('[data-testid="settings-content"]')?.dataset.page)).toBe('appearance');
  });

  it('offers Colors, Text, Window, Sidebar, Message list, Reading, Date & time and Quick actions sections', async function () {
    const sections = await browser.execute(() => [...document.querySelectorAll('[data-testid="settings-content"] [role="tab"]')]
      .filter(tab => tab.offsetHeight > 0).map(tab => tab.textContent.trim()));
    expect(sections).toEqual(['Colors', 'Text', 'Window', 'Sidebar', 'Message list', 'Reading', 'Date & time', 'Quick actions']);
  });

  it('exposes both Highlighting options under Reading with an associated label', async function () {
    expect(await clickSettingsNav('Reading')).toBe(true);
    const control = await browser.execute(() => {
      const label = [...document.querySelectorAll('[data-testid="settings-content"] label')]
        .find(element => element.textContent.trim() === 'Highlighting');
      const button = label?.control;
      // The options sit in the native select React Aria keeps beside the button (selects.js).
      const select = button?.closest('.review-field')?.querySelector('select');
      if (!select) return null;
      return {
        visible: button.offsetHeight > 0,
        options: [...select.options].filter(option => option.label.trim()).map(option => [option.value, option.label.trim()]),
      };
    });
    expect(control).toEqual({ visible: true, options: [
      ['hover', 'Follow the pointer'], ['selection', "Mark what I'm reading"],
    ] });
  });
});
