// Desktop's Export message (components/export/: ExportDialog.jsx, ExportFormatTabs.jsx) on the
// phone: the viewer's More offers it; the sheet picks Image (PNG) or HTML, the page draws the
// message as the viewer shows it (cleaned by mailFrame.js, people masked while privacy mode is on,
// inline images in, remote content never fetched), the engine writes the file where the share
// sheet takes files from (`mobile.export.file`, Premium), and the system share sheet saves or
// sends it. Without Premium the sheet says what export is and offers the paywall, as desktop does.
// The social card stays on desktop.
import React, { useState } from 'react';
import { ImageDown, FileCode2 } from 'lucide-react';
import Sheet from './Sheet.jsx';
import { useT, t as tr, getMobileLocale } from './i18n.js';
import { daemonCall, shareFile } from './transport.js';
import { usePremium, openPaywall } from './premium.js';
import { useBackLayer } from './backStack.js';
import { assembleMailFrame } from './mailFrame.js';
import { Button } from '../components/ui/Button.jsx';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BODY_OPEN = /<body[^>]*>/i;
const WIDTH = 820;

/** A file name from the subject: no path characters, at most 80 characters. */
export function exportName(subject, ext, fallback) {
  const base = String(subject || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
  return `${base}.${ext}`;
}

const who = (p) => (p ? (p.name ? `${p.name} <${p.address || ''}>` : p.address || '') : '');

/**
 * The exported page: the cleaned body (`prepared`, mailFrame.js) in the viewer's light frame, with
 * desktop's header card (subject, From, To, Cc, Date) on top and "Exported from MailVault" below.
 * `mask` is privacy mode's (identity when off).
 */
export function exportDocument({ prepared, row, cc = [], mask = (v) => v, date = new Date(row.dateMs), inline = null }) {
  // An image the viewer loads by the shell's URL (inlineImages.js) goes in as data: the file is
  // opened outside the app, where that URL means nothing.
  let doc = assembleMailFrame(prepared, { allowRemote: false, theme: 'light' });
  for (const [url, data] of Object.entries(inline || {})) doc = doc.split(url).join(data);
  const line = (label, value) => (value ? `<tr><td style="color:#6b7280;padding:2px 12px 2px 0;vertical-align:top">${esc(label)}</td><td style="padding:2px 0">${esc(value)}</td></tr>` : '');
  const list = (people, kind) => (people || []).map((p) => mask(who(p), kind)).filter(Boolean).join(', ');
  const from = mask(who({ name: row.fromName, address: row.fromAddress }), 'name');
  const header = `<header data-mv-export-head="" style="font:14px -apple-system,system-ui,sans-serif;color:#111827;border-bottom:1px solid #e5e7eb;padding:16px 0 12px;margin:0 0 16px">`
    + `<h1 style="font-size:20px;margin:0 0 8px">${esc(mask(row.subject) || tr('common.noSubject'))}</h1>`
    + `<table style="border-collapse:collapse;font-size:13px">${line(tr('common.from'), from)}${line(tr('common.to'), list(row.to, 'name'))}${line(tr('svc.exportDocument.cc'), list(cc, 'name'))}${line(tr('svc.exportDocument.date'), date.toLocaleString(getMobileLocale()))}</table>`
    + '</header>';
  const footer = `<footer style="font:12px -apple-system,system-ui,sans-serif;color:#6b7280;border-top:1px solid #e5e7eb;margin-top:24px;padding-top:8px">${esc(tr('svc.exportDocument.exportedFromMailvault'))}</footer>`;
  const m = doc.match(BODY_OPEN);
  if (!m) return doc;
  const at = m.index + m[0].length;
  const closeAt = doc.toLowerCase().lastIndexOf('</body>');
  return closeAt > at ? doc.slice(0, at) + header + doc.slice(at, closeAt) + footer + doc.slice(closeAt) : doc.slice(0, at) + header + doc.slice(at) + footer;
}

const utf8Base64 = (text) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

/** The document drawn to a PNG (base64) in a hidden frame of the page's width. */
export async function renderPng(html) {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${WIDTH}px;height:10px;border:0;visibility:hidden`;
  document.body.appendChild(frame);
  try {
    // Written, not srcdoc: the document is there at once, then its (data:) images are waited for.
    const doc = frame.contentDocument;
    doc.open();
    doc.write(html);
    doc.close();
    const images = [...doc.images].filter((img) => !img.complete);
    await Promise.race([
      Promise.all(images.map((img) => new Promise((done) => { img.onload = done; img.onerror = done; }))),
      new Promise((done) => setTimeout(done, 5000)),
    ]);
    const height = Math.max(doc.documentElement.scrollHeight, doc.body?.scrollHeight || 0, 1);
    frame.style.height = `${height}px`;
    const { domToCanvas } = await import('modern-screenshot');
    const canvas = await domToCanvas(doc.body, { scale: 2, backgroundColor: '#ffffff', width: WIDTH, height, font: false, timeout: 3000 });
    const url = canvas.toDataURL('image/png');
    return url.slice(url.indexOf(',') + 1);
  } finally {
    frame.remove();
  }
}

export default function ExportMessage({ row, cc, prepared, mask, onClose, place = null, inlineUrls = null }) {
  const t = useT();
  const premium = usePremium();
  const [format, setFormat] = useState('image');
  const [phase, setPhase] = useState('idle'); // idle | busy | failed
  useBackLayer(true, onClose);
  const title = t('export.dialog.exportMessageTitle');

  const run = async () => {
    if (phase === 'busy' || !prepared) return;
    setPhase('busy');
    try {
      // The images the viewer loads by URL, as data now that they are on the phone.
      let inline = null;
      if (place && inlineUrls && Object.keys(inlineUrls).length) {
        const fresh = await daemonCall('mobile.message.inlineImages', place).catch(() => null);
        inline = {};
        for (const [cid, url] of Object.entries(inlineUrls)) if (fresh?.images?.[cid]) inline[url] = fresh.images[cid];
      }
      const html = exportDocument({ prepared, row, cc, mask, inline });
      const png = format === 'image';
      const file = await daemonCall('mobile.export.file', {
        name: exportName(mask ? mask(row.subject) : row.subject, png ? 'png' : 'html', title),
        mime: png ? 'image/png' : 'text/html',
        base64: png ? await renderPng(html) : utf8Base64(html),
      });
      await shareFile({ path: file.path, name: file.name, mime: file.mime }).catch(() => {});
      onClose();
    } catch (err) {
      if (err?.code === 'PREMIUM_REQUIRED') { onClose(); openPaywall('exportMessage'); return; }
      setPhase('failed');
    }
  };

  return (
    <Sheet kind="sheet" label={title} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title">{title}</h2>
      {!premium ? (
        <div className="mv-export" data-mv-export-upsell>
          <p className="mv-sheet__note">{t('export.dialog.saveMessageOrThreadOffline')}</p>
          <Button variant="primary" size="touch" fullWidth onClick={() => { onClose(); openPaywall('exportMessage'); }}>{t('common.upgrade')}</Button>
        </div>
      ) : (
        <div className="mv-export">
          <div role="radiogroup" aria-label={t('common.export')} className="mv-export__formats">
            {[['image', ImageDown, 'export.dialog.formatImageLabel', 'export.dialog.formatImageHint'], ['html', FileCode2, 'export.dialog.formatHtmlLabel', 'export.dialog.formatHtmlHint']].map(([value, Icon, label, hint]) => (
              <label key={value} className={`mv-export__format${format === value ? ' mv-export__format--on' : ''}`}>
                <input type="radio" name="mv-export-format" className="sr-only" value={value} checked={format === value} aria-label={t(label)} onChange={() => setFormat(value)} />
                <Icon size={18} aria-hidden="true" />
                <span className="mv-export__label">{t(label)}</span>
                <span className="mv-export__hint">{t(hint)}</span>
              </label>
            ))}
          </div>
          {phase === 'failed' && <p className="mv-sheet__note" role="alert">{t('export.dialog.messageCouldExported')}</p>}
          <Button variant="primary" size="touch" fullWidth disabled={phase === 'busy' || !prepared} onClick={run}>{t('common.export')}</Button>
        </div>
      )}
    </Sheet>
  );
}
