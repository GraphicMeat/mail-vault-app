// What every live lesson sample (LessonSamples.jsx and the samples beside it) draws its rows with:
// the person's own row look, and a real message in the list's own row, inert or picked by the sample.
import React from 'react';
import { useMailStore } from '../../stores/mailStore';
import { normalizeListPreviewLines, useSettingsStore } from '../../stores/settingsStore';
import { emailKey } from '../../stores/slices/unifiedHelpers';
import { CompactEmailRow, EmailRow } from '../EmailRow';
import { RealRow, rowLook, sampleRowProps } from './MiniWorkspace';

/** The rows' look as the person has the list: one line or two, density and preview lines. */
export function useOwnRowLook() {
  const listStyle = useSettingsStore((s) => s.emailListStyle);
  const density = useSettingsStore((s) => s.listDensity);
  const previewLines = useSettingsStore((s) => normalizeListPreviewLines(s.listPreviewLines));
  return rowLook(listStyle, density, previewLines);
}

/**
 * A real message drawn by the list's own row. `onPick`: what a click on any part of it does (the
 * row's own buttons never get it: the sample decides); none, and the row is inert.
 */
export function SampleRow({ email, look, selected = false, onPick = null }) {
  const unifiedInbox = useMailStore((s) => s.unifiedInbox);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const Row = look.compact ? CompactEmailRow : EmailRow;
  const row = <Row rowId={emailKey(email)} email={email} isSelected={selected} {...sampleRowProps(look.height, { unifiedInbox, accountColors })} />;
  const pick = onPick ? (event) => {
    event.preventDefault();
    event.stopPropagation();
    onPick(email);
  } : undefined;
  // The whole row's box picks it, its own buttons too (the sample decides what a click does). The
  // row's other ways out never reach it: a double click (a reader window of its own), a right
  // button's press and the context menu (its quick actions wheel). The row is not draggable and
  // takes no keys of its own; a key on one of its buttons arrives as a click.
  const stop = (event) => { event.preventDefault(); event.stopPropagation(); };
  const hold = onPick ? {
    onClickCapture: pick, onDoubleClickCapture: stop, onContextMenuCapture: stop,
    onPointerDownCapture: (event) => { if (event.button !== 0) stop(event); },
  } : {};
  return (
    <RealRow height={look.height} selected={selected} {...hold}>
      {onPick ? <div className="cursor-pointer">{row}</div> : <div inert="">{row}</div>}
    </RealRow>
  );
}
