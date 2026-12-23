// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';

const stubCanvas = () => ({ width: 200, height: 300 });
const buildSocialContent = vi.fn(async () => stubCanvas());
const buildSocialExport = vi.fn(async () => ({ ok: true, file: { name: 'x - social.png', base64: 'AAAA' }, canvas: stubCanvas() }));
const composeSocialImage = vi.fn(() => stubCanvas());
const saveOneFile = vi.fn(async () => ({ path: '/tmp/x.png', failed: [] }));
const setSocialExport = vi.fn();
const isSpam = vi.hoisted(() => vi.fn(() => false));
vi.mock('../../../utils/spamFolder', () => ({ isSpamMessage: (...a) => isSpam(...a) }));
vi.mock('../../../stores/mailStore', () => ({ useMailStore: { getState: () => ({}) } }));

vi.mock('../../../services/export/social/buildSocialExport', () => ({
  buildSocialContent: (...a) => buildSocialContent(...a),
  buildSocialExport: (...a) => buildSocialExport(...a),
  chromeTheme: (_content, appTheme) => (appTheme === 'dark' ? 'dark' : 'light'),
}));
vi.mock('../../../services/export/social/composeSocialImage', () => ({
  composeSocialImage: (...a) => composeSocialImage(...a),
}));
const MARK = { icon: { naturalWidth: 256, naturalHeight: 256 }, mark: { naturalWidth: 478, naturalHeight: 84 } };
const OWN = { custom: { naturalWidth: 300, naturalHeight: 100 } };
const loadBrand = vi.fn(async ({ brand } = {}) => (brand === 'none' ? null : brand === 'image' ? OWN : MARK));
vi.mock('../../../services/export/social/socialWatermark', () => ({ loadBrand: (...a) => loadBrand(...a) }));
const PICKED = 'data:image/png;base64,iVBORw0KGgo=';
const brandImageFromFile = vi.fn(async () => PICKED);
vi.mock('../../../services/export/social/brandImage', () => ({ brandImageFromFile: (...a) => brandImageFromFile(...a) }));
vi.mock('../../../services/export/exportSaver', () => ({
  saveOneFile: (...a) => saveOneFile(...a),
}));

const DEFAULT_SOCIAL_EXPORT = {
  content: 'card', size: 'auto', background: { type: 'gradient', id: 'sunset' },
  padding: 64, radius: 16, shadow: true, chrome: true,
};
// Saved by an earlier session: a style, and a stray redact:false that must not win.
let settingsState;
vi.mock('../../../stores/settingsStore', () => ({
  hasPremiumAccess: () => true,
  DEFAULT_SOCIAL_EXPORT: {
    content: 'card', size: 'auto', background: { type: 'gradient', id: 'sunset' },
    padding: 64, radius: 16, shadow: true, chrome: true, senderDetails: false, links: false, appTheme: null, mailTheme: null,
  },
  useSettingsStore: (sel) => sel(settingsState),
}));

import { SocialExportPanel } from '../SocialExportPanel';
import { SIZE_PRESETS, rangeMarkLeft, layoutSocial } from '../../../services/export/social/socialLayout';
import { FIXTURE_MESSAGE } from '../../../test/privacyFixtures';
import { usePrivacyStore } from '../../../stores/privacyStore';
import { useThemeStore } from '../../../stores/themeStore';

let getContext;
beforeEach(() => {
  settingsState = {
    socialExport: { ...DEFAULT_SOCIAL_EXPORT, size: 'square', redact: false },
    setSocialExport, billingProfile: { hasSubscription: true }, localeEpoch: 0,
  };
  [buildSocialContent, buildSocialExport, composeSocialImage, saveOneFile, setSocialExport, loadBrand, brandImageFromFile].forEach(m => m.mockClear());
  // The app's default theme is light now: these cases start from dark, as afterEach leaves it.
  useThemeStore.setState({ theme: 'dark' });
  isSpam.mockReset();
  isSpam.mockReturnValue(false);
  getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect() {}, drawImage() {} });
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 50, height: 50, close: vi.fn() })));
});
afterEach(() => {
  cleanup(); getContext.mockRestore(); vi.unstubAllGlobals();
  usePrivacyStore.setState({ enabled: false });
  useThemeStore.setState({ theme: 'dark' });
});

const renderPanel = (props = {}) => render(<SocialExportPanel message={FIXTURE_MESSAGE} onDone={() => {}} {...props} />);
const lastCompose = () => composeSocialImage.mock.calls.at(-1)[0];

