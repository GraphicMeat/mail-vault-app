// The pictures under a signature (Settings > Accounts > Profile; signatureHtml.js): add one
// from the phone's photos or files, size it with a slider (a phone has no corner handles to drag),
// remove it. Desktop's size grade sits under them (a logo goes out with every email). After a
// resize settles the file is offered at 3x its shown size: desktop's ImageScaleDialog, as a sheet
// (`ScaleSheet`), with desktop's numbers (utils/signatureImageScale.js `scaleOffer`).
import React, { useEffect, useRef, useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { useT } from './i18n.js';
import Sheet from './Sheet.jsx';
import { Button } from '../components/ui/Button.jsx';
import { scaleOffer } from '../utils/signatureImageScale.js';
import { KB, classifySignatureImageSize, dataUriBytes, signatureImageKb } from '../utils/signatureImages.js';
import { heightFor } from './signatureHtml.js';

const MIN = 16;
const MAX = 480;
// A resize is offered once the slider has been still this long.
const SETTLE_MS = 700;
const px = ({ width, height }) => `${width} × ${height}`;
const kb = (bytes) => Math.max(1, Math.round(bytes / KB));
const TIERS = { good: 'settings.accounts.signatureImageGood', warn: 'settings.accounts.signatureImageWarn', alert: 'settings.accounts.signatureImageAlert' };

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Desktop's ImageScaleDialog as a sheet: both sizes, the picture as it will be seen, Scale or Keep. */
export function ScaleSheet({ offer, onScale, onKeep }) {
  const t = useT();
  const { display, natural, target } = offer;
  return (
    <Sheet kind="sheet" label={t('editor.image.title')} onClose={onKeep}>
      <div className="mv-sigpics__scale" data-mv-image-scale>
        <div className="mv-sheet__grip" aria-hidden="true" />
        <h2 className="mv-sheet__title">{t('editor.image.title')}</h2>
        <p className="mv-sigpics__body">{t('editor.image.body', { display: px(display), target: px(target) })}</p>
        <ul className="mv-sigpics__sizes">
          <li>{t('editor.image.now', { size: px(natural), kb: kb(natural.bytes) })}</li>
          <li>{t('editor.image.after', { size: px(target), kb: kb(target.bytes) })}</li>
        </ul>
        <p className="mv-sigpics__hint">{t('editor.image.preview', { display: px(display) })}</p>
        <div className="mv-sigpics__preview">
          <img src={target.src} alt="" width={display.width} height={display.height} style={{ width: display.width, height: display.height }} />
        </div>
        <div className="mv-sigpics__actions">
          <Button variant="secondary" size="touch" onClick={onKeep}>{t('editor.image.keep')}</Button>
          <Button variant="primary" size="touch" onClick={onScale}>{t('editor.image.scale', { target: px(target) })}</Button>
        </div>
      </div>
    </Sheet>
  );
}

/** `pictures`: `[{ src, width, height }]`; `onChange(next, { resized: index }?)`. */
export default function SignaturePictures({ pictures, onChange }) {
  const t = useT();
  const input = useRef(null);
  const naturals = useRef(new Map());
  const [offer, setOffer] = useState(null);
  const pending = useRef(null);
  useEffect(() => () => clearTimeout(pending.current?.timer), []);

  const resize = (i, width) => {
    const p = pictures[i];
    const natural = naturals.current.get(p.src);
    const height = heightFor(width, natural) ?? (p.width && p.height ? Math.max(1, Math.round(width * p.height / p.width)) : null);
    const next = pictures.map((q, j) => (j === i ? { ...q, width, height } : q));
    onChange(next, { resized: i });
    clearTimeout(pending.current?.timer);
    const src = p.src;
    pending.current = {
      timer: setTimeout(async () => {
        const o = await scaleOffer({ src, width }).catch(() => null);
        if (o) setOffer({ ...o, index: i });
      }, SETTLE_MS),
    };
  };
  const add = async (files) => {
    const list = [...(files || [])].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!list.length) return;
    const srcs = await Promise.all(list.map(readAsDataUrl));
    onChange([...pictures, ...srcs.map((src) => ({ src, width: 120, height: null }))]);
  };
  const scale = () => {
    const o = offer;
    setOffer(null);
    onChange(pictures.map((p, j) => (j === o.index && p.src === o.src ? { ...p, src: o.target.src, height: o.display.height } : p)));
  };

  const bytes = pictures.reduce((n, p) => n + dataUriBytes(p.src), 0);
  const tier = classifySignatureImageSize(bytes);
  return (
    <div className="mv-sigpics" data-mv-signature-pictures>
      {pictures.map((p, i) => (
        <div key={`${i}:${p.src.length}`} className="mv-sigpics__item">
          <img src={p.src} alt="" className="mv-sigpics__thumb" style={{ width: Math.min(p.width || 120, 160) }}
            onLoad={(e) => naturals.current.set(p.src, { width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} />
          <label className="mv-sigpics__size">
            <span>{t('export.social.size')}</span>
            <input type="range" min={MIN} max={MAX} step={2} value={p.width || 120} aria-label={t('export.social.size')}
              aria-valuetext={`${p.width || 120} px`}
              onChange={(e) => resize(i, Number(e.target.value))} />
          </label>
          <Button variant="ghost" size="touch" icon aria-label={t('common.remove')} onClick={() => onChange(pictures.filter((_, j) => j !== i))}>
            <X size={18} aria-hidden="true" />
          </Button>
        </div>
      ))}
      {tier && <p className="mv-sigpics__grade" role="status" data-tier={tier}>{t(TIERS[tier], { size: signatureImageKb(bytes) })}</p>}
      <Button variant="secondary" size="touch" onClick={() => input.current?.click()}>
        <ImagePlus size={18} aria-hidden="true" />
        {t('editor.insertImage')}
      </Button>
      <input ref={input} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden
        onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
      {offer && <ScaleSheet offer={offer} onScale={scale} onKeep={() => setOffer(null)} />}
    </div>
  );
}
