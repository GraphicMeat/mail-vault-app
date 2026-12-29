import { useCallback, useRef, useState } from 'react';
import { useSettingsStore, isTrackerBlockingActive } from '../stores/settingsStore';
import { useBodyScan } from '../services/bodyScan';
import { activateEmailLink, openExternalUrl } from '../utils/emailLinkActivation';
import { openMailtoCompose } from '../utils/mailto';
import { useFrameEffect } from './useFrameEffect';

const noCompose = () => {};

/**
 * One reader's body scan and link handling: the reading pane, a thread
 * message, a chat bubble and the full view each draw a message body, and each
 * must run the same link rule (utils/emailLinkActivation) under the same
 * settings. Returns:
 * - `scan`: the daemon's scan of `body` (useBodyScan), with flagged links
 *   marked whenever link safety is on;
 * - `onLink(link)`: what the alternative renderer calls with a clicked link;
 * - `onFrameClick(event)`: the iframe document's click listener, one stable
 *   function for `useFrameLinks`: it applies the settings as they are at the
 *   click, not as they were at the load;
 * - `linkSafetyModal`: the props for this reader's <LinkSafetyModal>.
 * `composeDisabled` (a read-only copy in the compose pane) makes a mailto:
 * link do nothing instead of opening a second compose.
 */
export function useEmailLinks(body, { key = null, accountId, composeDisabled = false } = {}) {
  const linkSafetyEnabled = useSettingsStore(s => s.linkSafetyEnabled);
  const linkSafetyClickConfirm = useSettingsStore(s => s.linkSafetyClickConfirm);
  // Effective state, not the raw flag: a stale `true` left behind by a lapsed
  // subscription must not render as protection. See isTrackerBlockingActive.
  const trackerBlocking = useSettingsStore(isTrackerBlockingActive);
  const scan = useBodyScan(body, { key, blocking: trackerBlocking, links: linkSafetyEnabled });
  const [alert, setAlert] = useState(null);

  const onLink = useCallback(link => activateEmailLink(link, {
    accountId, linkSafetyEnabled, linkSafetyClickConfirm,
    openMailtoCompose: composeDisabled ? noCompose : openMailtoCompose,
    setLinkSafetyAlert: setAlert, openUrl: openExternalUrl,
  }), [accountId, linkSafetyEnabled, linkSafetyClickConfirm, composeDisabled]);

  const latestOnLink = useRef(onLink);
  latestOnLink.current = onLink;
  const onFrameClick = useCallback((event) => {
    // auxclick is every button but the first; only the middle one follows a link.
    if (event.type === 'auxclick' && event.button !== 1) return;
    const link = event.target.closest?.('a, area');
    if (!link) return;
    // An SVG link's `href` is an object, and one with no address can still get one by animation.
    const svg = link.namespaceURI === 'http://www.w3.org/2000/svg';
    const href = svg ? link.getAttribute('href') ?? link.getAttribute('xlink:href') : link.href;
    if (!href) { if (svg) event.preventDefault(); return; }
    const result = latestOnLink.current({ href, alert: link.getAttribute('data-link-alert'), title: link.getAttribute('title'), text: link.textContent || link.getAttribute('alt') });
    if (result !== 'ignored') { event.preventDefault(); event.stopPropagation(); }
  }, []);

  const linkSafetyModal = {
    alert,
    onCancel: () => setAlert(null),
    onOpenAnyway: () => {
      const url = alert.actualUrl;
      setAlert(null);
      openExternalUrl(url);
    },
  };

  return { scan, trackerBlocking, onLink, onFrameClick, linkSafetyModal };
}

/**
 * Listens for link clicks in the mail frame showing `srcDoc`. From the moment its document is
 * there: `load` waits for every image, and until then a click on a link would do nothing.
 */
export function useFrameLinks(iframeRef, srcDoc, onFrameClick) {
  useFrameEffect(iframeRef, (iframe) => {
    // The same function on the same document is added once.
    const attach = () => {
      iframe.contentDocument?.addEventListener('click', onFrameClick);
      iframe.contentDocument?.addEventListener('auxclick', onFrameClick);
    };
    // ponytail: a poll until the load; nothing in the parent says when a frame's document has been created.
    const early = setInterval(attach, 100);
    const loaded = () => { clearInterval(early); attach(); };
    iframe.addEventListener('load', loaded);
    return () => { clearInterval(early); iframe.removeEventListener('load', loaded); };
  }, [srcDoc, onFrameClick]);
}