describe('SocialExportPanel', () => {
  it('opens with redaction on, whatever was saved, and builds redacted content', async () => {
    renderPanel();
    expect(screen.getByRole('checkbox', { name: /redact sensitive info/i }).checked).toBe(true);
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalled());
    expect(buildSocialContent.mock.calls[0][1]).toEqual({ content: 'card', redact: true, theme: 'dark', mailTheme: 'dark', width: 820 });
    await waitFor(() => expect(composeSocialImage).toHaveBeenCalled());
    // The preview composes at the size it is shown (a 2160px square fitted
    // into the 360x420 box); only Save renders full size.
    expect(lastCompose()).toMatchObject({ size: SIZE_PRESETS.square, theme: 'dark', maxSize: { w: 360, h: 360 } });
    expect(lastCompose()).not.toHaveProperty('fit');
  });

  it('the preview carries the maker\'s lockup once it has loaded', async () => {
    renderPanel();
    await waitFor(() => expect(lastCompose()?.watermark).toBe(MARK));
  });

  it('re-composes at 9:16 from the cached content, and remembers the size', async () => {
    renderPanel();
    await waitFor(() => expect(composeSocialImage).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '9:16' }));
    await waitFor(() => expect(lastCompose().size).toBe(SIZE_PRESETS.story));
    expect(buildSocialContent).toHaveBeenCalledTimes(1);
    expect(setSocialExport).toHaveBeenCalledWith({ size: 'story' });
  });

  it('saves a redacted PNG through the save dialog, then closes', async () => {
    const onDone = vi.fn();
    renderPanel({ onDone });
    const save = screen.getByRole('button', { name: /save png/i });
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(buildSocialExport.mock.calls[0][0].options).toMatchObject({ redact: true, size: 'square', content: 'card' });
    expect(saveOneFile).toHaveBeenCalledWith({ name: 'x - social.png', base64: 'AAAA' }, expect.any(String));
  });

  it('never stores the redact choice or an own image', async () => {
    const { container } = renderPanel();
    await waitFor(() => expect(composeSocialImage).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('checkbox', { name: /redact sensitive info/i }));
    await waitFor(() => expect(buildSocialContent.mock.calls.at(-1)[1]).toMatchObject({ redact: false }));
    const file = new File(['x'], 'bg.png', { type: 'image/png' });
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [file] } });
    await waitFor(() => expect(lastCompose().background.type).toBe('image'));
    fireEvent.click(screen.getByRole('button', { name: '9:16' }));
    await waitFor(() => expect(lastCompose().size).toBe(SIZE_PRESETS.story));
    expect(setSocialExport).toHaveBeenCalledWith({ size: 'story' });
    for (const [patch] of setSocialExport.mock.calls) {
      expect(patch).not.toHaveProperty('redact');
      expect(patch.background?.type).not.toBe('image');
    }
  });

  it('the frame follows the Appearance for the card and the app window alike', async () => {
    useThemeStore.setState({ theme: 'dark' });
    renderPanel();
    await waitFor(() => expect(composeSocialImage).toHaveBeenCalled());
    expect(lastCompose().theme).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: /app window/i }));
    await waitFor(() => expect(buildSocialContent.mock.calls.at(-1)[1]).toEqual({ content: 'app', redact: true, theme: 'dark', mailTheme: 'dark' }));
    await waitFor(() => expect(lastCompose().theme).toBe('dark'));
    act(() => useThemeStore.setState({ theme: 'light' }));
    await waitFor(() => expect(lastCompose().theme).toBe('light'));
    // Following the app: a new app theme is a different shot.
    expect(buildSocialContent.mock.calls.at(-1)[1]).toEqual({ content: 'app', redact: true, theme: 'light', mailTheme: 'light' });
  });

  it('shows Appearance and the mail sun/moon for both contents, preselected to the app theme', async () => {
    useThemeStore.setState({ theme: 'dark' });
    renderPanel();
    const appearance = await screen.findByRole('group', { name: /appearance/i });
    expect(appearance.querySelector('[aria-pressed="true"]').textContent).toBe('Dark');
    expect(appearance.querySelectorAll('button')).toHaveLength(2);
    expect(screen.queryByRole('group', { name: /email content/i })).toBeNull(); // the chips are gone
    const mail = screen.getByTestId('social-mail-theme');
    expect(mail.getAttribute('aria-label')).toBe('Dark');
    expect(mail.getAttribute('aria-pressed')).toBe('true'); // follows the Appearance
    expect(mail.getAttribute('title')).toBe('Light'); // what a click switches to
    fireEvent.click(screen.getByRole('button', { name: /app window/i }));
    expect(screen.getByRole('group', { name: /appearance/i })).toBeTruthy();
    expect(screen.getByTestId('social-mail-theme')).toBeTruthy();
  });

  it('an Email Light/Dark row sets the mail theme, the same as the sun/moon', async () => {
    useThemeStore.setState({ theme: 'light' });
    renderPanel();
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalled());
    const email = screen.getByRole('group', { name: /^email$/i });
    expect(email.querySelectorAll('button')).toHaveLength(2);
    expect(email.querySelector('[aria-pressed="true"]').textContent).toBe('Light'); // follows the Appearance
    fireEvent.click(within(email).getByRole('button', { name: /^dark$/i }));
    expect(setSocialExport).toHaveBeenCalledWith({ mailTheme: 'dark' });
    await waitFor(() => expect(buildSocialContent.mock.calls.at(-1)[1]).toMatchObject({ theme: 'light', mailTheme: 'dark' }));
    expect(email.querySelector('[aria-pressed="true"]').textContent).toBe('Dark');
    expect(screen.getByTestId('social-mail-theme').getAttribute('aria-pressed')).toBe('true');
    // The Appearance row is untouched.
    expect(within(screen.getByRole('group', { name: /appearance/i })).getByRole('button', { name: /^light$/i }).getAttribute('aria-pressed')).toBe('true');
  });

  it('leaves room around the swatches for the selection ring', async () => {
    renderPanel();
    const swatch = await screen.findByRole('button', { name: 'Sunset' });
    expect(swatch.parentElement.className).toMatch(/\bp-1\b/);
    expect(swatch.parentElement.className).toMatch(/-m-1\b/);
  });

  it('pins the sun/moon to the preview box, outside the part that scrolls', async () => {
    renderPanel();
    const toggle = screen.getByTestId('social-mail-theme');
    const preview = await screen.findByRole('img', { name: 'Preview' });
    const scroller = preview.parentElement;
    expect(scroller.className).toContain('overflow-auto');
    expect(scroller.contains(toggle)).toBe(false);
    expect(scroller.parentElement.contains(toggle)).toBe(true);
  });

  it('Mail follows the Appearance until picked, then stays: dark appearance over a light mail', async () => {
    useThemeStore.setState({ theme: 'light' });
    renderPanel();
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalled());
    expect(buildSocialContent.mock.calls[0][1]).toEqual({ content: 'card', redact: true, theme: 'light', mailTheme: 'light', width: 820 });
    // Picking Dark Appearance drags the unpicked Mail along.
    fireEvent.click(within(screen.getByRole('group', { name: /appearance/i })).getByRole('button', { name: /^dark$/i }));
    await waitFor(() => expect(buildSocialContent.mock.calls.at(-1)[1]).toEqual({ content: 'card', redact: true, theme: 'dark', mailTheme: 'dark', width: 820 }));
    expect(setSocialExport).toHaveBeenCalledWith({ appTheme: 'dark' });
    // Mail Light: a picked Mail holds still.
    fireEvent.click(screen.getByTestId('social-mail-theme'));
    await waitFor(() => expect(buildSocialContent.mock.calls.at(-1)[1]).toEqual({ content: 'card', redact: true, theme: 'dark', mailTheme: 'light', width: 820 }));
    expect(setSocialExport).toHaveBeenCalledWith({ mailTheme: 'light' });
    await waitFor(() => expect(lastCompose().theme).toBe('dark')); // the frame stays on the Appearance
    const before = buildSocialContent.mock.calls.length;
    fireEvent.click(within(screen.getByRole('group', { name: /appearance/i })).getByRole('button', { name: /^light$/i }));
    // Light over light was the first build: served from the cache, not built again.
    await waitFor(() => expect(lastCompose().theme).toBe('light'));
    expect(buildSocialContent).toHaveBeenCalledTimes(before);
  });

  it('the card and the app window are each rebuilt per Appearance and Mail pair', async () => {
    useThemeStore.setState({ theme: 'light' });
    renderPanel();
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('social-mail-theme'));
    expect(setSocialExport).toHaveBeenCalledWith({ mailTheme: 'dark' });
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(2));
    expect(buildSocialContent.mock.calls[1][1]).toMatchObject({ theme: 'light', mailTheme: 'dark' });
    fireEvent.click(screen.getByRole('button', { name: /app window/i }));
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(3));
    expect(buildSocialContent.mock.calls[2][1]).toEqual({ content: 'app', redact: true, theme: 'light', mailTheme: 'dark' });
    // The app shot takes the mail theme too: a different shot, then the first one from the cache.
    fireEvent.click(screen.getByTestId('social-mail-theme'));
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(4));
    expect(buildSocialContent.mock.calls[3][1]).toEqual({ content: 'app', redact: true, theme: 'light', mailTheme: 'light' });
    fireEvent.click(screen.getByTestId('social-mail-theme'));
    await waitFor(() => expect(screen.getByTestId('social-mail-theme').getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(lastCompose()).toBeTruthy());
    expect(buildSocialContent).toHaveBeenCalledTimes(4);
  });

  it('picking Light shoots the app window again in light, and remembers it', async () => {
    useThemeStore.setState({ theme: 'dark' });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /app window/i }));
    await waitFor(() => expect(buildSocialContent.mock.calls.at(-1)[1]).toMatchObject({ content: 'app', theme: 'dark' }));
    const before = buildSocialContent.mock.calls.length;
    fireEvent.click(within(screen.getByRole('group', { name: /appearance/i })).getByRole('button', { name: /^light$/i }));
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(before + 1));
    expect(buildSocialContent.mock.calls.at(-1)[1]).toEqual({ content: 'app', redact: true, theme: 'light', mailTheme: 'light' });
    expect(setSocialExport).toHaveBeenCalledWith({ appTheme: 'light' });
    await waitFor(() => expect(lastCompose().theme).toBe('light'));
    // Back to the first theme: served from the cache, not captured a third time.
    fireEvent.click(within(screen.getByRole('group', { name: /appearance/i })).getByRole('button', { name: /^dark$/i }));
    await waitFor(() => expect(lastCompose().theme).toBe('dark'));
    expect(buildSocialContent).toHaveBeenCalledTimes(before + 1);
  });

  it('saves with the picked appearance, and a saved choice wins over the app theme', async () => {
    settingsState.socialExport = { ...settingsState.socialExport, content: 'app', appTheme: 'light' };
    useThemeStore.setState({ theme: 'dark' });
    renderPanel();
    await waitFor(() => expect(buildSocialContent).toHaveBeenCalled());
    expect(buildSocialContent.mock.calls[0][1]).toMatchObject({ content: 'app', theme: 'light' });
    const save = screen.getByRole('button', { name: /save png/i });
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
    expect(buildSocialExport.mock.calls[0][0].options).toMatchObject({ content: 'app', appTheme: 'light' });
  });

  it('names each background swatch', () => {
    renderPanel();
    for (const name of ['Sunset', 'Midnight', 'White', 'Blush']) expect(screen.getByRole('button', { name })).toBeTruthy();
  });

  it('forces redaction on while privacy mode is on, and says why', async () => {
    usePrivacyStore.setState({ enabled: true });
    renderPanel();
    const box = screen.getByRole('checkbox', { name: /redact sensitive info/i });
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
    expect(screen.getByText(/always on while privacy mode is on/i)).toBeTruthy();
    const save = screen.getByRole('button', { name: /save png/i });
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
    expect(buildSocialExport.mock.calls[0][0].options.redact).toBe(true);
  });

  it('takes an unredacted preview down at once when privacy mode turns on', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('checkbox', { name: /redact sensitive info/i }));
    fireEvent.click(screen.getByRole('button', { name: /app window/i }));
    await waitFor(() => expect(buildSocialContent.mock.calls.at(-1)[1]).toEqual({ content: 'app', redact: false, theme: 'dark', mailTheme: 'dark' }));
    await waitFor(() => expect(screen.getByRole('img', { name: /preview/i })).toBeTruthy());
    // Not cached yet: the redacted capture is still building when privacy turns on.
    buildSocialContent.mockImplementationOnce(() => new Promise(() => {}));
    act(() => usePrivacyStore.setState({ enabled: true }));
    expect(buildSocialContent.mock.calls.at(-1)[1]).toEqual({ content: 'app', redact: true, theme: 'dark', mailTheme: 'dark' });
    expect(screen.queryByRole('img', { name: /preview/i })).toBeNull();
  });

  describe('Show sender, Sender details, Links and the macOS corner tick', () => {
    const toggle = (name) => screen.getByRole('switch', { name });
    const lastOptions = () => buildSocialContent.mock.calls.at(-1)[1];

    it('Show sender starts on for a message in the spam folder, off for any other, and is never stored', async () => {
      isSpam.mockReturnValue(true);
      renderPanel();
      expect(isSpam.mock.calls[0][0]).toBe(FIXTURE_MESSAGE);
      expect(toggle('Show sender')).toBeChecked();
      expect(screen.getByText(/keeps the spam sender's address visible/i)).toBeTruthy();
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalled());
      expect(buildSocialContent.mock.calls[0][1]).toEqual({ content: 'card', redact: true, theme: 'dark', mailTheme: 'dark', width: 820, revealSender: true });
      cleanup();
      isSpam.mockReturnValue(false);
      buildSocialContent.mockClear();
      renderPanel();
      expect(toggle('Show sender')).not.toBeChecked();
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalled());
      expect(buildSocialContent.mock.calls[0][1]).not.toHaveProperty('revealSender');
      fireEvent.click(toggle('Show sender'));
      for (const [patch] of setSocialExport.mock.calls) expect(patch).not.toHaveProperty('revealSender');
    });

    it('is offered whenever the image is redacted, including by privacy mode, and not otherwise', async () => {
      renderPanel();
      expect(screen.getByRole('switch', { name: 'Show sender' })).toBeTruthy();
      fireEvent.click(screen.getByRole('checkbox', { name: /redact sensitive info/i }));
      expect(screen.queryByRole('switch', { name: 'Show sender' })).toBeNull();
      cleanup();
      usePrivacyStore.setState({ enabled: true });
      renderPanel();
      expect(screen.getByRole('switch', { name: 'Show sender' })).toBeTruthy();
    });

    it('turning it off rebuilds without the reveal and never serves the revealed canvas; turning it on again hits the cache', async () => {
      isSpam.mockReturnValue(true);
      const revealed = { width: 200, height: 300, tag: 'revealed' };
      const masked = { width: 200, height: 300, tag: 'masked' };
      buildSocialContent.mockResolvedValueOnce(revealed).mockResolvedValueOnce(masked);
      renderPanel();
      await waitFor(() => expect(composeSocialImage.mock.calls.at(-1)?.[0].content).toBe(revealed));
      fireEvent.click(toggle('Show sender'));
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(2));
      expect(lastOptions()).not.toHaveProperty('revealSender');
      await waitFor(() => expect(lastCompose().content).toBe(masked));
      fireEvent.click(toggle('Show sender'));
      await waitFor(() => expect(lastCompose().content).toBe(revealed));
      expect(buildSocialContent).toHaveBeenCalledTimes(2); // cached
      // Redaction off and on again must not keep the reveal around either.
      fireEvent.click(screen.getByRole('checkbox', { name: /redact sensitive info/i }));
      await waitFor(() => expect(lastOptions()).toMatchObject({ redact: false }));
      expect(lastOptions()).not.toHaveProperty('revealSender');
    });

    it('saves with the reveal when it is on and redacting, and without when redaction is off', async () => {
      isSpam.mockReturnValue(true);
      renderPanel();
      const save = screen.getByRole('button', { name: /save png/i });
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
      expect(buildSocialExport.mock.calls[0][0].options).toMatchObject({ redact: true, revealSender: true });
      buildSocialExport.mockClear();
      fireEvent.click(screen.getByRole('checkbox', { name: /redact sensitive info/i }));
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
      expect(buildSocialExport.mock.calls[0][0].options).toMatchObject({ redact: false, revealSender: false });
    });

    it('Sender details is remembered, builds the box, and is offered for the card and the app window', async () => {
      renderPanel();
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(1));
      expect(toggle('Sender details')).not.toBeChecked();
      fireEvent.click(toggle('Sender details'));
      expect(setSocialExport).toHaveBeenCalledWith({ senderDetails: true });
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(2));
      expect(lastOptions()).toMatchObject({ content: 'card', senderDetails: true });
      fireEvent.click(screen.getByRole('button', { name: /app window/i }));
      await waitFor(() => expect(lastOptions()).toMatchObject({ content: 'app', senderDetails: true }));
      expect(toggle('Sender details')).toBeChecked();
    });

    it('Links is a card-only toggle, remembered, and its option never reaches the app window', async () => {
      settingsState.socialExport = { ...settingsState.socialExport, links: true };
      renderPanel();
      expect(toggle('Links')).toBeChecked();
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalled());
      expect(buildSocialContent.mock.calls[0][1]).toMatchObject({ content: 'card', links: true });
      fireEvent.click(toggle('Links'));
      expect(setSocialExport).toHaveBeenCalledWith({ links: false });
      fireEvent.click(toggle('Links'));
      fireEvent.click(screen.getByRole('button', { name: /app window/i }));
      expect(screen.queryByRole('switch', { name: 'Links' })).toBeNull();
      await waitFor(() => expect(lastOptions().content).toBe('app'));
      expect(lastOptions()).not.toHaveProperty('links');
      fireEvent.click(screen.getByRole('button', { name: /email card/i }));
      expect(screen.getByRole('switch', { name: 'Links' })).toBeTruthy();
    });

    it('a different Links or Sender details choice is a different render, not the cached one', async () => {
      renderPanel();
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(1));
      fireEvent.click(toggle('Links'));
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(2));
      fireEvent.click(toggle('Links'));
      await waitFor(() => expect(lastCompose()).toBeTruthy());
      expect(buildSocialContent).toHaveBeenCalledTimes(2); // links off again: the first render, cached
    });

    it('the Radius slider spans 0 to 40 and a macOS tick under it sets the macOS window radius, 12', async () => {
      renderPanel();
      const slider = screen.getByRole('slider', { name: 'Corners' });
      expect([slider.min, slider.max]).toEqual(['0', '40']);
      expect(slider.value).toBe('16');
      const tick = screen.getByRole('button', { name: /macos window corner radius/i });
      expect(tick.textContent).toBe('macOS');
      fireEvent.click(tick);
      expect(setSocialExport).toHaveBeenCalledWith({ radius: 12 });
      await waitFor(() => expect(lastCompose().radius).toBe(12));
      expect(screen.getByRole('slider', { name: 'Corners' }).value).toBe('12');
    });

    it('the tick sits where the thumb centre is at 12 of 0..40 (16px thumb)', () => {
      expect(rangeMarkLeft(12, 0, 40)).toBe('calc(8px + 0.3 * (100% - 16px))');
      expect(rangeMarkLeft(0, 0, 40)).toBe('calc(8px + 0 * (100% - 16px))');
      expect(rangeMarkLeft(40, 0, 40)).toBe('calc(8px + 1 * (100% - 16px))');
    });
  });

  describe('Hide To, Custom colors and Branding', () => {
    const toggle = (name) => screen.getByRole('switch', { name });
    const lastOptions = () => buildSocialContent.mock.calls.at(-1)[1];

    it('Hide To row: off by default, remembered, a different render, and carried to Save', async () => {
      renderPanel();
      await waitFor(() => expect(composeSocialImage).toHaveBeenCalled());
      expect(toggle('Hide To row')).not.toBeChecked();
      expect(lastOptions()).not.toHaveProperty('hideTo');
      fireEvent.click(toggle('Hide To row'));
      await waitFor(() => expect(lastOptions()).toMatchObject({ hideTo: true }));
      expect(setSocialExport).toHaveBeenCalledWith({ hideTo: true });
      expect(toggle('Hide To row')).toBeChecked();
      const save = screen.getByRole('button', { name: /save png/i });
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
      expect(buildSocialExport.mock.calls[0][0].options.hideTo).toBe(true);
    });

    it('Hide quoted text: off by default, a different render, carried to Save, and for the card only', async () => {
      renderPanel();
      await waitFor(() => expect(composeSocialImage).toHaveBeenCalled());
      expect(toggle('Hide quoted text')).not.toBeChecked();
      expect(lastOptions()).not.toHaveProperty('foldQuotes');
      fireEvent.click(toggle('Hide quoted text'));
      await waitFor(() => expect(lastOptions()).toMatchObject({ foldQuotes: true }));
      const save = screen.getByRole('button', { name: /save png/i });
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
      expect(buildSocialExport.mock.calls[0][0].options.foldQuotes).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /app window/i }));
      await waitFor(() => expect(lastOptions().content).toBe('app'));
      expect(lastOptions()).not.toHaveProperty('foldQuotes');
      expect(screen.queryByRole('switch', { name: 'Hide quoted text' })).toBeNull();
    });

    it('Hide To row is offered for the app window too', async () => {
      renderPanel();
      fireEvent.click(screen.getByRole('button', { name: /app window/i }));
      await waitFor(() => expect(lastOptions().content).toBe('app'));
      fireEvent.click(toggle('Hide To row'));
      await waitFor(() => expect(lastOptions()).toMatchObject({ content: 'app', hideTo: true }));
    });

    it('the custom swatch says it is custom colors, and its pickers are labelled in plain sight', async () => {
      renderPanel();
      expect(screen.queryByText('Start color')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Custom colors' }));
      expect(screen.getByText('Custom colors', { selector: 'span' })).toBeTruthy();
      expect(screen.getByText('Start color')).toBeTruthy();
      expect(screen.getByText('End color')).toBeTruthy();
      expect(screen.getByLabelText('Start color').type).toBe('color');
      expect(screen.getByLabelText('End color').type).toBe('color');
    });

    it('Branding: the MailVault lockup by default; None takes it off the preview and is remembered', async () => {
      renderPanel();
      await waitFor(() => expect(lastCompose()?.watermark).toBe(MARK));
      expect(screen.getByRole('button', { name: 'MailVault', pressed: true })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'None' }));
      await waitFor(() => expect(lastCompose().watermark).toBeNull());
      expect(setSocialExport).toHaveBeenCalledWith({ brand: 'none' });
      expect(buildSocialContent).toHaveBeenCalledTimes(1); // the brand is not part of the content
    });

    it('Branding: picking a file stores a data URL, shows the picture in place of the lockup, and Save carries it', async () => {
      const { container } = renderPanel();
      await waitFor(() => expect(composeSocialImage).toHaveBeenCalled());
      const file = new File(['x'], 'logo.png', { type: 'image/png' });
      fireEvent.change(screen.getByLabelText('Choose branding image'), { target: { files: [file] } });
      await waitFor(() => expect(lastCompose().watermark).toBe(OWN));
      expect(brandImageFromFile).toHaveBeenCalledWith(file);
      expect(setSocialExport).toHaveBeenCalledWith({ brand: 'image', brandImage: PICKED });
      expect(screen.getByRole('button', { name: 'My image', pressed: true })).toBeTruthy();
      expect(container.querySelectorAll('input[type="file"]').length).toBeGreaterThan(1); // beside the background's
      const save = screen.getByRole('button', { name: /save png/i });
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
      expect(buildSocialExport.mock.calls[0][0].options).toMatchObject({ brand: 'image', brandImage: PICKED });
    });

    it('Branding: My image with none stored opens the picker instead of showing nothing; a bad file says so and keeps the brand', async () => {
      renderPanel();
      await waitFor(() => expect(composeSocialImage).toHaveBeenCalled());
      const input = screen.getByLabelText('Choose branding image');
      const click = vi.spyOn(input, 'click');
      fireEvent.click(screen.getByRole('button', { name: 'My image' }));
      expect(click).toHaveBeenCalled();
      expect(setSocialExport).not.toHaveBeenCalledWith(expect.objectContaining({ brand: 'image' }));
      brandImageFromFile.mockRejectedValueOnce(new Error('bad'));
      fireEvent.change(input, { target: { files: [new File(['x'], 'x.png', { type: 'image/png' })] } });
      await waitFor(() => expect(screen.getByText(/could not be exported|couldn.t/i)).toBeTruthy());
      expect(setSocialExport).not.toHaveBeenCalledWith(expect.objectContaining({ brand: 'image' }));
    });

    it('Branding: a stored picture is picked again with one click', async () => {
      settingsState.socialExport = { ...settingsState.socialExport, brand: 'none', brandImage: PICKED };
      renderPanel();
      await waitFor(() => expect(lastCompose()).toBeDefined());
      fireEvent.click(screen.getByRole('button', { name: 'My image' }));
      expect(setSocialExport).toHaveBeenCalledWith({ brand: 'image' });
      await waitFor(() => expect(lastCompose().watermark).toBe(OWN));
    });
  });

  describe('Email width', () => {
    const slider = () => screen.getByRole('slider', { name: 'Email width' });

    it('is a card-only slider, 480 to 1600 in steps of 20, at the export column by default', async () => {
      renderPanel();
      expect([slider().min, slider().max, slider().step, slider().value]).toEqual(['480', '1600', '20', '820']);
      expect(screen.getByText('820px')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /app window/i }));
      expect(screen.queryByRole('slider', { name: 'Email width' })).toBeNull();
    });

    it('moves at once, remembers the width, and renders the card once the slider rests', async () => {
      renderPanel();
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(1));
      fireEvent.change(slider(), { target: { value: '1000' } });
      fireEvent.change(slider(), { target: { value: '1200' } });
      expect(slider().value).toBe('1200');
      expect(screen.getByText('1200px')).toBeTruthy();
      expect(setSocialExport).toHaveBeenLastCalledWith({ width: 1200 });
      // Save waits for the render at the new width.
      expect(screen.getByRole('button', { name: /save png/i }).disabled).toBe(true);
      expect(buildSocialContent).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(2));
      expect(buildSocialContent.mock.calls[1][1]).toMatchObject({ content: 'card', width: 1200 });
      const save = screen.getByRole('button', { name: /save png/i });
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
      expect(buildSocialExport.mock.calls[0][0].options).toMatchObject({ width: 1200 });
    });

    it('a width rendered before comes from the cache', async () => {
      renderPanel();
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(1));
      fireEvent.change(slider(), { target: { value: '1200' } });
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(2));
      fireEvent.change(slider(), { target: { value: '820' } });
      await waitFor(() => expect(screen.getByRole('button', { name: /save png/i }).disabled).toBe(false));
      expect(buildSocialContent).toHaveBeenCalledTimes(2);
    });

    it('keeps only the last few renders: an old width is rendered again', async () => {
      renderPanel();
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(1));
      for (const [i, w] of ['900', '1000', '1100', '1200'].entries()) {
        fireEvent.change(slider(), { target: { value: w } });
        await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(i + 2));
      }
      fireEvent.change(slider(), { target: { value: '820' } });
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(6));
      expect(buildSocialContent.mock.calls[5][1]).toMatchObject({ width: 820 });
    });
  });

  describe('zoom', () => {
    it('fits by default, shows actual pixels at 100%, and steps between', async () => {
      renderPanel();
      await waitFor(() => expect(lastCompose().maxSize).toEqual({ w: 360, h: 360 }));
      expect(screen.getByRole('status').textContent).toBe('17%');
      expect(screen.getByRole('button', { name: 'Fit' }).getAttribute('aria-pressed')).toBe('true');

      fireEvent.click(screen.getByRole('button', { name: /actual pixels/i }));
      await waitFor(() => expect(lastCompose().maxSize).toEqual({ w: 2160, h: 2160 }));
      expect(screen.getByRole('status').textContent).toBe('100%');
      expect(screen.getByRole('img', { name: 'Preview' }).style.width).toBe('2160px');

      fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
      await waitFor(() => expect(lastCompose().maxSize).toEqual({ w: 1620, h: 1620 }));
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe('150%'));

      fireEvent.click(screen.getByRole('button', { name: 'Fit' }));
      await waitFor(() => expect(lastCompose().maxSize).toEqual({ w: 360, h: 360 }));
    });
  });

  describe('click a word to redact or reveal it', () => {
    // The card (200x300) as the mock builds it, with two mapped words: a masked one and a readable one.
    const WORDS = [
      { k: 'ana', on: true, rects: [[20, 30, 40, 10]] },
      { k: 'falcon', on: false, rects: [[100, 200, 50, 10]] },
    ];
    const withWords = async () => ({ ...stubCanvas(), mvWords: WORDS });
    const lastOptions = () => buildSocialContent.mock.calls.at(-1)[1];
    beforeEach(() => { buildSocialContent.mockImplementation(withWords); });
    afterEach(() => { buildSocialContent.mockImplementation(async () => stubCanvas()); });

    // The preview is shown at the image's size here: a CSS pixel is an image pixel.
    const clickAt = (cx, cy, opts = {}) => {
      const c = layoutSocial({ contentW: 200, contentH: 300, size: SIZE_PRESETS.square, padding: 64, chrome: true }).content;
      const img = screen.getByRole('img', { name: /preview/i });
      img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 2160, height: 2160 });
      fireEvent.click(img, { clientX: c.dx + (cx * c.dw) / c.sw, clientY: c.dy + (cy * c.dh) / c.sh, ...opts });
    };
    const ready = async () => {
      const view = renderPanel();
      await waitFor(() => expect(screen.getByRole('img', { name: /preview/i })).toBeTruthy());
      return view;
    };

    it('a click on a masked word reveals it everywhere: the card is rebuilt with that word marked show', async () => {
      await ready();
      expect(lastOptions()).not.toHaveProperty('marks');
      clickAt(30, 35);
      await waitFor(() => expect(lastOptions()).toMatchObject({ marks: { ana: 'show' } }), { timeout: 2000 });
    });

    it('a click on a readable word redacts it everywhere: marked hide', async () => {
      await ready();
      clickAt(120, 205);
      await waitFor(() => expect(lastOptions()).toMatchObject({ marks: { falcon: 'hide' } }), { timeout: 2000 });
    });

    it('a click off every word, or off the content, changes nothing', async () => {
      await ready();
      clickAt(90, 100);
      clickAt(0, 299.9); // below every word
      const img = screen.getByRole('img', { name: /preview/i });
      img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 2160, height: 2160 });
      fireEvent.click(img, { clientX: 3, clientY: 3 }); // the background
      await new Promise(r => setTimeout(r, 450));
      expect(buildSocialContent).toHaveBeenCalledTimes(1);
    });

    it('quick clicks settle into one rebuild with all the marks', async () => {
      await ready();
      clickAt(30, 35);
      clickAt(120, 205);
      await waitFor(() => expect(lastOptions().marks).toEqual({ ana: 'show', falcon: 'hide' }), { timeout: 2000 });
      expect(buildSocialContent).toHaveBeenCalledTimes(2);
    });

    it('clicking the same word again flips it back', async () => {
      await ready();
      clickAt(30, 35);
      await waitFor(() => expect(lastOptions().marks).toEqual({ ana: 'show' }), { timeout: 2000 });
      WORDS[0].on = false; // the rebuilt card shows it now
      try {
        await waitFor(() => expect(screen.getByRole('img', { name: /preview/i })).toBeTruthy());
        clickAt(30, 35);
        await waitFor(() => expect(lastOptions().marks).toEqual({ ana: 'hide' }), { timeout: 2000 });
      } finally { WORDS[0].on = true; }
    });

    it('keeps the old picture up while the marked card builds, and holds Save until it has', async () => {
      await ready();
      buildSocialContent.mockImplementationOnce(() => new Promise(() => {}));
      clickAt(30, 35);
      const save = screen.getByRole('button', { name: /save png/i });
      expect(save.disabled).toBe(true); // marks still settling
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalledTimes(2), { timeout: 2000 });
      expect(screen.getByRole('img', { name: /preview/i })).toBeTruthy();
      expect(save.disabled).toBe(true); // building
    });

    it('a change to anything but the marks still clears the picture, as before', async () => {
      await ready();
      buildSocialContent.mockImplementationOnce(() => new Promise(() => {}));
      fireEvent.click(screen.getByRole('button', { name: /app window/i }));
      await waitFor(() => expect(screen.queryByRole('img', { name: /preview/i })).toBeNull());
    });

    it('marks are never stored, and Save carries them', async () => {
      await ready();
      clickAt(30, 35);
      await waitFor(() => expect(lastOptions().marks).toEqual({ ana: 'show' }), { timeout: 2000 });
      for (const [patch] of setSocialExport.mock.calls) expect(patch).not.toHaveProperty('marks');
      const save = screen.getByRole('button', { name: /save png/i });
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
      expect(buildSocialExport.mock.calls[0][0].options.marks).toEqual({ ana: 'show' });
    });

    it('says how it works while there are words to click, and offers a reset once any is marked', async () => {
      await ready();
      expect(screen.getByText(/choose a word in the preview/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /reset chosen words/i })).toBeNull();
      clickAt(30, 35);
      await waitFor(() => expect(lastOptions().marks).toEqual({ ana: 'show' }), { timeout: 2000 });
      fireEvent.click(await screen.findByRole('button', { name: /reset chosen words/i }));
      expect(screen.queryByRole('button', { name: /reset chosen words/i })).toBeNull();
      // The unmarked card is still cached: Save is allowed again once the reset settles, with no marks.
      const save = screen.getByRole('button', { name: /save png/i });
      await waitFor(() => expect(save.disabled).toBe(false), { timeout: 2000 });
      fireEvent.click(save);
      await waitFor(() => expect(buildSocialExport).toHaveBeenCalled());
      expect(buildSocialExport.mock.calls[0][0].options).not.toHaveProperty('marks');
      expect(buildSocialContent).toHaveBeenCalledTimes(2);
    });

    it('works on the App window shot too: its marks are sent with the app capture', async () => {
      await ready();
      fireEvent.click(screen.getByRole('button', { name: /app window/i }));
      await waitFor(() => expect(lastOptions().content).toBe('app'));
      await waitFor(() => expect(screen.getByRole('img', { name: /preview/i })).toBeTruthy());
      expect(screen.getByText(/choose a word in the preview/i)).toBeTruthy();
      clickAt(30, 35);
      await waitFor(() => expect(lastOptions()).toMatchObject({ content: 'app', marks: { ana: 'show' } }), { timeout: 2000 });
    });

    it('marks follow you between the card and the App window', async () => {
      await ready();
      clickAt(30, 35);
      await waitFor(() => expect(lastOptions().marks).toEqual({ ana: 'show' }), { timeout: 2000 });
      fireEvent.click(screen.getByRole('button', { name: /app window/i }));
      await waitFor(() => expect(lastOptions()).toMatchObject({ content: 'app', marks: { ana: 'show' } }));
    });

    it('the Redact tool starts on; off, a click does nothing and the hint goes; on again it works', async () => {
      await ready();
      const tool = screen.getByRole('button', { name: 'Redact tool' });
      expect(tool.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(tool);
      expect(tool.getAttribute('aria-pressed')).toBe('false');
      expect(screen.queryByText(/choose a word in the preview/i)).toBeNull();
      clickAt(30, 35);
      await new Promise(r => setTimeout(r, 450));
      expect(buildSocialContent).toHaveBeenCalledTimes(1);
      fireEvent.click(tool);
      expect(screen.getByText(/choose a word in the preview/i)).toBeTruthy();
      clickAt(30, 35);
      await waitFor(() => expect(lastOptions().marks).toEqual({ ana: 'show' }), { timeout: 2000 });
    });

    it('the tool is not stored, and goes to the window only when off', async () => {
      const onPopOut = vi.fn();
      render(<SocialExportPanel message={FIXTURE_MESSAGE} onDone={() => {}} onPopOut={onPopOut} />);
      await waitFor(() => expect(screen.getByRole('img', { name: /preview/i })).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: /open in window/i }));
      expect(onPopOut.mock.calls[0][0]).not.toHaveProperty('tool');
      fireEvent.click(screen.getByRole('button', { name: 'Redact tool' }));
      fireEvent.click(screen.getByRole('button', { name: /open in window/i }));
      expect(onPopOut.mock.calls[1][0]).toMatchObject({ tool: false });
      for (const [patch] of setSocialExport.mock.calls) expect(patch).not.toHaveProperty('tool');
      cleanup();
      render(<SocialExportPanel message={FIXTURE_MESSAGE} onDone={() => {}} initial={{ tool: false }} />);
      expect(screen.getByRole('button', { name: 'Redact tool' }).getAttribute('aria-pressed')).toBe('false');
    });

    it('no hint and no click without a hit map (the alternative renderer, or a card not yet built)', async () => {
      buildSocialContent.mockImplementation(async () => stubCanvas());
      await ready();
      expect(screen.queryByText(/choose a word in the preview/i)).toBeNull();
      clickAt(30, 35);
      await new Promise(r => setTimeout(r, 450));
      expect(buildSocialContent).toHaveBeenCalledTimes(1);
    });

    it('a hide mark works with the redact box off: it is part of the render, and shows in the cache key', async () => {
      await ready();
      fireEvent.click(screen.getByRole('checkbox', { name: /redact sensitive info/i }));
      await waitFor(() => expect(lastOptions().redact).toBe(false));
      clickAt(120, 205);
      await waitFor(() => expect(lastOptions()).toMatchObject({ redact: false, marks: { falcon: 'hide' } }), { timeout: 2000 });
    });

    it('goes to the window with the words clicked, and starts from them there', async () => {
      const onPopOut = vi.fn();
      render(<SocialExportPanel message={FIXTURE_MESSAGE} onDone={() => {}} onPopOut={onPopOut} />);
      await waitFor(() => expect(screen.getByRole('img', { name: /preview/i })).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: /open in window/i }));
      expect(onPopOut.mock.calls[0][0]).not.toHaveProperty('marks');
      clickAt(30, 35);
      await waitFor(() => expect(lastOptions().marks).toEqual({ ana: 'show' }), { timeout: 2000 });
      fireEvent.click(screen.getByRole('button', { name: /open in window/i }));
      expect(onPopOut.mock.calls[1][0]).toMatchObject({ marks: { ana: 'show' } });
      cleanup();
      buildSocialContent.mockClear();
      render(<SocialExportPanel message={FIXTURE_MESSAGE} onDone={() => {}} initial={{ marks: { ana: 'show' } }} />);
      await waitFor(() => expect(buildSocialContent).toHaveBeenCalled());
      expect(lastOptions().marks).toEqual({ ana: 'show' });
    });
  });

  describe('in a window of its own', () => {
    it('hands its choices over when popped out', async () => {
      const onPopOut = vi.fn();
      renderPanel({ onPopOut });
      fireEvent.click(screen.getByRole('checkbox', { name: /redact sensitive info/i }));
      fireEvent.click(screen.getByRole('button', { name: /open in window/i }));
      expect(onPopOut).toHaveBeenCalledWith(expect.objectContaining({ redact: false, revealSender: false, prefs: expect.objectContaining({ size: 'square' }) }));
    });

    it('puts the window button in the header slot it is given, not the footer', async () => {
      const slot = document.createElement('div');
      document.body.appendChild(slot);
      const onPopOut = vi.fn();
      renderPanel({ onPopOut, headerSlot: slot });
      const button = within(slot).getByRole('button', { name: /open in window/i });
      expect(screen.getAllByRole('button', { name: /open in window/i })).toHaveLength(1);
      fireEvent.click(button);
      expect(onPopOut).toHaveBeenCalledWith(expect.objectContaining({ redact: true }));
      slot.remove();
    });

    it('shows no window button while its header slot is still mounting', () => {
      renderPanel({ onPopOut: vi.fn(), headerSlot: null });
      expect(screen.queryByRole('button', { name: /open in window/i })).toBeNull();
    });

    it('starts from the choices it was handed, renders and saves through its source', async () => {
      const content = stubCanvas();
      const source = { buildContent: vi.fn(async () => content), save: vi.fn(async () => ({ ok: true, file: { name: 'y - social.png', base64: 'BBBB' } })) };
      const onPrefsChange = vi.fn();
      const onPopIn = vi.fn();
      render(<SocialExportPanel detached source={source} onPrefsChange={onPrefsChange} onPopIn={onPopIn} onDone={() => {}}
        initial={{ redact: false, revealSender: true, prefs: { size: 'story' } }} />);
      await waitFor(() => expect(source.buildContent).toHaveBeenCalled());
      expect(buildSocialContent).not.toHaveBeenCalled();
      expect(source.buildContent.mock.calls[0][0]).toMatchObject({ content: 'card', redact: false });
      expect(screen.getByRole('checkbox', { name: /redact sensitive info/i }).checked).toBe(false);

      fireEvent.click(screen.getByRole('button', { name: '1:1' }));
      expect(onPrefsChange).toHaveBeenCalledWith({ size: 'square' });
      expect(setSocialExport).not.toHaveBeenCalled();

      const save = screen.getByRole('button', { name: /save png/i });
      await waitFor(() => expect(save.disabled).toBe(false));
      fireEvent.click(save);
      await waitFor(() => expect(saveOneFile).toHaveBeenCalledWith({ name: 'y - social.png', base64: 'BBBB' }, expect.any(String)));
      expect(source.save).toHaveBeenCalledWith(expect.objectContaining({ size: 'square', redact: false }), content);
      expect(buildSocialExport).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: /back to app/i }));
      expect(onPopIn).toHaveBeenCalledWith(expect.objectContaining({ redact: false, revealSender: true }));
      expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    });
  });
});
