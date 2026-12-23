/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { SettingRow } from '../SettingRow';
import { input as Input, select as Select, textarea as Textarea } from '../../../ui/aria/elements';

afterEach(cleanup);
const labelled = () => screen.getByText('Highlighting');

// The app's build swaps native fields for these controls (src/ui/aria/reviewElements.js), so a
// row's child is never the plain tag there.
describe('SettingRow', () => {
  it('ties its label to the select the app draws', () => {
    render(<SettingRow label="Highlighting">
      <Select value="hover" onChange={() => {}}><option value="hover">Follow</option></Select>
    </SettingRow>);
    expect(labelled().tagName).toBe('LABEL');
    expect(labelled().control).toBe(screen.getByRole('button'));
  });

  it('ties its label to a text field and a text area', () => {
    for (const Control of [Input, Textarea]) {
      render(<SettingRow label="Highlighting"><Control value="" onChange={() => {}} /></SettingRow>);
      expect(labelled().control).toBe(screen.getByRole('textbox'));
      cleanup();
    }
  });

  it('keeps a plain heading over a control that is no field', () => {
    render(<SettingRow label="Highlighting"><div role="group" /></SettingRow>);
    expect(labelled().tagName).toBe('DIV');
  });
});
