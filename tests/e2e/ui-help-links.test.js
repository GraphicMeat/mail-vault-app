/**
 * E2E Test: Help & Support product links (UI-only)
 *
 * A user reported that Help > "MailVault Website" opened mailvault.app, which
 * is offline. The live site is mailvaultapp.com. The same panel also carries
 * the cross-sell link to the other GraphicMeat products.
 *
 * The buttons are never clicked here — a click launches the real browser on the
 * test machine. The URL each button carries is asserted instead, which is the
 * part that regressed.
 */

import { waitForApp, openSettings, closeSettings, clickSettingsNav } from './helpers.js';

describe('Help & Support links', function () {
  this.timeout(30000);
  let settingsAccessible = false;

  before(async function () {
    await waitForApp();
    try {
      await openSettings();
      settingsAccessible = true;
      await closeSettings();
    } catch {
      settingsAccessible = false;
    }
  });

  after(async function () {
    await closeSettings();
  });

  describe('Help & Support tab', function () {
    before(async function () {
      if (!settingsAccessible) this.skip();
      await openSettings();
      await browser.pause(300);
      await clickSettingsNav('Help & Support');
    });

    after(async function () {
      await closeSettings();
    });

    const rowUrl = (testid) => browser.execute((id) => {
      const row = document.querySelector(`[data-testid="${id}"]`);
      if (!row || row.offsetHeight === 0) return null;
      const button = row.querySelector('button[data-url]');
      return button ? { url: button.dataset.url, text: row.innerText } : null;
    }, testid);

    it('points the website link at the live domain', async function () {
      const row = await rowUrl('settings-link-website');
      expect(row).not.toBe(null);
      expect(row.url).toBe('https://mailvaultapp.com/?utm_source=app&utm_medium=help_settings');
      expect(row.url).not.toContain('mailvault.app');
    });

    it('offers a link to the other GraphicMeat products', async function () {
      const row = await rowUrl('settings-link-more-apps');
      expect(row).not.toBe(null);
      expect(row.url).toBe('https://graphicmeat.com');
      expect(row.text).toContain('GraphicMeat');
    });

    it('leaves the existing Report Bug action in place', async function () {
      const hasReportBug = await browser.execute(() => {
        for (const btn of document.querySelectorAll('button')) {
          if (btn.offsetHeight > 0 && btn.textContent.trim() === 'Report Bug') return true;
        }
        return false;
      });
      expect(hasReportBug).toBe(true);
    });

    /**
     * "What's in Premium" opens the premium gallery, which used to be a tour
     * step. Brief: the screenshots ship and clear the CSP, the arrows wrap,
     * the lightbox opens and closes, and no feature name is cut off.
     */
    describe('premium gallery', function () {
      before(async function () {
        await $('[data-testid="settings-open-premium-gallery"]').click();
        await $('[data-testid="premium-tile-backup-schedule"]').waitForExist({ timeout: 5000 });
      });

      after(async function () {
        await browser.keys('Escape');
        await $('[data-testid="premium-detail"]').waitForExist({ timeout: 5000, reverse: true }).catch(() => {});
      });

      it('paints a feature screenshot', async function () {
        await $('[data-testid="premium-tile-tracker-blocking"]').click();
        // A missing or CSP-blocked <img> never paints, so this cannot pass by absence.
        await browser.waitUntil(
          async () => browser.execute(() => {
            const img = document.querySelector('[data-testid="premium-shot"]');
            return !!img && img.complete && img.naturalWidth > 0;
          }),
          { timeout: 5000, interval: 100, timeoutMsg: 'the premium screenshot never painted' },
        );
      });

      it('fits every feature name inside its tile', async function () {
        const clipped = await browser.execute(() => [...document.querySelectorAll('[data-testid^="premium-tile-"]')]
          .flatMap(tile => [tile, ...tile.querySelectorAll('*')])
          // Inline boxes report 0 for both widths; only laid-out boxes can clip.
          .filter(el => (el.textContent || '').trim() && el.clientWidth > 0 && el.scrollWidth - el.clientWidth > 1)
          .map(el => el.textContent.trim().slice(0, 60)));
        expect(clipped).toEqual([]);
      });

      it('walks the catalog with previous and next, and wraps', async function () {
        const shown = () => $('[data-testid="premium-detail"]').getAttribute('data-feature');
        const first = await shown();
        await $('[data-testid="premium-next"]').click();
        expect(await shown()).not.toBe(first);
        await $('[data-testid="premium-prev"]').click();
        expect(await shown()).toBe(first);
        // Neither arrow is ever dead: back from the first wraps to the last.
        await $('[data-testid="premium-prev"]').click();
        expect(await shown()).not.toBe(first);
        await $('[data-testid="premium-next"]').click();
        expect(await shown()).toBe(first);
      });

      it('opens the screenshot in a lightbox and closes it again', async function () {
        await $('[data-testid="premium-tile-tracker-blocking"]').click();
        await $('[data-testid="premium-shot-zoom"]').click();
        await $('[data-testid="premium-lightbox-shot"]').waitForExist({ timeout: 5000 });
        const painted = await browser.execute(() => {
          const img = document.querySelector('[data-testid="premium-lightbox-shot"]');
          return !!img && img.complete && img.naturalWidth > 0;
        });
        expect(painted).toBe(true);
        await $('[data-testid="premium-lightbox-close"]').click();
        await $('[data-testid="premium-lightbox-shot"]').waitForExist({ timeout: 5000, reverse: true });
      });
    });
  });
});
