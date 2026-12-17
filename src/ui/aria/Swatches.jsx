import { Field } from './fields';
import './swatches.css';
import React from 'react';
import {
  Button,
  ColorSwatchPicker,
  ColorSwatchPickerItem,
  ColorSwatch,
  Text,
} from 'react-aria-components';
import { FOLDER_ICON_PALETTE } from '../../utils/folderIconColor';
import { useT } from '../../components/settings/views/viewContext';
import { ColorSwatches as OriginalColors } from '../../components/settings/views/ColorSwatches.jsx?baseline';
import { FolderColorPalette as OriginalPalette } from '../../components/FolderColorPalette.jsx?baseline';

const original = new URLSearchParams(location.search).get('controls') === 'original';
function Swatches({ label, colors, color, onColor, folder }) {
  return (
    <ColorSwatchPicker
      aria-label={label}
      value={color || null}
      onChange={(value) => {
        const hex = value.toString('hex').toLowerCase();
        onColor(colors.find((c) => c.toLowerCase() === hex) || hex);
      }}
      className={'review-swatches ' + (colors.length > 12 ? 'review-tones' : '')}
    >
      {colors.map((c) => (
        <ColorSwatchPickerItem
          key={c}
          color={c}
          data-testid={folder ? 'folder-color-swatch' : undefined}
          data-color={c}
          className={folder ? 'review-folder-color' : 'review-color-option'}
        >
          <ColorSwatch />
        </ColorSwatchPickerItem>
      ))}
    </ColorSwatchPicker>
  );
}
export const ColorSwatches = original
  ? OriginalColors
  : function ColorSwatches({ onReset, ...props }) {
      const t = useT();
      return (
        <>
          <Swatches {...props} />
          {props.colors.length > 12 && (
            <Field
              type="color"
              value={props.color}
              className="review-custom-tone"
              aria-label={t('settings.colors.custom') + ' · ' + props.label}
              onChange={(event) => props.onColor(event.target.value)}
            >
              {t('settings.colors.custom')} · {props.color?.toUpperCase()}
            </Field>
          )}
          {onReset && (
            <Button className="text-xs text-mail-text-muted" onPress={onReset}>
              {t('common.reset')}
            </Button>
          )}
        </>
      );
    };
export const FolderColorPalette = original
  ? OriginalPalette
  : function FolderColorPalette({
      label,
      resetLabel,
      onPick,
      current,
      showLabel = true,
      className,
      resetClassName,
    }) {
      return (
        <div className={className}>
          {showLabel && <Text className="text-xs text-mail-text-muted">{label}</Text>}
          <Swatches
            label={label}
            folder
            colors={FOLDER_ICON_PALETTE}
            color={current}
            onColor={onPick}
          />
          <Button
            className={resetClassName}
            data-testid="folder-color-reset"
            onPress={() => onPick(null)}
          >
            {resetLabel}
          </Button>
        </div>
      );
    };
