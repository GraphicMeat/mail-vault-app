import React from 'react';
import { SAMPLE_DATE, SampleRows } from './views/PreviewViews';

const SAMPLE = [{ id: 'nell', sender: 'Nell Okafor', subjectKey: 'settings.preview.subject', date: SAMPLE_DATE }];

/** A row of the message list drawn in a font (inside a DesktopViewEnv). */
export function FontSample({ stack, children }) {
  return <div data-font-preview aria-hidden="true" className="local-font-preview" style={{ fontFamily: stack, '--app-font': stack }}>
    <SampleRows messages={SAMPLE} density="comfortable" previewLines={1} />
    {children}
  </div>;
}
