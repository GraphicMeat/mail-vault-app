// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../../utils/emailLinkActivation', async (original) => ({ ...(await original()), openExternalUrl: vi.fn() }));
vi.mock('../../services/bodyScan', () => ({ useBodyScan: () => null }));
import { openExternalUrl } from '../../utils/emailLinkActivation';
import { useSettingsStore } from '../../stores/settingsStore';
import { useEmailLinks } from '../useEmailLinks';

beforeEach(() => {
  openExternalUrl.mockClear();
  useSettingsStore.setState({ linkSafetyEnabled: true, linkSafetyClickConfirm: true });
});

/** Clicks `selector` of a mail body; answers whether the frame itself was kept from acting on it. */
function clickIn(html, selector, event = new MouseEvent('click', { bubbles: true, cancelable: true })) {
  const doc = document.implementation.createHTMLDocument('');
  doc.body.innerHTML = html;
  const { result } = renderHook(() => useEmailLinks('', {}));
  // Several nested elements can hold the click: the listener sits on the document, as in the frame.
  doc.addEventListener(event.type, result.current.onFrameClick);
  act(() => { doc.querySelector(selector).dispatchEvent(event); });
  return { kept: event.defaultPrevented, alert: result.current.linkSafetyModal.alert };
}

it.each([
  ['an image map', '<map name="m"><area href="https://evil.test/x" shape="rect" coords="0,0,9,9"></map>', 'area'],
  ['an SVG link', '<svg><a href="https://evil.test/x"><text>go</text></a></svg>', 'text'],
  ['an old SVG link', '<svg><a xlink:href="https://evil.test/x"><text>go</text></a></svg>', 'text'],
])('%s opens as any other link does', (_name, html, selector) => {
  expect(clickIn(html, selector).kept).toBe(true);
  expect(openExternalUrl).toHaveBeenCalledWith('https://evil.test/x');
});

it('a marked image map area asks first', () => {
  const { kept, alert } = clickIn('<map name="m"><area data-link-alert="red" title="why" href="http://203.0.113.9/"></map>', 'area');
  expect(kept).toBe(true);
  expect(alert).toMatchObject({ level: 'red', actualUrl: 'http://203.0.113.9/', reason: 'why' });
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it('an SVG link whose address only comes by animation goes nowhere', () => {
  expect(clickIn('<svg><a href=""><animate attributeName="href" to="https://evil.test/"/><text>go</text></a></svg>', 'text').kept).toBe(true);
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it('the middle button follows the same rule; the right one is left to the menu', () => {
  const link = '<a href="https://evil.test/x" data-link-alert="red">x</a>';
  const press = (button) => new MouseEvent('auxclick', { bubbles: true, cancelable: true, button });
  expect(clickIn(link, 'a', press(1))).toMatchObject({ kept: true, alert: { actualUrl: 'https://evil.test/x' } });
  expect(clickIn(link, 'a', press(2))).toMatchObject({ kept: false, alert: null });
});
