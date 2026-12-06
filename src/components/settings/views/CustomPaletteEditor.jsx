// Settings > Appearance > Colors, Custom picked: the person's own colours for the theme on screen
// (desktop's ColorSchemeSettings and the phone's ColorScheme both draw it through ColorSchemeView).
// Three seeds derive every desk colour (utils/customPalette.js); "Start from…" copies a preset,
// pasted hex codes set seeds or tokens, Advanced sets any one token. Warnings never block.
// Custody and status colours are fixed, and the legend says so.
import React, { useEffect, useId, useState } from 'react';
import { AlertTriangle, Check } from 'lucide-react';
import { Button } from '../../ui/Button';
import {
  DESK_TOKENS, SEED_KEYS, applyPaste, customTokens, customWarnings, hexList, normalizeCustomPalette, normalizeHex,
} from '../../../utils/customPalette';
import { PALETTE_TOKENS } from '../../../utils/paletteTokens';
import { useT } from './viewContext';

const SEED_LABELS = { bg: 'settings.colors.seedBg', text: 'settings.colors.seedText', accent: 'settings.colors.seedAccent' };
const LOCKED = [
  ['--mail-local', 'settings.colors.lockedVault'], ['--mail-server', 'settings.colors.lockedServer'],
  ['--mail-only-copy', 'settings.colors.lockedOnlyCopy'], ['--mail-success', 'settings.colors.lockedSuccess'],
  ['--mail-warning', 'settings.colors.lockedWarning'], ['--mail-danger', 'settings.colors.lockedDanger'],
];

/**
 * A colour well and its hex field. The field commits a full six-digit code as it is typed, and a
 * three-digit one on leaving it; anything else goes back to the colour in use.
 */
function ColorField({ label, value, onCommit, colorLabel, hexLabel }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = text => { const hex = normalizeHex(text); if (hex && hex !== value) onCommit(hex); };
  return (
    <div className="custom-palette-field">
      <span className="custom-palette-field-label">{label}</span>
      <input type="color" value={value} aria-label={colorLabel} onChange={event => onCommit(event.target.value.toLowerCase())} />
      <input type="text" value={draft} aria-label={hexLabel} spellCheck={false} autoComplete="off" maxLength={7}
        onChange={event => { setDraft(event.target.value); if (/^#?[0-9a-f]{6}$/i.test(event.target.value.trim())) commit(event.target.value); }}
        onBlur={() => { commit(draft); setDraft(value); }} />
    </div>
  );
}

/**
 * `value`: the whole custom palette (both themes). `mode`: the theme being edited (the one on
 * screen). `onChange(mode, entry)`: that theme's new `{ seed, over }`.
 */
export function CustomPaletteEditor({ value, mode, onChange }) {
  const t = useT();
  const pasteId = useId();
  const custom = normalizeCustomPalette(value);
  const entry = custom[mode];
  const tokens = customTokens(custom, mode);
  const warnings = customWarnings(tokens, mode);
  const [paste, setPaste] = useState('');
  const [pasteNothing, setPasteNothing] = useState(false);
  const [copied, setCopied] = useState(false);
  const modeName = t(`settings.colors.${mode}`);
  const name = key => t(SEED_LABELS[key]);

  const setSeed = (key, hex) => onChange(mode, { seed: { ...entry.seed, [key]: hex }, over: {} });
  const setToken = (key, hex) => onChange(mode, { seed: SEED_KEYS.includes(key) ? { ...entry.seed, [key]: hex } : entry.seed, over: { ...entry.over, [key]: hex } });
  const startFrom = id => {
    const preset = PALETTE_TOKENS[id]?.[mode];
    if (!preset) return;
    onChange(mode, { seed: { bg: preset.bg, text: preset.text, accent: preset.accent }, over: { ...preset } });
  };
  const applyPasted = () => {
    const next = applyPaste(entry, paste);
    setPasteNothing(!next);
    if (next) onChange(mode, next);
  };
  const copy = async () => {
    try { await navigator.clipboard?.writeText(hexList(tokens)); setCopied(true); } catch { setCopied(false); }
  };

  return (
    <section className="custom-palette-editor" aria-label={t('settings.colors.customTitle', { mode: modeName })} data-testid="custom-palette-editor">
      <h5>{t('settings.colors.customTitle', { mode: modeName })}</h5>
      <div className="custom-palette-tools">
        <select aria-label={t('settings.colors.startFrom')} value="" onChange={event => startFrom(event.target.value)}>
          <option value="">{t('settings.colors.startFrom')}</option>
          {Object.keys(PALETTE_TOKENS).map(id => <option key={id} value={id}>{t(`settings.colors.${id}`)}</option>)}
        </select>
        <Button variant="secondary" size="sm" onClick={() => onChange(mode, { seed: entry.seed, over: {} })}>{t('common.reset')}</Button>
      </div>
      {SEED_KEYS.map(key => (
        <ColorField key={key} label={name(key)} value={entry.seed[key]}
          colorLabel={t('settings.colors.colorOf', { name: name(key) })} hexLabel={t('settings.colors.hexOf', { name: name(key) })}
          onCommit={hex => setSeed(key, hex)} />
      ))}
      <p className={`custom-palette-check${warnings.length ? ' is-warning' : ''}`} role="status">
        {warnings.length ? <AlertTriangle size={13} aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
        <span>{warnings.length ? warnings.map(key => t(`settings.colors.warn.${key}`)).join(' · ') : t('settings.colors.contrastOk')}</span>
      </p>

      <label className="custom-palette-subhead" htmlFor={pasteId}>{t('settings.colors.pasteTitle')}</label>
      <textarea id={pasteId} value={paste} rows={4} spellCheck={false} placeholder={t('settings.colors.pastePlaceholder')}
        onChange={event => { setPaste(event.target.value); setPasteNothing(false); }} />
      <div className="custom-palette-tools">
        <Button variant="primary" size="sm" onClick={applyPasted}>{t('settings.colors.applyPaste')}</Button>
        <Button variant="secondary" size="sm" onClick={copy}>{t(copied ? 'settings.colors.copiedHex' : 'settings.colors.copyHex')}</Button>
      </div>
      {pasteNothing && <p className="custom-palette-check is-warning" role="alert">{t('settings.colors.pasteNothing')}</p>}

      <details className="custom-palette-advanced">
        <summary>{t('settings.colors.advanced', { n: DESK_TOKENS.length })}</summary>
        <div className="custom-palette-advanced-grid">
          {DESK_TOKENS.map(key => (
            <ColorField key={key} label={key} value={tokens[key]}
              colorLabel={t('settings.colors.colorOf', { name: key })} hexLabel={t('settings.colors.hexOf', { name: key })}
              onCommit={hex => setToken(key, hex)} />
          ))}
        </div>
      </details>

      <p className="custom-palette-locked">
        {t('settings.colors.locked')}
        {LOCKED.map(([token, label]) => <span key={token}><i style={{ background: `var(${token})` }} aria-hidden="true" />{t(label)}</span>)}
      </p>
    </section>
  );
}
